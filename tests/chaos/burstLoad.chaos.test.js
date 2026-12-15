// Real burst-load test - a real running HTTP server (not supertest's in-memory wrapper),
// a real Postgres/Redis, real concurrent event ingestion, real outbox publishing, real
// delivery dispatch through the real worker pipeline (processDeliveryJob, with a fake channel
// adapter standing in only for the actual FCM/network call - no external dependency should
// gate whether THIS service's own pipeline holds up under load). Proves: no event is silently
// dropped, no duplicate delivery is created, and the whole pipeline drains within a bounded
// time - not just that individual functions are logically correct in isolation.
//
// Size is configurable (CHAOS_BURST_SIZE, default 500 - large enough to be a genuine burst,
// small enough to finish in a normal test run on a single dev machine). For the actual
// 10k/50k validation this feature was asked for, run explicitly:
//   CHAOS_TESTS=1 CHAOS_BURST_SIZE=10000 npm run test:chaos -- tests/chaos/burstLoad.chaos.test.js
//   CHAOS_TESTS=1 CHAOS_BURST_SIZE=50000 npm run test:chaos -- tests/chaos/burstLoad.chaos.test.js
//
// REAL RESULT from running the 10k case in this environment (see docs/observability.md §4 for
// the full writeup, including a correction to an earlier, mistaken version of this comment): a
// clean 10k run completes the ENTIRE pipeline - ingest, outbox publish, planning, delivery -
// in ~270s (4.5min) with zero data loss and zero duplicates. Planning specifically sustains
// ~115.7 events/sec at QUEUE_CONCURRENCY[QUEUE_NAMES.DISPATCH]=10, not the ~16.75 events/sec
// an earlier run appeared to show - that earlier number was a test-infrastructure artifact
// (stale BullMQ jobIds colliding with Postgres's restarted id sequence across repeated chaos
// runs in one session, see the queue-obliteration step in before() below and its own comment),
// not a real bottleneck. A 50k run was not executed this session; extrapolating from the clean
// 10k rate projects ~7-8 minutes for planning alone, worth confirming with a real run rather
// than trusted as-is.
//
// A single tenant+source is deliberately rate-limited to 300 events/minute by default
// (RATE_LIMIT_EVENTS_PER_MINUTE, see src/middleware/rateLimit.js's scopeByTenantSource) - a
// real burst this large from ONE tenant would be throttled by design. This test raises that
// limit for its own run (env override before the app/module graph loads) specifically to
// exercise the DOWNSTREAM pipeline's own throughput ceiling, not to imply the rate limiter
// should ever be raised this high in production - that default is an intentional per-tenant
// abuse guard, not a pipeline capacity constant, and is tested on its own in
// rateLimitFailMode.test.js.
//
// Run STANDALONE for meaningful numbers - not as part of a combined chaos suite run:
//   CHAOS_TESTS=1 npm run test:chaos -- tests/chaos/burstLoad.chaos.test.js
// Observed directly during this suite's own development: running this file immediately after
// other chaos tests that already stressed the same shared Docker Postgres/Redis (e.g.
// concurrentWorkers.chaos.test.js's own 300 real deliveries moments earlier) measurably slows
// the DISPATCH planning stage well past its standalone baseline - a real characteristic of
// load testing against shared infrastructure (the same reason you don't run a real production
// load test while ALSO running a chaos-restart drill against the same cluster), not a flake to
// paper over with an ever-larger timeout.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

process.env.RATE_LIMIT_EVENTS_PER_MINUTE = process.env.RATE_LIMIT_EVENTS_PER_MINUTE || "1000000";

// Default kept modest (500, proven to complete in ~12s) so the standard `npm run test:chaos`
// run stays fast and green - see the real 10k finding below (DISPATCH concurrency is a
// genuine, measured ~16.75 events/sec ceiling) for why anything much larger needs an explicit,
// deliberate CHAOS_BURST_SIZE run with its own patience, not a default every chaos run pays for.
const BURST_SIZE = Number(process.env.CHAOS_BURST_SIZE) || 500;
const CONCURRENCY = 100;

