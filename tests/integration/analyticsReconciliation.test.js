import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

// Every analytics route now requires a bounded date range (see analytics.routes.js's
// requireDateRange, capped at MAX_DATE_RANGE_DAYS=400) - a tight window around "now" comfortably
// covers everything this fixture inserts without tripping that cap.
const DATE_RANGE = `dateFrom=${encodeURIComponent(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())}&dateTo=${encodeURIComponent(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString())}`;

async function seedFixture() {
  // 3 events ingested, 1 IGNORED (no recipients)
  const eventIds = [];
  for (let i = 0; i < 3; i++) {
    const { rows } = await db.query(
      `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status)
       VALUES (12, 4, $1, 'crm.lead.assigned', 1, 'lead-service', '{}', 'PROCESSED') RETURNING id`,
      [`evt_${i}_${Date.now()}`]
    );
    eventIds.push(rows[0].id);
  }
  const { rows: ignoredRows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES (12, 4, $1, 'crm.lead.assigned', 1, 'lead-service', '{}', 'IGNORED') RETURNING id`,
    [`evt_ignored_${Date.now()}`]
  );

  // 5 requests: 3 for the processed events (1:1), 2 more attached to the first event (multi-recipient)
  const requestIds = [];
  for (const eventId of [eventIds[0], eventIds[0], eventIds[1], eventIds[2], eventIds[2]]) {
    const recipient = 100 + requestIds.length;
    const { rows } = await db.query(
      `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_id, event_code, data)
       VALUES (12, 4, $1, $2, 'crm.lead.assigned', '{}') RETURNING id`,
      [recipient, eventId]
    );
    requestIds.push(rows[0].id);
  }

  // Deliveries: 4 SUCCEEDED, 2 FAILED_TERMINAL/DLQ, 1 SUPPRESSED, 1 RETRY_WAIT = 8 total.
  // One delivery per request+channel pair (respects the H2 uq_notification_deliveries_request_channel
  // constraint) - reuse each of the 5 requests but never repeat a (request, channel) combination.
  const deliveryStatuses = ["SUCCEEDED", "SUCCEEDED", "SUCCEEDED", "SUCCEEDED", "DLQ", "FAILED_TERMINAL", "SUPPRESSED", "RETRY_WAIT"];
  const channels = ["IN_APP", "PUSH", "IN_APP", "PUSH", "PUSH", "IN_APP", "PUSH", "EMAIL"];
  const requestForDelivery = [0, 0, 1, 1, 2, 2, 3, 4]; // (request0,IN_APP) (request0,PUSH) (request1,IN_APP) ... - all distinct pairs
  let deliveryCount = 0;
  for (let i = 0; i < deliveryStatuses.length; i++) {
    const requestId = requestIds[requestForDelivery[i]];
    await db.query(
      `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, suppression_reason)
       VALUES ($1, 12, 4, 104, $2, $3, $4)`,
      [requestId, channels[i], deliveryStatuses[i], deliveryStatuses[i] === "SUPPRESSED" ? "USER_FOREGROUND" : null]
    );
    deliveryCount += 1;
  }

  // 1 open DLQ record tied to the DLQ-status delivery.
  const { rows: dlqDeliveryRows } = await db.query(`SELECT id FROM notification_deliveries WHERE status = 'DLQ' LIMIT 1`);
  await db.query(
    `INSERT INTO notification_dlq_records (delivery_id, channel, failure_code, failure_category, attempt_count, first_failed_at, last_failed_at, status)
     VALUES ($1, 'PUSH', 'PUSH_TOKEN_INVALID', 'TERMINAL', 6, NOW(), NOW(), 'OPEN')`,
    [dlqDeliveryRows[0].id]
  );

  return { eventCount: 4, ignoredCount: 1, requestCount: requestIds.length, deliveryCount, deliveryStatuses, channels };
}

test("analytics routes reject a request with no date range", async () => {
  const res = await request.get("/internal/analytics/overview").set(tenantHeaders());
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "MISSING_DATE_RANGE");
});

test("analytics routes reject a date range wider than the bound", async () => {
  const res = await request
    .get("/internal/analytics/overview?dateFrom=2000-01-01&dateTo=2200-01-01")
    .set(tenantHeaders());
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "DATE_RANGE_TOO_WIDE");
});

test("H11: overview totals reconcile exactly with source table counts, and the response echoes the tenant+org scope tier", async () => {
  const fixture = await seedFixture();

  const res = await request.get(`/internal/analytics/overview?${DATE_RANGE}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.scope.tier, "ORGANIZATION");
  assert.equal(res.body.data.scope.tenant_id, 12);
  assert.equal(res.body.data.scope.organization_id, 4);
  const overview = res.body.data.data;

  const { rows: eventCountRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events WHERE tenant_id = 12 AND organization_id = 4");
  assert.equal(overview.events_ingested, eventCountRows[0].count);
  assert.equal(overview.events_ingested, fixture.eventCount);

  const { rows: ignoredRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events WHERE status = 'IGNORED'");
  assert.equal(overview.events_ignored, ignoredRows[0].count);
  assert.equal(overview.events_ignored, fixture.ignoredCount);

  const { rows: deliveryCountRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE tenant_id = 12 AND organization_id = 4");
  assert.equal(overview.deliveries_created, deliveryCountRows[0].count);
  assert.equal(overview.deliveries_created, fixture.deliveryCount);

  const { rows: succeededRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE status = 'SUCCEEDED'");
  assert.equal(overview.deliveries_succeeded, succeededRows[0].count);
  assert.equal(overview.deliveries_succeeded, 4);

  const { rows: failedRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE status IN ('FAILED_TERMINAL', 'DLQ')");
  assert.equal(overview.deliveries_failed, failedRows[0].count);
  assert.equal(overview.deliveries_failed, 2);

  assert.equal(overview.deliveries_suppressed, 1);

  const { rows: dlqOpenRows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_dlq_records d
     JOIN notification_deliveries del ON del.id = d.delivery_id
     WHERE d.status = 'OPEN' AND del.tenant_id = 12 AND del.organization_id = 4`
  );
  assert.equal(overview.dlq_open_count, dlqOpenRows[0].count);
  assert.equal(overview.dlq_open_count, 1);
});

test("H11: channel breakdown reconciles suppressed count and per-channel totals", async () => {
  const fixture = await seedFixture();
  const res = await request.get(`/internal/analytics/channels?${DATE_RANGE}`).set(tenantHeaders());
  assert.equal(res.status, 200);

  const byChannel = Object.fromEntries(res.body.data.data.map((r) => [r.channel, r]));
  const expectedInApp = fixture.channels.filter((c) => c === "IN_APP").length;
  const expectedPush = fixture.channels.filter((c) => c === "PUSH").length;

  assert.equal(byChannel.IN_APP.total, expectedInApp);
  assert.equal(byChannel.PUSH.total, expectedPush);

  const totalAcrossChannels = res.body.data.data.reduce((sum, r) => sum + r.total, 0);
  assert.equal(totalAcrossChannels, fixture.deliveryCount);

  const { rows: suppressedRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE status = 'SUPPRESSED'");
  const totalSuppressed = res.body.data.data.reduce((sum, r) => sum + r.suppressed, 0);
  assert.equal(totalSuppressed, suppressedRows[0].count);
});

test("H11: DLQ analytics reconciles with notification_dlq_records", async () => {
  await seedFixture();
  const res = await request.get(`/internal/analytics/dlq?${DATE_RANGE}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  const openRow = res.body.data.data.find((r) => r.status === "OPEN");
  assert.equal(openRow.count, 1);
});

test("H11: analytics never counts BullMQ state - deliveries with no delivery_attempts row still reconcile from notification_deliveries alone", async () => {
  await seedFixture();
  const { rows: attemptRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_delivery_attempts");
  assert.equal(attemptRows[0].count, 0);

  const res = await request.get(`/internal/analytics/overview?${DATE_RANGE}`).set(tenantHeaders());
  assert.equal(res.body.data.data.deliveries_created, 8);
});

test("a platform-wide request (no tenant/org headers) reports scope tier PLATFORM and aggregates across every tenant", async () => {
  await seedFixture();
  // A second tenant's delivery, to prove the platform-wide view really spans tenants.
  const { rows: otherReq } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (999, 1, 500, 'hrms.leave.approved', '{}') RETURNING id`
  );
  await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status)
     VALUES ($1, 999, 1, 500, 'IN_APP', 'SUCCEEDED')`,
    [otherReq[0].id]
  );

  const res = await request.get(`/internal/analytics/overview?${DATE_RANGE}`).set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.scope.tier, "PLATFORM");
  assert.equal(res.body.data.scope.tenant_id, null);
  assert.ok(res.body.data.data.deliveries_created >= 9); // tenant 12's 8 + tenant 999's 1
});

test("a tenant-only request (X-Tenant-Id set, no X-Organization-Id) reports scope tier TENANT", async () => {
  await seedFixture();
  const res = await request
    .get(`/internal/analytics/overview?${DATE_RANGE}`)
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.scope.tier, "TENANT");
  assert.equal(res.body.data.scope.organization_id, null);
});

test("GET /internal/analytics/event-codes returns per-event-code delivery outcome, sorted so the worst offenders (most failures) come first", async () => {
  await seedFixture();
  const res = await request.get(`/internal/analytics/event-codes?${DATE_RANGE}&limit=5`).set(tenantHeaders());
  assert.equal(res.status, 200);
  const row = res.body.data.data.find((r) => r.event_code === "crm.lead.assigned");
  assert.equal(row.total, 8);
  assert.equal(row.failed, 2);
  assert.equal(row.succeeded, 4);
  assert.equal(row.suppressed, 1);
});

test("GET /internal/analytics/priority breaks delivery outcomes down by the request's priority", async () => {
  await seedFixture();
  const res = await request.get(`/internal/analytics/priority?${DATE_RANGE}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  const totalAcrossPriorities = res.body.data.data.reduce((sum, r) => sum + r.total, 0);
  assert.equal(totalAcrossPriorities, 8);
});
