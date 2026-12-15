import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import supertest from "supertest";
import { createRateLimiter, scopeByTenant } from "../../src/middleware/rateLimit.js";
import { getRedisConnection } from "../../src/config/redis.js";
import { env } from "../../src/config/env.js";
import { closeAll } from "./helpers.js";

after(closeAll);

function appWithFailModeLimiter() {
  const app = express();
  app.use((req, res, next) => {
    req.context = { tenantId: "1" };
    next();
  });
  app.get(
    "/probe",
    createRateLimiter({ keyPrefix: "fail-mode-test", limitPerMinute: 100, keyFn: scopeByTenant }),
    (req, res) => res.json({ success: true })
  );
  return app;
}

/** Simulates a Redis outage by temporarily breaking the shared client instance's `incr`
 * method (a plain object method, safe to monkeypatch - unlike the ESM module export, which
 * Node refuses to redefine). Restores it unconditionally afterward. */
async function withBrokenRedis(fn) {
  const redis = getRedisConnection();
  const originalIncr = redis.incr.bind(redis);
  redis.incr = async () => {
    throw new Error("simulated Redis outage");
  };
  try {
    await fn();
  } finally {
    redis.incr = originalIncr;
  }
}

test("code review fix: rate limiter fails OPEN by default when Redis is unavailable", async () => {
  const original = env.rateLimitFailOpen;
  env.rateLimitFailOpen = true;
  try {
    await withBrokenRedis(async () => {
      const probe = supertest(appWithFailModeLimiter());
      const res = await probe.get("/probe");
      assert.equal(res.status, 200); // request allowed through despite Redis being "down"
    });
  } finally {
    env.rateLimitFailOpen = original;
  }
});

test("code review fix: RATE_LIMIT_FAIL_OPEN=false makes the limiter fail CLOSED (503) instead", async () => {
  const original = env.rateLimitFailOpen;
  env.rateLimitFailOpen = false;
  try {
    await withBrokenRedis(async () => {
      const probe = supertest(appWithFailModeLimiter());
      const res = await probe.get("/probe");
      assert.equal(res.status, 503);
      assert.equal(res.body.code, "RATE_LIMITER_UNAVAILABLE");
    });
  } finally {
    env.rateLimitFailOpen = original;
  }
});

test("the rate limiter works normally again once Redis is healthy", async () => {
  const probe = supertest(appWithFailModeLimiter());
  const res = await probe.get("/probe");
  assert.equal(res.status, 200);
  assert.ok(res.headers["x-ratelimit-limit"]);
});
