import db from "../../config/database.js";

export async function listActiveSubscriptionsDue(now = new Date()) {
  // "Due" = no schedule row exists yet for this subscription's next run.
  // The scheduler (schedules.service.js) is responsible for creating that row;
  // this just lists subscriptions so the scheduler can seed missing schedules.
  const { rows } = await db.query(
    `SELECT s.* FROM notification_digest_subscriptions s
     WHERE s.active = TRUE
       AND NOT EXISTS (
         SELECT 1 FROM notification_schedules sch
         WHERE sch.schedule_type = 'DIGEST' AND sch.reference_id = s.id AND sch.status = 'PENDING'
       )`
  );
  return rows;
}

/**
 * Scoped by software_id (migration 023) when the subscription has one - a genuine
 * cross-product leak fix: previously this swept EVERY event for the tenant+org+user since
 * `since`, so a user with only a CRM digest subscription would have their HRMS events (or any
 * other software's) mixed into that one digest. A NULL-software subscription (rare, only
 * possible if ever created directly against the DB - the routes now require software_id on
 * create) is treated as a deliberate cross-software digest and still collects everything, same
 * nullable-means-platform-wide convention as preferences (migration 022).
 */
export async function collectDigestEvents({ tenantId, organizationId, softwareId, userId, since }) {
  const conditions = ["tenant_id = $1", "organization_id = $2", "created_at >= $3", "payload -> 'recipients' @> $4::jsonb"];
  const values = [tenantId, organizationId, since, JSON.stringify([{ user_id: userId }])];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT * FROM notification_events WHERE ${conditions.join(" AND ")} ORDER BY created_at ASC`,
    values
  );
  return rows;
}

export async function markSubscriptionSent(id) {
  await db.query(
    `UPDATE notification_digest_subscriptions SET last_sent_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [id]
  );
}

// --- CRUD (hardening H7, software-scoped as of migration 023) ---

export async function listSubscriptions({ tenantId, organizationId, softwareId, userId }) {
  const conditions = ["tenant_id = $1", "organization_id = $2", "user_id = $3"];
  const values = [tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT * FROM notification_digest_subscriptions WHERE ${conditions.join(" AND ")} ORDER BY id`,
    values
  );
  return rows;
}

export async function getSubscriptionById({ tenantId, organizationId, softwareId, userId, id }) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3", "user_id = $4"];
  const values = [id, tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT * FROM notification_digest_subscriptions WHERE ${conditions.join(" AND ")}`,
    values
  );
  return rows[0] || null;
}

export async function createSubscription({
  tenantId,
  organizationId,
  softwareId,
  userId,
  digestCode,
  frequency,
  timezone = "UTC",
  preferredTime,
  preferredDayOfWeek,
  enabledChannels = ["IN_APP"]
}) {
  const { rows } = await db.query(
    `INSERT INTO notification_digest_subscriptions (
       tenant_id, organization_id, software_id, user_id, digest_code, frequency, timezone,
       preferred_time, preferred_day_of_week, enabled_channels, active
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE)
     ON CONFLICT (tenant_id, organization_id, user_id, COALESCE(software_id, ''), digest_code)
     DO UPDATE SET
       frequency = $6, timezone = $7, preferred_time = $8, preferred_day_of_week = $9,
       enabled_channels = $10, active = TRUE, updated_at = NOW()
     RETURNING *`,
    [
      tenantId,
      organizationId,
      softwareId ?? null,
      userId,
      digestCode,
      frequency,
      timezone,
      preferredTime ?? null,
      preferredDayOfWeek ?? null,
      JSON.stringify(enabledChannels)
    ]
  );
  return rows[0];
}

export async function updateSubscription({ tenantId, organizationId, softwareId, userId, id, fields }) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3", "user_id = $4"];
  const values = [id, tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }

  const setClauses = [];
  let idx = values.length + 1;

  const columnMap = {
    frequency: "frequency",
    timezone: "timezone",
    preferredTime: "preferred_time",
    preferredDayOfWeek: "preferred_day_of_week",
    enabledChannels: "enabled_channels",
    active: "active"
  };

  for (const [key, column] of Object.entries(columnMap)) {
    if (fields[key] === undefined) continue;
    setClauses.push(`${column} = $${idx}`);
    values.push(key === "enabledChannels" ? JSON.stringify(fields[key]) : fields[key]);
    idx += 1;
  }

  if (setClauses.length === 0) {
    return getSubscriptionById({ tenantId, organizationId, softwareId, userId, id });
  }

  const { rows } = await db.query(
    `UPDATE notification_digest_subscriptions
     SET ${setClauses.join(", ")}, updated_at = NOW()
     WHERE ${conditions.join(" AND ")}
     RETURNING *`,
    values
  );
  return rows[0] || null;
}

