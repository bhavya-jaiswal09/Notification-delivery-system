import { Router } from "express";
import { Queue } from "bullmq";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { getRedisConnection } from "../../config/redis.js";
import { QUEUE_NAMES } from "../../config/queues.js";
import {
  getOverview,
  getChannelBreakdown,
  getPriorityBreakdown,
  getEventBreakdown,
  getEventCodeDeliveryBreakdown,
  getTemplateUsage,
  getAggregationStats,
  getAggregatedDeliveredCount,
  getDigestStats,
  getDigestDeliveredCount,
  getRetryStats,
  getDlqStats,
  getOutboxBacklog,
  getOpenDlqCount,
  getStuckOutboxCount,
  getStuckScheduleCount,
  getSchedulerHealth
} from "./analytics.repository.js";

export const analyticsRouter = Router();

// Deliberately NOT requireTenantScope: a Super Admin analytics view needs a genuine
// platform-wide tier (no X-Tenant-Id/X-Organization-Id at all), same reasoning as
// templates.routes.js/policies.routes.js's own optional-scope design (see those files'
// comments). Every route below still requires a bounded date range regardless of scope tier -
// see requireDateRange() - so a platform-wide query can never turn into an unbounded
// full-table scan just because tenant/org scope was omitted.
analyticsRouter.use(authenticateStaticToken, trustedScope);

const MAX_DATE_RANGE_DAYS = 400;

/**
 * Requires dateFrom/dateTo query params (ISO 8601), bounded to MAX_DATE_RANGE_DAYS apart -
 * the one caution the whole analytics surface is built around: never let a caller (Super
 * Admin platform-wide or otherwise) trigger an unbounded scan of every row ever inserted.
 */
function requireDateRange(req, res) {
  const { dateFrom, dateTo } = req.query;
  if (!dateFrom || !dateTo) {
    fail(res, 422, "dateFrom and dateTo query params are required (ISO 8601)", { code: "MISSING_DATE_RANGE" });
    return null;
  }
  const from = new Date(dateFrom);
  const to = new Date(dateTo);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    fail(res, 422, "dateFrom/dateTo must be valid ISO 8601 dates", { code: "INVALID_DATE_RANGE" });
    return null;
  }
  if (from > to) {
    fail(res, 422, "dateFrom must be before dateTo", { code: "INVALID_DATE_RANGE" });
    return null;
  }
  const spanDays = (to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000);
  if (spanDays > MAX_DATE_RANGE_DAYS) {
    fail(res, 422, `Date range cannot exceed ${MAX_DATE_RANGE_DAYS} days`, { code: "DATE_RANGE_TOO_WIDE" });
    return null;
  }
  return { dateFrom: from.toISOString(), dateTo: to.toISOString() };
}

/** "PLATFORM"/"TENANT"/"ORGANIZATION" is always echoed back in every response (see the
 * `scope` wrapper each route below returns) so cross-scope results are never ambiguous - an
 * admin looking at a platform-wide chart can never mistake it for one tenant's data. */
function scopeTier({ tenantId, organizationId }) {
  if (tenantId && organizationId) return "ORGANIZATION";
  if (tenantId) return "TENANT";
  return "PLATFORM";
}

function buildScope(req, dateRange) {
  const tenantId = req.context.tenantId || undefined;
  const organizationId = req.context.organizationId || undefined;
  const softwareId = req.context.softwareId || undefined;
  return { tenantId, organizationId, softwareId, ...dateRange };
}

function respondWithScope(res, req, dateRange, data) {
  const { tenantId, organizationId, softwareId } = req.context;
  return ok(res, {
    scope: { tier: scopeTier(req.context), tenant_id: tenantId || null, organization_id: organizationId || null, software_id: softwareId || null },
    date_range: dateRange,
    data
  });
}

const route = (handler) => async (req, res, next) => {
  try {
    const dateRange = requireDateRange(req, res);
    if (!dateRange) return;
    const scope = buildScope(req, dateRange);
    const data = await handler(scope, req);
    return respondWithScope(res, req, dateRange, data);
  } catch (error) {
    next(error);
  }
};

analyticsRouter.get("/overview", route((scope) => getOverview(scope)));
analyticsRouter.get("/channels", route((scope) => getChannelBreakdown(scope)));
analyticsRouter.get("/priority", route((scope) => getPriorityBreakdown(scope)));
analyticsRouter.get("/events", route((scope) => getEventBreakdown(scope)));

/** Per-event-code DELIVERY outcome (see getEventCodeDeliveryBreakdown's own doc comment for
 * how this differs from /events above). `?failingOnly=true&limit=N` is "top failing event
 * codes" - same endpoint, just sorted by failure count already and capped. */
analyticsRouter.get(
  "/event-codes",
  route((scope, req) => {
    const limit = req.query.limit ? Math.min(Number(req.query.limit) || 20, 100) : undefined;
    return getEventCodeDeliveryBreakdown(scope, { limit });
  })
);

analyticsRouter.get("/templates", route((scope) => getTemplateUsage(scope)));

analyticsRouter.get(
  "/aggregation",
  route(async (scope) => ({ ...(await getAggregationStats(scope)), delivered_count: await getAggregatedDeliveredCount(scope) }))
);

analyticsRouter.get(
  "/digests",
  route(async (scope) => ({ subscriptions: await getDigestStats(scope), delivered_count: await getDigestDeliveredCount(scope) }))
);

analyticsRouter.get("/retries", route((scope) => getRetryStats(scope)));
analyticsRouter.get("/dlq", route((scope) => getDlqStats(scope)));

const queueCache = new Map();
function getQueue(name) {
  if (!queueCache.has(name)) {
    queueCache.set(name, new Queue(name, { connection: getRedisConnection() }));
  }
  return queueCache.get(name);
}

/**
 * Cheap by design (H13): getJobCounts is O(1) in Redis, and only the single oldest waiting
 * job is fetched per queue (not the whole waiting list) - safe to call on a dashboard/alerting
 * cadence, never turns into an expensive analytics scan the way a full queue walk would.
 */
export const queueHealthRouter = Router();
queueHealthRouter.get(
  "/internal/queue-health",
  authenticateStaticToken,
  async (req, res, next) => {
    try {
      const counts = {};
      for (const name of Object.values(QUEUE_NAMES)) {
        const queue = getQueue(name);
        const jobCounts = await queue.getJobCounts("waiting", "active", "delayed", "failed", "completed");
        const [oldestWaiting] = await queue.getJobs(["waiting"], 0, 0);
        counts[name] = {
          ...jobCounts,
          oldest_waiting_job_age_ms: oldestWaiting ? Date.now() - oldestWaiting.timestamp : null
        };
      }
      const [outboxBacklog, dlqOpenCount, stuckOutboxCount, stuckScheduleCount, schedulerHealth] = await Promise.all([
        getOutboxBacklog(),
        getOpenDlqCount(),
        getStuckOutboxCount(),
        getStuckScheduleCount(),
        getSchedulerHealth()
      ]);
      return ok(res, {
        queues: counts,
        outbox_backlog: outboxBacklog,
        dlq_open_count: dlqOpenCount,
        stuck_jobs: { outbox_claimed_count: stuckOutboxCount, schedules_claimed_count: stuckScheduleCount },
        scheduler: schedulerHealth
      });
    } catch (error) {
      next(error);
    }
  }
);
