import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { listDlqRecords, getDlqRecordById, getDeliveryLifecycleTrace, markRedriven, markResolved } from "./dlq.repository.js";
import { getDeliveryById, updateDeliveryStatus } from "../notifications/notifications.repository.js";
import { getChannelAdapter } from "../../channels/channel.registry.js";
import { Queue } from "bullmq";
import { getRedisConnection } from "../../config/redis.js";
import { QUEUE_NAMES, deliveryJobId } from "../../config/queues.js";
import { createRateLimiter, scopeByTenantOrPlatform } from "../../middleware/rateLimit.js";
import { env } from "../../config/env.js";

export const dlqRouter = Router();

// Deliberately NOT requireTenantScope, same reasoning as analytics/templates/policies: a
// Super Admin console needs a genuine platform-wide tier. What changed here (closing a real
// gap the pre-existing code had) is that every repository call below now ACTUALLY filters by
// req.context's tenantId/organizationId/softwareId when present - previously this route
// accepted the scope headers but never passed them to the repository at all, so a valid
// static-token caller could list/view/redrive/resolve ANY tenant's DLQ records regardless of
// its own X-Tenant-Id. Scope here is always the caller's own real, verified req.context -
// never a query param or body field (see BFF's notificationDlqAdmin.controller.js, which
// resolves scope from the admin's explicit tenantId/organizationId query params into these
// same trusted headers - it never lets the browser dictate scope directly either).
dlqRouter.use(authenticateStaticToken, trustedScope);

const CHANNEL_QUEUE = Object.freeze({
  IN_APP: QUEUE_NAMES.IN_APP,
  PUSH: QUEUE_NAMES.PUSH,
  EMAIL: QUEUE_NAMES.EMAIL
});

const MAX_BULK_REDRIVE = 25;

function scope(req) {
  return {
    tenantId: req.context.tenantId || undefined,
    organizationId: req.context.organizationId || undefined,
    softwareId: req.context.softwareId || undefined
  };
}

/**
 * rendered_snapshot carries the actual rendered notification content (title/body, possibly
 * PII - a lead's name, a recipient's real activity) - never included by default in a list/get
 * response. `?reveal=true` is an explicit, deliberate per-request opt-in (never the default),
 * matching the audit's recommendation to redact-by-default rather than expose raw content in
 * an operator console meant for triaging failures, not reading message bodies.
 */
function redactDelivery(delivery, reveal) {
  if (!delivery) return delivery;
  if (reveal) return delivery;
  const { rendered_snapshot, ...rest } = delivery;
  return { ...rest, rendered_snapshot: rendered_snapshot ? "[redacted - pass ?reveal=true to view]" : null };
}

dlqRouter.get("/", async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const cursor = req.query.cursor ? Number(req.query.cursor) : null;
    const records = await listDlqRecords({ status: req.query.status, limit, cursor, ...scope(req) });
    return ok(res, records);
  } catch (error) {
    next(error);
  }
});

dlqRouter.get("/:id", async (req, res, next) => {
  try {
    const record = await getDlqRecordById(req.params.id, scope(req));
    if (!record) return fail(res, 404, "DLQ record not found");
    return ok(res, record);
  } catch (error) {
    next(error);
  }
});

/**
 * Full lifecycle for the delivery behind a DLQ record - Created -> policy/template resolved
 * (event_code/priority carried on the request row) -> aggregation/digest decision
 * (aggregation_group_id/digest_subscription_id) -> channel dispatch -> attempts[] (each with
 * its own retry/terminal classification) -> dlq_records[] (this DLQ record and any prior ones
 * for the same delivery). rendered_snapshot is redacted by default, same as the list/get
 * routes above.
 */
dlqRouter.get("/:id/trace", async (req, res, next) => {
  try {
    const record = await getDlqRecordById(req.params.id, scope(req));
    if (!record) return fail(res, 404, "DLQ record not found");
    const trace = await getDeliveryLifecycleTrace(record.delivery_id, scope(req));
    if (!trace) return fail(res, 404, "Underlying delivery not found");
    const reveal = req.query.reveal === "true";
    return ok(res, { ...trace, delivery: redactDelivery(trace.delivery, reveal) });
  } catch (error) {
    next(error);
  }
});

const dlqRedriveRateLimit = createRateLimiter({
  keyPrefix: "dlq-redrive",
  limitPerMinute: env.rateLimitGeneralPerMinute,
  keyFn: scopeByTenantOrPlatform
});

