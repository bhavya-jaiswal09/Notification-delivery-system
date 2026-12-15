import db from "../../config/database.js";

/**
 * Builds an optional, composable WHERE clause for tenant/organization/software scope plus a
 * bounded date range. Every filter is OPTIONAL (unlike the pre-existing `scopeClause`, which
 * required tenant+org) - a Super Admin analytics view needs three real tiers: platform-wide
 * (nothing set), tenant-wide (tenantId only), and organization-scoped (both) - see
 * notificationAnalyticsAdmin.controller.js for how the BFF resolves which tier a request means.
 * `dateFrom`/`dateTo` are REQUIRED by the route layer (never optional there) specifically so a
 * platform-wide query can never accidentally scan every row ever inserted - see
 * analytics.routes.js's own validation.
 *
 * @param {{tenantId?, organizationId?, softwareId?, dateFrom?, dateTo?}} scope
 * @param {{alias?: string, dateColumn?: string, startIdx?: number}} [options]
 */
function buildScopeFilter(scope, { alias = "", dateColumn = "created_at", startIdx = 1 } = {}) {
  const { tenantId, organizationId, softwareId, dateFrom, dateTo } = scope;
  const col = (name) => (alias ? `${alias}.${name}` : name);
  const clauses = [];
  const values = [];
  let idx = startIdx;

  if (tenantId) {
    clauses.push(`${col("tenant_id")} = $${idx}`);
    values.push(tenantId);
    idx += 1;
  }
  if (organizationId) {
    clauses.push(`${col("organization_id")} = $${idx}`);
    values.push(organizationId);
    idx += 1;
  }
  if (softwareId) {
    clauses.push(`${col("software_id")} = $${idx}`);
    values.push(softwareId);
    idx += 1;
  }
  if (dateFrom) {
    clauses.push(`${col(dateColumn)} >= $${idx}`);
    values.push(dateFrom);
    idx += 1;
  }
  if (dateTo) {
    clauses.push(`${col(dateColumn)} <= $${idx}`);
    values.push(dateTo);
    idx += 1;
  }

  return { clause: clauses.length > 0 ? clauses.join(" AND ") : "TRUE", values, nextIdx: idx };
}

export async function getOverview(scope) {
  const events = buildScopeFilter(scope);
  const deliveries = buildScopeFilter(scope);
  const dlq = buildScopeFilter(scope, { alias: "del" });

  const [eventsRes, deliveriesRes, dlqRes] = await Promise.all([
    db.query(
      `SELECT
         COUNT(*)::int AS ingested,
         COUNT(*) FILTER (WHERE status = 'IGNORED')::int AS ignored
       FROM notification_events WHERE ${events.clause}`,
      events.values
    ),
    db.query(
      `SELECT
         COUNT(*)::int AS created,
         COUNT(*) FILTER (WHERE status = 'SUCCEEDED')::int AS succeeded,
         COUNT(*) FILTER (WHERE status IN ('FAILED_TERMINAL', 'DLQ'))::int AS failed,
         COUNT(*) FILTER (WHERE status = 'SUPPRESSED')::int AS suppressed,
         COUNT(*) FILTER (WHERE status = 'RETRY_WAIT')::int AS retrying,
         AVG(EXTRACT(EPOCH FROM (completed_at - created_at)) * 1000) FILTER (WHERE completed_at IS NOT NULL) AS avg_latency_ms
       FROM notification_deliveries WHERE ${deliveries.clause}`,
      deliveries.values
    ),
    db.query(
      `SELECT COUNT(*)::int AS open_count FROM notification_dlq_records d
       JOIN notification_deliveries del ON del.id = d.delivery_id
       WHERE d.status = 'OPEN' AND ${dlq.clause}`,
      dlq.values
    )
  ]);

  const d = deliveriesRes.rows[0];
  const retryRate = d.created > 0 ? Number(((d.retrying / d.created) * 100).toFixed(2)) : 0;

  return {
    events_ingested: eventsRes.rows[0].ingested,
    events_ignored: eventsRes.rows[0].ignored,
    deliveries_created: d.created,
    deliveries_succeeded: d.succeeded,
    deliveries_failed: d.failed,
    deliveries_suppressed: d.suppressed,
    retry_rate_percent: retryRate,
    dlq_open_count: dlqRes.rows[0].open_count,
    avg_processing_latency_ms: d.avg_latency_ms ? Math.round(d.avg_latency_ms) : null
  };
}

