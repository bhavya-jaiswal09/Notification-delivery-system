import { Queue } from "bullmq";
import { getRedisConnection } from "../../config/redis.js";
import { QUEUE_NAMES, sanitizeForJobId } from "../../config/queues.js";

let queue;
function getQueue() {
  if (!queue) {
    queue = new Queue(QUEUE_NAMES.AGGREGATION, { connection: getRedisConnection() });
  }
  return queue;
}

/**
 * Schedules (or no-ops if already scheduled) the delayed finalize job for a bucket.
 * jobId is deterministic per bucket so repeated events joining the same window never
 * create duplicate finalize jobs.
 */
export async function scheduleAggregationFinalize({ bucketKey, delayMs }) {
  await getQueue().add(
    "finalize",
    { bucketKey },
    { jobId: `aggregation-finalize-${sanitizeForJobId(bucketKey)}`, delay: Math.max(0, delayMs) }
  );
}
