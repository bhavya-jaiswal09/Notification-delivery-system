export const QUEUE_NAMES = Object.freeze({
  DISPATCH: "notification-dispatch",
  IN_APP: "notification-inapp",
  PUSH: "notification-push",
  EMAIL: "notification-email",
  WEBHOOK: "notification-webhook",
  AGGREGATION: "notification-aggregation",
  DIGEST: "notification-digest",
  SCHEDULER: "notification-scheduler",
  DLQ: "notification-dlq"
});

export const DEFAULT_JOB_OPTIONS = Object.freeze({
  removeOnComplete: { age: 3600, count: 5000 },
  removeOnFail: { age: 86_400, count: 5000 },
  attempts: 1 // retry scheduling is application-managed (see src/retry/retryPolicy.js), not BullMQ's built-in backoff
});

// Dispatch (event -> per-recipient planning) is the one queue where retry is safe to hand to
// BullMQ's own attempts/backoff (hardening H3) - safe ONLY because planning became replay-safe
// at the database level first (migration 018 + notifications.repository.js). The channel queues
// (IN_APP/PUSH/EMAIL) keep the manual attempt-tracking pattern since they need a
// notification_delivery_attempts row per try, which BullMQ's own retry counter doesn't provide.
export function dispatchJobOptions(maxAttempts) {
  return {
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 86_400, count: 5000 },
    attempts: maxAttempts,
    backoff: { type: "custom" }
  };
}

export const QUEUE_CONCURRENCY = Object.freeze({
  [QUEUE_NAMES.DISPATCH]: 10,
  [QUEUE_NAMES.IN_APP]: 20,
  [QUEUE_NAMES.PUSH]: 10,
  [QUEUE_NAMES.EMAIL]: 5,
  [QUEUE_NAMES.WEBHOOK]: 5,
  [QUEUE_NAMES.AGGREGATION]: 5,
  [QUEUE_NAMES.DIGEST]: 5,
  [QUEUE_NAMES.SCHEDULER]: 5,
  [QUEUE_NAMES.DLQ]: 5
});

// BullMQ rejects custom job IDs containing ":" - this is the internal BullMQ job id,
// distinct from the "notification-delivery:<id>" Idempotency-Key STRING VALUE used in
// the future Email Service HTTP contract (see src/channels/email/email.channel.js),
// which is just a header value and has no such restriction.
export function deliveryJobId(deliveryId) {
  return `notification-delivery-${deliveryId}`;
}

export function sanitizeForJobId(value) {
  return String(value).replace(/:/g, "_");
}
