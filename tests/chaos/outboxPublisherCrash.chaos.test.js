// Real chaos test - a genuine OS-level process kill (SIGKILL) of a real, separately-spawned
// `node src/outbox/publisher.js` process (the exact script `notification-outbox`'s PM2 app
// runs - see ecosystem.config.js), not an in-process simulation. Proves the stale-claim
// recovery sweep (publisher.js's own recoverStaleClaims(), STALE_CLAIM_SECONDS=60) actually
// works when the process that claimed a batch is truly gone, and that a second, independently
// started publisher process picks up and completes the abandoned rows with no duplicates
// (deterministic BullMQ jobId - a republish of an already-enqueued job is a no-op).
//
// Takes ~65-90s (STALE_CLAIM_SECONDS is not currently configurable via env - see the note in
// publisher.js) - this is a real constraint of the mechanism being tested, not padding.
//
// Run: CHAOS_TESTS=1 npm run test:chaos
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import db from "../../src/config/database.js";
import { getRedisConnection } from "../../src/config/redis.js";
import { truncateAll, closeAll } from "../integration/helpers.js";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLISHER_SCRIPT = path.join(__dirname, "..", "..", "src", "outbox", "publisher.js");
const ROW_COUNT = 200;

beforeEach(async () => {
  if (!enabled) return;
  await truncateAll();
  // Redis/BullMQ state is NOT touched by truncateAll() (that's Postgres-only) - a leftover
  // "notification-inapp" queue from a previous run of this same test would inflate the job
  // count this test asserts on, so it must be cleared explicitly too.
  const { Queue } = await import("bullmq");
  const queue = new Queue("notification-inapp", { connection: getRedisConnection() });
  await queue.obliterate({ force: true }).catch(() => {});
  await queue.close();
});

after(async () => {
  if (!enabled) return;
  await closeAll();
  await getRedisConnection().quit().catch(() => {});
});

function spawnPublisher() {
  const child = spawn(process.execPath, [PUBLISHER_SCRIPT], {
    env: { ...process.env },
    stdio: "ignore"
  });
  child.unref();
  return child;
}

/** Polls exitCode rather than trusting the 'exit' event - avoids relying on Node's child-process event delivery timing on this platform. */
function waitForExit(child, timeoutMs) {
  return waitFor(() => child.exitCode !== null || child.signalCode !== null, timeoutMs, 100);
}

function waitFor(predicate, timeoutMs, intervalMs = 1000) {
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

async function seedOutboxRows(count) {
  const values = [];
  const params = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * 2;
    values.push(`('notification_delivery', $${base + 1}, 'notification.delivery.created', 'notification-inapp', $${base + 2}::jsonb, 'PENDING')`);
    params.push(i + 1, JSON.stringify({ deliveryId: i + 1, rendered: {} }));
  }
  await db.query(
    `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status) VALUES ${values.join(",")}`,
    params
  );
}

test(`a real SIGKILL of the outbox publisher process mid-batch leaves rows recoverable, and a second independently-started publisher process completes all ${ROW_COUNT} rows with no duplicates`, { skip, timeout: 180_000 }, async () => {
  await seedOutboxRows(ROW_COUNT);

  const crashingPublisher = spawnPublisher();
  // Give it a moment to actually claim a batch (BATCH_SIZE=50 per publisher.js) before killing
  // it - long enough to guarantee it has started claiming, short enough to likely catch it
  // mid-flight rather than having already finished all 200 rows (200/50 = 4 batches).
  await new Promise((resolve) => setTimeout(resolve, 300));
  crashingPublisher.kill("SIGKILL");
  await waitForExit(crashingPublisher, 10_000);

  const { rows: afterKill } = await db.query("SELECT status, COUNT(*)::int AS count FROM notification_outbox GROUP BY status ORDER BY status");
  // Not asserting a specific split here - genuinely OS-scheduling-dependent how far it got in
  // 300ms. What matters is proving recovery from whatever state it's actually in.

  const recoveryPublisher = spawnPublisher();
  try {
    await waitFor(async () => {
      const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_outbox WHERE status != 'PUBLISHED'");
      return rows[0].count === 0;
    }, 120_000);
  } finally {
    recoveryPublisher.kill("SIGKILL");
    await waitForExit(recoveryPublisher, 10_000).catch(() => {});
  }

  const { rows: finalCounts } = await db.query("SELECT status, COUNT(*)::int AS count FROM notification_outbox GROUP BY status");
  assert.equal(finalCounts.length, 1);
  assert.equal(finalCounts[0].status, "PUBLISHED");
  assert.equal(finalCounts[0].count, ROW_COUNT, `all ${ROW_COUNT} rows reached PUBLISHED after crash recovery (state right after the kill was: ${JSON.stringify(afterKill)})`);

  // No duplicate BullMQ jobs - deterministic jobId means the crashed publisher's partial work
  // (if any rows it claimed also got as far as calling queue.add before dying) and the
  // recovery publisher's later re-publish of the same rows collapse into one job each.
  const queue = new (await import("bullmq")).Queue("notification-inapp", { connection: getRedisConnection() });
  try {
    const counts = await queue.getJobCounts("waiting", "active", "completed", "delayed");
    const total = counts.waiting + counts.active + counts.completed + counts.delayed;
    assert.equal(total, ROW_COUNT, `expected exactly ${ROW_COUNT} distinct BullMQ jobs, no duplicates from the crash+recovery, got ${JSON.stringify(counts)}`);
  } finally {
    await queue.obliterate({ force: true }).catch(() => {});
    await queue.close();
  }
});
