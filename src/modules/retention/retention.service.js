import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import {
  deleteReadNotificationsOlderThan,
  deleteNeverReadNotificationsOlderThan,
  deletePushAttemptsOlderThan,
  deleteResolvedDlqRecordsOlderThan,
  deleteDeliveryAttemptsOlderThan,
  deleteOrphanableDeliveriesOlderThan,
  deleteOrphanableRequestsOlderThan,
  deleteOrphanableEventsOlderThan,
  countReadNotificationsOlderThan,
  countNeverReadNotificationsOlderThan,
  countPushAttemptsOlderThan,
  countResolvedDlqRecordsOlderThan,
  countDeliveryAttemptsOlderThan,
  countOrphanableDeliveriesOlderThan,
  countOrphanableRequestsOlderThan,
  countOrphanableEventsOlderThan
} from "./retention.repository.js";

function daysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/** The retention policy currently in effect - single source of truth for both the cleanup job and the admin status endpoint, so the two can never drift apart. */
export function getRetentionPolicy() {
  return {
    notification_events: { days: env.retentionEventsDays, basis: "created_at" },
    notification_delivery_attempts: { days: env.retentionDeliveryAttemptsDays, basis: "created_at" },
    notification_push_attempts: { days: env.retentionDeliveryAttemptsDays, basis: "created_at" },
    analytics_raw_rows: { days: env.retentionAnalyticsRawDays, basis: "created_at", tables: ["notification_requests", "notification_deliveries"] },
    read_notifications: { days: env.retentionReadNotificationsDays, basis: "read_at" },
    unread_notifications: { days: env.retentionUnreadNotificationsDays, basis: "created_at" },
    dlq_records: { days: env.retentionDlqAfterResolutionDays, basis: "resolved_at (only once status=RESOLVED - OPEN/REDRIVEN are never auto-deleted)" }
  };
}

/**
 * Runs every retention rule in strict dependency order (leaf tables first, see
 * retention.repository.js's own per-function comments for exactly why this order is load-
 * bearing, not arbitrary) - deleting a parent before its children would hit a live FK
 * violation; deleting a parent before a LONGER-retained child (e.g. an unresolved DLQ record,
 * or a read notification kept 180d against a 90d delivery retention) would either violate the
 * FK or silently orphan data the child's own row still needs to display. Every step is
 * independently batched (see deleteInBatches) - a huge backlog on one table never blocks or
 * holds a long transaction that stalls the others.
 *
 * Never throws on a single step's failure - logs and continues to the next step, so one bad
 * table doesn't block cleanup of every other table forever. Returns a per-table summary either
 * way, with `error` set on any step that failed.
 */
export async function runRetentionCleanup() {
  const batchSize = env.retentionBatchSize;
  const startedAt = Date.now();
  const summary = {};

  const steps = [
    ["read_notifications", () => deleteReadNotificationsOlderThan(daysAgo(env.retentionReadNotificationsDays), batchSize)],
    ["unread_notifications", () => deleteNeverReadNotificationsOlderThan(daysAgo(env.retentionUnreadNotificationsDays), batchSize)],
    ["notification_push_attempts", () => deletePushAttemptsOlderThan(daysAgo(env.retentionDeliveryAttemptsDays), batchSize)],
    ["notification_dlq_records", () => deleteResolvedDlqRecordsOlderThan(daysAgo(env.retentionDlqAfterResolutionDays), batchSize)],
    ["notification_delivery_attempts", () => deleteDeliveryAttemptsOlderThan(daysAgo(env.retentionDeliveryAttemptsDays), batchSize)],
    ["notification_deliveries", () => deleteOrphanableDeliveriesOlderThan(daysAgo(env.retentionAnalyticsRawDays), batchSize)],
    ["notification_requests", () => deleteOrphanableRequestsOlderThan(daysAgo(env.retentionAnalyticsRawDays), batchSize)],
    ["notification_events", () => deleteOrphanableEventsOlderThan(daysAgo(env.retentionEventsDays), batchSize)]
  ];

  for (const [name, run] of steps) {
    try {
      const deleted = await run();
      summary[name] = { deleted };
      if (deleted > 0) {
        logger.info({ table: name, deleted }, "Retention cleanup: rows deleted");
      }
    } catch (error) {
      summary[name] = { deleted: 0, error: error.message };
      logger.error({ err: error, table: name }, "Retention cleanup step failed - continuing to the next step");
    }
  }

  const durationMs = Date.now() - startedAt;
  logger.info({ summary, durationMs }, "Retention cleanup run complete");
  return { summary, durationMs, ranAt: new Date().toISOString() };
}

