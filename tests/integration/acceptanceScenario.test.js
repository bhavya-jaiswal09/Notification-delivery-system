import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";
import { createDispatchWorker } from "../../src/queues/workers/dispatchWorker.js";
import { claimAndPublishBatch } from "../../src/outbox/publisher.js";
import { recordHeartbeat, clearPresence } from "../../src/modules/presence/presence.service.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";
import { getOverview } from "../../src/modules/analytics/analytics.repository.js";

let request;
let dispatchWorker;

before(() => {
  request = supertest(createApp());
  dispatchWorker = createDispatchWorker();
});

beforeEach(async () => {
  await truncateAll();
  // Same reasoning as tests/integration/dispatchRetry.test.js: this file's dispatch worker
  // stays live across tests on a shared test Redis, so outbox row IDs (reset to 1 by
  // TRUNCATE ... RESTART IDENTITY) must not collide with another test file's leftover
  // BullMQ job history sharing the same deterministic jobId.
  const offset = Math.floor(Math.random() * 1_000_000) + 1;
  await db.query(`ALTER SEQUENCE notification_outbox_id_seq RESTART WITH ${offset}`);
});

after(async () => {
  await dispatchWorker.close();
  await closeAll();
});

function waitForRequestCount(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      const ok = await predicate();
      if (ok) return resolve(true);
      if (Date.now() - start > timeoutMs) return reject(new Error("Timed out waiting for expected DB state"));
      setTimeout(poll, 150);
    };
    poll();
  });
}

async function ingestEvent(overrides = {}, { softwareId } = {}) {
  const res = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders({ userId: 101, softwareId }), "X-Source-Service": "lead-service" })
    .send({
      event_id: `evt_accept_${Date.now()}_${Math.random()}`,
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      occurred_at: new Date().toISOString(),
      actor_user_id: 101,
      entity: { type: "lead", id: "981" },
      recipients: [{ user_id: 104 }],
      data: { lead_id: 981, lead_name: "Rahul Sharma" },
      ...overrides
    });
  assert.equal(res.status, 202);
  return res.body.data.event_id;
}

test("Final Acceptance Test - stage 1: event accepted -> request planned -> IN_APP created -> PUSH planned, then replayed after a simulated crash with no duplicates", async () => {
  const eventId = await ingestEvent();
  await claimAndPublishBatch(); // publishes the dispatch job

  await waitForRequestCount(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId]);
    return rows[0]?.status === "PROCESSED";
  });

  const { rows: requestRows } = await db.query("SELECT * FROM notification_requests WHERE event_id = $1", [eventId]);
  assert.equal(requestRows.length, 1);
  const request1 = requestRows[0];

  const { rows: deliveryRows } = await db.query("SELECT channel, status FROM notification_deliveries WHERE request_id = $1 ORDER BY channel", [request1.id]);
  assert.deepEqual(deliveryRows.map((d) => d.channel), ["IN_APP", "PUSH"]);

  // --- Simulate worker crash during orchestration: the dispatch worker is re-invoked for the
  // SAME event (as a retry would), reusing the exact planning function the real worker uses. ---
  const { planAndPersistForRecipient } = await import("../../src/orchestration/notificationPlanner.js");
  const { rows: eventRows } = await db.query("SELECT * FROM notification_events WHERE id = $1", [eventId]);
  await planAndPersistForRecipient({ event: eventRows[0], recipientUserId: 104 });

  const { rows: requestRowsAfterRetry } = await db.query("SELECT * FROM notification_requests WHERE event_id = $1", [eventId]);
  assert.equal(requestRowsAfterRetry.length, 1, "NO duplicate request after replay");
  assert.equal(requestRowsAfterRetry[0].id, request1.id);

  const { rows: deliveryRowsAfterRetry } = await db.query("SELECT id FROM notification_deliveries WHERE request_id = $1", [request1.id]);
  assert.equal(deliveryRowsAfterRetry.length, 2, "NO duplicate delivery after replay");

  const { rows: inAppRows } = await db.query("SELECT COUNT(*)::int AS count FROM in_app_notifications WHERE delivery_id = (SELECT id FROM notification_deliveries WHERE request_id = $1 AND channel = 'IN_APP')", [request1.id]);
  // In-app row not created yet at this point (channel worker hasn't run) - assert it's still exactly 0 or 1, never 2.
  assert.ok(inAppRows[0].count <= 1, "NO duplicate in-app row possible after replay");
});