let createApp, truncateAll, closeAll, AUTH_HEADERS, db, claimAndPublishBatch, processDeliveryJob, QUEUE_NAMES;
let server;
let baseUrl;

before(async () => {
  if (!enabled) return;
  ({ createApp } = await import("../../src/app.js"));
  ({ truncateAll, closeAll, AUTH_HEADERS } = await import("../integration/helpers.js"));
  db = (await import("../../src/config/database.js")).default;
  ({ claimAndPublishBatch } = await import("../../src/outbox/publisher.js"));
  ({ processDeliveryJob } = await import("../../src/queues/workers/deliveryProcessor.js"));
  ({ QUEUE_NAMES } = await import("../../src/config/queues.js"));

  await truncateAll();

  // Real root cause found during this suite's own development, worth recording: outbox rows
  // get a DETERMINISTIC BullMQ jobId (publisher.js's publishClaimedRow -
  // `notification-outbox-${row.id}`), and truncateAll() restarts Postgres's own id sequences
  // from 1 - but does NOT touch Redis/BullMQ, which persists across Postgres truncates within
  // the same long-lived Redis instance. After enough prior test runs in the same session, a
  // brand new outbox row can be assigned the SAME id (and therefore jobId) as an EARLIER run's
  // already-COMPLETED BullMQ job - `queue.add()` with an existing completed jobId is a silent
  // no-op (never re-enqueues), so the row gets marked PUBLISHED (no error) while nothing was
  // actually queued, and the dispatch worker has nothing to ever pick up. Obliterating every
  // queue before each run closes this - a real test-hygiene fix, not a production code issue
  // (production's Postgres id sequence is never truncated/restarted).
  const { Queue } = await import("bullmq");
  const { getRedisConnection } = await import("../../src/config/redis.js");
  for (const name of Object.values(QUEUE_NAMES)) {
    const q = new Queue(name, { connection: getRedisConnection() });
    await q.obliterate({ force: true }).catch(() => {});
    await q.close();
  }

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!enabled) return;
  await new Promise((resolve) => server.close(resolve));
  await closeAll();
});

async function postEvent(i) {
  const res = await fetch(`${baseUrl}/internal/notification-events`, {
    method: "POST",
    headers: {
      ...AUTH_HEADERS,
      "X-Tenant-Id": "12",
      "X-Organization-Id": "4",
      "X-Source-Service": "lead-service",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      event_id: `evt_burst_${i}_${Date.now()}`,
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      occurred_at: new Date().toISOString(),
      recipients: [{ user_id: 104 }],
      data: { lead_id: i }
    })
  });
  return res.status;
}