/** Soft-disable, matching this schema's convention (active flag) - never hard-deletes history. */
export async function deactivateSubscription({ tenantId, organizationId, softwareId, userId, id }) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3", "user_id = $4"];
  const values = [id, tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `UPDATE notification_digest_subscriptions
     SET active = FALSE, updated_at = NOW()
     WHERE ${conditions.join(" AND ")}
     RETURNING *`,
    values
  );
  return rows[0] || null;
}

// --- Admin (Digest Administration UI) ---

/**
 * Admin-wide browse across ALL users in scope - distinct from listSubscriptions above (which
 * requires a single userId, the end-user-facing "my subscriptions" contract). This is a real,
 * previously-missing capability: there was no way to answer "show me every digest subscription
 * for this tenant/org/software" without already knowing every user id. Every filter here is
 * optional (a Super Admin platform-wide view omits tenant/org/software), same convention as
 * analytics/dlq/deliveries. `channel` filters via JSONB containment (enabled_channels @> ["X"]).
 */
export async function listSubscriptionsForAdmin({ tenantId, organizationId, softwareId, enabled, frequency, timezone, channel, limit, cursor }) {
  const conditions = [];
  const values = [];
  let idx = 1;

  if (tenantId) {
    conditions.push(`s.tenant_id = $${idx}`);
    values.push(tenantId);
    idx += 1;
  }
  if (organizationId) {
    conditions.push(`s.organization_id = $${idx}`);
    values.push(organizationId);
    idx += 1;
  }
  if (softwareId) {
    conditions.push(`s.software_id = $${idx}`);
    values.push(softwareId);
    idx += 1;
  }
  if (enabled !== undefined) {
    conditions.push(`s.active = $${idx}`);
    values.push(enabled);
    idx += 1;
  }
  if (frequency) {
    conditions.push(`s.frequency = $${idx}`);
    values.push(frequency);
    idx += 1;
  }
  if (timezone) {
    conditions.push(`s.timezone = $${idx}`);
    values.push(timezone);
    idx += 1;
  }
  if (channel) {
    conditions.push(`s.enabled_channels @> $${idx}::jsonb`);
    values.push(JSON.stringify([channel]));
    idx += 1;
  }
  if (cursor) {
    conditions.push(`s.id < $${idx}`);
    values.push(cursor);
    idx += 1;
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  values.push(limit);

  const { rows } = await db.query(
    `SELECT s.*,
            (SELECT sch.run_at FROM notification_schedules sch
             WHERE sch.schedule_type = 'DIGEST' AND sch.reference_id = s.id AND sch.status = 'PENDING'
             ORDER BY sch.run_at ASC LIMIT 1) AS next_run_at,
            (SELECT sch.status FROM notification_schedules sch
             WHERE sch.schedule_type = 'DIGEST' AND sch.reference_id = s.id AND sch.status IN ('EXECUTED', 'FAILED')
             ORDER BY sch.executed_at DESC NULLS LAST, sch.id DESC LIMIT 1) AS last_run_status
     FROM notification_digest_subscriptions s
     ${where}
     ORDER BY s.id DESC
     LIMIT $${idx}`,
    values
  );
  return rows;
}

/** Admin-scoped single-subscription lookup - unlike getSubscriptionById above, does NOT require a userId (the admin browsing by id may not already know it). Same nullable-scope convention as listSubscriptionsForAdmin. */
export async function getSubscriptionByIdForAdmin(id, { tenantId, organizationId, softwareId } = {}) {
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
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT * FROM notification_digest_subscriptions WHERE ${conditions.join(" AND ")}`,
    values
  );
  return rows[0] || null;
}

/** Execution history for one subscription, reusing the existing notification_schedules rows the scheduler already produces - no second scheduler/table. */
export async function getScheduleHistory(subscriptionId, { tenantId, organizationId }, limit = 20) {
  const conditions = ["schedule_type = 'DIGEST'", "reference_id = $1"];
  const values = [subscriptionId];
  if (tenantId) {
    conditions.push(`tenant_id = $${values.length + 1}`);
    values.push(tenantId);
  }
  if (organizationId) {
    conditions.push(`organization_id = $${values.length + 1}`);
    values.push(organizationId);
  }
  values.push(limit);
  const { rows } = await db.query(
    `SELECT id, run_at, status, claimed_at, executed_at, attempt_count, created_at
     FROM notification_schedules
     WHERE ${conditions.join(" AND ")}
     ORDER BY id DESC
     LIMIT $${values.length}`,
    values
  );
  return rows;
}
