import db from "../../config/database.js";

export async function createDlqRecord({ deliveryId, channel, failureCode, failureCategory, lastErrorSafe, attemptCount, firstFailedAt }) {
  const { rows } = await db.query(
    `INSERT INTO notification_dlq_records (
       delivery_id, channel, failure_code, failure_category, last_error_safe,
       attempt_count, first_failed_at, last_failed_at, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),'OPEN')
     RETURNING *`,
    [deliveryId, channel, failureCode, failureCategory, lastErrorSafe, attemptCount, firstFailedAt]
  );
  return rows[0];
}

/**
 * `notification_dlq_records` has no tenant_id/organization_id/software_id of its own - every
 * scope check here joins through `delivery_id -> notification_deliveries`. tenantId/
 * organizationId/softwareId are all OPTIONAL (a Super Admin platform-wide view omits all
 * three) - see dlq.routes.js's own comment on why this must never be a fake/bypassable scope,
 * only ever the caller's real, explicit, trusted context. The extra columns selected here
 * (event_code, tenant_id, organization_id, software_id, request_id) are exactly what an
 * operator console needs per row without a separate round trip per record.
 */
function scopedDlqSelect({ tenantId, organizationId, softwareId }, startIdx = 1) {
  const conditions = [];
  const values = [];
  let idx = startIdx;
  if (tenantId) {
    conditions.push(`del.tenant_id = $${idx}`);
    values.push(tenantId);
    idx += 1;
  }
  if (organizationId) {
    conditions.push(`del.organization_id = $${idx}`);
    values.push(organizationId);
    idx += 1;
  }
  if (softwareId) {
    conditions.push(`del.software_id = $${idx}`);
    values.push(softwareId);
    idx += 1;
  }
  return { conditions, values, nextIdx: idx };
}

const DLQ_SELECT_COLUMNS = `
  d.*,
  del.tenant_id, del.organization_id, del.software_id, del.request_id, del.recipient_user_id,
  r.event_code, r.priority
`;
const DLQ_JOIN = `
  FROM notification_dlq_records d
  JOIN notification_deliveries del ON del.id = d.delivery_id
  JOIN notification_requests r ON r.id = del.request_id
`;

export async function listDlqRecords({ status, limit, cursor, tenantId, organizationId, softwareId }) {
  const scoped = scopedDlqSelect({ tenantId, organizationId, softwareId });
  const conditions = [...scoped.conditions];
  const values = [...scoped.values];
  let idx = scoped.nextIdx;

  if (status) {
    conditions.push(`d.status = $${idx}`);
    values.push(status);
    idx += 1;
  }
  if (cursor) {
    conditions.push(`d.id < $${idx}`);
    values.push(cursor);
    idx += 1;
  }
  values.push(limit);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await db.query(
    `SELECT ${DLQ_SELECT_COLUMNS} ${DLQ_JOIN} ${where} ORDER BY d.id DESC LIMIT $${idx}`,
    values
  );
  return rows;
}

/** Returns null both when the id genuinely doesn't exist AND when it exists but falls outside
 * the caller's scope - the two cases must be indistinguishable to the caller (both 404), or a
 * caller could enumerate other tenants' DLQ record ids by timing/existence alone. */
export async function getDlqRecordById(id, { tenantId, organizationId, softwareId } = {}) {
  const scoped = scopedDlqSelect({ tenantId, organizationId, softwareId }, 2);
  const conditions = [`d.id = $1`, ...scoped.conditions];
  const { rows } = await db.query(
    `SELECT ${DLQ_SELECT_COLUMNS} ${DLQ_JOIN} WHERE ${conditions.join(" AND ")}`,
    [id, ...scoped.values]
  );
  return rows[0] || null;
}

export async function markRedriven(id, redrivenBy) {
  const { rows } = await db.query(
    `UPDATE notification_dlq_records
     SET status = 'REDRIVEN', redrive_count = redrive_count + 1, last_redrive_at = NOW(),
         redriven_by = $2, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, redrivenBy ?? null]
  );
  return rows[0] || null;
}

export async function markResolved(id, note) {
  const { rows } = await db.query(
    `UPDATE notification_dlq_records
     SET status = 'RESOLVED', resolution_note = $2, resolved_at = NOW(), updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, note ?? null]
  );
  return rows[0] || null;
}

/**
 * DLQ's own trace view is now just the generic delivery trace (deliveries.repository.js's
 * getDeliveryTrace) - that function is a superset (it also covers policy/preference decision,
 * per-device provider results) built once "what happened to notification X" needed to work
 * for ANY outcome, not just DLQ'd ones. Re-exported here so dlq.routes.js's existing import
 * doesn't need to change, and so both admin surfaces stay backed by exactly one trace
 * implementation - never two that could drift apart.
 */
export { getDeliveryTrace as getDeliveryLifecycleTrace } from "../deliveries/deliveries.repository.js";
