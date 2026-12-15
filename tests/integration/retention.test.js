import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, truncateAll, closeAll } from "./helpers.js";
import { env } from "../../src/config/env.js";
import db from "../../src/config/database.js";
import {
  deletePushAttemptsOlderThan,
  deleteResolvedDlqRecordsOlderThan,
  deleteDeliveryAttemptsOlderThan,
  deleteOrphanableDeliveriesOlderThan,
  deleteOrphanableRequestsOlderThan,
  deleteOrphanableEventsOlderThan,
  deleteReadNotificationsOlderThan,
  deleteNeverReadNotificationsOlderThan
} from "../../src/modules/retention/retention.repository.js";
import { runRetentionCleanup, maybeRunRetentionCleanup, forceRunRetentionCleanup, getRetentionPolicy } from "../../src/modules/retention/retention.service.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

function daysAgoDate(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function seedEvent({ createdAt = new Date(), eventCode = "crm.lead.assigned" } = {}) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status, created_at)
     VALUES (12, 4, $1, $2, 1, 'lead-service', '{}'::jsonb, 'PROCESSED', $3) RETURNING *`,
    [`evt_ret_${Date.now()}_${Math.random()}`, eventCode, createdAt]
  );
  return rows[0];
}

async function seedRequest({ eventId = null, createdAt = new Date() } = {}) {
  const { rows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_id, event_code, data, created_at)
     VALUES (12, 4, 104, $1, 'crm.lead.assigned', '{}', $2) RETURNING *`,
    [eventId, createdAt]
  );
  return rows[0];
}

async function seedDelivery({ requestId, channel = "PUSH", createdAt = new Date() } = {}) {
  const { rows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, created_at)
     VALUES ($1, 12, 4, 104, $2, 'SUCCEEDED', $3) RETURNING *`,
    [requestId, channel, createdAt]
  );
  return rows[0];
}

beforeEach(() => {
  // Every test in this file controls retention windows explicitly rather than trusting
  // whatever .env.test happens to default to.
  env.retentionEventsDays = 90;
  env.retentionDeliveryAttemptsDays = 90;
  env.retentionAnalyticsRawDays = 90;
  env.retentionReadNotificationsDays = 180;
  env.retentionUnreadNotificationsDays = 365;
  env.retentionDlqAfterResolutionDays = 30;
  env.retentionBatchSize = 5000;
});

// --- Per-table age-cutoff correctness ---

test("deleteReadNotificationsOlderThan deletes only READ notifications past the cutoff, never unread ones regardless of age", async () => {
  // One in_app_notifications row per delivery (uq_in_app_notifications_delivery_id, migration 018) - a separate delivery per notification, matching the real 1:1 relationship.
  const request1 = await seedRequest();
  const deliveryA = await seedDelivery({ requestId: request1.id });
  const deliveryB = await seedDelivery({ requestId: request1.id, channel: "EMAIL" });
  const deliveryC = await seedDelivery({ requestId: request1.id, channel: "IN_APP" });
  await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, user_id, notification_request_id, delivery_id, title, read_at, created_at)
     VALUES (12, 4, 104, $1, $2, 'old read', $3, $3)`,
    [request1.id, deliveryA.id, daysAgoDate(200)]
  );
  await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, user_id, notification_request_id, delivery_id, title, read_at, created_at)
     VALUES (12, 4, 104, $1, $2, 'recent read', $3, $3)`,
    [request1.id, deliveryB.id, daysAgoDate(5)]
  );
  await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, user_id, notification_request_id, delivery_id, title, read_at, created_at)
     VALUES (12, 4, 104, $1, $2, 'old unread', NULL, $3)`,
    [request1.id, deliveryC.id, daysAgoDate(200)]
  );

  const deleted = await deleteReadNotificationsOlderThan(daysAgoDate(180), 5000);
  assert.equal(deleted, 1);

  const { rows } = await db.query("SELECT title FROM in_app_notifications ORDER BY title");
  assert.deepEqual(rows.map((r) => r.title), ["old unread", "recent read"]);
});

