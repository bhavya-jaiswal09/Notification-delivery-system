import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { listEventsForAdmin, getEventDetailForAdmin } from "./eventsAdmin.repository.js";
import { findEventById } from "./events.repository.js";
import { resolveRecipients } from "../../orchestration/recipientResolver.js";
import { planAndPersistForRecipient } from "../../orchestration/notificationPlanner.js";
import { logger } from "../../config/logger.js";

/**
 * Admin-only event inspection + replay - a separate router from events.routes.js (the
 * producer-facing POST-only ingestion endpoint), same "never touch the real contract" split as
 * digestsAdmin.routes.js/webhookEndpoints.routes.js. Deliberately NOT requireTenantScope on the
 * whole router (a Super Admin platform-wide browse needs GET / to work with no tenant/org at
 * all) - see listEventsForAdmin's own comment.
 */
export const eventsAdminRouter = Router();

eventsAdminRouter.use(authenticateStaticToken, trustedScope);

function scope(req) {
  return {
    tenantId: req.context.tenantId || undefined,
    organizationId: req.context.organizationId || undefined,
    softwareId: req.context.softwareId || undefined
  };
}

const MAX_DATE_RANGE_DAYS = 400;

eventsAdminRouter.get("/", async (req, res, next) => {
  try {
    const hasFilter = Boolean(req.query.eventCode || req.query.sourceService);
    if (!hasFilter && !req.query.dateFrom) {
      // Same bounded-browse protection as deliveries.routes.js/analytics.routes.js - a plain
      // browse with no narrowing filter at all could otherwise scan the entire events table.
      return fail(res, 422, "dateFrom is required for a plain browse (or filter by eventCode/sourceService)", { code: "MISSING_DATE_RANGE" });
    }
    if (req.query.dateFrom && req.query.dateTo) {
      const spanDays = (new Date(req.query.dateTo) - new Date(req.query.dateFrom)) / (24 * 60 * 60 * 1000);
      if (spanDays > MAX_DATE_RANGE_DAYS) {
        return fail(res, 422, `Date range cannot exceed ${MAX_DATE_RANGE_DAYS} days`, { code: "DATE_RANGE_TOO_WIDE" });
      }
    }

    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const items = await listEventsForAdmin({
      ...scope(req),
      eventCode: req.query.eventCode || undefined,
      sourceService: req.query.sourceService || undefined,
      status: req.query.status || undefined,
      dateFrom: req.query.dateFrom || undefined,
      dateTo: req.query.dateTo || undefined,
      cursor: req.query.cursor ? Number(req.query.cursor) : undefined,
      limit
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

eventsAdminRouter.get("/:id/detail", async (req, res, next) => {
  try {
    const detail = await getEventDetailForAdmin(req.params.id, scope(req));
    if (!detail) return fail(res, 404, "Event not found");

    // Planned-recipients view: cross-reference the event's own DECLARED recipients
    // (payload.recipients, the same source resolveRecipients() reads at real dispatch time)
    // against which of them actually got a notification_requests row. A recipient present here
    // but missing from `requests` never got planned at all - exactly the case "replay" exists
    // to fix.
    const declaredRecipients = resolveRecipients(detail.event.payload);
    const plannedRecipientIds = new Set(detail.requests.map((r) => r.recipient_user_id));
    const recipients = declaredRecipients.map((userId) => ({
      user_id: userId,
      planned: plannedRecipientIds.has(userId)
    }));

    return ok(res, { ...detail, recipients });
  } catch (error) {
    next(error);
  }
});

/**
 * Safe replay: re-runs the EXACT SAME planAndPersistForRecipient() path the real dispatch
 * worker uses for every recipient the event originally declared - never a separate/parallel
 * replay implementation. Safety comes entirely from the replay-safety guarantees already
 * proven in tests/integration/replaySafety.test.js (migration 018's unique constraints on
 * (event_id, recipient_user_id) and (request_id, channel)): a recipient who already has a
 * request/deliveries is untouched (ON CONFLICT DO NOTHING), a recipient who never got one
 * (e.g. the dispatch worker crashed before reaching them, or a since-fixed bug skipped them)
 * gets filled in properly. Never creates a duplicate under any circumstance this service's own
 * replay-safety tests already cover.
 */
eventsAdminRouter.post("/:id/replay", async (req, res, next) => {
  try {
    const detail = await getEventDetailForAdmin(req.params.id, scope(req));
    if (!detail) return fail(res, 404, "Event not found");

    const event = await findEventById(req.params.id);
    const recipients = resolveRecipients(event.payload);
    if (recipients.length === 0) {
      return fail(res, 422, "This event declares no valid recipients to replay");
    }

    const results = [];
    for (const recipientUserId of recipients) {
      const isPrimaryRecipient = recipientUserId === recipients[0];
      try {
        const outcome = await planAndPersistForRecipient({ event, recipientUserId, isPrimaryRecipient });
        results.push({ recipient_user_id: recipientUserId, outcome: outcome ? "processed" : "suppressed_or_deferred" });
      } catch (error) {
        logger.error({ err: error, eventId: event.id, recipientUserId }, "Admin replay: failed for one recipient - continuing to the next");
        results.push({ recipient_user_id: recipientUserId, outcome: "error", error: error.message });
      }
    }

    logger.info({ eventId: event.id, recipientCount: recipients.length }, "Admin replay executed");
    return ok(res, { event_id: event.id, recipient_count: recipients.length, results }, "Replay complete - existing requests/deliveries were left untouched, missing ones were filled in");
  } catch (error) {
    next(error);
  }
});
