import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

async function insertOutboxRow({ status = "PENDING", queueName = "notification-dispatch", claimedAt = null, createdAt = null }) {
  const { rows } = await db.query(
    `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status, claimed_at, created_at)
     VALUES ('notification_event', 1, 'test.event', $1, '{}'::jsonb, $2, $3, COALESCE($4, NOW()))
     RETURNING *`,
    [queueName, status, claimedAt, createdAt]
  );
  return rows[0];
}

async function insertSchedule({ status = "PENDING", runAt = new Date(), claimedAt = null, scheduleType = "DIGEST" }) {
  const { rows } = await db.query(
    `INSERT INTO notification_schedules (tenant_id, organization_id, schedule_type, reference_id, run_at, status, claimed_at)
     VALUES (12, 4, $1, 1, $2, $3, $4)
     RETURNING *`,
    [scheduleType, runAt, status, claimedAt]
  );
  return rows[0];
}

test("GET /internal/queue-health includes BullMQ waiting/active/delayed/failed per queue", async () => {
  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  const dispatchQueue = res.body.data.queues["notification-dispatch"];
  assert.ok(dispatchQueue);
  assert.ok("waiting" in dispatchQueue);
  assert.ok("active" in dispatchQueue);
  assert.ok("delayed" in dispatchQueue);
  assert.ok("failed" in dispatchQueue);
  assert.ok("oldest_waiting_job_age_ms" in dispatchQueue);
});

test("GET /internal/queue-health reports outbox backlog with the oldest pending row per queue", async () => {
  await insertOutboxRow({ status: "PENDING", queueName: "notification-dispatch", createdAt: new Date(Date.now() - 60_000) });
  await insertOutboxRow({ status: "PENDING", queueName: "notification-dispatch", createdAt: new Date() });
  await insertOutboxRow({ status: "PUBLISHED", queueName: "notification-dispatch" });

  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  const backlog = res.body.data.outbox_backlog.find((b) => b.queue_name === "notification-dispatch");
  assert.equal(backlog.pending, 2);
  assert.ok(backlog.oldest);
});

test("GET /internal/queue-health reports the open DLQ count", async () => {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (12, 4, 104, 'crm.lead.assigned', '{}') RETURNING id`
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, 12, 4, 104, 'PUSH', 'FAILED_TERMINAL', '{}') RETURNING id`,
    [reqRows[0].id]
  );
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, last_error_safe, attempt_count, first_failed_at, last_failed_at)
     VALUES ($1, 'PUSH', 'INVALID_TOKEN', 'TERMINAL', 'Invalid token', 1, NOW(), NOW())`,
    [delRows[0].id]
  );

  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  assert.equal(res.body.data.dlq_open_count, 1);
});

test("GET /internal/queue-health flags an outbox row CLAIMED past the stale-claim window as a stuck job", async () => {
  await insertOutboxRow({ status: "CLAIMED", claimedAt: new Date(Date.now() - 120_000) }); // 2 minutes ago, past the 60s window
  await insertOutboxRow({ status: "CLAIMED", claimedAt: new Date() }); // freshly claimed, not stuck yet

  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  assert.equal(res.body.data.stuck_jobs.outbox_claimed_count, 1);
});

test("GET /internal/queue-health flags a schedule CLAIMED past its stale window as a stuck job", async () => {
  await insertSchedule({ status: "CLAIMED", claimedAt: new Date(Date.now() - 600_000) }); // 10 minutes ago, past the 300s window
  await insertSchedule({ status: "CLAIMED", claimedAt: new Date() });

  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  assert.equal(res.body.data.stuck_jobs.schedules_claimed_count, 1);
});

test("GET /internal/queue-health reports scheduler health as healthy (no overdue PENDING schedules) when the scheduler is keeping up", async () => {
  await insertSchedule({ status: "PENDING", runAt: new Date(Date.now() + 60_000) }); // due in the future, not overdue

  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  assert.equal(res.body.data.scheduler.overdue_pending_count, 0);
  assert.equal(res.body.data.scheduler.oldest_overdue_age_ms, null);
});

test("GET /internal/queue-health surfaces an overdue PENDING schedule's age as scheduler degradation", async () => {
  await insertSchedule({ status: "PENDING", runAt: new Date(Date.now() - 300_000) }); // 5 minutes overdue

  const res = await request.get("/internal/queue-health").set(AUTH_HEADERS);
  assert.equal(res.body.data.scheduler.overdue_pending_count, 1);
  assert.ok(res.body.data.scheduler.oldest_overdue_age_ms >= 290_000);
});
