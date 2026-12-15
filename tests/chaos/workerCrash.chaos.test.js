// Real chaos test - exercises BullMQ's actual stalled-job recovery mechanism (lock expiry +
// re-queue), not a logical simulation, to prove "worker crash during delivery" is survivable:
// a job whose worker disappears mid-processing (abandoned lock, never released or renewed
// again - exactly what an OS-level crash/SIGKILL produces from BullMQ's point of view) is
// picked up and completed by a second, independent worker instance. Uses a forced disconnect
// (`worker.close(true)`, which abandons the active job without releasing its lock) rather than
// literally spawning and SIGKILLing a child OS process - a well-established way to test this
// exact mechanism without the platform-fragility of process signals on Windows, while still
// exercising BullMQ's REAL lock/stalled-detection code path, not a mock of it.
//
// `lockDuration`/`stalledInterval` are set far below BullMQ's 30s defaults for THIS TEST ONLY
// (via a raw `new Worker(...)`, bypassing src/queues/workers/channelWorkers.js's
// createChannelWorker, which does not expose this override) so the test finishes in seconds
// instead of ~30-60s - production's real workers use BullMQ's own defaults unless tuned via
// QUEUE_CONCURRENCY/worker options in that file.
//
// Run: CHAOS_TESTS=1 npm run test:chaos
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Queue, Worker } from "bullmq";
import { getRedisConnection } from "../../src/config/redis.js";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "../integration/helpers.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

const TEST_QUEUE = "notification-chaos-worker-crash-test";

let queue;

before(() => {
  if (!enabled) return;
  queue = new Queue(TEST_QUEUE, { connection: getRedisConnection() });
});

beforeEach(async () => {
  if (!enabled) return;
  await truncateAll();
  await queue.obliterate({ force: true }).catch(() => {});
});

after(async () => {
  if (!enabled) return;
  await queue.obliterate({ force: true }).catch(() => {});
  await queue.close();
  await closeAll();
});

function waitFor(predicate, timeoutMs, intervalMs = 200) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      const ok = await predicate();
      if (ok) return resolve(true);
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out after ${timeoutMs}ms`));
      setTimeout(poll, intervalMs);
    };
    poll();
  });
}

test("a delivery whose worker crashes mid-processing is completed by a second worker instance, exactly once", { skip }, async () => {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (12, 4, 104, 'crm.lead.assigned', '{}') RETURNING id`
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, 12, 4, 104, 'PUSH', 'CREATED', '{"title":"hi"}') RETURNING id`,
    [reqRows[0].id]
  );
  const deliveryId = delRows[0].id;

  let dispatchCallCount = 0;
  let releaseFirstAttempt;
  const firstAttemptStarted = new Promise((resolve) => {
    releaseFirstAttempt = resolve;
  });

  // A fake adapter, injected via processDeliveryJob's own adapterOverride (same mechanism
  // acceptanceScenario.test.js uses) - the FIRST call hangs indefinitely (simulating a worker
  // that died mid-network-call and will never return), the second call (from the recovering
  // worker) succeeds for real.
  const fakeAdapter = {
    async dispatch() {
      dispatchCallCount += 1;
      if (dispatchCallCount === 1) {
        releaseFirstAttempt();
        return new Promise(() => {}); // never resolves - this worker is about to be force-closed
      }
      return { success: true, externalReference: "recovered-after-crash" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };

  await queue.add("deliver", { deliveryId }, { jobId: `chaos-${deliveryId}` });

  const crashingWorker = new Worker(
    TEST_QUEUE,
    async (job) => {
      await processDeliveryJob({ deliveryId: job.data.deliveryId, rendered: {}, queueName: TEST_QUEUE, adapterOverride: fakeAdapter });
    },
    { connection: getRedisConnection(), lockDuration: 1000, stalledInterval: 500 }
  );

  await firstAttemptStarted;
  // Simulate the crash: abandon the active job without releasing its lock. force=true does
  // not wait for the in-flight job to finish - this is deliberately abrupt, matching what
  // actually happens when the OS kills a worker process mid-job.
  await crashingWorker.close(true);

  // A second, independent worker instance - standing in for whatever replacement process/pod
  // comes back up (or a sibling worker that was already running under PM2's multi-instance
  // config) - picks up the stalled job once BullMQ's stalled-check notices the lock expired.
  const recoveryWorker = new Worker(
    TEST_QUEUE,
    async (job) => {
      await processDeliveryJob({ deliveryId: job.data.deliveryId, rendered: {}, queueName: TEST_QUEUE, adapterOverride: fakeAdapter });
    },
    { connection: getRedisConnection(), lockDuration: 1000, stalledInterval: 500 }
  );

  try {
    await waitFor(async () => {
      const { rows } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [deliveryId]);
      return rows[0]?.status === "SUCCEEDED";
    }, 15_000);
  } finally {
    await recoveryWorker.close();
  }

  assert.equal(dispatchCallCount, 2, "the crashed attempt plus exactly one successful recovery attempt - no third, wasted redelivery");

  const { rows: attempts } = await db.query("SELECT attempt_number, success FROM notification_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number", [deliveryId]);
  assert.ok(attempts.length >= 1);
  assert.equal(attempts[attempts.length - 1].success, true);
});
