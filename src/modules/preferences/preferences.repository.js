import db from "../../config/database.js";

export async function getPreferences({ tenantId, organizationId, softwareId, userId, eventCode, category }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_preferences
     WHERE tenant_id = $1 AND organization_id = $2 AND user_id = $3
       AND COALESCE(software_id, '') = COALESCE($4, '')
       AND COALESCE(event_code, '') = COALESCE($5, '')
       AND COALESCE(category, '') = COALESCE($6, '')`,
    [tenantId, organizationId, userId, softwareId ?? null, eventCode ?? null, category ?? null]
  );
  return rows[0] || null;
}

export async function listPreferences({ tenantId, organizationId, softwareId, userId }) {
  const conditions = ["tenant_id = $1", "organization_id = $2", "user_id = $3"];
  const values = [tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT * FROM notification_preferences WHERE ${conditions.join(" AND ")} ORDER BY id`,
    values
  );
  return rows;
}

export async function upsertPreferences({
  tenantId,
  organizationId,
  softwareId,
  userId,
  eventCode,
  category,
  emailEnabled,
  pushEnabled,
  inAppEnabled,
  smsEnabled,
  whatsappEnabled,
  quietHoursEnabled,
  quietHoursStart,
  quietHoursEnd,
  timezone,
  digestMode
}) {
  const { rows } = await db.query(
    `INSERT INTO notification_preferences (
       tenant_id, organization_id, user_id, software_id, event_code, category,
       email_enabled, push_enabled, in_app_enabled, sms_enabled, whatsapp_enabled,
       quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone, digest_mode
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (tenant_id, organization_id, user_id, COALESCE(software_id, ''), COALESCE(event_code, ''), COALESCE(category, ''))
     DO UPDATE SET
       email_enabled = $7, push_enabled = $8, in_app_enabled = $9, sms_enabled = $10, whatsapp_enabled = $11,
       quiet_hours_enabled = $12, quiet_hours_start = $13, quiet_hours_end = $14, timezone = $15, digest_mode = $16,
       updated_at = NOW()
     RETURNING *`,
    [
      tenantId,
      organizationId,
      userId,
      softwareId ?? null,
      eventCode ?? null,
      category ?? null,
      emailEnabled,
      pushEnabled,
      inAppEnabled,
      smsEnabled ?? false,
      whatsappEnabled ?? false,
      quietHoursEnabled ?? false,
      quietHoursStart ?? null,
      quietHoursEnd ?? null,
      timezone ?? "UTC",
      digestMode ?? "NONE"
    ]
  );
  return rows[0];
}
