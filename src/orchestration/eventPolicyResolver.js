import db from "../config/database.js";

const PLATFORM_DEFAULT_POLICY = Object.freeze({
  id: null,
  event_code: null,
  priority: "NORMAL",
  enabled: true,
  email_enabled: false,
  push_enabled: true,
  in_app_enabled: true,
  sms_enabled: false,
  whatsapp_enabled: false,
  webhook_enabled: false,
  aggregation_mode: "NONE",
  aggregation_window_seconds: null,
  digest_eligible: false,
  send_push_when_foreground: false,
  mandatory: false,
  template_code: null
});

/**
 * Resolves the effective policy for an event: organization override -> tenant override
 * -> platform default (both tenant_id/organization_id NULL) -> hardcoded safe default.
 */
export async function resolveEventPolicy({ tenantId, organizationId, eventCode }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_event_policies
     WHERE event_code = $1
       AND (
         (tenant_id = $2 AND organization_id = $3) OR
         (tenant_id = $2 AND organization_id IS NULL) OR
         (tenant_id IS NULL AND organization_id IS NULL)
       )
     ORDER BY
       (tenant_id IS NOT NULL AND organization_id IS NOT NULL) DESC,
       (tenant_id IS NOT NULL) DESC
     LIMIT 1`,
    [eventCode, tenantId, organizationId]
  );

  if (rows.length === 0) {
    return { ...PLATFORM_DEFAULT_POLICY, event_code: eventCode };
  }
  return rows[0];
}
