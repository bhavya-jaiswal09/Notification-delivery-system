import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { emailChannel } from "../../src/channels/email/email.channel.js";
import { env } from "../../src/config/env.js";

// A fake Asynchronous Email Service that records what it received and replies with a
// configurable response - same pattern the BFF's own proxy tests use.
let server;
let received = [];
let nextResponse;
let originalUrl;
let originalToken;

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      } catch {
        body = null;
      }
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      const r = nextResponse || { status: 202, body: { success: true, data: { email_id: 999, status: "QUEUED" } } };
      res.writeHead(r.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(r.body));
    });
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
});

beforeEach(() => {
  received = [];
  nextResponse = null;
});

function delivery(overrides = {}) {
  return {
    id: 42,
    tenantId: 12,
    organizationId: 4,
    rendered: {
      templateCode: "crm_lead_assigned",
      data: { lead_name: "Rahul" },
      recipientEmail: "agent@example.com",
      recipientName: "Agent",
      actorUserId: 101
    },
    ...overrides
  };
}

test("dispatch sends the correct headers: auth, tenant/org, Idempotency-Key, X-User-Id from actorUserId", async () => {
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, true);
  assert.equal(result.externalReference, "999");

  const r = received[0];
  assert.equal(r.method, "POST");
  assert.equal(r.url, "/internal/emails");
  assert.equal(r.headers.authorization, "Bearer test-async-email-token");
  assert.equal(r.headers["x-tenant-id"], "12");
  assert.equal(r.headers["x-organization-id"], "4");
  assert.equal(r.headers["x-user-id"], "101");
  assert.equal(r.headers["idempotency-key"], "notification-delivery:42");
});

test("dispatch omits X-User-Id when there is no actor (system-generated notification)", async () => {
  await emailChannel.dispatch(delivery({ rendered: { ...delivery().rendered, actorUserId: null } }));
  assert.equal(received[0].headers["x-user-id"], undefined);
});

test("dispatch sends template_code + data + recipients in the exact shape the Email Service expects", async () => {
  await emailChannel.dispatch(delivery());
  const body = received[0].body;
  assert.equal(body.template_code, "crm_lead_assigned");
  assert.deepEqual(body.data, { lead_name: "Rahul" });
  assert.deepEqual(body.recipients, [{ type: "to", email: "agent@example.com", name: "Agent" }]);
  assert.equal(body.priority, "transactional");
  assert.equal(body.metadata.notification_delivery_id, 42);
});

