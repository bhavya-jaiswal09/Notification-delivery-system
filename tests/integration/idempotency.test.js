import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

test("replaying the same (source_service, event_id) does not create a duplicate event or outbox row", async () => {
  const event = {
    event_id: "evt_replay_001",
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    recipients: [{ user_id: 104 }],
    data: { lead_id: 981, lead_name: "Rahul Sharma" }
  };

  const first = await request.post("/internal/notification-events").set(tenantHeaders()).send(event);
  assert.equal(first.status, 202);
  assert.equal(first.body.data.duplicate, false);

  const second = await request.post("/internal/notification-events").set(tenantHeaders()).send(event);
  assert.equal(second.status, 202);
  assert.equal(second.body.data.duplicate, true);
  assert.equal(second.body.data.event_id, first.body.data.event_id);

  const { rows: eventRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(eventRows[0].count, 1);

  const { rows: outboxRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_outbox");
  assert.equal(outboxRows[0].count, 1);
});

test("a different event_id under the same Idempotency-Key does not create a second event", async () => {
  const base = {
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    recipients: [{ user_id: 104 }],
    data: { lead_id: 981, lead_name: "Rahul Sharma" }
  };

  const first = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders(), "Idempotency-Key": "crm.lead.assigned:981:104" })
    .send({ ...base, event_id: "evt_idem_A" });
  assert.equal(first.status, 202);

  const second = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders(), "Idempotency-Key": "crm.lead.assigned:981:104" })
    .send({ ...base, event_id: "evt_idem_B" });
  assert.equal(second.status, 202);
  assert.equal(second.body.data.duplicate, true);

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 1);
});

test("invalid event schema is rejected with 422 before any durable write", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set(tenantHeaders())
    .send({ event_code: "not a valid code", event_version: 1 });
  assert.equal(res.status, 422);

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 0);
});

test("code review fix: missing X-Source-Service header is rejected (no longer optional for event ingestion)", async () => {
  const { "X-Source-Service": _omit, ...headersWithoutSource } = tenantHeaders();
  const res = await request
    .post("/internal/notification-events")
    .set(headersWithoutSource)
    .send({
      event_id: "evt_no_header",
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      recipients: [{ user_id: 104 }],
      data: {}
    });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "MISSING_SOURCE_SERVICE_HEADER");

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 0);
});

test("code review fix: a caller cannot claim a different source_service in the body than its trusted header", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders(), "X-Source-Service": "payment-service" })
    .send({
      event_id: "evt_spoofed_source",
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service", // lying about who it is - header says payment-service
      recipients: [{ user_id: 104 }],
      data: {}
    });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "SOURCE_SERVICE_MISMATCH");

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 0);
});

test("code review fix: the persisted source_service is the trusted header's value", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders(), "X-Source-Service": "lead-service" })
    .send({
      event_id: "evt_source_recorded",
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      recipients: [{ user_id: 104 }],
      data: {}
    });
  assert.equal(res.status, 202);

  const { rows } = await db.query("SELECT source_service FROM notification_events WHERE id = $1", [res.body.data.event_id]);
  assert.equal(rows[0].source_service, "lead-service");
});

test("code review fix: the same idempotency_key is allowed across different tenants (no longer a global collision)", async () => {
  const key = "crm.lead.assigned:981:104";
  const base = {
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    recipients: [{ user_id: 104 }],
    data: {}
  };

  const tenantA = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders({ tenantId: 12, organizationId: 4 }), "Idempotency-Key": key })
    .send({ ...base, event_id: "evt_tenantA" });
  assert.equal(tenantA.status, 202);
  assert.equal(tenantA.body.data.duplicate, false);

  const tenantB = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders({ tenantId: 999, organizationId: 999 }), "Idempotency-Key": key })
    .send({ ...base, event_id: "evt_tenantB" });
  assert.equal(tenantB.status, 202);
  assert.equal(tenantB.body.data.duplicate, false); // NOT a duplicate - different tenant

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 2);
});

test("code review fix: the same idempotency_key still dedupes correctly WITHIN one tenant+org+source_service", async () => {
  const key = "crm.lead.assigned:981:104";
  const base = {
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    recipients: [{ user_id: 104 }],
    data: {}
  };

  const first = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders(), "Idempotency-Key": key })
    .send({ ...base, event_id: "evt_dedupe_A" });
  assert.equal(first.status, 202);

  const second = await request
    .post("/internal/notification-events")
    .set({ ...tenantHeaders(), "Idempotency-Key": key })
    .send({ ...base, event_id: "evt_dedupe_B" });
  assert.equal(second.status, 202);
  assert.equal(second.body.data.duplicate, true);

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(rows[0].count, 1);
});
