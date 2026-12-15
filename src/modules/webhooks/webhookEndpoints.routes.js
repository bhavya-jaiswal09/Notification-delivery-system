import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { isWebhookEncryptionConfigured } from "../../utils/secretEncryption.js";
import {
  listWebhookEndpoints,
  getWebhookEndpointById,
  createWebhookEndpoint,
  updateWebhookEndpoint,
  deactivateWebhookEndpoint
} from "./webhookEndpoints.repository.js";

/**
 * Admin-only surface for configuring WEBHOOK integration targets (URL, signing secret,
 * timeout). There is no end-user-facing equivalent (unlike digests/preferences) - a webhook
 * endpoint is always an admin-configured integration, never something an individual user owns
 * or edits, so this is a single router rather than a split consumer/admin pair.
 *
 * Deliberately NOT requireTenantScope on the whole router (a Super Admin platform-wide browse
 * needs GET / to work with no tenant/org at all, same reasoning as policies/digests admin
 * routes) - but POST/PATCH explicitly require both, checked inline, since a webhook endpoint
 * conceptually cannot exist without an owning tenant+organization (unlike a policy's genuine
 * PLATFORM-default tier).
 */
export const webhookEndpointsRouter = Router();

webhookEndpointsRouter.use(authenticateStaticToken, trustedScope);

const urlSchema = z.string().url().refine((v) => v.startsWith("https://") || v.startsWith("http://"), "must be an http(s) URL");

const createSchema = z.object({
  software_id: z.string().max(100).optional(),
  event_code: z.string().max(150).optional(),
  url: urlSchema,
  signing_secret: z.string().min(16).max(500),
  timeout_ms: z.number().int().min(1000).max(60000).optional()
});

const updateSchema = z.object({
  url: urlSchema.optional(),
  signing_secret: z.string().min(16).max(500).optional(),
  timeout_ms: z.number().int().min(1000).max(60000).optional(),
  active: z.boolean().optional()
});

webhookEndpointsRouter.get("/", async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const items = await listWebhookEndpoints({
      tenantId: req.context.tenantId || undefined,
      organizationId: req.context.organizationId || undefined,
      softwareId: req.context.softwareId || undefined,
      active: req.query.active === undefined ? undefined : req.query.active === "true",
      cursor: req.query.cursor ? Number(req.query.cursor) : undefined,
      limit
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

webhookEndpointsRouter.post("/", async (req, res, next) => {
  try {
    if (!isWebhookEncryptionConfigured()) {
      return fail(res, 503, "WEBHOOK_SECRET_ENCRYPTION_KEY is not configured - cannot store a signing secret");
    }
    if (!req.context.tenantId || !req.context.organizationId) {
      return fail(res, 422, "A webhook endpoint always requires both tenant and organization scope");
    }
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid webhook endpoint payload", { errors: parsed.error.flatten() });
    }
    const body = parsed.data;
    const created = await createWebhookEndpoint({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: body.software_id,
      eventCode: body.event_code,
      url: body.url,
      signingSecret: body.signing_secret,
      timeoutMs: body.timeout_ms ?? 10000
    });
    return ok(res, created, "Webhook endpoint created", 201);
  } catch (error) {
    if (error?.code === "23505") {
      return fail(res, 409, "A webhook endpoint already exists for this exact tenant/organization/software/event_code combination");
    }
    next(error);
  }
});

webhookEndpointsRouter.patch("/:id", async (req, res, next) => {
  try {
    if (!req.context.tenantId || !req.context.organizationId) {
      return fail(res, 422, "Tenant and organization scope are required to modify a webhook endpoint");
    }
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid webhook endpoint payload", { errors: parsed.error.flatten() });
    }
    if (parsed.data.signing_secret !== undefined && !isWebhookEncryptionConfigured()) {
      return fail(res, 503, "WEBHOOK_SECRET_ENCRYPTION_KEY is not configured - cannot store a signing secret");
    }
    const existing = await getWebhookEndpointById(req.params.id, { tenantId: req.context.tenantId, organizationId: req.context.organizationId });
    if (!existing) return fail(res, 404, "Webhook endpoint not found");

    const body = parsed.data;
    const updated = await updateWebhookEndpoint(
      req.params.id,
      { tenantId: req.context.tenantId, organizationId: req.context.organizationId },
      { url: body.url, signingSecret: body.signing_secret, timeoutMs: body.timeout_ms, active: body.active }
    );
    return ok(res, updated, "Webhook endpoint updated");
  } catch (error) {
    next(error);
  }
});

webhookEndpointsRouter.delete("/:id", async (req, res, next) => {
  try {
    if (!req.context.tenantId || !req.context.organizationId) {
      return fail(res, 422, "Tenant and organization scope are required to modify a webhook endpoint");
    }
    const deactivated = await deactivateWebhookEndpoint(req.params.id, { tenantId: req.context.tenantId, organizationId: req.context.organizationId });
    if (!deactivated) return fail(res, 404, "Webhook endpoint not found");
    return ok(res, deactivated, "Webhook endpoint deactivated");
  } catch (error) {
    next(error);
  }
});