export async function getEventBreakdown(scope) {
  const { clause, values } = buildScopeFilter(scope);
  const { rows } = await db.query(
    `SELECT event_code, status, COUNT(*)::int AS count
     FROM notification_events WHERE ${clause}
     GROUP BY event_code, status
     ORDER BY event_code`,
    values
  );
  return rows;
}

export async function getChannelBreakdown(scope) {
  const { clause, values } = buildScopeFilter(scope);
  const { rows } = await db.query(
    `SELECT channel,
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE status = 'SUCCEEDED')::int AS succeeded,
       COUNT(*) FILTER (WHERE status IN ('FAILED_TERMINAL', 'DLQ'))::int AS failed,
       COUNT(*) FILTER (WHERE status = 'SUPPRESSED')::int AS suppressed
     FROM notification_deliveries WHERE ${clause}
     GROUP BY channel`,
    values
  );
  return rows;
}

/** Priority lives on notification_requests, not notification_deliveries - one join. */
export async function getPriorityBreakdown(scope) {
  const { clause, values } = buildScopeFilter(scope, { alias: "d" });
  const { rows } = await db.query(
    `SELECT r.priority,
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE d.status = 'SUCCEEDED')::int AS succeeded,
       COUNT(*) FILTER (WHERE d.status IN ('FAILED_TERMINAL', 'DLQ'))::int AS failed
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     WHERE ${clause}
     GROUP BY r.priority`,
    values
  );
  return rows;
}

/**
 * Per-event-code DELIVERY outcome counts (distinct from the pre-existing getEventBreakdown,
 * which groups on notification_events.status - event-ingestion state, not delivery outcome).
 * Requires a join through notification_requests since notification_deliveries has no
 * event_code column of its own. Powers both the plain per-event-code breakdown and (via
 * ORDER BY failed DESC) "top failing event codes."
 */
export async function getEventCodeDeliveryBreakdown(scope, { limit } = {}) {
  const { clause, values, nextIdx } = buildScopeFilter(scope, { alias: "d" });
  const limitClause = limit ? `LIMIT $${nextIdx}` : "";
  const queryValues = limit ? [...values, limit] : values;
  const { rows } = await db.query(
    `SELECT r.event_code,
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE d.status = 'SUCCEEDED')::int AS succeeded,
       COUNT(*) FILTER (WHERE d.status IN ('FAILED_TERMINAL', 'DLQ'))::int AS failed,
       COUNT(*) FILTER (WHERE d.status = 'SUPPRESSED')::int AS suppressed
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     WHERE ${clause}
     GROUP BY r.event_code
     ORDER BY failed DESC, total DESC
     ${limitClause}`,
    queryValues
  );
  return rows;
}

export async function getTemplateUsage(scope) {
  const { clause, values } = buildScopeFilter(scope, { alias: "del" });
  const { rows } = await db.query(
    `SELECT t.template_code, del.channel, COUNT(*)::int AS deliveries
     FROM notification_deliveries del
     JOIN notification_templates t ON t.id = del.template_id
     WHERE ${clause}
     GROUP BY t.template_code, del.channel`,
    values
  );
  return rows;
}

export async function getAggregationStats(scope) {
  const { clause, values } = buildScopeFilter(scope);
  const { rows } = await db.query(
    `SELECT
       COUNT(*)::int AS groups_total,
       COUNT(*) FILTER (WHERE finalized = TRUE)::int AS groups_finalized,
       COALESCE(SUM(event_count), 0)::int AS events_aggregated,
       COUNT(*) FILTER (WHERE finalized = TRUE)::int AS notifications_produced
     FROM notification_aggregation_groups
     WHERE ${clause}`,
    values
  );
  const stats = rows[0];
  const noiseReduction =
    stats.events_aggregated > 0
      ? Number((((stats.events_aggregated - stats.notifications_produced) / stats.events_aggregated) * 100).toFixed(2))
      : 0;
  return { ...stats, noise_reduction_percent: noiseReduction };
}

