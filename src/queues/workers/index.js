import { createDispatchWorker } from "./dispatchWorker.js";
import { createInAppWorker, createPushWorker, createEmailWorker, createWebhookWorker } from "./channelWorkers.js";
import { createAggregationWorker } from "./aggregationWorker.js";
import { updateEventStatus } from "../../modules/events/events.repository.js";
import db from "../../config/database.js";
import { getRedisConnection } from "../../config/redis.js";
import { logger } from "../../config/logger.js";

const dispatchWorker = createDispatchWorker();
const workers = [
  dispatchWorker,
  createInAppWorker(),
  createPushWorker(),
  createEmailWorker(),
  createWebhookWorker(),
  createAggregationWorker()
];

for (const worker of workers) {
  worker.on("failed", (job, err) => {
    logger.error({ queue: worker.name, jobId: job?.id, err: err.message, attemptsMade: job?.attemptsMade }, "Job failed");
  });
}

// H3: once BullMQ's own attempts cap is exhausted for a dispatch job, mark the event FAILED
// for operator visibility - the per-attempt classification inside dispatchWorker.js already
// handled TERMINAL errors immediately; this only fires for a RETRYABLE/AMBIGUOUS error that
// never recovered within the configured attempt budget.
dispatchWorker.on("failed", async (job, err) => {
  const attempts = job?.opts?.attempts ?? 1;
  if (job && job.attemptsMade >= attempts && job.data?.eventId) {
    try {
      await updateEventStatus(job.data.eventId, "FAILED");
    } catch (updateErr) {
      logger.error({ err: updateErr, eventId: job.data.eventId }, "Failed to mark exhausted-retry event as FAILED");
    }
  }
});

logger.info(`notification-service workers started: ${workers.map((w) => w.name).join(", ")}`);

async function shutdown(signal) {
  logger.info(`${signal} received, shutting down workers gracefully`);
  // BullMQ's Worker#close() waits for active jobs to finish (up to its internal lock-renewal
  // timeout) rather than abandoning them mid-flight - this is what "avoid abandoning active
  // jobs" (H14) relies on.
  await Promise.all(workers.map((w) => w.close()));
  try {
    await db.end();
    await getRedisConnection().quit();
  } catch (error) {
    logger.error({ err: error }, "Error closing DB/Redis during worker shutdown");
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
