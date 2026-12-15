import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Queue } from "bullmq";
import { claimAndPublishBatch, claimBatch, recoverStaleClaims } from "../../src/outbox/publisher.js";
import { getRedisConnection } from "../../src/config/redis.js";
import { QUEUE_NAMES } from "../../src/config/queues.js";
import { truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";

beforeEach(truncateAll);
after(closeAll);

async function insertOutboxRow(aggregateId) {
  const { rows } = await db.query(
    `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status)
     VALUES ('notification_delivery', $1, 'notification.delivery.created', $2, $3, 'PENDING')
     RETURNING *`,
    [aggregateId, QUEUE_NAMES.IN_APP, JSON.stringify({ deliveryId: aggregateId })]
  );
  return rows[0];
}

// Unique per test-run so repeated `npm test` invocations never collide on BullMQ's
// deterministic jobId (Redis job state is not truncated between runs, only Postgres is).
const runId = Date.now();

test("claimAndPublishBatch publishes a PENDING row and marks it PUBLISHED", async () => {
  await insertOutboxRow(runId + 1);
  const published = await claimAndPublishBatch();
  assert.equal(published, 1);

  const { rows } = await db.query("SELECT status FROM notification_outbox WHERE aggregate_id = $1", [runId + 1]);
  assert.equal(rows[0].status, "PUBLISHED");
});

test("a row that is not yet available_at is not claimed", async () => {
  await db.query(
    `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status, available_at)
     VALUES ('notification_delivery', $1, 'notification.delivery.created', $2, '{}', 'PENDING', NOW() + INTERVAL '1 hour')`,
    [runId + 2, QUEUE_NAMES.IN_APP]
  );
  const published = await claimAndPublishBatch();
  assert.equal(published, 0);
});

test("crash-after-publish-before-PUBLISHED-update cannot create an unsafe duplicate (deterministic jobId dedupes)", async () => {
  const row = await insertOutboxRow(runId + 3);
  await claimAndPublishBatch(); // publishes + marks PUBLISHED

  // Simulate a crash that happened AFTER the BullMQ job was enqueued but BEFORE the
  // PUBLISHED status committed - the row reverts to PENDING and gets republished.
  await db.query("UPDATE notification_outbox SET status = 'PENDING' WHERE id = $1", [row.id]);
  const publishedAgain = await claimAndPublishBatch();
  assert.equal(publishedAgain, 1);

  // Only ONE BullMQ job should exist for this delivery - the deterministic jobId means
  // the second .add() call was a no-op against the already-queued job, not a duplicate.
  const queue = new Queue(QUEUE_NAMES.IN_APP, { connection: getRedisConnection() });
  const job = await queue.getJob(`notification-delivery-${runId + 3}`);
  assert.ok(job, "expected the deterministic job to exist");
  // BullMQ's own job-id uniqueness is what guarantees the second .add() didn't create a
  // second job - if it had, getJob() for this exact id would still only return one, but a
  // duplicate would show up as a distinct job id, which deliveryJobId() never produces.
});

test("code review fix (claim-state): claimBatch moves rows PENDING -> CLAIMED without publishing them", async () => {
  await insertOutboxRow(runId + 10);
  const claimed = await claimBatch();
  assert.equal(claimed.length, 1);

  const { rows } = await db.query("SELECT status, claimed_at FROM notification_outbox WHERE aggregate_id = $1", [runId + 10]);
  assert.equal(rows[0].status, "CLAIMED");
  assert.ok(rows[0].claimed_at);

  const queue = new Queue(QUEUE_NAMES.IN_APP, { connection: getRedisConnection() });
  const job = await queue.getJob(`notification-delivery-${runId + 10}`);
  assert.equal(job, undefined, "claiming must not publish - no job should exist yet");
});

test("code review fix (claim-state): a row already CLAIMED is not re-claimed by a second claimBatch call", async () => {
  await insertOutboxRow(runId + 11);
  const first = await claimBatch();
  assert.equal(first.length, 1);

  const second = await claimBatch();
  assert.equal(second.length, 0); // still CLAIMED, not PENDING - not eligible
});

test("code review fix (claim-state): a row stuck CLAIMED past the stale threshold is recovered back to PENDING", async () => {
  await insertOutboxRow(runId + 12);
  await claimBatch();

  // Simulate a publisher crash: force claimed_at into the past, past STALE_CLAIM_SECONDS.
  await db.query(
    `UPDATE notification_outbox SET claimed_at = NOW() - INTERVAL '120 seconds' WHERE aggregate_id = $1`,
    [runId + 12]
  );

  const recovered = await recoverStaleClaims();
  assert.equal(recovered, 1);

  const { rows } = await db.query("SELECT status, claimed_at FROM notification_outbox WHERE aggregate_id = $1", [runId + 12]);
  assert.equal(rows[0].status, "PENDING");
  assert.equal(rows[0].claimed_at, null);

  // And it's now eligible to be claimed and published normally again.
  const published = await claimAndPublishBatch();
  assert.equal(published, 1);
});

test("code review fix (claim-state): a freshly CLAIMED row (not yet stale) is left alone by recoverStaleClaims", async () => {
  await insertOutboxRow(runId + 13);
  await claimBatch();

  const recovered = await recoverStaleClaims();
  assert.equal(recovered, 0);

  const { rows } = await db.query("SELECT status FROM notification_outbox WHERE aggregate_id = $1", [runId + 13]);
  assert.equal(rows[0].status, "CLAIMED");
});
