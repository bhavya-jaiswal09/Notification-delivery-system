import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { env } from "../../src/config/env.js";
import db from "../../src/config/database.js";
import { claimAndPublishBatch } from "../../src/outbox/publisher.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";
import { createDispatchWorker } from "../../src/queues/workers/dispatchWorker.js";

let request;
let server;
let received = [];
let nextResponse;
let serverUrl;
let originalKey;
let dispatchWorker;

before(async () => {
  request = supertest(createApp());
  dispatchWorker = createDispatchWorker();
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, rawBody: Buffer.concat(chunks).toString() });
      const r = nextResponse || { status: 200, body: "ok" };
      res.writeHead(r.status);
      res.end(r.body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${server.address().port}`;

  originalKey = env.webhookSecretEncryptionKey;
  env.webhookSecretEncryptionKey = "unit-test-webhook-encryption-key-0123456789";
});

after(async () => {
  env.webhookSecretEncryptionKey = originalKey;
  await dispatchWorker.close();
  await new Promise((resolve) => server.close(resolve));
  await closeAll();
});

beforeEach(async () => {
  await truncateAll();
  received = [];
  nextResponse = null;
  const offset = Math.floor(Math.random() * 1_000_000) + 1;
  await db.query(`ALTER SEQUENCE notification_outbox_id_seq RESTART WITH ${offset}`);
});

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      if (await predicate()) return resolve(true);
      if (Date.now() - start > timeoutMs) return reject(new Error("Timed out waiting for expected DB state"));
      setTimeout(poll, 100);
    };
    poll();
  });
}

async function setPolicy(overrides = {}) {
  await request.put("/internal/policies").set(tenantHeaders()).send({
    event_code: "crm.lead.assigned",
    priority: "NORMAL",
    enabled: true,
    in_app_enabled: true,
    push_enabled: false,
    email_enabled: false,
    webhook_enabled: true,
    mandatory: false,
    ...overrides
  });
}

async function createEndpoint(overrides = {}) {
  const res = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send({
    event_code: "crm.lead.assigned",
    url: serverUrl,
    signing_secret: "a-real-signing-secret-value-here",
    timeout_ms: 5000,
    ...overrides
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

async function ingestEvent(overrides = {}, { softwareId } = {}) {
  const res = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders({ userId: 101, softwareId }), "X-Source-Service": "lead-service" })
    .send({
      event_id: `evt_webhook_${Date.now()}_${Math.random()}`,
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
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return res.body.data.event_id;
}

async function waitForProcessed(eventId) {
  await waitFor(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId]);
    return rows[0]?.status === "PROCESSED";
  });
}

test("event -> policy (webhook_enabled) -> WEBHOOK delivery is planned when an endpoint is configured", async () => {
  await setPolicy();
  await createEndpoint();

  const eventId = await ingestEvent();
  await claimAndPublishBatch();
  await waitForProcessed(eventId);

  const { rows } = await db.query(
    `SELECT d.* FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "CREATED");
});

