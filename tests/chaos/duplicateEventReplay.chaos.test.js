// Real chaos test - TRUE concurrency (20 simultaneous HTTP requests via Promise.all against a
// real running server), not a sequential "call it twice and check" simulation. Proves the
// unique (source_service, tenant_id, organization_id, idempotency_key) constraint
// (migration 001/018) actually holds up under a genuine race at the database level, not just
// under the ordering node:test happens to schedule two sequential awaits in.
//
// Run: CHAOS_TESTS=1 npm run test:chaos
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

// The Redis-backed rate limiter (src/middleware/rateLimit.js) captures its limitPerMinute in a
// closure AT MODULE-IMPORT TIME (events.routes.js's own createRateLimiter(...) call, not
// per-request) - so this must be set on `env` BEFORE src/app.js (and everything it transitively
// imports) is ever imported, which means a dynamic import inside before() rather than a
// top-level static import (hoisted, would already have run first). This closes a real,
// observed test-isolation issue: the limiter is keyed by tenant+source and shares state across
// every chaos test file using the same combination within the same real Redis sliding window -
// running the full chaos suite back-to-back can exhaust the default 300/minute bucket before
// this file even starts. Same "test the pipeline, not the rate limiter itself" reasoning
// burstLoad.chaos.test.js's own comment documents - rateLimitFailMode.test.js is the real,
// dedicated test for the limiter's own behavior.
process.env.RATE_LIMIT_EVENTS_PER_MINUTE = process.env.RATE_LIMIT_EVENTS_PER_MINUTE || "1000000";

const CONCURRENCY = 20;

let AUTH_HEADERS, truncateAll, closeAll, db;
let server;
let baseUrl;

before(async () => {
  if (!enabled) return;
  ({ AUTH_HEADERS, truncateAll, closeAll } = await import("../integration/helpers.js"));
  db = (await import("../../src/config/database.js")).default;
  const { createApp } = await import("../../src/app.js");
  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  if (!enabled) return;
  await truncateAll();
});

after(async () => {
  if (!enabled) return;
  await new Promise((resolve) => server.close(resolve));
  await closeAll();
});

async function postEvent(body, headers) {
  const res = await fetch(`${baseUrl}/internal/notification-events`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test(`${CONCURRENCY} truly concurrent replays of the SAME event_id create exactly one durable event row`, { skip }, async () => {
  const headers = { ...AUTH_HEADERS, "X-Tenant-Id": "12", "X-Organization-Id": "4", "X-Source-Service": "lead-service" };
  const body = {
    event_id: `evt_dup_${Date.now()}`,
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    occurred_at: new Date().toISOString(),
    recipients: [{ user_id: 104 }],
    data: {}
  };

  const results = await Promise.all(Array.from({ length: CONCURRENCY }, () => postEvent(body, headers)));

  for (const r of results) {
    assert.equal(r.status, 202, JSON.stringify(r.body));
  }

  const eventIds = new Set(results.map((r) => r.body.data.event_id));
  assert.equal(eventIds.size, 1, "every concurrent replay resolved to the SAME logical event, not 20 different ones");

  const duplicateFlags = results.map((r) => r.body.data.duplicate);
  assert.ok(duplicateFlags.filter((d) => d === false).length <= 1, "at most one request should have been the genuine first insert");

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events WHERE event_id = $1", [body.event_id]);
  assert.equal(rows[0].count, 1, "exactly one durable row exists despite 20 truly concurrent requests");
});

test(`${CONCURRENCY} truly concurrent replays of the SAME Idempotency-Key (different event_id) never create a second event`, { skip }, async () => {
  const headers = {
    ...AUTH_HEADERS,
    "X-Tenant-Id": "12",
    "X-Organization-Id": "4",
    "X-Source-Service": "lead-service",
    "Idempotency-Key": `idem-dup-${Date.now()}`
  };
  const makeBody = (i) => ({
    event_id: `evt_dup_idem_${Date.now()}_${i}`,
    event_code: "crm.lead.assigned",
    event_version: 1,
    source_service: "lead-service",
    occurred_at: new Date().toISOString(),
    recipients: [{ user_id: 104 }],
    data: {}
  });

  const results = await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => postEvent(makeBody(i), headers)));
  for (const r of results) {
    assert.equal(r.status, 202, JSON.stringify(r.body));
  }

  const eventIds = new Set(results.map((r) => r.body.data.event_id));
  assert.equal(eventIds.size, 1, "the same Idempotency-Key under true concurrency still resolves to exactly one event, even with 20 different event_ids offered");
});
