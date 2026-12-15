import { getChannelAdapter } from "../../channels/channel.registry.js";
import { getDeliveryById, claimDeliveryForProcessing, updateDeliveryStatus, insertDeliveryAttempt, countAttempts } from "../../modules/notifications/notifications.repository.js";
import { recordPushAttempts } from "../../modules/devices/devices.repository.js";
import { computeNextRetryDelayMs, shouldRetry } from "../../retry/retryPolicy.js";
import { createDlqRecord } from "../../modules/dlq/dlq.repository.js";
import { logger } from "../../config/logger.js";
import { deliveryAttemptsTotal, deliveryLatencyMs, dlqRecordsTotal } from "../../config/metrics.js";
import { Queue } from "bullmq";
import { getRedisConnection } from "../../config/redis.js";
import { deliveryJobId } from "../../config/queues.js";

const queueCache = new Map();
function getQueue(name) {
  if (!queueCache.has(name)) {
    queueCache.set(name, new Queue(name, { connection: getRedisConnection() }));
  }
  return queueCache.get(name);
}

/** Best-effort per-device push history (code review addition) - must never fail the
 * delivery itself, so any error here is logged and swallowed, not rethrown. */
async function safeRecordPushAttempts({ deliveryId, deliveryAttemptId, deviceResults }) {
  if (!deviceResults) return;
  try {
    await recordPushAttempts({ deliveryId, deliveryAttemptId, deviceResults });
  } catch (error) {
    logger.error({ err: error, deliveryId }, "Failed to record per-device push attempt history (non-fatal)");
  }
}

/**
 * Shared processor for every channel that goes through a BullMQ worker (IN_APP, PUSH,
 * EMAIL). Records every attempt, applies the centralized retry policy, and creates a
 * DLQ record once retries are exhausted or the failure is TERMINAL.
 */
