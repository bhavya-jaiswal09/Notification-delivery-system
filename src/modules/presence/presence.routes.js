import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope, requireTenantScope } from "../../middleware/trustedScope.js";
import { createRateLimiter, scopeByTenantUser } from "../../middleware/rateLimit.js";
import { env } from "../../config/env.js";
import { ok, fail } from "../../utils/respond.js";
import { recordHeartbeat } from "./presence.service.js";

export const presenceRouter = Router();

const presenceSchema = z.object({
  device_id: z.string().min(1).max(255),
  state: z.enum(["FOREGROUND", "BACKGROUND"]),
  app_code: z.string().max(100).optional()
});

// Presence legitimately heartbeats every 30-60s per device - a separate, far more generous
// policy than event ingestion (see PRESENCE_HEARTBEAT_EXPECTED_SECONDS).
const presenceRateLimit = createRateLimiter({
  keyPrefix: "presence",
  limitPerMinute: env.rateLimitPresencePerMinute,
  keyFn: scopeByTenantUser
});

presenceRouter.post("/", authenticateStaticToken, trustedScope, requireTenantScope, presenceRateLimit, async (req, res, next) => {
  try {
    const parsed = presenceSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid presence payload", { errors: parsed.error.flatten() });
    }
    if (!req.context.userId) {
      return fail(res, 400, "X-User-Id is required for presence heartbeats");
    }
    // Presence must be scoped per-software same as the notification feed itself
    // (see notifications.repository.js / migration 021) - a CRM-foreground heartbeat
    // must never be able to suppress an HRMS push for the same user, and collapsing
    // this to a tenant/org/user-only key would make that impossible to prevent.
    if (!req.context.softwareId) {
      return fail(res, 400, "X-Software-Id is required for presence heartbeats");
    }

    await recordHeartbeat({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      userId: req.context.userId,
      softwareId: req.context.softwareId,
      deviceId: parsed.data.device_id,
      state: parsed.data.state,
      appCode: parsed.data.app_code
    });

    return ok(res, { acknowledged: true });
  } catch (error) {
    next(error);
  }
});
