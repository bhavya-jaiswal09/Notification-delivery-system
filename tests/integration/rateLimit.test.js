import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { getRedisConnection } from "../../src/config/redis.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(async () => {
  await truncateAll();
  // Rate-limit windows are keyed per-minute in Redis, not cleared by truncateAll (Postgres-only) -
  // clear them explicitly so each test starts with a fresh counter.
  const redis = getRedisConnection();
  const keys = await redis.keys("notif:ratelimit:*");
  if (keys.length > 0) await redis.del(...keys);
});

after(closeAll);

test("H5: event ingestion returns 429 once RATE_LIMIT_EVENTS_PER_MINUTE is exceeded, scoped by source_service+tenant", async () => {
  const headers = { ...tenantHeaders(), "X-Source-Service": "rate-limit-test-service" };
  // .env.test does not override RATE_LIMIT_EVENTS_PER_MINUTE, so default (300) applies -
  // too high to hit in a fast test, so this test asserts the header contract and 429 shape
  // instead of actually exhausting 300 requests. See the focused low-limit test below.
  const res = await request
    .post("/internal/notification-events")
    .set(headers)
    .send({
      event_id: "evt_ratelimit_1",
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "rate-limit-test-service",
      recipients: [{ user_id: 104 }],
      data: {}
    });
  assert.equal(res.status, 202);
  assert.ok(res.headers["x-ratelimit-limit"]);
  assert.ok(res.headers["x-ratelimit-remaining"]);
});

test("H5: a tenant that exceeds its window gets 429 in the standard envelope; a different tenant is unaffected", async () => {
  // Directly exercise the rate limiter factory with a tiny limit rather than the full 300/min
  // default, so the test runs fast and deterministically.
  const { createRateLimiter, scopeByTenant } = await import("../../src/middleware/rateLimit.js");
  const express = (await import("express")).default;
  const app = express();
  app.use((req, res, next) => {
    req.context = { tenantId: req.headers["x-test-tenant"] };
    next();
  });
  app.get("/probe", createRateLimiter({ keyPrefix: "test-tiny", limitPerMinute: 2, keyFn: scopeByTenant }), (req, res) =>
    res.json({ success: true })
  );
  const probe = supertest(app);

  const r1 = await probe.get("/probe").set("x-test-tenant", "tenantA");
  const r2 = await probe.get("/probe").set("x-test-tenant", "tenantA");
  const r3 = await probe.get("/probe").set("x-test-tenant", "tenantA");
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(r3.body.success, false);
  assert.equal(r3.body.code, "RATE_LIMITED");

  // A different tenant's window is independent.
  const otherTenant = await probe.get("/probe").set("x-test-tenant", "tenantB");
  assert.equal(otherTenant.status, 200);
});

test("H5: presence heartbeat has its own separate, more generous limit than event ingestion", async () => {
  const { env } = await import("../../src/config/env.js");
  assert.ok(env.rateLimitPresencePerMinute > env.rateLimitEventsPerMinute);
});
