import { Worker } from "bullmq";
import { getRedisConnection } from "../../config/redis.js";
import { QUEUE_NAMES, QUEUE_CONCURRENCY } from "../../config/queues.js";
import { findEventById, updateEventStatus } from "../../modules/events/events.repository.js";
import { resolveRecipients } from "../../orchestration/recipientResolver.js";
import { planAndPersistForRecipient } from "../../orchestration/notificationPlanner.js";
import { classifyError } from "../../retry/errorClassifier.js";
import { computeNextRetryDelayMs } from "../../retry/retryPolicy.js";
import { logger } from "../../config/logger.js";

/**
 * Hardening H3: safe to auto-retry now that H2 made per-recipient planning replay-safe at the
 * database level (migration 018 - unique (event_id, recipient_user_id) / (request_id, channel)).
 * Replaying this ENTIRE loop after a late recipient's failure is now a correctness no-op for
 * every recipient that already succeeded - see tests/integration/replaySafety.test.js.
 *
 * TERMINAL errors (bad template data, etc.) are never worth retrying - the event is marked
 * FAILED immediately and the job is left to complete (no BullMQ retry wasted on something that
 * can't succeed). RETRYABLE/AMBIGUOUS errors are rethrown so BullMQ's own attempts+backoff
 * (configured per-job in src/outbox/publisher.js via dispatchJobOptions) retries the job; once
 * BullMQ's own attempt cap is exhausted, the Worker's "failed" listener (see index.js) marks the
 * event FAILED for operator visibility.
 */
export function createDispatchWorker() {
  return new Worker(
    QUEUE_NAMES.DISPATCH,
    async (job) => {
      const { eventId } = job.data;
      const event = await findEventById(eventId);
      if (!event) {
        logger.warn({ eventId }, "Dispatch job for missing event - dropping");
        return;
      }
      const eventLogContext = {
        eventId: event.id,
        eventCode: event.event_code,
        tenantId: event.tenant_id,
        organizationId: event.organization_id,
        sourceService: event.source_service,
        attempt: job.attemptsMade + 1
      };

      if (event.status === "PROCESSED" || event.status === "IGNORED") {
        logger.debug({ ...eventLogContext, status: event.status }, "Event already terminal - skipping (idempotent)");
        return;
      }

      await updateEventStatus(event.id, "PROCESSING");

      const recipients = resolveRecipients(event.payload);
      if (recipients.length === 0) {
        await updateEventStatus(event.id, "IGNORED");
        return;
      }

      for (const recipientUserId of recipients) {
        try {
          // WEBHOOK is an integration-level, once-per-event channel (not once-per-recipient) -
          // see notificationPlanner.js's planAndPersistForRecipient doc comment. Attaching it
          // to the first recipient in this event's own resolved list is deterministic and
          // replay-safe (the same recipient list order every time this job/retry runs), so a
          // BullMQ retry of this whole loop never fires the webhook from a different recipient.
          const isPrimaryRecipient = recipientUserId === recipients[0];
          await planAndPersistForRecipient({ event, recipientUserId, isPrimaryRecipient });
        } catch (error) {
          const classified = classifyError(error);
          logger.error(
            { err: error, ...eventLogContext, recipientUserId, errorClass: classified.errorClass },
            "Failed to plan notification for recipient"
          );

          if (classified.errorClass === "TERMINAL") {
            await updateEventStatus(event.id, "FAILED");
            return; // do not throw - retrying a terminal error can never succeed
          }
          throw error; // RETRYABLE/AMBIGUOUS - let BullMQ retry the whole job
        }
      }

      await updateEventStatus(event.id, "PROCESSED");
      logger.info(eventLogContext, "Event dispatched to all recipients");
    },
    {
      connection: getRedisConnection(),
      concurrency: QUEUE_CONCURRENCY[QUEUE_NAMES.DISPATCH],
      settings: {
        backoffStrategy: (attemptsMade) => computeNextRetryDelayMs(attemptsMade)
      }
    }
  );
}
