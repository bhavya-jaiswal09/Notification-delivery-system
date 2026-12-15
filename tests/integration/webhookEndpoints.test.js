import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { env } from "../../src/config/env.js";
import { decryptSecret } from "../../src/utils/secretEncryption.js";
import db from "../../src/config/database.js";

let request;
let originalKey;

before(() => {
  request = supertest(createApp());
  originalKey = env.webhookSecretEncryptionKey;
  env.webhookSecretEncryptionKey = "unit-test-webhook-encryption-key-0123456789";
});

after(async () => {
  env.webhookSecretEncryptionKey = originalKey;
  await closeAll();
});

beforeEach(truncateAll);

const basePayload = () => ({
  event_code: "crm.lead.assigned",
  url: "https://example-crm.com/webhooks/triostack",
  signing_secret: "a-real-signing-secret-value-here",
  timeout_ms: 8000
});

test("POST creates a webhook endpoint and never returns the secret in the response", async () => {
  const res = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  assert.equal(res.status, 201);
  assert.equal(res.body.data.url, basePayload().url);
  assert.equal(res.body.data.signing_secret_encrypted, undefined);
  assert.equal(res.body.data.signing_secret, undefined);
  assert.ok(!JSON.stringify(res.body).includes("a-real-signing-secret-value-here"));
});

test("the stored secret is genuinely encrypted at rest and decrypts back to the original value", async () => {
  await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  const { rows } = await db.query("SELECT signing_secret_encrypted FROM notification_webhook_endpoints");
  assert.ok(!rows[0].signing_secret_encrypted.includes("a-real-signing-secret-value-here"));
  assert.equal(decryptSecret(rows[0].signing_secret_encrypted), "a-real-signing-secret-value-here");
});

test("POST requires both tenant and organization scope - a platform-wide webhook endpoint doesn't make sense", async () => {
  const res = await request.post("/internal/webhook-endpoints").set(AUTH_HEADERS).send(basePayload());
  assert.equal(res.status, 422);
});

test("POST rejects a non-http(s) url and a too-short signing secret", async () => {
  const badUrl = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send({ ...basePayload(), url: "not-a-url" });
  assert.equal(badUrl.status, 422);

  const shortSecret = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send({ ...basePayload(), signing_secret: "short" });
  assert.equal(shortSecret.status, 422);
});

test("GET / lists endpoints scoped by tenant/org, never returning the secret, and supports platform-wide browse with no scope", async () => {
  await request.post("/internal/webhook-endpoints").set(tenantHeaders({ tenantId: 12, organizationId: 4 })).send(basePayload());
  await request.post("/internal/webhook-endpoints").set(tenantHeaders({ tenantId: 99, organizationId: 1 })).send({ ...basePayload(), event_code: "hrms.leave.approved" });

  const scoped = await request.get("/internal/webhook-endpoints").set(tenantHeaders({ tenantId: 12, organizationId: 4 }));
  assert.equal(scoped.body.data.length, 1);
  assert.equal(scoped.body.data[0].signing_secret_encrypted, undefined);

  const platformWide = await request.get("/internal/webhook-endpoints").set(AUTH_HEADERS);
  assert.equal(platformWide.body.data.length, 2);
});

test("a second endpoint for the exact same tenant/org/software/event_code combination is rejected (409)", async () => {
  await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  const dup = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  assert.equal(dup.status, 409);
});

test("a different event_code for the same tenant/org is allowed (not a conflict)", async () => {
  await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  const other = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send({ ...basePayload(), event_code: "crm.lead.updated" });
  assert.equal(other.status, 201);
});

test("PATCH updates the URL/timeout, and rotating the secret changes the encrypted value", async () => {
  const created = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  const id = created.body.data.id;

  const { rows: before } = await db.query("SELECT signing_secret_encrypted FROM notification_webhook_endpoints WHERE id = $1", [id]);

  const res = await request.patch(`/internal/webhook-endpoints/${id}`).set(tenantHeaders()).send({ url: "https://new-url.example.com/hook", timeout_ms: 15000, signing_secret: "a-brand-new-rotated-secret-value" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.url, "https://new-url.example.com/hook");
  assert.equal(res.body.data.timeout_ms, 15000);

  const { rows: after } = await db.query("SELECT signing_secret_encrypted FROM notification_webhook_endpoints WHERE id = $1", [id]);
  assert.notEqual(before[0].signing_secret_encrypted, after[0].signing_secret_encrypted);
  assert.equal(decryptSecret(after[0].signing_secret_encrypted), "a-brand-new-rotated-secret-value");
});

test("PATCH/DELETE on an out-of-scope id returns 404, never leaking existence across tenants", async () => {
  const created = await request.post("/internal/webhook-endpoints").set(tenantHeaders({ tenantId: 12, organizationId: 4 })).send(basePayload());
  const id = created.body.data.id;

  const patchWrongScope = await request.patch(`/internal/webhook-endpoints/${id}`).set(tenantHeaders({ tenantId: 99, organizationId: 1 })).send({ url: "https://x.example.com" });
  assert.equal(patchWrongScope.status, 404);

  const deleteWrongScope = await request.delete(`/internal/webhook-endpoints/${id}`).set(tenantHeaders({ tenantId: 99, organizationId: 1 }));
  assert.equal(deleteWrongScope.status, 404);
});

test("DELETE deactivates (soft) rather than hard-deleting", async () => {
  const created = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
  const id = created.body.data.id;

  const res = await request.delete(`/internal/webhook-endpoints/${id}`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.active, false);

  const { rows } = await db.query("SELECT active FROM notification_webhook_endpoints WHERE id = $1", [id]);
  assert.equal(rows[0].active, false);
});

test("POST returns 503 (not a raw 500) when the encryption key is not configured", async () => {
  const key = env.webhookSecretEncryptionKey;
  env.webhookSecretEncryptionKey = undefined;
  try {
    const res = await request.post("/internal/webhook-endpoints").set(tenantHeaders()).send(basePayload());
    assert.equal(res.status, 503);
  } finally {
    env.webhookSecretEncryptionKey = key;
  }
});
