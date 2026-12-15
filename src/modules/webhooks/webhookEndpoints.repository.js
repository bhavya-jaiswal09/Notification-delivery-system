import db from "../../config/database.js";
import { encryptSecret } from "../../utils/secretEncryption.js";

/**
 * Live resolution at dispatch time (never frozen into a delivery's rendered_snapshot) - same
 * "resolve fresh, don't cache stale config into history" reasoning as policy_decision/
 * preference_decision in deliveries.repository.js's trace builder. An exact event_code match
 * wins over a tenant/org(/software)-wide wildcard row (event_code IS NULL).
 */
export async function resolveWebhookEndpoint({ tenantId, organizationId, softwareId, eventCode }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_webhook_endpoints
     WHERE tenant_id = $1 AND organization_id = $2 AND active = TRUE
       AND (software_id = $3 OR software_id IS NULL)
       AND (event_code = $4 OR event_code IS NULL)
     ORDER BY (software_id IS NOT NULL) DESC, (event_code IS NOT NULL) DESC
     LIMIT 1`,
    [tenantId, organizationId, softwareId ?? null, eventCode]
  );
  return rows[0] || null;
}

export async function getWebhookEndpointById(id, { tenantId, organizationId } = {}) {
  const conditions = ["id = $1"];
  const values = [id];
  if (tenantId) {
    conditions.push(`tenant_id = $${values.length + 1}`);
    values.push(tenantId);
  }
  if (organizationId) {
    conditions.push(`organization_id = $${values.length + 1}`);
    values.push(organizationId);
  }
  const { rows } = await db.query(`SELECT * FROM notification_webhook_endpoints WHERE ${conditions.join(" AND ")}`, values);
  return rows[0] || null;
}

/** Admin list - never returns signing_secret_encrypted (see the explicit column list). */
export async function listWebhookEndpoints({ tenantId, organizationId, softwareId, active, limit = 50, cursor }) {
  const conditions = [];
  const values = [];
  let idx = 1;
  if (tenantId) {
    conditions.push(`tenant_id = $${idx}`);
    values.push(tenantId);
    idx += 1;
  }
  if (organizationId) {
    conditions.push(`organization_id = $${idx}`);
    values.push(organizationId);
    idx += 1;
  }
  if (softwareId) {
    conditions.push(`software_id = $${idx}`);
    values.push(softwareId);
    idx += 1;
  }
  if (active !== undefined) {
    conditions.push(`active = $${idx}`);
    values.push(active);
    idx += 1;
  }
  if (cursor) {
    conditions.push(`id < $${idx}`);
    values.push(cursor);
    idx += 1;
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  values.push(limit);
  const { rows } = await db.query(
    `SELECT id, tenant_id, organization_id, software_id, event_code, url, timeout_ms, active, created_at, updated_at
     FROM notification_webhook_endpoints ${where} ORDER BY id DESC LIMIT $${idx}`,
    values
  );
  return rows;
}

/** Encrypts the plaintext secret before it ever reaches SQL - the plaintext value never touches a log line or a query parameter log. */
export async function createWebhookEndpoint({ tenantId, organizationId, softwareId, eventCode, url, signingSecret, timeoutMs }) {
  const { rows } = await db.query(
    `INSERT INTO notification_webhook_endpoints (tenant_id, organization_id, software_id, event_code, url, signing_secret_encrypted, timeout_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING id, tenant_id, organization_id, software_id, event_code, url, timeout_ms, active, created_at, updated_at`,
    [tenantId, organizationId, softwareId ?? null, eventCode ?? null, url, encryptSecret(signingSecret), timeoutMs]
  );
  return rows[0];
}

export async function updateWebhookEndpoint(id, { tenantId, organizationId }, fields) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3"];
  const values = [id, tenantId, organizationId];
  const setClauses = [];
  let idx = values.length + 1;

  if (fields.url !== undefined) {
    setClauses.push(`url = $${idx}`);
    values.push(fields.url);
    idx += 1;
  }
  if (fields.signingSecret !== undefined) {
    setClauses.push(`signing_secret_encrypted = $${idx}`);
    values.push(encryptSecret(fields.signingSecret));
    idx += 1;
  }
  if (fields.timeoutMs !== undefined) {
    setClauses.push(`timeout_ms = $${idx}`);
    values.push(fields.timeoutMs);
    idx += 1;
  }
  if (fields.active !== undefined) {
    setClauses.push(`active = $${idx}`);
    values.push(fields.active);
    idx += 1;
  }
  if (setClauses.length === 0) {
    return getWebhookEndpointById(id, { tenantId, organizationId });
  }

  const { rows } = await db.query(
    `UPDATE notification_webhook_endpoints SET ${setClauses.join(", ")}, updated_at = NOW()
     WHERE ${conditions.join(" AND ")}
     RETURNING id, tenant_id, organization_id, software_id, event_code, url, timeout_ms, active, created_at, updated_at`,
    values
  );
  return rows[0] || null;
}

export async function deactivateWebhookEndpoint(id, { tenantId, organizationId }) {
  const { rows } = await db.query(
    `UPDATE notification_webhook_endpoints SET active = FALSE, updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND organization_id = $3
     RETURNING id, tenant_id, organization_id, software_id, event_code, url, timeout_ms, active, created_at, updated_at`,
    [id, tenantId, organizationId]
  );
  return rows[0] || null;
}
