import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope, requireTenantScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { isValidTimezone } from "../../orchestration/preferenceResolver.js";
import {
  listSubscriptions,
  getSubscriptionById,
  createSubscription,
  updateSubscription,
  deactivateSubscription
} from "./digests.repository.js";

export const digestSubscriptionsRouter = Router();

digestSubscriptionsRouter.use(authenticateStaticToken, trustedScope, requireTenantScope);

const SUPPORTED_DIGEST_CHANNELS = ["IN_APP", "PUSH", "EMAIL"];

const createSchema = z.object({
  digest_code: z.string().min(1).max(255),
  frequency: z.enum(["HOURLY", "DAILY", "WEEKLY"]),
  timezone: z.string().max(100).default("UTC"),
  preferred_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  preferred_day_of_week: z.number().int().min(0).max(6).optional(),
  channels: z.array(z.enum(SUPPORTED_DIGEST_CHANNELS)).min(1).default(["IN_APP"])
});

const updateSchema = createSchema.partial().extend({
  active: z.boolean().optional()
});

function requireUser(req, res) {
  if (!req.context.userId) {
    fail(res, 400, "X-User-Id is required for digest subscription operations");
    return false;
  }
  return true;
}

// Software-scoped as of migration 023 - a real cross-product leak this closes: a digest
// execution (digests.service.js's executeDigest) sweeps events matching the subscription's
// software_id, so a subscription with none would (deliberately, rarely) span every product -
// required on write so that's never an accident. See collectDigestEvents' own doc comment.
function requireSoftware(req, res) {
  if (!req.context.softwareId) {
    fail(res, 400, "X-Software-Id is required for digest subscription operations");
    return false;
  }
  return true;
}

digestSubscriptionsRouter.get("/", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    if (!requireSoftware(req, res)) return;
    const items = await listSubscriptions({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

digestSubscriptionsRouter.post("/", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    if (!requireSoftware(req, res)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid digest subscription payload", { errors: parsed.error.flatten() });
    }
    const body = parsed.data;
    if (!isValidTimezone(body.timezone)) {
      return fail(res, 422, `Invalid IANA timezone: ${body.timezone}`, { code: "INVALID_TIMEZONE" });
    }
    if (body.frequency === "WEEKLY" && body.preferred_day_of_week === undefined) {
      return fail(res, 422, "preferred_day_of_week is required for WEEKLY frequency", { code: "MISSING_PREFERRED_DAY" });
    }

    const saved = await createSubscription({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      digestCode: body.digest_code,
      frequency: body.frequency,
      timezone: body.timezone,
      preferredTime: body.preferred_time,
      preferredDayOfWeek: body.preferred_day_of_week,
      enabledChannels: body.channels
    });
    return ok(res, saved, "Digest subscription created", 201);
  } catch (error) {
    next(error);
  }
});

digestSubscriptionsRouter.patch("/:id", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    if (!requireSoftware(req, res)) return;
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid digest subscription payload", { errors: parsed.error.flatten() });
    }
    const body = parsed.data;
    if (body.timezone && !isValidTimezone(body.timezone)) {
      return fail(res, 422, `Invalid IANA timezone: ${body.timezone}`, { code: "INVALID_TIMEZONE" });
    }

    const existing = await getSubscriptionById({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      id: req.params.id
    });
    if (!existing) return fail(res, 404, "Digest subscription not found");

    const updated = await updateSubscription({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      id: req.params.id,
      fields: {
        frequency: body.frequency,
        timezone: body.timezone,
        preferredTime: body.preferred_time,
        preferredDayOfWeek: body.preferred_day_of_week,
        enabledChannels: body.channels,
        active: body.active
      }
    });
    return ok(res, updated, "Digest subscription updated");
  } catch (error) {
    next(error);
  }
});

digestSubscriptionsRouter.delete("/:id", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    if (!requireSoftware(req, res)) return;
    const deactivated = await deactivateSubscription({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      id: req.params.id
    });
    if (!deactivated) return fail(res, 404, "Digest subscription not found");
    return ok(res, deactivated, "Digest subscription deactivated");
  } catch (error) {
    next(error);
  }
});
