import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { listDeliveries, getDeliveryTrace } from "./deliveries.repository.js";

export const deliveriesRouter = Router();

// Deliberately NOT requireTenantScope, same reasoning as analytics/templates/policies/dlq: a
// Super Admin Delivery Audit / Trace Explorer needs a genuine platform-wide tier.
deliveriesRouter.use(authenticateStaticToken, trustedScope);

const MAX_DATE_RANGE_DAYS = 400;

function scope(req) {
  return {
    tenantId: req.context.tenantId || undefined,
    organizationId: req.context.organizationId || undefined,
    softwareId: req.context.softwareId || undefined
  };
}

/**
 * A direct-id search (deliveryId/requestId/eventId) is a cheap indexed lookup and doesn't need
 * a bounded date range - only a plain browse (no id filter at all) does, same protection as
 * analytics.routes.js's requireDateRange, applied conditionally here instead of always.
 */
function validateDateRangeIfBrowsing(req, res, hasIdFilter) {
  const { dateFrom, dateTo } = req.query;
  if (hasIdFilter && !dateFrom && !dateTo) return {};
  if (!dateFrom || !dateTo) {
    fail(res, 422, "dateFrom and dateTo query params are required when searching without a delivery/request/event id", { code: "MISSING_DATE_RANGE" });
    return null;
  }
  const from = new Date(dateFrom);
  const to = new Date(dateTo);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    fail(res, 422, "dateFrom/dateTo must be valid ISO 8601 dates with dateFrom before dateTo", { code: "INVALID_DATE_RANGE" });
    return null;
  }
  const spanDays = (to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000);
  if (spanDays > MAX_DATE_RANGE_DAYS) {
    fail(res, 422, `Date range cannot exceed ${MAX_DATE_RANGE_DAYS} days`, { code: "DATE_RANGE_TOO_WIDE" });
    return null;
  }
  return { dateFrom: from.toISOString(), dateTo: to.toISOString() };
}

deliveriesRouter.get("/", async (req, res, next) => {
  try {
    const hasIdFilter = Boolean(req.query.deliveryId || req.query.requestId || req.query.eventId);
    const dateRange = validateDateRangeIfBrowsing(req, res, hasIdFilter);
    if (dateRange === null) return;

    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const items = await listDeliveries({
      ...scope(req),
      ...dateRange,
      channel: req.query.channel || undefined,
      status: req.query.status || undefined,
      deliveryId: req.query.deliveryId || undefined,
      requestId: req.query.requestId || undefined,
      eventId: req.query.eventId || undefined,
      limit
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

/**
 * The generic "what happened to notification X" trace - works for any outcome (succeeded,
 * suppressed, aggregated, retrying, or DLQ'd), not just failures. Same redaction/scoping
 * rules as dlq.routes.js's own trace endpoint (they now share one implementation - see
 * deliveries.repository.js's getDeliveryTrace).
 */
deliveriesRouter.get("/:id/trace", async (req, res, next) => {
  try {
    const trace = await getDeliveryTrace(req.params.id, scope(req));
    if (!trace) return fail(res, 404, "Delivery not found");

    const reveal = req.query.reveal === "true";
    const { rendered_snapshot, ...deliveryRest } = trace.delivery;
    const delivery = reveal
      ? trace.delivery
      : { ...deliveryRest, rendered_snapshot: rendered_snapshot ? "[redacted - pass ?reveal=true to view]" : null };

    return ok(res, { ...trace, delivery });
  } catch (error) {
    next(error);
  }
});
