import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { listPolicies, upsertPolicy } from "./policies.repository.js";
import { resolveEventPolicy } from "../../orchestration/eventPolicyResolver.js";

export const policiesRouter = Router();

policiesRouter.use(authenticateStaticToken, trustedScope);

const policySchema = z.object({
  event_code: z.string().min(1).max(255),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "CRITICAL"]).default("NORMAL"),
  enabled: z.boolean().default(true),
  email_enabled: z.boolean().default(false),
  push_enabled: z.boolean().default(true),
  in_app_enabled: z.boolean().default(true),
  sms_enabled: z.boolean().default(false),
  whatsapp_enabled: z.boolean().default(false),
  webhook_enabled: z.boolean().default(false),
  aggregation_mode: z.enum(["NONE", "WINDOW", "DIGEST"]).default("NONE"),
  aggregation_window_seconds: z.number().int().positive().optional(),
  digest_eligible: z.boolean().default(false),
  send_push_when_foreground: z.boolean().default(false),
  mandatory: z.boolean().default(false),
  template_code: z.string().max(255).optional()
});

// Platform-default policies (no tenant/org scope) are managed without X-Tenant-Id/X-Organization-Id;
// scoped overrides require those headers, hence no requireTenantScope here - scope is optional by design.
policiesRouter.get("/", async (req, res, next) => {
  try {
    const items = await listPolicies({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

/**
 * Resolution preview - reuses eventPolicyResolver.js's real resolveEventPolicy() verbatim
 * (the exact function the live send path calls), so the admin UI's "which policy would win"
 * preview can never drift from actual runtime behavior. Requires event_code as a query param;
 * tenant/org come from the trusted headers same as every other route here (platform-tier
 * preview when both are omitted).
 */
policiesRouter.get("/resolve", async (req, res, next) => {
  try {
    const eventCode = req.query.event_code;
    if (!eventCode) return fail(res, 422, "event_code query param is required");
    const resolved = await resolveEventPolicy({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      eventCode
    });
    return ok(res, resolved);
  } catch (error) {
    next(error);
  }
});

policiesRouter.put("/", async (req, res, next) => {
  try {
    const parsed = policySchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 422, "Invalid policy payload", { errors: parsed.error.flatten() });
    const body = parsed.data;

    const saved = await upsertPolicy({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      eventCode: body.event_code,
      priority: body.priority,
      enabled: body.enabled,
      emailEnabled: body.email_enabled,
      pushEnabled: body.push_enabled,
      inAppEnabled: body.in_app_enabled,
      smsEnabled: body.sms_enabled,
      whatsappEnabled: body.whatsapp_enabled,
      webhookEnabled: body.webhook_enabled,
      aggregationMode: body.aggregation_mode,
      aggregationWindowSeconds: body.aggregation_window_seconds,
      digestEligible: body.digest_eligible,
      sendPushWhenForeground: body.send_push_when_foreground,
      mandatory: body.mandatory,
      templateCode: body.template_code
    });
    return ok(res, saved, "Policy saved");
  } catch (error) {
    next(error);
  }
});
