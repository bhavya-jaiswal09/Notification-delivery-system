import db from "../../config/database.js";

export async function upsertDevice({ tenantId, organizationId, userId, deviceId, platform, pushToken, appCode }) {
  const { rows } = await db.query(
    `INSERT INTO notification_devices (
       tenant_id, organization_id, user_id, device_id, platform, push_token, app_code, active, last_seen_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,NOW())
     ON CONFLICT (tenant_id, organization_id, user_id, device_id)
     DO UPDATE SET platform = $5, push_token = $6, app_code = $7, active = TRUE, last_seen_at = NOW(), updated_at = NOW()
     RETURNING *`,
    [tenantId, organizationId, userId, deviceId, platform, pushToken, appCode ?? null]
  );
  return rows[0];
}

export async function deactivateDevice({ tenantId, organizationId, userId, deviceId }) {
  const { rows } = await db.query(
    `UPDATE notification_devices SET active = FALSE, updated_at = NOW()
     WHERE tenant_id = $1 AND organization_id = $2 AND user_id = $3 AND device_id = $4
     RETURNING *`,
    [tenantId, organizationId, userId, deviceId]
  );
  return rows[0] || null;
}

export async function deactivateDeviceByToken(pushToken) {
  await db.query(
    `UPDATE notification_devices SET active = FALSE, updated_at = NOW() WHERE push_token = $1`,
    [pushToken]
  );
}

export async function listActiveDevices({ tenantId, organizationId, userId }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_devices
     WHERE tenant_id = $1 AND organization_id = $2 AND user_id = $3 AND active = TRUE`,
    [tenantId, organizationId, userId]
  );
  return rows;
}

/**
 * Per-device push outcome history (code review addition): a PUSH delivery is SUCCEEDED at
 * the delivery level if ANY device accepted it, which intentionally discards which specific
 * device(s) succeeded/failed and why. This keeps that detail durably for analytics/debugging
 * without changing delivery-level success semantics. Best-effort - failing to record history
 * must never fail the delivery itself, so callers should not let this throw block anything.
 */
export async function recordPushAttempts({ deliveryId, deliveryAttemptId, deviceResults }) {
  if (!deviceResults || deviceResults.length === 0) return;

  const values = [];
  const placeholders = [];
  let idx = 1;
  for (const r of deviceResults) {
    placeholders.push(`($${idx},$${idx + 1},$${idx + 2},$${idx + 3},$${idx + 4},$${idx + 5},$${idx + 6},$${idx + 7})`);
    values.push(deliveryId, deliveryAttemptId ?? null, r.deviceId, r.pushToken, r.success, r.errorClass ?? null, r.errorCode ?? null, r.externalReference ?? null);
    idx += 8;
  }

  await db.query(
    `INSERT INTO notification_push_attempts (
       delivery_id, delivery_attempt_id, device_id, push_token, success, error_class, error_code, external_reference
     ) VALUES ${placeholders.join(",")}`,
    values
  );
}
