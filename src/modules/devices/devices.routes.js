import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope, requireTenantScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { upsertDevice, deactivateDevice } from "./devices.repository.js";
import { createRateLimiter, scopeByTenantUser } from "../../middleware/rateLimit.js";
import { env } from "../../config/env.js";

const deviceRegistrationRateLimit = createRateLimiter({
  keyPrefix: "devices",
  limitPerMinute: env.rateLimitGeneralPerMinute,
  keyFn: scopeByTenantUser
});

export const devicesRouter = Router();

const deviceUpsertSchema = z.object({
  device_id: z.string().min(1).max(255),
  platform: z.enum(["ANDROID", "IOS", "WEB"]),
  push_token: z.string().min(1).max(500),
  app_code: z.string().max(100).optional()
});

devicesRouter.post("/", authenticateStaticToken, trustedScope, requireTenantScope, deviceRegistrationRateLimit, async (req, res, next) => {
  try {
    if (!req.context.userId) {
      return fail(res, 400, "X-User-Id is required to register a device");
    }
    const parsed = deviceUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid device payload", { errors: parsed.error.flatten() });
    }

    const device = await upsertDevice({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      userId: req.context.userId,
      deviceId: parsed.data.device_id,
      platform: parsed.data.platform,
      pushToken: parsed.data.push_token,
      appCode: parsed.data.app_code
    });

    return ok(res, device, "Device registered", 201);
  } catch (error) {
    next(error);
  }
});

devicesRouter.delete("/:deviceId", authenticateStaticToken, trustedScope, requireTenantScope, async (req, res, next) => {
  try {
    if (!req.context.userId) {
      return fail(res, 400, "X-User-Id is required to remove a device");
    }
    const device = await deactivateDevice({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      userId: req.context.userId,
      deviceId: req.params.deviceId
    });
    if (!device) {
      return fail(res, 404, "Device not found");
    }
    return ok(res, device, "Device deactivated");
  } catch (error) {
    next(error);
  }
});
