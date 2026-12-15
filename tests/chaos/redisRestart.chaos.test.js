// Real chaos test - restarts the `notification-service-redis` Docker container mid-test and
// proves BullMQ/the outbox publisher/ioredis's own shared connection (src/config/redis.js)
// self-heal, without restarting the app. See postgresRestart.chaos.test.js's header comment
// for the general chaos-test conventions (gating, exclusion from the normal test globs, etc).
//
// Run: CHAOS_TESTS=1 npm run test:chaos
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import db from "../../src/config/database.js";
import { getRedisConnection } from "../../src/config/redis.js";
import { claimAndPublishBatch } from "../../src/outbox/publisher.js";
import { truncateAll, closeAll, AUTH_HEADERS } from "../integration/helpers.js";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

const CONTAINER = "notification-service-redis";

let request;

before(() => {
  if (!enabled) return;
  request = supertest(createApp());
});

beforeEach(async () => {
  if (!enabled) return;
  await truncateAll();
});

after(async () => {
  if (!enabled) return;
  await closeAll();
});

function waitFor(predicate, timeoutMs, intervalMs = 500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      let ok = false;
      try {
        ok = await predicate();
      } catch {
        ok = false;
      }
      if (ok) return resolve(true);
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
      setTimeout(poll, intervalMs);
    };
    poll();
  });
}

test("ioredis's shared connection self-heals after a real container restart, and BullMQ publishing works again afterward", { skip }, async () => {
  const readyBefore = await getRedisConnection().ping();
  assert.equal(readyBefore, "PONG", "expected Redis to be reachable before the test starts");

  execSync(`docker restart ${CONTAINER}`, { stdio: "pipe" });

  // ioredis auto-reconnects by default (its own retryStrategy) - this proves that default is
  // actually effective against a real restart, not just configured and untested.
  await waitFor(async () => (await getRedisConnection().ping()) === "PONG", 30_000);

  // Recovery: a real event -> outbox -> claimAndPublishBatch (the exact path
  // notification-outbox's own loop runs) succeeds again after Redis came back.
  const eventRes = await request
    .post("/internal/notification-events")
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12", "X-Organization-Id": "4", "X-Source-Service": "lead-service" })
    .send({
      event_id: `evt_chaos_redis_${Date.now()}`,
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      occurred_at: new Date().toISOString(),
      recipients: [{ user_id: 104 }],
      data: {}
    });
  assert.equal(eventRes.status, 202);

  const published = await claimAndPublishBatch();
  assert.ok(published >= 1, "expected the outbox publisher to successfully publish to Redis again after recovery");

  const { rows } = await db.query("SELECT status FROM notification_outbox WHERE status = 'PUBLISHED'");
  assert.ok(rows.length >= 1);
});