test("deleteNeverReadNotificationsOlderThan deletes only unread notifications past its own (longer) cutoff", async () => {
  const request1 = await seedRequest();
  const delivery1 = await seedDelivery({ requestId: request1.id });
  await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, user_id, notification_request_id, delivery_id, title, read_at, created_at)
     VALUES (12, 4, 104, $1, $2, 'old unread', NULL, $3)`,
    [request1.id, delivery1.id, daysAgoDate(400)]
  );

  const deleted = await deleteNeverReadNotificationsOlderThan(daysAgoDate(365), 5000);
  assert.equal(deleted, 1);
});

test("deletePushAttemptsOlderThan and deleteDeliveryAttemptsOlderThan respect their own cutoff", async () => {
  const request1 = await seedRequest();
  const delivery1 = await seedDelivery({ requestId: request1.id });
  const { rows: oldAttempt } = await db.query(
    `INSERT INTO notification_delivery_attempts (delivery_id, attempt_number, success, created_at)
     VALUES ($1, 1, true, $2) RETURNING id`,
    [delivery1.id, daysAgoDate(100)]
  );
  const { rows: recentAttempt } = await db.query(
    `INSERT INTO notification_delivery_attempts (delivery_id, attempt_number, success, created_at)
     VALUES ($1, 2, true, $2) RETURNING id`,
    [delivery1.id, daysAgoDate(5)]
  );
  await db.query(
    `INSERT INTO notification_push_attempts (delivery_id, delivery_attempt_id, device_id, push_token, success, created_at)
     VALUES ($1, $2, 'dev1', 'tok1', true, $3)`,
    [delivery1.id, oldAttempt[0].id, daysAgoDate(100)]
  );

  const pushDeleted = await deletePushAttemptsOlderThan(daysAgoDate(90), 5000);
  assert.equal(pushDeleted, 1);

  const attemptsDeleted = await deleteDeliveryAttemptsOlderThan(daysAgoDate(90), 5000);
  assert.equal(attemptsDeleted, 1);

  const { rows } = await db.query("SELECT id FROM notification_delivery_attempts");
  assert.deepEqual(rows.map((r) => r.id), recentAttempt.map((r) => r.id));
});

test("deleteResolvedDlqRecordsOlderThan deletes only RESOLVED records past resolved_at + retention - OPEN/REDRIVEN are never touched regardless of age", async () => {
  const request1 = await seedRequest();
  const delivery1 = await seedDelivery({ requestId: request1.id });
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, attempt_count, first_failed_at, last_failed_at, status, resolved_at)
     VALUES ($1, 'PUSH', 'X', 'TERMINAL', 1, NOW(), NOW(), 'RESOLVED', $2)`,
    [delivery1.id, daysAgoDate(40)]
  );
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, attempt_count, first_failed_at, last_failed_at, status, resolved_at)
     VALUES ($1, 'PUSH', 'X', 'TERMINAL', 1, NOW(), NOW(), 'OPEN', NULL)`,
    [delivery1.id]
  );

  const deleted = await deleteResolvedDlqRecordsOlderThan(daysAgoDate(30), 5000);
  assert.equal(deleted, 1);

  const { rows } = await db.query("SELECT status FROM notification_dlq_records");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "OPEN");
});

// --- Dependency safety: a parent is never deleted while a dependent still exists ---

test("an old delivery is NOT deleted while it still has an OPEN (unresolved) DLQ record, even though the delivery itself is past its own retention window", async () => {
  const request1 = await seedRequest({ createdAt: daysAgoDate(100) });
  const delivery1 = await seedDelivery({ requestId: request1.id, createdAt: daysAgoDate(100) });
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, attempt_count, first_failed_at, last_failed_at, status)
     VALUES ($1, 'PUSH', 'X', 'TERMINAL', 1, NOW(), NOW(), 'OPEN')`,
    [delivery1.id]
  );

  const deleted = await deleteOrphanableDeliveriesOlderThan(daysAgoDate(90), 5000);
  assert.equal(deleted, 0);

  const { rows } = await db.query("SELECT id FROM notification_deliveries");
  assert.equal(rows.length, 1);
});