/** Requests actually created FROM an aggregation group (aggregation_group_id set), i.e. real aggregated deliveries - distinct from getAggregationStats' group-level counts. */
export async function getAggregatedDeliveredCount(scope) {
  const { clause, values } = buildScopeFilter(scope, { alias: "d" });
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     WHERE r.aggregation_group_id IS NOT NULL AND d.status = 'SUCCEEDED' AND ${clause}`,
    values
  );
  return rows[0].count;
}

export async function getDigestStats(scope) {
  const { clause, values } = buildScopeFilter(scope);
  const { rows } = await db.query(
    `SELECT frequency, COUNT(*)::int AS subscriptions, COUNT(*) FILTER (WHERE active)::int AS active_subscriptions
     FROM notification_digest_subscriptions
     WHERE ${clause}
     GROUP BY frequency`,
    values
  );
  return rows;
}

/** Requests actually delivered FROM a digest run (digest_subscription_id set) - "digest-delivered" in the operational sense, not just subscription counts. */
export async function getDigestDeliveredCount(scope) {
  const { clause, values } = buildScopeFilter(scope, { alias: "d" });
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     WHERE r.digest_subscription_id IS NOT NULL AND d.status = 'SUCCEEDED' AND ${clause}`,
    values
  );
  return rows[0].count;
}

export async function getRetryStats(scope) {
  const { clause, values } = buildScopeFilter(scope, { alias: "d" });
  const { rows } = await db.query(
    `SELECT a.error_class, COUNT(*)::int AS attempts
     FROM notification_delivery_attempts a
     JOIN notification_deliveries d ON d.id = a.delivery_id
     WHERE a.success = FALSE AND ${clause}
     GROUP BY a.error_class`,
    values
  );
  return rows;
}

export async function getDlqStats(scope) {
  const { clause, values } = buildScopeFilter(scope, { alias: "del" });
  const { rows } = await db.query(
    `SELECT d.status, COUNT(*)::int AS count
     FROM notification_dlq_records d
     JOIN notification_deliveries del ON del.id = d.delivery_id
     WHERE ${clause}
     GROUP BY d.status`,
    values
  );
  return rows;
}

/** Platform-wide (not tenant-scoped) - used by the queue-health diagnostic endpoint. */
export async function getOpenDlqCount() {
  const { rows } = await db.query(`SELECT COUNT(*)::int AS count FROM notification_dlq_records WHERE status = 'OPEN'`);
  return rows[0].count;
}

export async function getOutboxBacklog() {
  const { rows } = await db.query(
    `SELECT queue_name, COUNT(*)::int AS pending, MIN(created_at) AS oldest
     FROM notification_outbox WHERE status = 'PENDING'
     GROUP BY queue_name`
  );
  return rows;
}

/**
 * "Stuck" = CLAIMED longer than the publisher's own STALE_CLAIM_SECONDS (see
 * src/outbox/publisher.js's recoverStaleClaims, which normally reverts these to PENDING every
 * ~10 polls). A non-zero count here that doesn't shrink on repeated calls means the publisher
 * process itself is down or wedged, not just a slow individual row - recoverStaleClaims can't
 * run if nothing is polling. Read-only visibility; does not itself recover anything.
 */
export async function getStuckOutboxCount(staleClaimSeconds = 60) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_outbox
     WHERE status = 'CLAIMED' AND claimed_at < NOW() - ($1 || ' seconds')::interval`,
    [staleClaimSeconds]
  );
  return rows[0].count;
}

/**
 * notification_schedules has no equivalent stale-claim sweep (unlike the outbox) - a scheduler
 * tick that crashes between claimDueSchedules() and markScheduleExecuted/Failed leaves the row
 * CLAIMED forever with nothing to revert it. This is read-only visibility into that real gap,
 * not a fix - see the queue-health route's own comment for the operational implication.
 */
export async function getStuckScheduleCount(staleClaimSeconds = 300) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_schedules
     WHERE status = 'CLAIMED' AND claimed_at < NOW() - ($1 || ' seconds')::interval`,
    [staleClaimSeconds]
  );
  return rows[0].count;
}

/**
 * Scheduler health proxy: the scheduler loop (scheduler.runner.js) has no heartbeat of its own
 * (no DB/Redis row it touches just to say "I'm alive"), so this infers health from its actual
 * job instead - a PENDING schedule sitting well past its own run_at means either the scheduler
 * process is down, or it's alive but badly backlogged. Either way it's the signal an operator
 * actually needs, without adding new heartbeat infrastructure this session wasn't asked to add.
 */
export async function getSchedulerHealth() {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS overdue_count,
            MIN(run_at) AS oldest_overdue_run_at
     FROM notification_schedules
     WHERE status = 'PENDING' AND run_at < NOW()`
  );
  const row = rows[0];
  return {
    overdue_pending_count: row.overdue_count,
    oldest_overdue_age_ms: row.oldest_overdue_run_at ? Date.now() - new Date(row.oldest_overdue_run_at).getTime() : null
  };
}
