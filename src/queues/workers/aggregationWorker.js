import { Worker } from "bullmq";
import { getRedisConnection } from "../../config/redis.js";
import { QUEUE_NAMES, QUEUE_CONCURRENCY } from "../../config/queues.js";
import { finalizeAggregationGroup } from "../../modules/aggregation/aggregation.service.js";

export function createAggregationWorker() {
  return new Worker(
    QUEUE_NAMES.AGGREGATION,
    async (job) => {
      const { bucketKey } = job.data;
      await finalizeAggregationGroup(bucketKey);
    },
    { connection: getRedisConnection(), concurrency: QUEUE_CONCURRENCY[QUEUE_NAMES.AGGREGATION] }
  );
}
