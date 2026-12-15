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

async function seedDelivery({
  tenantId = 12,
  organizationId = 4,
  softwareId = null,
  channel = "IN_APP",
  status = "SUCCEEDED",
  eventExternalId = `evt_${Date.now()}_${Math.random()}`,
  renderedSnapshot = { title: "Lead assigned", body: "Rahul Sharma was assigned to you" },
  recipientUserId = 104
} = {}) {
  const { rows: eventRows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, software_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES ($1, $2, $3, $4, 'crm.lead.assigned', 1, 'lead-service', '{}', 'PROCESSED') RETURNING *`,
    [tenantId, organizationId, softwareId, eventExternalId]
  );
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, software_id, recipient_user_id, event_id, event_code, priority, data)
     VALUES ($1, $2, $3, $4, $5, 'crm.lead.assigned', 'HIGH', '{}') RETURNING id`,
    [tenantId, organizationId, softwareId, recipientUserId, eventRows[0].id]
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, software_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [reqRows[0].id, tenantId, organizationId, softwareId, recipientUserId, channel, status, JSON.stringify(renderedSnapshot)]
  );
  return { event: eventRows[0], request: reqRows[0], delivery: delRows[0] };
}

// --- List / search ---

test("GET /internal/deliveries requires a date range when browsing without any id filter", async () => {
  const res = await request.get("/internal/deliveries").set(tenantHeaders());
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "MISSING_DATE_RANGE");
});

test("GET /internal/deliveries by deliveryId does not require a date range", async () => {
  const { delivery } = await seedDelivery();
  const res = await request.get(`/internal/deliveries?deliveryId=${delivery.id}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].id, delivery.id);
});

test("GET /internal/deliveries by requestId finds the right delivery", async () => {
  const { request: req, delivery } = await seedDelivery();
  const res = await request.get(`/internal/deliveries?requestId=${req.id}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data[0].id, delivery.id);
});

test("GET /internal/deliveries by eventId (external string id) finds the right delivery", async () => {
  const { event, delivery } = await seedDelivery({ eventExternalId: "evt_external_abc123" });
  const res = await request.get(`/internal/deliveries?eventId=evt_external_abc123`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data[0].id, delivery.id);
  assert.equal(res.body.data[0].event_id, event.id);
});

