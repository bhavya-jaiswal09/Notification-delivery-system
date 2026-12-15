import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope, requireTenantScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { listPreferences, upsertPreferences } from "./preferences.repository.js";
import { isValidTimezone } from "../../orchestration/preferenceResolver.js";

export const preferencesRouter = Router();

preferencesRouter.use(authenticateStaticToken, trustedScope, requireTenantScope);

const putSchema = z.object({
  event_code: z.string().max(255).optional(),
  category: z.string().max(100).optional(),
  email_enabled: z.boolean().default(true),
  push_enabled: z.boolean().default(true),
  in_app_enabled: z.boolean().default(true),
  sms_enabled: z.boolean().default(false),
  whatsapp_enabled: z.boolean().default(false),
  quiet_hours_enabled: z.boolean().default(false),
  quiet_hours_start: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  quiet_hours_end: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  timezone: z.string().max(100).default("UTC"),
  digest_mode: z.enum(["NONE", "HOURLY", "DAILY", "WEEKLY"]).default("NONE")
});

// Preferences are software-scoped, same reasoning as presence (see migration 022): a user
// turning PUSH off inside CRM must never also turn it off inside HRMS. Required rather than
// optional so a caller can never accidentally write/read the platform-wide NULL-software row
// by omission - an explicit cross-software default (if ever needed) should be a deliberate,
// documented choice, not the accidental behavior of a forgotten header.
function requireSoftware(req, res) {
  if (!req.context.softwareId) {
    fail(res, 400, "X-Software-Id is required for preference operations");
    return false;
  }
  return true;
}

preferencesRouter.get("/", async (req, res, next) => {
  try {
    if (!req.context.userId) return fail(res, 400, "X-User-Id is required");
    if (!requireSoftware(req, res)) return;
    const items = await listPreferences({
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

preferencesRouter.put("/", async (req, res, next) => {
  try {
    if (!req.context.userId) return fail(res, 400, "X-User-Id is required");
    if (!requireSoftware(req, res)) return;
    const parsed = putSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 422, "Invalid preferences payload", { errors: parsed.error.flatten() });
    }
    const body = parsed.data;
    if (!isValidTimezone(body.timezone)) {
      return fail(res, 422, `Invalid IANA timezone: ${body.timezone}`, { code: "INVALID_TIMEZONE" });
    }
    const saved = await upsertPreferences({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      eventCode: body.event_code,
      category: body.category,
      emailEnabled: body.email_enabled,
      pushEnabled: body.push_enabled,
      inAppEnabled: body.in_app_enabled,
      smsEnabled: body.sms_enabled,
      whatsappEnabled: body.whatsapp_enabled,
      quietHoursEnabled: body.quiet_hours_enabled,
      quietHoursStart: body.quiet_hours_start,
      quietHoursEnd: body.quiet_hours_end,
      timezone: body.timezone,
      digestMode: body.digest_mode
    });
    return ok(res, saved, "Preferences updated");
  } catch (error) {
    next(error);
  }
});