test("Final Acceptance Test - stage 2: foreground presence suppresses PUSH while IN_APP still succeeds, event reaches PROCESSED, analytics reconcile", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });

  const eventId = await ingestEvent({ event_id: `evt_fg_${Date.now()}` }, { softwareId: "crm" });
  await claimAndPublishBatch();
  await waitForRequestCount(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId]);
    return rows[0]?.status === "PROCESSED";
  });

  const { rows: deliveries } = await db.query(
    `SELECT d.channel, d.status, d.suppression_reason FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     WHERE r.event_id = $1 ORDER BY d.channel`,
    [eventId]
  );
  const push = deliveries.find((d) => d.channel === "PUSH");
  const inApp = deliveries.find((d) => d.channel === "IN_APP");
  assert.equal(push.status, "SUPPRESSED");
  assert.equal(push.suppression_reason, "USER_FOREGROUND");
  assert.notEqual(inApp.status, "SUPPRESSED"); // IN_APP unaffected by presence

  // Run the in-app channel worker logic for real to prove it actually completes.
  const { rows: inAppDeliveryRow } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'IN_APP'`,
    [eventId]
  );
  await processDeliveryJob({ deliveryId: inAppDeliveryRow[0].id, rendered: {}, queueName: "notification-inapp" });
  const { rows: finalInApp } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [inAppDeliveryRow[0].id]);
  assert.equal(finalInApp[0].status, "SUCCEEDED");

  const overview = await getOverview({ tenantId: 12, organizationId: 4 });
  const { rows: rawDeliveryCount } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE tenant_id = 12 AND organization_id = 4");
  assert.equal(overview.deliveries_created, rawDeliveryCount[0].count); // analytics reconciles with source

  await clearPresence({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1" });
});

test("Final Acceptance Test - stage 3: PUSH succeeds when the adapter accepts it (no presence suppression)", async () => {
  const eventId = await ingestEvent({ event_id: `evt_success_${Date.now()}` });
  await claimAndPublishBatch();
  await waitForRequestCount(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId]);
    return rows[0]?.status === "PROCESSED";
  });

  const { rows: pushDeliveryRow } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'PUSH'`,
    [eventId]
  );
  const fakeSuccessAdapter = {
    async dispatch() {
      return { success: true, externalReference: "fake-fcm-id" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };
  await processDeliveryJob({ deliveryId: pushDeliveryRow[0].id, rendered: {}, queueName: "notification-push", adapterOverride: fakeSuccessAdapter });

  const { rows } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [pushDeliveryRow[0].id]);
  assert.equal(rows[0].status, "SUCCEEDED");
});

test("Final Acceptance Test - stage 4: a temporary push failure retries with bounded backoff, then a permanent failure lands in DLQ", async () => {
  const eventId = await ingestEvent({ event_id: `evt_retry_${Date.now()}` });
  await claimAndPublishBatch();
  await waitForRequestCount(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId]);
    return rows[0]?.status === "PROCESSED";
  });

  const { rows: pushDeliveryRow } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'PUSH'`,
    [eventId]
  );
  const deliveryId = pushDeliveryRow[0].id;

  // Attempt 1: RETRYABLE failure.
  const flakyAdapter = {
    async dispatch() {
      return { success: false, errorClass: "RETRYABLE", errorCode: "messaging/server-unavailable", safeErrorMessage: "temporary" };
    },
    classifyError: () => ({ errorClass: "RETRYABLE", errorCode: "messaging/server-unavailable", safeErrorMessage: "temporary" })
  };
  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-push", adapterOverride: flakyAdapter });

  const { rows: afterAttempt1 } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [deliveryId]);
  assert.equal(afterAttempt1[0].status, "RETRY_WAIT");

  const { rows: attempt1Row } = await db.query(
    "SELECT attempt_number, error_class, next_retry_at FROM notification_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number",
    [deliveryId]
  );
  assert.equal(attempt1Row.length, 1);
  assert.equal(attempt1Row[0].error_class, "RETRYABLE");
  assert.ok(attempt1Row[0].next_retry_at, "bounded backoff delay was computed and recorded");

  // Attempt 2: the "retry" succeeds this time - proves retry-then-recover works end to end.
  const recoveredAdapter = {
    async dispatch() {
      return { success: true, externalReference: "recovered-after-retry" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };
  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-push", adapterOverride: recoveredAdapter });
  const { rows: afterRecovery } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [deliveryId]);
  assert.equal(afterRecovery[0].status, "SUCCEEDED");

  // --- Separately: a delivery that fails TERMINALLY goes straight to DLQ, never endlessly retried. ---
  const eventId2 = await ingestEvent({ event_id: `evt_terminal_${Date.now()}` });
  await claimAndPublishBatch();
  await waitForRequestCount(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId2]);
    return rows[0]?.status === "PROCESSED";
  });
  const { rows: pushDeliveryRow2 } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'PUSH'`,
    [eventId2]
  );
  const terminalAdapter = {
    async dispatch() {
      return { success: false, errorClass: "TERMINAL", errorCode: "PUSH_TOKEN_INVALID", safeErrorMessage: "permanently invalid" };
    },
    classifyError: () => ({ errorClass: "TERMINAL", errorCode: "PUSH_TOKEN_INVALID", safeErrorMessage: "permanently invalid" })
  };
  await processDeliveryJob({ deliveryId: pushDeliveryRow2[0].id, rendered: {}, queueName: "notification-push", adapterOverride: terminalAdapter });

  const { rows: terminalStatus } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [pushDeliveryRow2[0].id]);
  assert.equal(terminalStatus[0].status, "DLQ");

  const { rows: dlqRecord } = await db.query("SELECT failure_category, attempt_count FROM notification_dlq_records WHERE delivery_id = $1", [pushDeliveryRow2[0].id]);
  assert.equal(dlqRecord[0].failure_category, "TERMINAL");
  assert.equal(dlqRecord[0].attempt_count, 1); // no wasted retries on a permanent failure
});
