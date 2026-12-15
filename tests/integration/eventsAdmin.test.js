import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { createDispatchWorker } from "../../src/queues/workers/dispatchWorker.js";
import { claimAndPublishBatch } from "../../src/outbox/publisher.js";
import db from "../../src/config/database.js";

let request;
let dispatchWorker;

before(() => {
  request = supertest(createApp());
  dispatchWorker = createDispatchWorker();
});

beforeEach(async () => {
  await truncateAll();
  const offset = Math.floor(Math.random() * 1_000_000) + 1;
  await db.query(`ALTER SEQUENCE notification_outbox_id_seq RESTART WITH ${offset}`);
});

after(async () => {
  await dispatchWorker.close();
  await closeAll();
});

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      if (await predicate()) return resolve(true);
      if (Date.now() - start > timeoutMs) return reject(new Error("Timed out"));
      setTimeout(poll, 150);
    };
    poll();
  });
}

async function ingestEvent(overrides = {}) {
  const res = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders({ userId: 101 }), "X-Source-Service": "lead-service" })
    .send({
      event_id: `evt_admin_${Date.now()}_${Math.random()}`,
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
  return res.body.data.event_id; // the DB numeric id (see events.routes.js: `event_id: event.id`), NOT the string event_id field
}

async function processedEventId(overrides = {}) {
  const eventDbId = await ingestEvent(overrides);
  await claimAndPublishBatch();
  await waitFor(async () => {
    const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventDbId]);
    return rows[0]?.status === "PROCESSED";
  });
  return eventDbId;
}

test("GET /internal/events-admin lists events, scoped, with a request_count summary", async () => {
  await ingestEvent();
  const res = await request.get("/internal/events-admin?eventCode=crm.lead.assigned").set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].event_code, "crm.lead.assigned");
  assert.ok("request_count" in res.body.data[0]);
});

test("GET /internal/events-admin requires a date range (or a filter) for a plain browse - same bounded-scan protection as the delivery explorer", async () => {
  const res = await request.get("/internal/events-admin").set(AUTH_HEADERS);
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "MISSING_DATE_RANGE");
});

test("GET /internal/events-admin allows a filter (eventCode) without a date range", async () => {
  await ingestEvent();
  const res = await request.get("/internal/events-admin?eventCode=crm.lead.assigned").set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
});

test("GET /internal/events-admin/:id/detail returns the raw event, its requests/deliveries, and declared-vs-planned recipients", async () => {
  const eventDbId = await processedEventId();

  const res = await request.get(`/internal/events-admin/${eventDbId}/detail`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.event.event_code, "crm.lead.assigned");
  assert.equal(res.body.data.event.payload.data.lead_name, "Rahul Sharma");
  assert.equal(res.body.data.requests.length, 1);
  assert.equal(res.body.data.requests[0].recipient_user_id, 104);
  assert.ok(res.body.data.requests[0].deliveries.length >= 1);

  assert.deepEqual(res.body.data.recipients, [{ user_id: 104, planned: true }]);
});

test("GET /internal/events-admin/:id/detail shows a declared recipient as NOT planned when dispatch never reached them (e.g. a crashed worker)", async () => {
  // Ingest an event with 2 recipients, but only run planning for one of them - simulating a
  // worker that crashed after recipient 104 but before ever reaching 105.
  const eventDbId = await ingestEvent({ recipients: [{ user_id: 104 }, { user_id: 105 }] });
  const { rows: eventRows } = await db.query("SELECT * FROM notification_events WHERE id = $1", [eventDbId]);
  const { planAndPersistForRecipient } = await import("../../src/orchestration/notificationPlanner.js");
  await planAndPersistForRecipient({ event: eventRows[0], recipientUserId: 104, isPrimaryRecipient: true });

  const res = await request.get(`/internal/events-admin/${eventDbId}/detail`).set(tenantHeaders());
  assert.equal(res.status, 200);
  const byUser = Object.fromEntries(res.body.data.recipients.map((r) => [r.user_id, r.planned]));
  assert.equal(byUser[104], true);
  assert.equal(byUser[105], false);
});

test("GET /internal/events-admin/:id/detail 404s for an event outside the caller's scope, never leaking existence", async () => {
  const eventDbId = await processedEventId();
  const res = await request.get(`/internal/events-admin/${eventDbId}/detail`).set(tenantHeaders({ tenantId: 999, organizationId: 1 }));
  assert.equal(res.status, 404);
});

test("POST /internal/events-admin/:id/replay fills in a recipient the original dispatch never reached, without touching the one that already succeeded", async () => {
  const eventDbId = await ingestEvent({ recipients: [{ user_id: 104 }, { user_id: 105 }] });
  const { rows: eventRows } = await db.query("SELECT * FROM notification_events WHERE id = $1", [eventDbId]);
  const { planAndPersistForRecipient } = await import("../../src/orchestration/notificationPlanner.js");
  const first = await planAndPersistForRecipient({ event: eventRows[0], recipientUserId: 104, isPrimaryRecipient: true });

  const res = await request.post(`/internal/events-admin/${eventDbId}/replay`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.recipient_count, 2);
  const outcomeByUser = Object.fromEntries(res.body.data.results.map((r) => [r.recipient_user_id, r.outcome]));
  assert.equal(outcomeByUser[105], "processed");

  const { rows: requests } = await db.query("SELECT recipient_user_id FROM notification_requests WHERE event_id = $1 ORDER BY recipient_user_id", [eventDbId]);
  assert.deepEqual(requests.map((r) => r.recipient_user_id), [104, 105]);

  // The already-planned recipient's original request was NOT duplicated.
  const { rows: requestCountFor104 } = await db.query(
    "SELECT COUNT(*)::int AS count FROM notification_requests WHERE event_id = $1 AND recipient_user_id = 104",
    [eventDbId]
  );
  assert.equal(requestCountFor104[0].count, 1);
  assert.equal((await db.query("SELECT id FROM notification_requests WHERE recipient_user_id = 104")).rows[0].id, first.request.id);
});

test("POST /internal/events-admin/:id/replay is fully idempotent - replaying an already-fully-planned event a second time creates nothing new", async () => {
  const eventDbId = await processedEventId();

  const before1 = await db.query("SELECT COUNT(*)::int AS count FROM notification_requests");
  const beforeDeliveries = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries");

  const res = await request.post(`/internal/events-admin/${eventDbId}/replay`).set(tenantHeaders());
  assert.equal(res.status, 200);

  const after1 = await db.query("SELECT COUNT(*)::int AS count FROM notification_requests");
  const afterDeliveries = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries");
  assert.equal(after1.rows[0].count, before1.rows[0].count);
  assert.equal(afterDeliveries.rows[0].count, beforeDeliveries.rows[0].count);
});

test("POST /internal/events-admin/:id/replay 404s for an event outside the caller's scope", async () => {
  const eventDbId = await processedEventId();
  const res = await request.post(`/internal/events-admin/${eventDbId}/replay`).set(tenantHeaders({ tenantId: 999, organizationId: 1 }));
  assert.equal(res.status, 404);
});

test("the events-admin routes require the static internal token, same as every other /internal/* route", async () => {
  const res = await request.get("/internal/events-admin?eventCode=crm.lead.assigned");
  assert.equal(res.status, 401);
});
