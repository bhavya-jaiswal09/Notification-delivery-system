import { Queue } from "bullmq";
import { pathToFileURL } from "node:url";
import db from "../config/database.js";
import { getRedisConnection } from "../config/redis.js";
import { deliveryJobId, dispatchJobOptions, QUEUE_NAMES } from "../config/queues.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

const BATCH_SIZE = 50;
const POLL_INTERVAL_MS = 1000;
const STALE_CLAIM_SECONDS = 60; // longer than any single Redis call should ever take

const queueCache = new Map();
function getQueue(name) {
  if (!queueCache.has(name)) {
    queueCache.set(name, new Queue(name, { connection: getRedisConnection() }));
  }
  return queueCache.get(name);
}

/**
 * Claim-state design (code review fix): claiming a batch (PENDING -> CLAIMED) and publishing
 * to Redis are now separate steps, not one long transaction. The claim is a short,
 * indexed-row-lock transaction (FOR UPDATE SKIP LOCKED); the Redis network call happens with
 * NO open Postgres transaction/lock, so a slow or down Redis connection can no longer hold a
 * row lock open. If the process crashes between CLAIMED and PUBLISHED, recoverStaleClaims()
 * reverts the row to PENDING after STALE_CLAIM_SECONDS so it gets reclaimed - safe to
 * republish because the BullMQ jobId stays deterministic (see deliveryJobId()), so a
 * republish of an already-enqueued job is a no-op, never a duplicate.
 */
export async function claimBatch() {
  return db.withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `SELECT * FROM notification_outbox
       WHERE status = 'PENDING' AND available_at <= NOW()
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [BATCH_SIZE]
    );
    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.id);
    await tx.query(
      `UPDATE notification_outbox SET status = 'CLAIMED', claimed_at = NOW() WHERE id = ANY($1::bigint[])`,
      [ids]
    );
    return rows;
  });
}

async function publishClaimedRow(row) {
  try {
    const jobId =
      row.aggregate_type === "notification_delivery"
        ? deliveryJobId(row.aggregate_id)
        : `notification-outbox-${row.id}`;

    const jobOptions =
      row.queue_name === QUEUE_NAMES.DISPATCH
        ? { jobId, ...dispatchJobOptions(env.retryMaxAttempts) }
        : { jobId };

    await getQueue(row.queue_name).add(row.event_type, row.payload, jobOptions);

    await db.query(
      `UPDATE notification_outbox SET status = 'PUBLISHED', published_at = NOW()
       WHERE id = $1 AND status = 'CLAIMED'`,
      [row.id]
    );
    return true;
  } catch (error) {
    logger.error({ err: error, outboxId: row.id }, "Failed to publish a claimed outbox row - left CLAIMED for stale-claim recovery");
    await db.query(`UPDATE notification_outbox SET attempt_count = attempt_count + 1 WHERE id = $1`, [row.id]);
    // Deliberately NOT reverted to PENDING here - if Redis is down, every row in the batch
    // would immediately re-claim and re-fail in a tight loop. Left CLAIMED; the stale-claim
    // sweep reverts it to PENDING only after STALE_CLAIM_SECONDS, giving Redis time to recover
    // before the row is eligible to be claimed again.
    return false;
  }
}

export async function claimAndPublishBatch() {
  let claimed;
  try {
    claimed = await claimBatch();
  } catch (error) {
    logger.warn({ err: error.message }, "Outbox claim failed - will retry next poll");
    return 0;
  }

  let published = 0;
  for (const row of claimed) {
    if (await publishClaimedRow(row)) published += 1;
  }
  return published;
}

/**
 * Reverts any row stuck CLAIMED past STALE_CLAIM_SECONDS back to PENDING - recovers from a
 * publisher process crashing between claiming a row and successfully publishing it.
 */
export async function recoverStaleClaims() {
  const { rows } = await db.query(
    `UPDATE notification_outbox SET status = 'PENDING', claimed_at = NULL
     WHERE status = 'CLAIMED' AND claimed_at < NOW() - ($1 || ' seconds')::interval
     RETURNING id`,
    [STALE_CLAIM_SECONDS]
  );
  if (rows.length > 0) {
    logger.warn({ count: rows.length }, "Recovered stale CLAIMED outbox rows back to PENDING");
  }
  return rows.length;
}

let shuttingDown = false;

export async function runOutboxPublisherLoop() {
  logger.info("Outbox publisher starting");
  let tick = 0;
  while (!shuttingDown) {
    // Stale-claim recovery is cheap (indexed, usually zero rows) - run it every ~10 polls
    // rather than every single one, since it only ever matters after a crash.
    if (tick % 10 === 0) {
      await recoverStaleClaims();
    }
    tick += 1;

    const published = await claimAndPublishBatch();
    if (published === 0) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }
  logger.info("Outbox publisher loop stopped");
}

async function shutdown(signal) {
  logger.info(`${signal} received, stopping outbox publisher gracefully`);
  shuttingDown = true;
  // Give the in-flight iteration (at most one claim+publish batch, bounded by BATCH_SIZE) a
  // moment to finish before force-closing connections underneath it.
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  try {
    await db.end();
    await getRedisConnection().quit();
  } catch (error) {
    logger.error({ err: error }, "Error during outbox publisher shutdown");
  } finally {
    process.exit(0);
  }
}

// Cross-platform entrypoint check (code review fix - real bug found via chaos-level process
// testing, tests/chaos/outboxPublisherCrash.chaos.test.js): the naive `file://${process.argv[1]}`
// string-concatenation NEVER matches import.meta.url on Windows - process.argv[1] there is a
// backslash path with no `file:///` prefix (e.g. `C:\...\publisher.js`), while import.meta.url
// is always a real, forward-slash, triple-slash-prefixed URL. This silently meant
// runOutboxPublisherLoop() never actually started when this script was launched directly on
// Windows (e.g. `npm run outbox`) - discovered only because a real spawned child process was
// checked for real observable effects, not by reading the code alone. pathToFileURL() is
// Node's own portable equivalent, correct on every platform.
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  runOutboxPublisherLoop();
}