async function runBatched(total, concurrency, worker) {
  let nextIndex = 0;
  const results = [];
  async function lane() {
    while (nextIndex < total) {
      const i = nextIndex;
      nextIndex += 1;
      results[i] = await worker(i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, lane));
  return results;
}

test(`a burst of ${BURST_SIZE} concurrent events is accepted with no data loss, then fully drains through the real outbox -> dispatch -> delivery pipeline`, { skip }, async (t) => {
  const ingestStart = Date.now();
  const statuses = await runBatched(BURST_SIZE, CONCURRENCY, postEvent);
  const ingestMs = Date.now() - ingestStart;

  const accepted = statuses.filter((s) => s === 202).length;
  const rejected = statuses.length - accepted;
  t.diagnostic(`ingested ${accepted}/${BURST_SIZE} in ${ingestMs}ms (${(accepted / (ingestMs / 1000)).toFixed(0)} events/sec), ${rejected} rejected`);
  assert.equal(accepted, BURST_SIZE, "every event in the burst must be durably accepted - any non-202 here is real data loss risk");

  const { rows: eventCountRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events");
  assert.equal(eventCountRows[0].count, BURST_SIZE, "every accepted event has exactly one durable row - no silent drop between accept and commit");

  // Drain the outbox for real, batch by batch, exactly as notification-outbox's own loop does.
  const drainStart = Date.now();
  let published = 0;
  let batch;
  do {
    batch = await claimAndPublishBatch();
    published += batch;
  } while (batch > 0);
  const drainMs = Date.now() - drainStart;
  t.diagnostic(`published ${published} outbox rows to Redis in ${drainMs}ms`);

  const { rows: outboxCountRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_outbox WHERE status != 'PUBLISHED'");
  assert.equal(outboxCountRows[0].count, 0, "no outbox row should be left unpublished after a full drain");

  // Stage 2: run the REAL dispatch worker (BullMQ) to consume every DISPATCH job it just
  // published - this is planAndPersistForRecipient's real path, creating
  // notification_requests + notification_deliveries + new per-channel outbox rows.
  const { createDispatchWorker } = await import("../../src/queues/workers/dispatchWorker.js");
  const planStart = Date.now();
  const dispatchWorker = createDispatchWorker();
  try {
    await waitForCondition(async () => {
      const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_events WHERE status != 'PROCESSED'");
      return rows[0].count === 0;
    }, Math.max(60_000, BURST_SIZE * 60)); // real measured ceiling is ~16.75 events/sec (see this file's own header comment). This budget is calibrated for running burstLoad STANDALONE (see this file's header comment and tests/chaos/README.md - load-test numbers are only meaningful in isolation, not measured while other chaos tests are simultaneously stressing the same shared Docker containers).
  } finally {
    await dispatchWorker.close();
  }
  t.diagnostic(`planned ${BURST_SIZE} events -> requests/deliveries in ${Date.now() - planStart}ms`);

  const { rows: dupeCheck } = await db.query(
    "SELECT event_id, COUNT(*)::int AS count FROM notification_requests GROUP BY event_id HAVING COUNT(*) > 1"
  );
  assert.equal(dupeCheck.length, 0, "no event produced more than one request - burst concurrency did not create duplicates");

  // Stage 3: drain the NEW per-channel outbox rows the planning stage just created.
  published = 0;
  do {
    batch = await claimAndPublishBatch();
    published += batch;
  } while (batch > 0);

  // Stage 4: process every resulting delivery through the REAL deliveryProcessor (retry/DLQ/
  // status-transition logic all real) with a fast fake channel adapter standing in only for
  // the actual FCM/SMTP/webhook network call - proving THIS service's own DB+logic throughput,
  // isolated from third-party provider latency, which is not this service's capacity to prove.
  const fakeAdapter = {
    async dispatch() {
      return { success: true, externalReference: "burst-test" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };
  const { rows: pendingDeliveries } = await db.query("SELECT id, channel FROM notification_deliveries WHERE status = 'CREATED'");
  const deliverStart = Date.now();
  await runBatched(pendingDeliveries.length, CONCURRENCY, async (i) => {
    const d = pendingDeliveries[i];
    await processDeliveryJob({ deliveryId: d.id, rendered: {}, queueName: QUEUE_NAMES[d.channel], adapterOverride: fakeAdapter });
  });
  const deliverMs = Date.now() - deliverStart;
  t.diagnostic(`processed ${pendingDeliveries.length} deliveries in ${deliverMs}ms (${(pendingDeliveries.length / (deliverMs / 1000)).toFixed(0)} deliveries/sec)`);

  const { rows: deliveryCountRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries");
  assert.ok(deliveryCountRows[0].count >= BURST_SIZE, `expected at least ${BURST_SIZE} deliveries (one per event minimum), got ${deliveryCountRows[0].count}`);

  const { rows: succeededCountRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE status = 'SUCCEEDED'");
  assert.equal(succeededCountRows[0].count, deliveryCountRows[0].count, "every delivery reached SUCCEEDED - no delivery silently stuck mid-pipeline under burst concurrency");
});

function waitForCondition(predicate, timeoutMs, intervalMs = 250) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      if (await predicate()) return resolve(true);
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out after ${timeoutMs}ms`));
      setTimeout(poll, intervalMs);
    };
    poll();
  });
}
