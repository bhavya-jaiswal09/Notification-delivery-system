import db from "../../config/database.js";

/**
 * Atomic upsert (code review fix - see migration 027's own comment for the real duplicate-
 * schedule race this closes): a single INSERT ... ON CONFLICT DO NOTHING against the partial
 * unique index (schedule_type, reference_id) WHERE status='PENDING' - the database itself is
 * the single point of truth for "does a PENDING schedule already exist," never a separate
 * SELECT-then-INSERT that two concurrent callers could both pass. When the INSERT is the one
 * that loses the race (RETURNING gives nothing), a follow-up SELECT fetches the row the winner
 * created - functionally identical to before for the caller, but genuinely race-free now.
 */
export async function upsertPendingSchedule({ tenantId, organizationId, scheduleType, referenceId, runAt, payload }) {
  const { rows } = await db.query(
    `INSERT INTO notification_schedules (tenant_id, organization_id, schedule_type, reference_id, run_at, payload, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
     ON CONFLICT (schedule_type, reference_id) WHERE status = 'PENDING' DO NOTHING
     RETURNING *`,
    [tenantId, organizationId, scheduleType, referenceId, runAt, payload ?? {}]
  );
  if (rows.length > 0) return rows[0];

  const { rows: existing } = await db.query(
    `SELECT * FROM notification_schedules WHERE schedule_type = $1 AND reference_id = $2 AND status = 'PENDING'`,
    [scheduleType, referenceId]
  );
  return existing[0];
}

export async function claimDueSchedules(limit = 20) {
  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT * FROM notification_schedules
       WHERE status = 'PENDING' AND run_at <= NOW()
       ORDER BY run_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit]
    );
    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.id);
    await client.query(
      `UPDATE notification_schedules SET status = 'CLAIMED', claimed_at = NOW() WHERE id = ANY($1::bigint[])`,
      [ids]
    );
    return rows;
  });
}

export async function markScheduleExecuted(id) {
  await db.query(
    `UPDATE notification_schedules SET status = 'EXECUTED', executed_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [id]
  );
}

export async function markScheduleFailed(id) {
  await db.query(
    `UPDATE notification_schedules SET status = 'FAILED', attempt_count = attempt_count + 1, updated_at = NOW() WHERE id = $1`,
    [id]
  );
}