test("once the DLQ record is resolved and past ITS OWN retention, the delivery becomes eligible for deletion on a later run", async () => {
  const request1 = await seedRequest({ createdAt: daysAgoDate(100) });
  const delivery1 = await seedDelivery({ requestId: request1.id, createdAt: daysAgoDate(100) });
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, attempt_count, first_failed_at, last_failed_at, status, resolved_at)
     VALUES ($1, 'PUSH', 'X', 'TERMINAL', 1, NOW(), NOW(), 'RESOLVED', $2)`,
    [delivery1.id, daysAgoDate(40)]
  );

  // Step order matters: DLQ cleanup must run first (real service does this).
  await deleteResolvedDlqRecordsOlderThan(daysAgoDate(30), 5000);
  const deleted = await deleteOrphanableDeliveriesOlderThan(daysAgoDate(90), 5000);
  assert.equal(deleted, 1);
});

test("an old delivery is NOT deleted while a still-unread, not-yet-expired in_app_notification references it - even though the delivery's own 90-day window has passed", async () => {
  const request1 = await seedRequest({ createdAt: daysAgoDate(100) });
  const delivery1 = await seedDelivery({ requestId: request1.id, createdAt: daysAgoDate(100) });
  await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, user_id, notification_request_id, delivery_id, title, read_at, created_at)
     VALUES (12, 4, 104, $1, $2, 'still relevant', NULL, $3)`,
    [request1.id, delivery1.id, daysAgoDate(10)]
  );

  const deleted = await deleteOrphanableDeliveriesOlderThan(daysAgoDate(90), 5000);
  assert.equal(deleted, 0, "read-notification retention (180d/365d unread) genuinely outlives analytics-raw retention (90d) by design");
});

test("an old request is NOT deleted while it still has a delivery referencing it", async () => {
  const request1 = await seedRequest({ createdAt: daysAgoDate(100) });
  await seedDelivery({ requestId: request1.id, createdAt: daysAgoDate(100) });

  const deleted = await deleteOrphanableRequestsOlderThan(daysAgoDate(90), 5000);
  assert.equal(deleted, 0);
});

test("an old event is NOT deleted while a request still references it", async () => {
  const event1 = await seedEvent({ createdAt: daysAgoDate(100) });
  await seedRequest({ eventId: event1.id, createdAt: daysAgoDate(100) });

  const deleted = await deleteOrphanableEventsOlderThan(daysAgoDate(90), 5000);
  assert.equal(deleted, 0);
});

// --- Batching ---

test("deletion is batched - more rows than the batch size are still fully deleted across multiple batches", async () => {
  const request1 = await seedRequest();
  const delivery1 = await seedDelivery({ requestId: request1.id });
  for (let i = 0; i < 25; i += 1) {
    await db.query(
      `INSERT INTO notification_push_attempts (delivery_id, device_id, push_token, success, created_at)
       VALUES ($1, $2, $3, true, $4)`,
      [delivery1.id, `dev-${i}`, `tok-${i}`, daysAgoDate(100)]
    );
  }

  const deleted = await deletePushAttemptsOlderThan(daysAgoDate(90), 10); // batch size 10, 25 rows
  assert.equal(deleted, 25);

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_push_attempts");
  assert.equal(rows[0].count, 0);
});

// --- Full end-to-end topological correctness ---

