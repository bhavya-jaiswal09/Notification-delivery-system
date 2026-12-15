// Real chaos test - actually restarts the `notification-service-postgres` Docker container
// (docker-compose.yml's own container_name) mid-test and proves the running app self-heals
// without a manual restart, using the app's OWN shared `pg.Pool` (src/config/database.js),
// not a fresh connection per query. This is deliberately NOT part of `npm run test:integration`
// (it lives outside tests/integration/, so that glob never picks it up) - it is slow (a real
// container restart takes several seconds), destructive to whatever else is using this
// container concurrently, and requires Docker, so it only runs when explicitly requested.
//
// Run: CHAOS_TESTS=1 npm run test:chaos
// Requires: `docker-compose up -d` already running for this repo (container name
// notification-service-postgres) - same containers `npm run test:integration` itself
// connects to.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import db from "../../src/config/database.js";
import { closeAll } from "../integration/helpers.js";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

const CONTAINER = "notification-service-postgres";

let request;

before(() => {
  if (!enabled) return;
  request = supertest(createApp());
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

test("the app's Postgres pool self-heals after a real container restart, with no manual intervention", { skip }, async () => {
  const before1 = await request.get("/ready");
  assert.equal(before1.status, 200, "expected Postgres to be reachable before the test starts");

  execSync(`docker restart ${CONTAINER}`, { stdio: "pipe" });

  // Immediately after a restart, /ready should report the outage honestly (503) rather than
  // silently pass with a stale/cached result - this is /health.routes.js's own real behavior,
  // not something this test fakes.
  await waitFor(async () => {
    const res = await request.get("/ready");
    return res.status === 503;
  }, 10_000).catch(() => {
    // A restart fast enough that this window was missed entirely is not a failure of the
    // recovery property this test actually cares about - proceed to the recovery assertion
    // regardless.
  });

  // Recovery: /ready returns 200 again within a reasonable window, and a REAL write (event
  // ingestion, the exact path every production caller uses) succeeds afterward - not just a
  // trivial SELECT 1.
  await waitFor(async () => {
    const res = await request.get("/ready");
    return res.status === 200;
  }, 30_000);

  const { AUTH_HEADERS } = await import("../integration/helpers.js");
  const eventRes = await request
    .post("/internal/notification-events")
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12", "X-Organization-Id": "4", "X-Source-Service": "lead-service" })
    .send({
      event_id: `evt_chaos_pg_${Date.now()}`,
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      occurred_at: new Date().toISOString(),
      recipients: [{ user_id: 104 }],
      data: {}
    });
  assert.equal(eventRes.status, 202, "expected a real write to succeed after Postgres recovered");

  // The pool itself, not just the HTTP layer, is genuinely healthy again.
  const direct = await db.query("SELECT 1 AS ok");
  assert.equal(direct.rows[0].ok, 1);
});