/**
 * The one real redrive implementation - both the single-record route and the bounded bulk
 * route below call this, so there is exactly one send path (never a parallel one). Returns a
 * structured outcome rather than throwing for every "can't redrive this one" case, since the
 * bulk caller needs to keep going and report per-record results rather than abort on the
 * first refusal.
 *
 * `skipTerminal`: bulk redrive NEVER attempts a record already categorized TERMINAL (a
 * permanently invalid failure, e.g. a dead push token) - retrying it wastes a worker cycle and
 * will just fail again, and an unattended bulk action must not silently keep re-trying
 * something that can never succeed. Single-record redrive leaves this false: an operator
 * looking at ONE record has already seen its failure_category in the UI and can make an
 * informed, explicit choice to retry it anyway (e.g. the underlying cause was fixed since).
 */
async function attemptRedrive(record, { userId, skipTerminal }) {
  if (record.status !== "OPEN") {
    return { id: record.id, outcome: "SKIPPED_NOT_OPEN", reason: "Only OPEN DLQ records can be redriven" };
  }
  if (skipTerminal && record.failure_category === "TERMINAL") {
    return { id: record.id, outcome: "SKIPPED_TERMINAL", reason: "Failure was categorized TERMINAL - bulk redrive never retries these automatically" };
  }

  const delivery = await getDeliveryById(record.delivery_id);
  if (!delivery) {
    return { id: record.id, outcome: "ERROR", reason: "Underlying delivery not found" };
  }
  if (delivery.status === "SUCCEEDED") {
    return { id: record.id, outcome: "SKIPPED_ALREADY_SUCCEEDED", reason: "Delivery already succeeded - refusing to redrive to avoid duplicate send" };
  }

  const adapter = getChannelAdapter(delivery.channel);
  if (!adapter.getCapabilities().configured) {
    return { id: record.id, outcome: "ERROR", reason: `Channel ${delivery.channel} is not currently configured - cannot redrive` };
  }

  const queueName = CHANNEL_QUEUE[delivery.channel];
  if (!queueName) {
    return { id: record.id, outcome: "ERROR", reason: `Channel ${delivery.channel} has no active worker queue` };
  }

  await updateDeliveryStatus(delivery.id, "QUEUED");
  const queue = new Queue(queueName, { connection: getRedisConnection() });
  await queue.add(
    "redrive",
    { deliveryId: delivery.id, rendered: delivery.rendered_snapshot || {} },
    { jobId: `${deliveryJobId(delivery.id)}-redrive-${record.redrive_count + 1}` }
  );

  const updated = await markRedriven(record.id, userId);
  return { id: record.id, outcome: "REDRIVEN", record: updated };
}

dlqRouter.post("/:id/redrive", dlqRedriveRateLimit, async (req, res, next) => {
  try {
    const record = await getDlqRecordById(req.params.id, scope(req));
    if (!record) return fail(res, 404, "DLQ record not found");

    const result = await attemptRedrive(record, { userId: req.context.userId, skipTerminal: false });
    if (result.outcome !== "REDRIVEN") {
      const status = result.outcome === "ERROR" ? 409 : 409;
      return fail(res, status, result.reason, { code: result.outcome });
    }
    return ok(res, result.record, "Redrive queued");
  } catch (error) {
    next(error);
  }
});

/**
 * Bounded (MAX_BULK_REDRIVE) so a single request can never fan out into an unbounded burst of
 * re-sends. Every id is scoped exactly like the single-record route - an id outside the
 * caller's tenant/org/software is reported as NOT_FOUND, never silently skipped in a way that
 * could be mistaken for "already handled."
 */
dlqRouter.post("/bulk-redrive", dlqRedriveRateLimit, async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids)] : [];
    if (ids.length === 0) {
      return fail(res, 422, "ids must be a non-empty array", { code: "MISSING_IDS" });
    }
    if (ids.length > MAX_BULK_REDRIVE) {
      return fail(res, 422, `Cannot redrive more than ${MAX_BULK_REDRIVE} records in one request`, { code: "TOO_MANY_IDS" });
    }

    const results = [];
    for (const id of ids) {
      const record = await getDlqRecordById(id, scope(req));
      if (!record) {
        results.push({ id, outcome: "NOT_FOUND" });
        continue;
      }
      results.push(await attemptRedrive(record, { userId: req.context.userId, skipTerminal: true }));
    }

    return ok(res, {
      requested: ids.length,
      redriven: results.filter((r) => r.outcome === "REDRIVEN").length,
      skipped: results.filter((r) => r.outcome.startsWith("SKIPPED")).length,
      not_found: results.filter((r) => r.outcome === "NOT_FOUND").length,
      errors: results.filter((r) => r.outcome === "ERROR").length,
      results
    });
  } catch (error) {
    next(error);
  }
});

dlqRouter.post("/:id/resolve", async (req, res, next) => {
  try {
    const existing = await getDlqRecordById(req.params.id, scope(req));
    if (!existing) return fail(res, 404, "DLQ record not found");
    const record = await markResolved(req.params.id, req.body.resolution_note);
    return ok(res, record, "Resolved");
  } catch (error) {
    next(error);
  }
});