test("runRetentionCleanup() cleanly deletes a full old, fully-resolved tree end to end with no FK violations, in the correct dependency order", async () => {
  const event1 = await seedEvent({ createdAt: daysAgoDate(100) });
  const request1 = await seedRequest({ eventId: event1.id, createdAt: daysAgoDate(100) });
  const delivery1 = await seedDelivery({ requestId: request1.id, createdAt: daysAgoDate(100) });
  const { rows: attemptRows } = await db.query(
    `INSERT INTO notification_delivery_attempts (delivery_id, attempt_number, success, created_at) VALUES ($1, 1, true, $2) RETURNING id`,
    [delivery1.id, daysAgoDate(100)]
  );
  await db.query(
    `INSERT INTO notification_push_attempts (delivery_id, delivery_attempt_id, device_id, push_token, success, created_at)
     VALUES ($1, $2, 'dev1', 'tok1', true, $3)`,
    [delivery1.id, attemptRows[0].id, daysAgoDate(100)]
  );
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, attempt_count, first_failed_at, last_failed_at, status, resolved_at)
     VALUES ($1, 'PUSH', 'X', 'TERMINAL', 1, NOW(), NOW(), 'RESOLVED', $2)`,
    [delivery1.id, daysAgoDate(40)]
  );
  await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, user_id, notification_request_id, delivery_id, title, read_at, created_at)
     VALUES (12, 4, 104, $1, $2, 'old and read', $3, $3)`,
    [request1.id, delivery1.id, daysAgoDate(200)]
  );

  const { summary } = await runRetentionCleanup();
  for (const [table, result] of Object.entries(summary)) {
    assert.equal(result.error, undefined, `${table} step failed: ${result.error}`);
  }

  const counts = await Promise.all(
    ["notification_events", "notification_requests", "notification_deliveries", "notification_delivery_attempts", "notification_push_attempts", "notification_dlq_records", "in_app_notifications"].map(
      async (table) => (await db.query(`SELECT COUNT(*)::int AS count FROM ${table}`)).rows[0].count
    )
  );
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 0, 0], "every row in the tree was deleted, in dependency-safe order, with no FK violation");
});

test("runRetentionCleanup() leaves a recent tree (nothing past any cutoff) completely untouched", async () => {
  const event1 = await seedEvent();
  const request1 = await seedRequest({ eventId: event1.id });
  await seedDelivery({ requestId: request1.id });

  await runRetentionCleanup();

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 1);
});

// --- Scheduling gate ---

test("maybeRunRetentionCleanup only actually runs once per RETENTION_INTERVAL_HOURS - a second call within the window is a no-op", async () => {
  env.retentionIntervalHours = 24;
  const first = await maybeRunRetentionCleanup();
  assert.ok(first);
  const second = await maybeRunRetentionCleanup();
  assert.equal(second, null);
});

test("forceRunRetentionCleanup always runs regardless of the interval, and updates the tracked last-run state", async () => {
  env.retentionIntervalHours = 24;
  await maybeRunRetentionCleanup();
  const forced = await forceRunRetentionCleanup();
  assert.ok(forced);
  // The scheduled path immediately after a forced run should see the clock as freshly reset, not overdue.
  const immediatelyAfter = await maybeRunRetentionCleanup();
  assert.equal(immediatelyAfter, null);
});

// --- Admin routes ---

test("GET /internal/retention/status returns the policy and pending-deletion preview counts", async () => {
  const event1 = await seedEvent({ createdAt: daysAgoDate(100) });
  await seedRequest({ eventId: event1.id, createdAt: daysAgoDate(100) });

  const res = await request.get("/internal/retention/status").set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.policy, getRetentionPolicy());
  assert.ok(res.body.data.pending_deletion_counts);
  // last_run reflects whatever the LAST run in this process was (module-level state, by
  // design - see retention.service.js's own comment) - other tests in this same file may
  // have already run one, so this only checks the field's presence/shape, never a specific
  // null-vs-populated state that would make this test depend on execution order.
  assert.ok(res.body.data.last_run === null || typeof res.body.data.last_run.ranAt === "string");
});

test("GET /internal/retention/status reflects a real pending deletion (an old, orphanable event)", async () => {
  await seedEvent({ createdAt: daysAgoDate(100) }); // no request references it - genuinely orphanable

  const res = await request.get("/internal/retention/status").set(AUTH_HEADERS);
  assert.equal(res.body.data.pending_deletion_counts.notification_events, 1);
});

test("POST /internal/retention/run actually deletes eligible rows and returns a summary, then GET /status reflects the completed run", async () => {
  await seedEvent({ createdAt: daysAgoDate(100) });

  const runRes = await request.post("/internal/retention/run").set(AUTH_HEADERS);
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.data.summary.notification_events.deleted, 1);

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 0);

  const statusRes = await request.get("/internal/retention/status").set(AUTH_HEADERS);
  assert.ok(statusRes.body.data.last_run);
  assert.equal(statusRes.body.data.last_run.summary.notification_events.deleted, 1);
});

test("the retention routes require the static internal token, same as every other /internal/* route", async () => {
  const res = await request.get("/internal/retention/status");
  assert.equal(res.status, 401);
});
