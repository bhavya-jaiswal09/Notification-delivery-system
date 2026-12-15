import db from "../../config/database.js";

export async function listPolicies({ tenantId, organizationId }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_event_policies
     WHERE COALESCE(tenant_id, -1) = COALESCE($1, -1) AND COALESCE(organization_id, -1) = COALESCE($2, -1)
     ORDER BY event_code`,
    [tenantId ?? null, organizationId ?? null]
  );
  return rows;
}

export async function upsertPolicy(input) {
  const { rows } = await db.query(
    `INSERT INTO notification_event_policies (
       tenant_id, organization_id, event_code, priority, enabled, email_enabled, push_enabled,
       in_app_enabled, sms_enabled, whatsapp_enabled, webhook_enabled, aggregation_mode,
       aggregation_window_seconds, digest_eligible, send_push_when_foreground, mandatory, template_code
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (COALESCE(tenant_id, -1), COALESCE(organization_id, -1), event_code)
     DO UPDATE SET
       priority = $4, enabled = $5, email_enabled = $6, push_enabled = $7, in_app_enabled = $8,
       sms_enabled = $9, whatsapp_enabled = $10, webhook_enabled = $11, aggregation_mode = $12,
       aggregation_window_seconds = $13, digest_eligible = $14, send_push_when_foreground = $15,
       mandatory = $16, template_code = $17, updated_at = NOW()
     RETURNING *`,
    [
      input.tenantId ?? null,
      input.organizationId ?? null,
      input.eventCode,
      input.priority ?? "NORMAL",
      input.enabled ?? true,
      input.emailEnabled ?? false,
      input.pushEnabled ?? true,
      input.inAppEnabled ?? true,
      input.smsEnabled ?? false,
      input.whatsappEnabled ?? false,
      input.webhookEnabled ?? false,
      input.aggregationMode ?? "NONE",
      input.aggregationWindowSeconds ?? null,
      input.digestEligible ?? false,
      input.sendPushWhenForeground ?? false,
      input.mandatory ?? false,
      input.templateCode ?? null
    ]
  );
  return rows[0];
}