test("no endpoint configured -> the delivery is created SUPPRESSED at planning time, never reaches a worker (no outbox row)", async () => {
  await setPolicy();
  // Deliberately no createEndpoint() call.

  const eventId = await ingestEvent();
  await claimAndPublishBatch();
  await waitForProcessed(eventId);

  const { rows } = await db.query(
    `SELECT d.status, d.suppression_reason FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "SUPPRESSED");
  assert.equal(rows[0].suppression_reason, "NO_WEBHOOK_ENDPOINT_CONFIGURED");
  assert.equal(received.length, 0);
});

test("a multi-recipient event fires the webhook exactly ONCE (once per event, not once per recipient)", async () => {
  await setPolicy();
  await createEndpoint();

  const eventId = await ingestEvent({ recipients: [{ user_id: 104 }, { user_id: 105 }, { user_id: 106 }] });
  await claimAndPublishBatch();
  await waitForProcessed(eventId);

  const { rows: webhookDeliveries } = await db.query(
    `SELECT d.id, d.recipient_user_id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  assert.equal(webhookDeliveries.length, 1, "exactly one WEBHOOK delivery for the whole event, regardless of recipient count");
  assert.equal(webhookDeliveries[0].recipient_user_id, 104); // attached to the first resolved recipient

  // Every recipient still gets their own IN_APP delivery - only WEBHOOK is deduplicated.
  const { rows: inAppDeliveries } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'IN_APP'`,
    [eventId]
  );
  assert.equal(inAppDeliveries.length, 3);
});

test("the real worker pipeline: a queued WEBHOOK delivery is signed, sent, and marked SUCCEEDED through processDeliveryJob", async () => {
  await setPolicy();
  await createEndpoint();

  const eventId = await ingestEvent();
  await claimAndPublishBatch();
  await waitForProcessed(eventId);

  const { rows } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  const deliveryId = rows[0].id;

  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-webhook" });

  const { rows: after } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [deliveryId]);
  assert.equal(after[0].status, "SUCCEEDED");

  assert.equal(received.length, 1);
  assert.ok(received[0].headers["x-webhook-signature"]);
  assert.equal(received[0].headers["x-webhook-id"], String(deliveryId));
  const body = JSON.parse(received[0].rawBody);
  assert.equal(body.event_code, "crm.lead.assigned");

  const { rows: attempts } = await db.query("SELECT attempt_number, success FROM notification_delivery_attempts WHERE delivery_id = $1", [deliveryId]);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].success, true);
});

test("a failing endpoint retries with bounded backoff through the shared retry pipeline (same engine as every other channel), then a terminal failure lands in the DLQ", async () => {
  await setPolicy();
  await createEndpoint();

  const eventId = await ingestEvent();
  await claimAndPublishBatch();
  await waitForProcessed(eventId);
  const { rows } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  const deliveryId = rows[0].id;

  nextResponse = { status: 503, body: "" }; // RETRYABLE
  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-webhook" });
  const { rows: afterRetryable } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [deliveryId]);
  assert.equal(afterRetryable[0].status, "RETRY_WAIT");

  nextResponse = { status: 400, body: "" }; // TERMINAL on the next attempt
  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-webhook" });
  const { rows: afterTerminal } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [deliveryId]);
  assert.equal(afterTerminal[0].status, "DLQ");

  const { rows: dlqRecords } = await db.query("SELECT failure_code, failure_category FROM notification_dlq_records WHERE delivery_id = $1", [deliveryId]);
  assert.equal(dlqRecords.length, 1);
  assert.equal(dlqRecords[0].failure_code, "WEBHOOK_HTTP_400");
  assert.equal(dlqRecords[0].failure_category, "TERMINAL");
});

test("replaying processDeliveryJob for an already-SUCCEEDED webhook delivery is idempotent - no second HTTP call", async () => {
  await setPolicy();
  await createEndpoint();

  const eventId = await ingestEvent();
  await claimAndPublishBatch();
  await waitForProcessed(eventId);
  const { rows } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  const deliveryId = rows[0].id;

  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-webhook" });
  assert.equal(received.length, 1);

  // Simulate a duplicate/replayed BullMQ job for the same delivery.
  await processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-webhook" });
  assert.equal(received.length, 1, "no second HTTP call for an already-terminal delivery");
});

test("quiet hours do not suppress WEBHOOK (not a personal channel) even though they would suppress PUSH", async () => {
  await setPolicy({ push_enabled: true });
  await createEndpoint();
  const prefRes = await request.put("/internal/preferences").set(tenantHeaders({ userId: 104, softwareId: "crm" })).send({
    quiet_hours_enabled: true,
    quiet_hours_start: "00:00",
    quiet_hours_end: "00:00", // 24h quiet hours - always active, deterministic for the test
    timezone: "UTC"
  });
  assert.equal(prefRes.status, 200, JSON.stringify(prefRes.body));

  const eventId = await ingestEvent({}, { softwareId: "crm" });
  await claimAndPublishBatch();
  await waitForProcessed(eventId);

  const { rows } = await db.query(
    `SELECT d.channel, d.status FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 ORDER BY d.channel`,
    [eventId]
  );
  const webhook = rows.find((r) => r.channel === "WEBHOOK");
  const push = rows.find((r) => r.channel === "PUSH");
  assert.equal(webhook.status, "CREATED"); // not suppressed by quiet hours
  assert.equal(push, undefined); // PUSH never even planned - quiet hours filtered it out before channel planning
});

test("webhook_enabled=false on the policy means no WEBHOOK delivery is planned at all", async () => {
  await setPolicy({ webhook_enabled: false });
  await createEndpoint();

  const eventId = await ingestEvent();
  await claimAndPublishBatch();
  await waitForProcessed(eventId);

  const { rows } = await db.query(
    `SELECT d.id FROM notification_deliveries d JOIN notification_requests r ON r.id = d.request_id WHERE r.event_id = $1 AND d.channel = 'WEBHOOK'`,
    [eventId]
  );
  assert.equal(rows.length, 0);
});