export async function processDeliveryJob({ deliveryId, rendered, queueName, adapterOverride }) {
  const existing = await getDeliveryById(deliveryId);
  if (!existing) {
    logger.warn({ deliveryId }, "Delivery not found - job stale, dropping");
    return;
  }

  // Atomic claim (code review fix - see claimDeliveryForProcessing's own doc comment,
  // including why it deliberately does NOT also block re-claiming a PROCESSING delivery):
  // replaces what used to be a separate check-then-act (read status, then a later UPDATE to
  // PROCESSING) for the terminal-status check specifically. A null result here means the
  // delivery is already fully resolved - the same "skip, idempotent" outcome as before, now
  // race-free for that case.
  const claimed = await claimDeliveryForProcessing(deliveryId);
  if (!claimed) {
    logger.debug({ deliveryId, status: existing.status }, "Delivery already terminal - skipping (idempotent)");
    return;
  }
  const delivery = { ...existing, ...claimed };

  // adapterOverride exists purely for tests (see tests/integration/acceptanceScenario.test.js)
  // to exercise this exact retry/backoff/DLQ state machine against a fake channel without
  // real provider credentials. Production code never passes it - getChannelAdapter always wins.
  const adapter = adapterOverride || getChannelAdapter(delivery.channel);
  const attemptNumber = (await countAttempts(deliveryId)) + 1;
  const startedAt = Date.now();

  // H13: consistent context on every log line in the hot delivery path.
  const logContext = {
    deliveryId,
    requestId: delivery.request_id,
    tenantId: delivery.tenant_id,
    organizationId: delivery.organization_id,
    channel: delivery.channel,
    attempt: attemptNumber
  };

  // Prefer the durable snapshot taken at creation time over the job payload - guarantees
  // retries/redrive render identical content even if the job payload was ever lost.
  const effectiveRendered = delivery.rendered_snapshot || rendered;

  let result;
  try {
    result = await adapter.dispatch({
      id: delivery.id,
      requestId: delivery.request_id,
      tenantId: delivery.tenant_id,
      organizationId: delivery.organization_id,
      softwareId: delivery.software_id,
      recipientUserId: delivery.recipient_user_id,
      eventCode: delivery.request_event_code,
      entityType: delivery.request_entity_type,
      entityId: delivery.request_entity_id,
      rendered: effectiveRendered
    });
  } catch (error) {
    result = adapter.classifyError(error);
    result.success = false;
  }

  const latencyMs = Date.now() - startedAt;
  deliveryLatencyMs.observe({ channel: delivery.channel }, latencyMs);

  if (result.success) {
    deliveryAttemptsTotal.inc({ channel: delivery.channel, outcome: "success" });
    const attemptId = await insertDeliveryAttempt({
      deliveryId,
      attemptNumber,
      completedAt: new Date(),
      success: true,
      latencyMs
    });
    await safeRecordPushAttempts({ deliveryId, deliveryAttemptId: attemptId, deviceResults: result.deviceResults });
    await updateDeliveryStatus(deliveryId, "SUCCEEDED", {
      accepted_at: new Date(),
      completed_at: new Date(),
      external_reference: result.externalReference ?? null
    });
    logger.info({ ...logContext, latencyMs }, "Delivery succeeded");
    return;
  }

  const errorClass = result.errorClass || "AMBIGUOUS";

  // Phase 11 (spec §16): a channel-reported suppression (currently only the
  // Email adapter, when the downstream Async Email Service's Phase 10
  // suppression check rejects every recipient) is never a retryable failure
  // and never a DLQ-worthy terminal failure either - it's expected business
  // behavior. Recorded as its own status (already in the frozen
  // notification_deliveries status enum, migration 004) with a safe
  // suppression_reason, distinct from the generic FAILED_TERMINAL/DLQ path
  // below. Checked before shouldRetry() so it can never accidentally retry.
  if (result.suppressed) {
    deliveryAttemptsTotal.inc({ channel: delivery.channel, outcome: "suppressed" });
    const attemptId = await insertDeliveryAttempt({
      deliveryId,
      attemptNumber,
      completedAt: new Date(),
      success: false,
      retryable: false,
      errorClass,
      errorCode: result.errorCode,
      safeErrorMessage: result.safeErrorMessage,
      latencyMs
    });
    await safeRecordPushAttempts({ deliveryId, deliveryAttemptId: attemptId, deviceResults: result.deviceResults });
    await updateDeliveryStatus(deliveryId, "SUPPRESSED", {
      suppression_reason: result.suppressionReason || "SUPPRESSED_BY_CHANNEL",
      completed_at: new Date()
    });
    logger.info({ ...logContext, errorCode: result.errorCode }, "Delivery suppressed by downstream channel - not retried, not sent to DLQ");
    return;
  }

  const willRetry = shouldRetry(errorClass, attemptNumber);
  const nextRetryAt = willRetry ? new Date(Date.now() + computeNextRetryDelayMs(attemptNumber)) : null;

  deliveryAttemptsTotal.inc({ channel: delivery.channel, outcome: errorClass.toLowerCase() });

  const attemptId = await insertDeliveryAttempt({
    deliveryId,
    attemptNumber,
    completedAt: new Date(),
    success: false,
    retryable: errorClass !== "TERMINAL",
    errorClass,
    errorCode: result.errorCode,
    safeErrorMessage: result.safeErrorMessage,
    latencyMs,
    nextRetryAt
  });
  await safeRecordPushAttempts({ deliveryId, deliveryAttemptId: attemptId, deviceResults: result.deviceResults });

  if (willRetry) {
    const delayMs = nextRetryAt.getTime() - Date.now();
    await updateDeliveryStatus(deliveryId, "RETRY_WAIT");
    await getQueue(queueName).add(
      "retry",
      { deliveryId, rendered, queueName },
      { jobId: `${deliveryJobId(deliveryId)}-attempt-${attemptNumber + 1}`, delay: delayMs }
    );
    logger.warn({ ...logContext, errorClass, errorCode: result.errorCode, nextRetryAt }, "Delivery failed, retry scheduled");
    return;
  }

  await updateDeliveryStatus(deliveryId, "FAILED_TERMINAL", { failed_at: new Date() });
  dlqRecordsTotal.inc({ channel: delivery.channel, failure_category: errorClass });
  await createDlqRecord({
    deliveryId,
    channel: delivery.channel,
    failureCode: result.errorCode || "UNKNOWN",
    failureCategory: errorClass,
    lastErrorSafe: result.safeErrorMessage || "Delivery failed",
    attemptCount: attemptNumber,
    firstFailedAt: delivery.created_at
  });
  await updateDeliveryStatus(deliveryId, "DLQ");
  logger.error({ ...logContext, errorClass, errorCode: result.errorCode }, "Delivery exhausted retries or hit a terminal error - sent to DLQ");
}
