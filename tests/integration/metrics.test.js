import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

test("GET /metrics is unauthenticated (a real Prometheus scraper sends no bearer token) and returns the Prometheus text format", async () => {
  const res = await request.get("/metrics");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/plain/);
  assert.match(res.text, /# HELP notification_service_process_cpu_user_seconds_total/);
});

test("GET /metrics exposes default Node.js process metrics and every custom gauge/counter/histogram", async () => {
  const res = await request.get("/metrics");
  const body = res.text;
  assert.match(body, /# TYPE notification_service_nodejs_eventloop_lag_seconds gauge/);
  assert.match(body, /# TYPE notification_delivery_attempts_total counter/);
  assert.match(body, /# TYPE notification_delivery_latency_ms histogram/);
  assert.match(body, /# TYPE notification_dlq_records_total counter/);
  assert.match(body, /# TYPE notification_events_ingested_total counter/);
  assert.match(body, /# TYPE notification_outbox_backlog gauge/);
  assert.match(body, /# TYPE notification_queue_depth gauge/);
  assert.match(body, /# TYPE notification_dlq_open_count gauge/);
  assert.match(body, /# TYPE notification_stuck_jobs gauge/);
  assert.match(body, /# TYPE notification_scheduler_overdue_pending_count gauge/);
  assert.match(body, /# TYPE notification_http_request_duration_ms histogram/);
});

test("the dependency-up gauge reports postgres and redis as up when both are reachable", async () => {
  const res = await request.get("/metrics");
  assert.match(res.text, /notification_dependency_up\{dependency="postgres".*\} 1/);
  assert.match(res.text, /notification_dependency_up\{dependency="redis".*\} 1/);
});

test("the outbox backlog gauge reflects a real pending outbox row", async () => {
  await db.query(
    `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status)
     VALUES ('notification_delivery', 1, 'test.event', 'notification-push', '{}'::jsonb, 'PENDING')`
  );

  const res = await request.get("/metrics");
  assert.match(res.text, /notification_outbox_backlog\{queue_name="notification-push".*\} 1/);
});

test("the DLQ open count gauge reflects a real open DLQ record", async () => {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (12, 4, 104, 'crm.lead.assigned', '{}') RETURNING id`
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, 12, 4, 104, 'PUSH', 'DLQ', '{}') RETURNING id`,
    [reqRows[0].id]
  );
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, last_error_safe, attempt_count, first_failed_at, last_failed_at)
     VALUES ($1, 'PUSH', 'PUSH_TOKEN_INVALID', 'TERMINAL', 'invalid token', 1, NOW(), NOW())`,
    [delRows[0].id]
  );

  const res = await request.get("/metrics");
  assert.match(res.text, /notification_dlq_open_count\{service="notification-service"\} 1/);
});

test("a real delivery attempt through processDeliveryJob increments delivery_attempts_total and observes latency, labeled by channel and outcome", async () => {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (12, 4, 104, 'crm.lead.assigned', '{}') RETURNING id`
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, 12, 4, 104, 'PUSH', 'CREATED', '{}') RETURNING id`,
    [reqRows[0].id]
  );

  const fakeAdapter = {
    async dispatch() {
      return { success: true, externalReference: "fake-id" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };
  await processDeliveryJob({ deliveryId: delRows[0].id, rendered: {}, queueName: "notification-push", adapterOverride: fakeAdapter });

  const res = await request.get("/metrics");
  assert.match(res.text, /notification_delivery_attempts_total\{channel="PUSH",outcome="success".*\} 1/);
  assert.match(res.text, /notification_delivery_latency_ms_count\{.*channel="PUSH".*\} 1/);
});

test("event ingestion increments events_ingested_total, labeled by event_code, only for a genuinely new (non-duplicate) event", async () => {
  const { AUTH_HEADERS } = await import("./helpers.js");
  const body = {
    event_id: `evt_metrics_${Date.now()}`,
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    occurred_at: new Date().toISOString(),
    recipients: [{ user_id: 104 }],
    data: {}
  };
  await request
    .post("/internal/notification-events")
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12", "X-Organization-Id": "4", "X-Source-Service": "lead-service" })
    .send(body);
  // Replay the exact same event_id - must not double-count.
  await request
    .post("/internal/notification-events")
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12", "X-Organization-Id": "4", "X-Source-Service": "lead-service" })
    .send(body);

  const res = await request.get("/metrics");
  assert.match(res.text, /notification_events_ingested_total\{event_code="crm\.lead\.assigned".*\} 1/);
});
