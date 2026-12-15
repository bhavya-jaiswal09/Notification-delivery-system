import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { getRedisConnection } from "../../src/config/redis.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

async function seedFailedDelivery({ status = "FAILED_TERMINAL", channel = "PUSH", tenantId = 12, organizationId = 4, failureCategory = "TERMINAL", renderedSnapshot = null } = {}) {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES ($1, $2, 104, 'crm.lead.assigned', '{}') RETURNING id`,
    [tenantId, organizationId]
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, $2, $3, 104, $4, $5, $6) RETURNING *`,
    [reqRows[0].id, tenantId, organizationId, channel, status, renderedSnapshot ? JSON.stringify(renderedSnapshot) : "{}"]
  );
  const { rows } = await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, last_error_safe, attempt_count, first_failed_at, last_failed_at)
     VALUES ($1, $2, 'CHANNEL_NOT_CONFIGURED', $3, 'FCM not configured', 1, NOW(), NOW())
     RETURNING *`,
    [delRows[0].id, channel, failureCategory]
  );
  return { delivery: delRows[0], dlqRecord: rows[0] };
}

test("redrive is refused when the underlying delivery already succeeded (never resend a success)", async () => {
  const { dlqRecord } = await seedFailedDelivery({ status: "SUCCEEDED" });

  const res = await request
    .post(`/internal/dlq/${dlqRecord.id}/redrive`)
    .set(tenantHeaders({ userId: 101 }));

  assert.equal(res.status, 409);
  assert.match(res.body.message, /already succeeded/i);
});

test("redrive validates the channel is currently configured before requeueing", async () => {
  const { dlqRecord } = await seedFailedDelivery({ status: "FAILED_TERMINAL", channel: "PUSH" });

  // PUSH/FCM is not configured in this test environment - redrive must refuse, not silently drop.
  const res = await request
    .post(`/internal/dlq/${dlqRecord.id}/redrive`)
    .set(tenantHeaders({ userId: 101 }));

  assert.equal(res.status, 409);
  assert.match(res.body.message, /not currently configured/i);

  const { rows } = await db.query("SELECT status, redrive_count FROM notification_dlq_records WHERE id = $1", [dlqRecord.id]);
  assert.equal(rows[0].status, "OPEN"); // unchanged - redrive did not proceed
  assert.equal(rows[0].redrive_count, 0);
});

test("redrive on a non-OPEN record is rejected", async () => {
  const { dlqRecord } = await seedFailedDelivery();
  await db.query("UPDATE notification_dlq_records SET status = 'RESOLVED' WHERE id = $1", [dlqRecord.id]);

  const res = await request
    .post(`/internal/dlq/${dlqRecord.id}/redrive`)
    .set(tenantHeaders({ userId: 101 }));
  assert.equal(res.status, 409);
});

test("resolve stores audit fields (resolution note, resolved_at)", async () => {
  const { dlqRecord } = await seedFailedDelivery();

  const res = await request
    .post(`/internal/dlq/${dlqRecord.id}/resolve`)
    .set(tenantHeaders({ userId: 101 }))
    .send({ resolution_note: "Manually verified with the customer, no send needed" });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, "RESOLVED");
  assert.ok(res.body.data.resolved_at);
  assert.equal(res.body.data.resolution_note, "Manually verified with the customer, no send needed");
});

// --- Scope isolation (closes a real pre-existing gap: this module never filtered by tenant) ---

test("GET /internal/dlq scoped to one tenant never lists another tenant's records", async () => {
  await seedFailedDelivery({ tenantId: 12, organizationId: 4 });
  await seedFailedDelivery({ tenantId: 999, organizationId: 1 });

  const res = await request.get("/internal/dlq").set(tenantHeaders({ tenantId: 12, organizationId: 4 }));
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].tenant_id, 12);
});

test("GET /internal/dlq/:id 404s (not leaks) a record that belongs to a different tenant", async () => {
  const { dlqRecord } = await seedFailedDelivery({ tenantId: 999, organizationId: 1 });

  const res = await request.get(`/internal/dlq/${dlqRecord.id}`).set(tenantHeaders({ tenantId: 12, organizationId: 4 }));
  assert.equal(res.status, 404);
});

test("POST /:id/redrive 404s (never operates on) a record outside the caller's scope", async () => {
  const { dlqRecord } = await seedFailedDelivery({ tenantId: 999, organizationId: 1, channel: "IN_APP" });

  const res = await request.post(`/internal/dlq/${dlqRecord.id}/redrive`).set(tenantHeaders({ tenantId: 12, organizationId: 4, userId: 101 }));
  assert.equal(res.status, 404);

  const { rows } = await db.query("SELECT status FROM notification_dlq_records WHERE id = $1", [dlqRecord.id]);
  assert.equal(rows[0].status, "OPEN"); // untouched
});

test("a platform-wide caller (no tenant/org headers) sees every tenant's DLQ records", async () => {
  await seedFailedDelivery({ tenantId: 12, organizationId: 4 });
  await seedFailedDelivery({ tenantId: 999, organizationId: 1 });

  const res = await request.get("/internal/dlq").set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 2);
});

// --- Happy-path redrive (IN_APP has no external dependency, so it's "configured" in every environment) ---

test("a successful single redrive enqueues a real BullMQ job on the same queue the normal pipeline uses, and flips status to REDRIVEN", async () => {
  const { dlqRecord, delivery } = await seedFailedDelivery({ channel: "IN_APP", status: "FAILED_TERMINAL", failureCategory: "RETRYABLE" });

  const res = await request.post(`/internal/dlq/${dlqRecord.id}/redrive`).set(tenantHeaders({ userId: 101 }));
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, "REDRIVEN");
  assert.equal(res.body.data.redrive_count, 1);
  assert.equal(res.body.data.redriven_by, 101);

  const redis = getRedisConnection();
  const jobKey = `bull:notification-inapp:notification-delivery-${delivery.id}-redrive-1`;
  const jobExists = await redis.exists(jobKey);
  assert.equal(jobExists, 1); // the exact same queue/job-id scheme deliveryProcessor.js's worker consumes
});

// --- Bounded, TERMINAL-aware bulk redrive ---

test("bulk redrive skips TERMINAL failures automatically, redrives RETRYABLE ones, and reports both", async () => {
  const terminal = await seedFailedDelivery({ channel: "IN_APP", failureCategory: "TERMINAL" });
  const retryable = await seedFailedDelivery({ channel: "IN_APP", failureCategory: "RETRYABLE" });

  const res = await request
    .post("/internal/dlq/bulk-redrive")
    .set(tenantHeaders({ userId: 101 }))
    .send({ ids: [terminal.dlqRecord.id, retryable.dlqRecord.id] });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.requested, 2);
  assert.equal(res.body.data.redriven, 1);
  assert.equal(res.body.data.skipped, 1);

  const byId = Object.fromEntries(res.body.data.results.map((r) => [r.id, r]));
  assert.equal(byId[terminal.dlqRecord.id].outcome, "SKIPPED_TERMINAL");
  assert.equal(byId[retryable.dlqRecord.id].outcome, "REDRIVEN");

  const { rows } = await db.query("SELECT status FROM notification_dlq_records WHERE id = $1", [terminal.dlqRecord.id]);
  assert.equal(rows[0].status, "OPEN"); // never touched
});

test("bulk redrive reports NOT_FOUND for an id outside the caller's scope, without touching it", async () => {
  const { dlqRecord } = await seedFailedDelivery({ tenantId: 999, organizationId: 1, channel: "IN_APP", failureCategory: "RETRYABLE" });

  const res = await request
    .post("/internal/dlq/bulk-redrive")
    .set(tenantHeaders({ tenantId: 12, organizationId: 4, userId: 101 }))
    .send({ ids: [dlqRecord.id] });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.not_found, 1);
  assert.equal(res.body.data.results[0].outcome, "NOT_FOUND");

  const { rows } = await db.query("SELECT status FROM notification_dlq_records WHERE id = $1", [dlqRecord.id]);
  assert.equal(rows[0].status, "OPEN");
});

test("bulk redrive rejects more than the bound in one request", async () => {
  const ids = Array.from({ length: 26 }, (_, i) => i + 1);
  const res = await request.post("/internal/dlq/bulk-redrive").set(tenantHeaders({ userId: 101 })).send({ ids });
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "TOO_MANY_IDS");
});

test("bulk redrive rejects an empty ids array", async () => {
  const res = await request.post("/internal/dlq/bulk-redrive").set(tenantHeaders({ userId: 101 })).send({ ids: [] });
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "MISSING_IDS");
});

// --- Lifecycle trace ---

test("GET /:id/trace assembles the full event -> request -> delivery -> attempts -> dlq chain, redacting rendered content by default", async () => {
  const { dlqRecord, delivery } = await seedFailedDelivery({ renderedSnapshot: { title: "Lead assigned", body: "Rahul Sharma was assigned to you" } });
  await db.query(
    `INSERT INTO notification_delivery_attempts (delivery_id, attempt_number, completed_at, success, retryable, error_class, error_code, safe_error_message)
     VALUES ($1, 1, NOW(), FALSE, TRUE, 'RETRYABLE', 'messaging/server-unavailable', 'Temporary FCM delivery failure')`,
    [delivery.id]
  );

  const res = await request.get(`/internal/dlq/${dlqRecord.id}/trace`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.delivery.id, delivery.id);
  assert.equal(res.body.data.delivery.event_code, "crm.lead.assigned");
  assert.equal(res.body.data.attempts.length, 1);
  assert.equal(res.body.data.attempts[0].error_code, "messaging/server-unavailable");
  assert.equal(res.body.data.dlq_records.length, 1);
  assert.equal(res.body.data.dlq_records[0].id, dlqRecord.id);

  // Redacted by default - the rendered lead name never appears in the plain response.
  assert.notEqual(res.body.data.delivery.rendered_snapshot, null);
  assert.doesNotMatch(JSON.stringify(res.body.data.delivery.rendered_snapshot), /Rahul Sharma/);
});

test("GET /:id/trace?reveal=true shows the real rendered content", async () => {
  const { dlqRecord } = await seedFailedDelivery({ renderedSnapshot: { title: "Lead assigned", body: "Rahul Sharma was assigned to you" } });

  const res = await request.get(`/internal/dlq/${dlqRecord.id}/trace?reveal=true`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.match(JSON.stringify(res.body.data.delivery.rendered_snapshot), /Rahul Sharma/);
});

test("GET /internal/dlq list redacts rendered content by default (via the joined delivery row is NOT included in list rows - only /:id and /:id/trace expose delivery content)", async () => {
  await seedFailedDelivery({ renderedSnapshot: { title: "Lead assigned", body: "Rahul Sharma was assigned to you" } });
  const res = await request.get("/internal/dlq").set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.doesNotMatch(JSON.stringify(res.body.data), /Rahul Sharma/);
});