test("a 202 accepted response is treated as success with the returned email_id as externalReference", async () => {
  nextResponse = { status: 202, body: { success: true, data: { email_id: 12345, status: "QUEUED" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, true);
  assert.equal(result.externalReference, "12345");
});

test("a 200 idempotent-replay response is also treated as success", async () => {
  nextResponse = { status: 200, body: { success: true, data: { email_id: 12345, status: "QUEUED" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, true);
});

test("a 422 (missing template variable) is classified TERMINAL - must not be retried", async () => {
  nextResponse = { status: 422, body: { success: false, error: { code: "UNPROCESSABLE", message: "template requires lead_name" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, false);
  assert.equal(result.errorClass, "TERMINAL");
  assert.equal(result.safeErrorMessage, "template requires lead_name");
});

test("a 422 with error.code SUPPRESSED is classified distinctly (suppressed:true) - never confused with an ordinary validation 422", async () => {
  nextResponse = { status: 422, body: { success: false, error: { code: "SUPPRESSED", message: "Recipient is suppressed and cannot be sent to" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, false);
  assert.equal(result.errorClass, "TERMINAL");
  assert.equal(result.suppressed, true);
  assert.equal(result.errorCode, "ASYNC_EMAIL_SERVICE_SUPPRESSED");
});

test("a 422 with error.code UNPROCESSABLE (invalid template data) is NOT flagged as suppressed", async () => {
  nextResponse = { status: 422, body: { success: false, error: { code: "UNPROCESSABLE", message: "template requires lead_name" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, false);
  assert.equal(result.suppressed, undefined);
});

test("a 503 (dependency unavailable) is classified RETRYABLE", async () => {
  nextResponse = { status: 503, body: { success: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: "database unavailable" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.success, false);
  assert.equal(result.errorClass, "RETRYABLE");
});

test("a 401 (auth misconfigured) is classified TERMINAL - retrying with the same bad token never helps", async () => {
  nextResponse = { status: 401, body: { success: false, error: { code: "UNAUTHENTICATED", message: "bad token" } } };
  const result = await emailChannel.dispatch(delivery());
  assert.equal(result.errorClass, "TERMINAL");
});

test("a network/timeout failure is classified RETRYABLE - safe because Idempotency-Key protects against duplicate send", async () => {
  const badUrl = env.asyncEmailServiceUrl;
  env.asyncEmailServiceUrl = "http://127.0.0.1:1"; // nothing listens here
  try {
    const result = await emailChannel.dispatch(delivery());
    assert.equal(result.success, false);
    assert.equal(result.errorClass, "RETRYABLE");
    assert.equal(result.errorCode, "ASYNC_EMAIL_SERVICE_NETWORK_ERROR");
  } finally {
    env.asyncEmailServiceUrl = badUrl;
  }
});

test("dispatch returns CHANNEL_NOT_CONFIGURED (terminal) without making a request when unconfigured", async () => {
  const url = env.asyncEmailServiceUrl;
  const token = env.asyncEmailServiceApiToken;
  env.asyncEmailServiceUrl = undefined;
  env.asyncEmailServiceApiToken = undefined;
  try {
    const result = await emailChannel.dispatch(delivery());
    assert.equal(result.errorClass, "TERMINAL");
    assert.equal(result.errorCode, "CHANNEL_NOT_CONFIGURED");
    assert.equal(received.length, 0);
  } finally {
    env.asyncEmailServiceUrl = url;
    env.asyncEmailServiceApiToken = token;
  }
});

test("buildIdempotencyKey produces the documented notification-delivery:<id> shape", () => {
  assert.equal(emailChannel.buildIdempotencyKey(42), "notification-delivery:42");
});

test("getCapabilities reports configured=true only when both URL and token are set", () => {
  assert.equal(emailChannel.getCapabilities().configured, true);
});

// --- queryStatus (delivery-feedback sync - see emailOutcomeSync.service.js) ---

function outcomeDelivery(overrides = {}) {
  return { id: 42, tenantId: 12, organizationId: 4, externalReference: "999", ...overrides };
}

test("queryStatus sends a scoped GET with no Idempotency-Key/Content-Type (read-only, not a send)", async () => {
  nextResponse = { status: 200, body: { success: true, data: { email: { status: "DELIVERED" } } } };
  const result = await emailChannel.queryStatus(outcomeDelivery());

  assert.deepEqual(result, { status: "DELIVERED" });
  const r = received[0];
  assert.equal(r.method, "GET");
  assert.equal(r.url, "/internal/emails/999");
  assert.equal(r.headers.authorization, "Bearer test-async-email-token");
  assert.equal(r.headers["x-tenant-id"], "12");
  assert.equal(r.headers["x-organization-id"], "4");
  assert.equal(r.headers["idempotency-key"], undefined);
});

test("queryStatus returns DELIVERY_UNKNOWN (a signal to stop polling) on a 404 - never retries forever on a definite miss", async () => {
  nextResponse = { status: 404, body: { success: false, error: { code: "NOT_FOUND", message: "Email not found" } } };
  const result = await emailChannel.queryStatus(outcomeDelivery());
  assert.deepEqual(result, { status: "DELIVERY_UNKNOWN" });
});

test("queryStatus returns null (transient, caller should retry later) on a 500", async () => {
  nextResponse = { status: 500, body: { success: false, error: { code: "INTERNAL_ERROR", message: "boom" } } };
  const result = await emailChannel.queryStatus(outcomeDelivery());
  assert.equal(result, null);
});

test("queryStatus returns null on a network error - never throws, never fabricates a status", async () => {
  const badUrl = env.asyncEmailServiceUrl;
  env.asyncEmailServiceUrl = "http://127.0.0.1:1";
  try {
    const result = await emailChannel.queryStatus(outcomeDelivery());
    assert.equal(result, null);
  } finally {
    env.asyncEmailServiceUrl = badUrl;
  }
});