test("GET /internal/deliveries by eventId (internal numeric id) finds the right delivery", async () => {
  const { event, delivery } = await seedDelivery();
  const res = await request.get(`/internal/deliveries?eventId=${event.id}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data[0].id, delivery.id);
});

test("GET /internal/deliveries filters by channel and status together with a bounded date range", async () => {
  await seedDelivery({ channel: "IN_APP", status: "SUCCEEDED" });
  await seedDelivery({ channel: "PUSH", status: "FAILED_TERMINAL" });
  const from = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  const res = await request
    .get(`/internal/deliveries?dateFrom=${encodeURIComponent(from)}&dateTo=${encodeURIComponent(to)}&channel=PUSH&status=FAILED_TERMINAL`)
    .set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].channel, "PUSH");
});

test("GET /internal/deliveries scoped to one tenant never returns another tenant's rows", async () => {
  await seedDelivery({ tenantId: 12, organizationId: 4 });
  const { delivery: otherDelivery } = await seedDelivery({ tenantId: 999, organizationId: 1 });

  const res = await request.get(`/internal/deliveries?deliveryId=${otherDelivery.id}`).set(tenantHeaders({ tenantId: 12, organizationId: 4 }));
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 0); // out of scope - silently absent from search results, not a 404 (this is a list endpoint)
});

test("a platform-wide caller (no tenant/org headers) can find a delivery by id regardless of tenant", async () => {
  const { delivery } = await seedDelivery({ tenantId: 999, organizationId: 1 });
  const res = await request.get(`/internal/deliveries?deliveryId=${delivery.id}`).set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
});

// --- Generic trace ---

test("GET /:id/trace works for a SUCCEEDED delivery (not just DLQ'd ones)", async () => {
  const { delivery, event } = await seedDelivery({ status: "SUCCEEDED" });
  const res = await request.get(`/internal/deliveries/${delivery.id}/trace`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.delivery.status, "SUCCEEDED");
  assert.equal(res.body.data.delivery.event_code, "crm.lead.assigned");
  assert.equal(res.body.data.delivery.external_event_id, event.event_id);
  assert.deepEqual(res.body.data.dlq_records, []); // never reached DLQ - empty, not missing
});

test("GET /:id/trace surfaces the suppression reason directly on the delivery for a SUPPRESSED delivery", async () => {
  const { delivery: seeded } = await seedDelivery({ status: "SUPPRESSED" });
  await db.query("UPDATE notification_deliveries SET suppression_reason = 'USER_FOREGROUND' WHERE id = $1", [seeded.id]);

  const res = await request.get(`/internal/deliveries/${seeded.id}/trace`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.delivery.status, "SUPPRESSED");
  assert.equal(res.body.data.delivery.suppression_reason, "USER_FOREGROUND");
});

test("GET /:id/trace includes a live policy_decision and preference_decision, clearly labeled as live re-resolution", async () => {
  const { delivery } = await seedDelivery();
  const res = await request.get(`/internal/deliveries/${delivery.id}/trace`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.policy_decision.is_live_resolution, true);
  assert.equal(res.body.data.preference_decision.is_live_resolution, true);
  assert.ok(typeof res.body.data.policy_decision.push_enabled === "boolean");
});

test("GET /:id/trace redacts rendered content by default and reveals it with ?reveal=true", async () => {
  const { delivery } = await seedDelivery({ renderedSnapshot: { title: "Lead assigned", body: "Rahul Sharma was assigned to you" } });

  const redacted = await request.get(`/internal/deliveries/${delivery.id}/trace`).set(tenantHeaders());
  assert.doesNotMatch(JSON.stringify(redacted.body.data.delivery), /Rahul Sharma/);

  const revealed = await request.get(`/internal/deliveries/${delivery.id}/trace?reveal=true`).set(tenantHeaders());
  assert.match(JSON.stringify(revealed.body.data.delivery), /Rahul Sharma/);
});

test("GET /:id/trace 404s a delivery outside the caller's scope, without leaking its existence", async () => {
  const { delivery } = await seedDelivery({ tenantId: 999, organizationId: 1 });
  const res = await request.get(`/internal/deliveries/${delivery.id}/trace`).set(tenantHeaders({ tenantId: 12, organizationId: 4 }));
  assert.equal(res.status, 404);
});

test("GET /:id/trace includes per-device provider_results for a PUSH delivery, with the raw push token never exposed", async () => {
  const { delivery } = await seedDelivery({ channel: "PUSH", status: "FAILED_TERMINAL" });
  await db.query(
    `INSERT INTO notification_push_attempts (delivery_id, device_id, push_token, success, error_class, error_code, external_reference)
     VALUES ($1, 'device-abc', 'super-secret-fcm-token-1234567890', FALSE, 'TERMINAL', 'PUSH_TOKEN_INVALID', NULL)`,
    [delivery.id]
  );

  const res = await request.get(`/internal/deliveries/${delivery.id}/trace`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.provider_results.length, 1);
  assert.equal(res.body.data.provider_results[0].device_id, "device-abc");
  assert.equal(res.body.data.provider_results[0].push_token_fingerprint, "567890");
  assert.doesNotMatch(JSON.stringify(res.body.data.provider_results), /super-secret-fcm-token/);
});

test("GET /:id/trace has empty provider_results for a non-PUSH delivery", async () => {
  const { delivery } = await seedDelivery({ channel: "IN_APP" });
  const res = await request.get(`/internal/deliveries/${delivery.id}/trace`).set(tenantHeaders());
  assert.deepEqual(res.body.data.provider_results, []);
});