// In-memory - a real heartbeat/last-run column would survive a restart, but this is
// deliberately as simple as the requirement calls for (single-instance PM2 app, see
// ecosystem.config.js's `instances: 1`) - a restart just means the next scheduled run happens
// on the normal cadence from a fresh clock, never a correctness issue (retention is idempotent
// by definition: re-running early just deletes nothing new).
let lastRunAt = null;
let lastRunSummary = null;

export function getLastRetentionRun() {
  return lastRunAt ? { ranAt: lastRunAt, summary: lastRunSummary } : null;
}

/**
 * The one place that actually runs cleanup AND records it - both the scheduled tick
 * (maybeRunRetentionCleanup) and a manual admin-triggered run (retention.routes.js's POST
 * /run) go through this, so a manual run also resets the scheduled cadence's own clock
 * (deliberate - avoids the scheduler re-running again moments later thinking a full interval
 * has elapsed when an operator just ran one by hand).
 */
async function runAndRecord() {
  const result = await runRetentionCleanup();
  lastRunAt = result.ranAt;
  lastRunSummary = result.summary;
  return result;
}

/** Called from the scheduler loop (scheduler.runner.js) every tick - only actually runs the (comparatively expensive, table-scanning) cleanup once every RETENTION_INTERVAL_HOURS, never on every 30s tick. */
export async function maybeRunRetentionCleanup() {
  const intervalMs = env.retentionIntervalHours * 60 * 60 * 1000;
  if (lastRunAt && Date.now() - new Date(lastRunAt).getTime() < intervalMs) {
    return null;
  }
  return runAndRecord();
}

/** For an operator-triggered immediate run (retention.routes.js's POST /run) - always executes regardless of the normal interval, and still records it via the same shared state. */
export async function forceRunRetentionCleanup() {
  return runAndRecord();
}

/** Read-only "what would be deleted right now" - for the admin status endpoint. Mirrors runRetentionCleanup's own cutoff computation exactly (same env values), never a separate/divergent set of rules. */
export async function previewRetentionCleanup() {
  const [
    readNotifications,
    unreadNotifications,
    pushAttempts,
    dlqRecords,
    deliveryAttempts,
    deliveries,
    requests,
    events
  ] = await Promise.all([
    countReadNotificationsOlderThan(daysAgo(env.retentionReadNotificationsDays)),
    countNeverReadNotificationsOlderThan(daysAgo(env.retentionUnreadNotificationsDays)),
    countPushAttemptsOlderThan(daysAgo(env.retentionDeliveryAttemptsDays)),
    countResolvedDlqRecordsOlderThan(daysAgo(env.retentionDlqAfterResolutionDays)),
    countDeliveryAttemptsOlderThan(daysAgo(env.retentionDeliveryAttemptsDays)),
    countOrphanableDeliveriesOlderThan(daysAgo(env.retentionAnalyticsRawDays)),
    countOrphanableRequestsOlderThan(daysAgo(env.retentionAnalyticsRawDays)),
    countOrphanableEventsOlderThan(daysAgo(env.retentionEventsDays))
  ]);

  return {
    read_notifications: readNotifications,
    unread_notifications: unreadNotifications,
    notification_push_attempts: pushAttempts,
    notification_dlq_records: dlqRecords,
    notification_delivery_attempts: deliveryAttempts,
    notification_deliveries: deliveries,
    notification_requests: requests,
    notification_events: events
  };
}
