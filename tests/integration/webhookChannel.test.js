import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import http from "node:http";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { env } from "../../src/config/env.js";
import { webhookChannel } from "../../src/channels/webhook/webhook.channel.js";
import { createWebhookEndpoint } from "../../src/modules/webhooks/webhookEndpoints.repository.js";

let server;
let received = [];
let nextResponse;
let serverUrl;
let originalKey;

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, rawBody: Buffer.concat(chunks).toString() });
      const r = nextResponse || { status: 200, body: "ok" };
      res.writeHead(r.status, { "Content-Type": "text/plain" });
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
  await new Promise((resolve) => server.close(resolve));
  await closeAll();
});

beforeEach(async () => {
  await truncateAll();
  received = [];
  nextResponse = null;
});

async function seedEndpoint({ tenantId = 12, organizationId = 4, softwareId = null, eventCode = null, url = serverUrl, signingSecret = "top-secret-signing-key-value", timeoutMs = 5000 } = {}) {
  return createWebhookEndpoint({ tenantId, organizationId, softwareId, eventCode, url, signingSecret, timeoutMs });
}

function delivery(overrides = {}) {
  return {
    id: 42,
    requestId: 7,
    tenantId: 12,
    organizationId: 4,
    softwareId: null,
    eventCode: "crm.lead.assigned",
    entityType: "lead",
    entityId: "981",
    rendered: { data: { lead_id: 981, lead_name: "Rahul" } },
    ...overrides
  };
}

test("dispatch sends a correctly-signed POST with idempotency/event headers to the resolved endpoint", async () => {
  await seedEndpoint({ signingSecret: "my-signing-secret" });
  const result = await webhookChannel.dispatch(delivery());

  assert.equal(result.success, true);
  const r = received[0];
  assert.equal(r.method, "POST");
  assert.equal(r.headers["content-type"], "application/json");
  assert.equal(r.headers["x-webhook-id"], "42"); // stable per delivery id - the idempotency key a receiver dedupes on
  assert.equal(r.headers["x-webhook-event"], "crm.lead.assigned");
  assert.ok(r.headers["x-webhook-timestamp"]);
  assert.ok(r.headers["x-webhook-signature"].startsWith("sha256="));

  const expectedSignature = crypto.createHmac("sha256", "my-signing-secret").update(`${r.headers["x-webhook-timestamp"]}.${r.rawBody}`).digest("hex");
  assert.equal(r.headers["x-webhook-signature"], `sha256=${expectedSignature}`);

  const body = JSON.parse(r.rawBody);
  assert.equal(body.event_code, "crm.lead.assigned");
  assert.equal(body.delivery_id, 42);
  assert.equal(body.request_id, 7);
  assert.deepEqual(body.data, { lead_id: 981, lead_name: "Rahul" });
});

test("a wrong signing secret produces a different signature - the receiver could genuinely reject it", async () => {
  await seedEndpoint({ signingSecret: "correct-secret" });
  await webhookChannel.dispatch(delivery());
  const r = received[0];

  const wrongSignature = crypto.createHmac("sha256", "wrong-secret").update(`${r.headers["x-webhook-timestamp"]}.${r.rawBody}`).digest("hex");
  assert.notEqual(r.headers["x-webhook-signature"], `sha256=${wrongSignature}`);
});

test("the idempotency header (X-Webhook-Id) is identical across two dispatch attempts for the SAME delivery - a receiver can dedupe a retry", async () => {
  await seedEndpoint();
  await webhookChannel.dispatch(delivery({ id: 99 }));
  await webhookChannel.dispatch(delivery({ id: 99 }));

  assert.equal(received[0].headers["x-webhook-id"], "99");
  assert.equal(received[1].headers["x-webhook-id"], "99");
});

test("event_code selects the exact-match endpoint over a tenant-wide wildcard", async () => {
  await seedEndpoint({ eventCode: null, url: `${serverUrl}/wildcard` });
  await seedEndpoint({ eventCode: "crm.lead.assigned", url: `${serverUrl}/exact` });

  await webhookChannel.dispatch(delivery());
  assert.equal(received[0].url, "/exact");
});

