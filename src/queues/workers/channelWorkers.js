import { Worker } from "bullmq";
import { getRedisConnection } from "../../config/redis.js";
import { QUEUE_NAMES, QUEUE_CONCURRENCY } from "../../config/queues.js";
import { processDeliveryJob } from "./deliveryProcessor.js";

function createChannelWorker(queueName) {
  return new Worker(
    queueName,
    async (job) => {
      const { deliveryId, rendered } = job.data;
      await processDeliveryJob({ deliveryId, rendered, queueName });
    },
    { connection: getRedisConnection(), concurrency: QUEUE_CONCURRENCY[queueName] }
  );
}

export function createInAppWorker() {
  return createChannelWorker(QUEUE_NAMES.IN_APP);
}

export function createPushWorker() {
  return createChannelWorker(QUEUE_NAMES.PUSH);
}

export function createEmailWorker() {
  return createChannelWorker(QUEUE_NAMES.EMAIL);
}

export function createWebhookWorker() {
  return createChannelWorker(QUEUE_NAMES.WEBHOOK);
}
