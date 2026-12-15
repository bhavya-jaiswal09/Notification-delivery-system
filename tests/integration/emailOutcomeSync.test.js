import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { env } from "../../src/config/env.js";
import { syncEmailOutcomes } from "../../src/modules/deliveries/emailOutcomeSync.service.js";

// A fake Asynchronous Email Service, same pattern as emailChannel.test.js - records every
// request received and replies with a configurable, per-email_id response so a single sync
// batch can be proven to handle several deliveries at once with different outcomes.
let server;
let received = [];
let responses = new Map(); // email_id (external_reference) -> { status, body }
let originalUrl;
let originalToken;

before(async () => {
  server = http.createServer((req, res) => {
    received.push({ method: req.method, url: req.url, headers: req.headers });
    const emailId = req.url.split("/").pop();
    const r = responses.get(emailId) || { status: 200, body: { success: true, data: { email: { status: "QUEUED" } } } };
    res.writeHead(r.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(r.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  originalUrl = env.asyncEmailServiceUrl;
  originalToken = env.asyncEmailServiceApiToken;
  env.asyncEmailServiceUrl = `http://127.0.0.1:${server.address().port}`;
  env.asyncEmailServiceApiToken = "test-async-email-token";
});

after(async () => {
  env.asyncEmailServiceUrl = originalUrl;
  env.asyncEmailServiceApiToken = originalToken;
  await new Promise((resolve) => server.close(resolve));
  await closeAll();
});

beforeEach(async () => {
  await truncateAll();
  received = [];
  responses = new Map();
});

async function seedSucceededEmailDelivery({ externalReference, tenantId = 12, organizationId = 4, emailOutcomeSyncedAt = null, emailOutcomeResolvedAt = null }) {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES ($1, $2, 104, 'crm.lead.assigned', '{}') RETURNING id`,
    [tenantId, organizationId]
  );
  const { rows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, external_reference, email_outcome_synced_at, email_outcome_resolved_at)
     VALUES ($1, $2, $3, 104, 'EMAIL', 'SUCCEEDED', $4, $5, $6) RETURNING *`,
    [reqRows[0].id, tenantId, organizationId, externalReference, emailOutcomeSyncedAt, emailOutcomeResolvedAt]
  );
  return rows[0];
}

test("a DELIVERED outcome is recorded and marked resolved (stops future polling)", async () => {
  const delivery = await seedSucceededEmailDelivery({ externalReference: "email-1" });
  responses.set("email-1", { status: 200, body: { success: true, data: { email: { status: "DELIVERED" } } } });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 1);

  const { rows } = await db.query("SELECT email_outcome_status, email_outcome_synced_at, email_outcome_resolved_at FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(rows[0].email_outcome_status, "DELIVERED");
  assert.ok(rows[0].email_outcome_synced_at);
  assert.ok(rows[0].email_outcome_resolved_at);
});

test("a BOUNCED outcome is recorded as resolved too, WITHOUT touching notification_deliveries.status or creating a DLQ record", async () => {
  const delivery = await seedSucceededEmailDelivery({ externalReference: "email-2" });
  responses.set("email-2", { status: 200, body: { success: true, data: { email: { status: "BOUNCED" } } } });

  await syncEmailOutcomes();

  const { rows } = await db.query("SELECT status, email_outcome_status FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(rows[0].status, "SUCCEEDED"); // unchanged - the handoff itself did succeed
  assert.equal(rows[0].email_outcome_status, "BOUNCED");

  const { rows: dlqRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_dlq_records");
  assert.equal(dlqRows[0].count, 0);
});

test("a still-in-flight outcome (QUEUED/ACCEPTED) is recorded but NOT marked resolved - stays eligible for the next poll", async () => {
  const delivery = await seedSucceededEmailDelivery({ externalReference: "email-3" });
  responses.set("email-3", { status: 200, body: { success: true, data: { email: { status: "ACCEPTED" } } } });

  await syncEmailOutcomes();

  const { rows } = await db.query("SELECT email_outcome_status, email_outcome_resolved_at FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(rows[0].email_outcome_status, "ACCEPTED");
  assert.equal(rows[0].email_outcome_resolved_at, null);
});

test("a delivery already resolved is never polled again", async () => {
  await seedSucceededEmailDelivery({ externalReference: "email-4", emailOutcomeSyncedAt: new Date(), emailOutcomeResolvedAt: new Date() });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 0);
  assert.equal(received.length, 0);
});

test("a delivery synced within the last 5 minutes is throttled, not re-polled on every tick", async () => {
  await seedSucceededEmailDelivery({ externalReference: "email-5", emailOutcomeSyncedAt: new Date() });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 0);
  assert.equal(received.length, 0);
});

test("a delivery synced more than 5 minutes ago (still unresolved) is eligible again", async () => {
  const staleSync = new Date(Date.now() - 6 * 60 * 1000);
  const delivery = await seedSucceededEmailDelivery({ externalReference: "email-6", emailOutcomeSyncedAt: staleSync });
  responses.set("email-6", { status: 200, body: { success: true, data: { email: { status: "DELIVERED" } } } });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 1);
  const { rows } = await db.query("SELECT email_outcome_status FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(rows[0].email_outcome_status, "DELIVERED");
});

test("a 404 from the Email Service resolves to DELIVERY_UNKNOWN and stops future polling", async () => {
  const delivery = await seedSucceededEmailDelivery({ externalReference: "email-7" });
  responses.set("email-7", { status: 404, body: { success: false, error: { code: "NOT_FOUND", message: "Email not found" } } });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 1);
  const { rows } = await db.query("SELECT email_outcome_status, email_outcome_resolved_at FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(rows[0].email_outcome_status, "DELIVERY_UNKNOWN");
  assert.ok(rows[0].email_outcome_resolved_at);
});

test("a transient failure (500) bumps synced_at for backoff but leaves outcome status untouched - never guesses", async () => {
  const delivery = await seedSucceededEmailDelivery({ externalReference: "email-8" });
  responses.set("email-8", { status: 500, body: { success: false, error: { code: "INTERNAL_ERROR", message: "boom" } } });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 0); // not counted as a successful sync
  const { rows } = await db.query("SELECT email_outcome_status, email_outcome_synced_at, email_outcome_resolved_at FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(rows[0].email_outcome_status, null);
  assert.ok(rows[0].email_outcome_synced_at); // bumped, so it won't be retried immediately next tick
  assert.equal(rows[0].email_outcome_resolved_at, null);
});

test("a batch mixing several deliveries updates each independently in one call", async () => {
  const a = await seedSucceededEmailDelivery({ externalReference: "email-a" });
  const b = await seedSucceededEmailDelivery({ externalReference: "email-b" });
  responses.set("email-a", { status: 200, body: { success: true, data: { email: { status: "DELIVERED" } } } });
  responses.set("email-b", { status: 200, body: { success: true, data: { email: { status: "COMPLAINED" } } } });

  const synced = await syncEmailOutcomes();
  assert.equal(synced, 2);

  const { rows } = await db.query("SELECT id, email_outcome_status FROM notification_deliveries WHERE id = ANY($1) ORDER BY id", [[a.id, b.id]]);
  assert.equal(rows.find((r) => r.id === a.id).email_outcome_status, "DELIVERED");
  assert.equal(rows.find((r) => r.id === b.id).email_outcome_status, "COMPLAINED");
});

test("each poll request carries the delivery's own tenant/org scope, never a different one", async () => {
  await seedSucceededEmailDelivery({ externalReference: "email-9", tenantId: 55, organizationId: 7 });
  responses.set("email-9", { status: 200, body: { success: true, data: { email: { status: "DELIVERED" } } } });

  await syncEmailOutcomes();

  assert.equal(received[0].headers["x-tenant-id"], "55");
  assert.equal(received[0].headers["x-organization-id"], "7");
});

test("returns 0 and makes no request when the Email Service is not configured", async () => {
  const url = env.asyncEmailServiceUrl;
  const token = env.asyncEmailServiceApiToken;
  env.asyncEmailServiceUrl = undefined;
  env.asyncEmailServiceApiToken = undefined;
  try {
    await seedSucceededEmailDelivery({ externalReference: "email-10" });
    const synced = await syncEmailOutcomes();
    assert.equal(synced, 0);
    assert.equal(received.length, 0);
  } finally {
    env.asyncEmailServiceUrl = url;
    env.asyncEmailServiceApiToken = token;
  }
});
