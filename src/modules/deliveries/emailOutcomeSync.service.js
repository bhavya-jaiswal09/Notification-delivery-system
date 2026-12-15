import { emailChannel } from "../../channels/email/email.channel.js";
import { isEmailConfigured } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import {
  listEmailDeliveriesPendingOutcomeSync,
  recordEmailOutcome,
  recordEmailOutcomeSyncAttemptFailed
} from "./deliveries.repository.js";

const BATCH_SIZE = 50;

// The Email Service's own frozen email_messages.status enum (architecture.md §5) - copied
// exactly, never invented. Everything not in this terminal set is still in flight.
const TERMINAL_EMAIL_STATUSES = new Set([
  "DELIVERED",
  "PARTIALLY_DELIVERED",
  "BOUNCED",
  "COMPLAINED",
  "FAILED_TERMINAL",
  "CANCELLED",
  "SUPPRESSED",
  "DELIVERY_UNKNOWN" // Notification-Service-local: this poll gave up (404/scope-miss), not an Email Service value
]);

/**
 * Delivery-feedback sync (real consumer for docs/phase-11's previously-deferred Option
 * B/C decision) - polls the Async Email Service's `GET /internal/emails/:id` for a bounded
 * batch of EMAIL deliveries this service has already handed off but not yet learned the final
 * outcome of, and records DELIVERED/BOUNCED/COMPLAINED/etc. onto the delivery row.
 *
 * Deliberately does NOT touch `notification_deliveries.status`, does not retry the dispatch,
 * and does not create/resolve DLQ records - this is read-model visibility only. A bounced
 * email is not a Notification Service operational failure (the handoff itself succeeded); it
 * shows up as `email_outcome_status = 'BOUNCED'` on the delivery/trace view, not in the DLQ.
 *
 * Called from the existing scheduler loop (scheduler.runner.js) rather than a new process -
 * this is the same kind of bounded, cheap, periodic housekeeping tick as
 * recoverOverdueAggregationGroups(), not a workload that justifies its own PM2 app.
 */
export async function syncEmailOutcomes() {
  if (!isEmailConfigured()) return 0;

  const pending = await listEmailDeliveriesPendingOutcomeSync({ limit: BATCH_SIZE });
  let synced = 0;

  for (const delivery of pending) {
    const result = await emailChannel.queryStatus({
      id: delivery.id,
      tenantId: delivery.tenant_id,
      organizationId: delivery.organization_id,
      externalReference: delivery.external_reference
    });

    if (!result) {
      await recordEmailOutcomeSyncAttemptFailed(delivery.id);
      continue;
    }

    const resolved = TERMINAL_EMAIL_STATUSES.has(result.status);
    await recordEmailOutcome(delivery.id, { status: result.status, resolved });
    synced += 1;

    if (result.status === "BOUNCED" || result.status === "COMPLAINED") {
      logger.info({ deliveryId: delivery.id, status: result.status }, "Email outcome sync: recipient bounced/complained after a successful handoff");
    }
  }

  return synced;
}