test("no endpoint configured for this tenant/org/event -> suppressed (TERMINAL, never retried, never DLQ'd by the classification itself)", async () => {
  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.success, false);
  assert.equal(result.suppressed, true);
  assert.equal(result.suppressionReason, "WEBHOOK_ENDPOINT_NOT_CONFIGURED");
  assert.equal(received.length, 0);
});

test("an inactive (deactivated) endpoint is treated the same as none configured - suppressed, not attempted", async () => {
  const endpoint = await seedEndpoint();
  await db.query("UPDATE notification_webhook_endpoints SET active = FALSE WHERE id = $1", [endpoint.id]);

  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.suppressed, true);
  assert.equal(received.length, 0);
});

test("a 2xx response is success regardless of body content", async () => {
  await seedEndpoint();
  nextResponse = { status: 204, body: "" };
  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.success, true);
});

test("4xx (e.g. 400) is classified TERMINAL - never retried, never leaks the receiver's response body", async () => {
  await seedEndpoint();
  nextResponse = { status: 400, body: "some untrusted attacker-controlled text" };
  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.success, false);
  assert.equal(result.errorClass, "TERMINAL");
  assert.equal(result.errorCode, "WEBHOOK_HTTP_400");
  assert.ok(!result.safeErrorMessage.includes("untrusted"));
});

test("5xx is classified RETRYABLE", async () => {
  await seedEndpoint();
  nextResponse = { status: 503, body: "" };
  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.errorClass, "RETRYABLE");
  assert.equal(result.errorCode, "WEBHOOK_HTTP_503");
});

test("429 is classified RETRYABLE", async () => {
  await seedEndpoint();
  nextResponse = { status: 429, body: "" };
  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.errorClass, "RETRYABLE");
});

test("a timeout is classified RETRYABLE and respects the endpoint's own timeout_ms", async () => {
  const slowServer = http.createServer((req, res) => {
    setTimeout(() => res.end("late"), 3000);
  });
  await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  try {
    // 1000ms is the schema's own minimum (notification_webhook_endpoints_timeout_ms_check) -
    // the server sleeps 3s so this still reliably aborts on the endpoint's configured timeout.
    await seedEndpoint({ url: `http://127.0.0.1:${slowServer.address().port}`, timeoutMs: 1000 });
    const start = Date.now();
    const result = await webhookChannel.dispatch(delivery());
    const elapsed = Date.now() - start;
    assert.equal(result.errorClass, "RETRYABLE");
    assert.equal(result.errorCode, "WEBHOOK_TIMEOUT");
    assert.ok(elapsed < 2000, `expected to abort around 1000ms, took ${elapsed}ms`);
  } finally {
    await new Promise((resolve) => slowServer.close(resolve));
  }
});

test("a network error (nothing listening) is classified RETRYABLE", async () => {
  await seedEndpoint({ url: "http://127.0.0.1:1" });
  const result = await webhookChannel.dispatch(delivery());
  assert.equal(result.errorClass, "RETRYABLE");
  assert.equal(result.errorCode, "WEBHOOK_NETWORK_ERROR");
});

test("dispatch returns CHANNEL_NOT_CONFIGURED (terminal) without making a request when the encryption key is unset", async () => {
  await seedEndpoint();
  const key = env.webhookSecretEncryptionKey;
  env.webhookSecretEncryptionKey = undefined;
  try {
    const result = await webhookChannel.dispatch(delivery());
    assert.equal(result.errorClass, "TERMINAL");
    assert.equal(result.errorCode, "CHANNEL_NOT_CONFIGURED");
    assert.equal(received.length, 0);
  } finally {
    env.webhookSecretEncryptionKey = key;
  }
});

test("getCapabilities reports configured=true only when the encryption key is set", () => {
  assert.equal(webhookChannel.getCapabilities().configured, true);
});
