import db from "../../config/database.js";

/**
 * Batched delete helper - never one giant unbounded DELETE (which would hold a long-running
 * transaction/lock on a large production table, exactly the kind of operational incident a
 * retention job should never cause). Deletes at most `batchSize` matching rows per statement,
 * looping until nothing more matches; each batch is its own short transaction/statement. The
 * `whereSql`/`params` fragment must select rows to delete via `id IN (SELECT id FROM <table>
 * WHERE ... ORDER BY id LIMIT $N)` so each batch is bounded and index-backed.
 */
async function deleteInBatches(table, buildQuery, batchSize) {
  let totalDeleted = 0;
  for (;;) {
    const { text, values } = buildQuery(batchSize);
    const { rowCount } = await db.query(text, values);
    totalDeleted += rowCount;
    if (rowCount < batchSize) break;
  }
  return totalDeleted;
}

/** Step 1: in_app_notifications - two independent rules (see retention.service.js), nothing else references this table so no dependency check is needed. */
export async function deleteReadNotificationsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("in_app_notifications", (limit) => ({
    text: `DELETE FROM in_app_notifications WHERE id IN (
             SELECT id FROM in_app_notifications WHERE read_at IS NOT NULL AND read_at < $1 ORDER BY id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

export async function deleteNeverReadNotificationsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("in_app_notifications", (limit) => ({
    text: `DELETE FROM in_app_notifications WHERE id IN (
             SELECT id FROM in_app_notifications WHERE read_at IS NULL AND created_at < $1 ORDER BY id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

/** Step 2: notification_push_attempts - leaf table (nothing references it), must run before delivery_attempts (which it references). */
export async function deletePushAttemptsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("notification_push_attempts", (limit) => ({
    text: `DELETE FROM notification_push_attempts WHERE id IN (
             SELECT id FROM notification_push_attempts WHERE created_at < $1 ORDER BY id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

/** Step 3: notification_dlq_records - its own rule (resolved + retention), independent of the parent delivery's own age/retention. Unresolved (OPEN/REDRIVEN) records are NEVER auto-deleted. */
export async function deleteResolvedDlqRecordsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("notification_dlq_records", (limit) => ({
    text: `DELETE FROM notification_dlq_records WHERE id IN (
             SELECT id FROM notification_dlq_records WHERE status = 'RESOLVED' AND resolved_at < $1 ORDER BY id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

/** Step 4: notification_delivery_attempts - requires push_attempts (step 2) to have already run this cycle, or it may hit a FK violation on a not-yet-orphaned push_attempts row. */
export async function deleteDeliveryAttemptsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("notification_delivery_attempts", (limit) => ({
    text: `DELETE FROM notification_delivery_attempts WHERE id IN (
             SELECT id FROM notification_delivery_attempts WHERE created_at < $1 ORDER BY id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

/**
 * Step 5: notification_deliveries - "analytics raw rows" retention. Deliberately skips
 * (never deletes) a row that still has a surviving dependent: an unresolved-or-not-yet-expired
 * DLQ record, or an in_app_notifications row not yet past ITS OWN (longer, 180/365-day)
 * retention window. Those dependents are checked live via NOT EXISTS rather than assumed
 * already clear by ordering alone - defensive, and correct even if a dependent's own retention
 * window is configured LONGER than this table's (e.g. the documented default: read
 * notifications at 180d outlive analytics raw rows at 90d).
 */
export async function deleteOrphanableDeliveriesOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("notification_deliveries", (limit) => ({
    text: `DELETE FROM notification_deliveries WHERE id IN (
             SELECT d.id FROM notification_deliveries d
             WHERE d.created_at < $1
               AND NOT EXISTS (SELECT 1 FROM notification_dlq_records r WHERE r.delivery_id = d.id)
               AND NOT EXISTS (SELECT 1 FROM notification_delivery_attempts a WHERE a.delivery_id = d.id)
               AND NOT EXISTS (SELECT 1 FROM notification_push_attempts p WHERE p.delivery_id = d.id)
               AND NOT EXISTS (SELECT 1 FROM in_app_notifications n WHERE n.delivery_id = d.id)
             ORDER BY d.id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

/** Step 6: notification_requests - same dependency-safe pattern as deliveries. */
export async function deleteOrphanableRequestsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("notification_requests", (limit) => ({
    text: `DELETE FROM notification_requests WHERE id IN (
             SELECT r.id FROM notification_requests r
             WHERE r.created_at < $1
               AND NOT EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.request_id = r.id)
               AND NOT EXISTS (SELECT 1 FROM in_app_notifications n WHERE n.notification_request_id = r.id)
               AND NOT EXISTS (SELECT 1 FROM notification_aggregation_groups g WHERE g.resulting_request_id = r.id)
             ORDER BY r.id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

/** Step 7: notification_events - the root; only deletable once nothing (in practice, notification_requests) still references it. */
export async function deleteOrphanableEventsOlderThan(cutoffDate, batchSize) {
  return deleteInBatches("notification_events", (limit) => ({
    text: `DELETE FROM notification_events WHERE id IN (
             SELECT e.id FROM notification_events e
             WHERE e.created_at < $1
               AND NOT EXISTS (SELECT 1 FROM notification_requests r WHERE r.event_id = e.id)
             ORDER BY e.id LIMIT $2
           )`,
    values: [cutoffDate, limit]
  }), batchSize);
}

// --- Dry-run previews (read-only counts) for the admin status endpoint - each mirrors its
// corresponding delete function's WHERE clause exactly, so "what would be deleted" never drifts
// from what actually gets deleted. ---

export async function countReadNotificationsOlderThan(cutoffDate) {
  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM in_app_notifications WHERE read_at IS NOT NULL AND read_at < $1", [cutoffDate]);
  return rows[0].count;
}

export async function countNeverReadNotificationsOlderThan(cutoffDate) {
  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM in_app_notifications WHERE read_at IS NULL AND created_at < $1", [cutoffDate]);
  return rows[0].count;
}

export async function countPushAttemptsOlderThan(cutoffDate) {
  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_push_attempts WHERE created_at < $1", [cutoffDate]);
  return rows[0].count;
}

export async function countResolvedDlqRecordsOlderThan(cutoffDate) {
  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_dlq_records WHERE status = 'RESOLVED' AND resolved_at < $1", [cutoffDate]);
  return rows[0].count;
}

export async function countDeliveryAttemptsOlderThan(cutoffDate) {
  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_delivery_attempts WHERE created_at < $1", [cutoffDate]);
  return rows[0].count;
}

export async function countOrphanableDeliveriesOlderThan(cutoffDate) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_deliveries d
     WHERE d.created_at < $1
       AND NOT EXISTS (SELECT 1 FROM notification_dlq_records r WHERE r.delivery_id = d.id)
       AND NOT EXISTS (SELECT 1 FROM notification_delivery_attempts a WHERE a.delivery_id = d.id)
       AND NOT EXISTS (SELECT 1 FROM notification_push_attempts p WHERE p.delivery_id = d.id)
       AND NOT EXISTS (SELECT 1 FROM in_app_notifications n WHERE n.delivery_id = d.id)`,
    [cutoffDate]
  );
  return rows[0].count;
}

export async function countOrphanableRequestsOlderThan(cutoffDate) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_requests r
     WHERE r.created_at < $1
       AND NOT EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.request_id = r.id)
       AND NOT EXISTS (SELECT 1 FROM in_app_notifications n WHERE n.notification_request_id = r.id)
       AND NOT EXISTS (SELECT 1 FROM notification_aggregation_groups g WHERE g.resulting_request_id = r.id)`,
    [cutoffDate]
  );
  return rows[0].count;
}

export async function countOrphanableEventsOlderThan(cutoffDate) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_events e
     WHERE e.created_at < $1
       AND NOT EXISTS (SELECT 1 FROM notification_requests r WHERE r.event_id = e.id)`,
    [cutoffDate]
  );
  return rows[0].count;
}
