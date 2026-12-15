import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { upsertPolicy } from "../../src/modules/policies/policies.repository.js";
import { planAndPersistForRecipient } from "../../src/orchestration/notificationPlanner.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";

// Phase 11 (spec §16/§56): when the downstream Asynchronous Email Service
// rejects a send because every recipient is suppressed (Phase 10 acceptance-
// time enforcement), Notification Service must record SUPPRESSED - never
// retry it, never send it to the DLQ as an ordinary failure. This is
// distinct from the pre-existing "no recipient email at all" SUPPRESSED path
// (see emailIntegration.test.js) - that one is decided at PLANNING time and
// never reaches a worker; this one is decided at DISPATCH time, after a real
// downstream round-trip.

beforeEach(truncateAll);
after(closeAll);

async function insertEvent({ eventCode = "crm.lead.assigned", recipients, tenantId = 12, organizationId = 4 } = {}) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES ($1,$2,$3,$4,1,'lead-service',$5,'RECEIVED') RETURNING *`,
    [tenantId, organizationId, `evt_suppress_${Date.now()}_${Math.random()}`, eventCode, { data: { lead_name: "Rahul" }, recipients }]
  );
  return rows[0];
}

/** Simulates email.channel.js's dispatch() result for a downstream 422 with error.code SUPPRESSED. */
const suppressedEmailAdapter = {
  async dispatch() {
    return {
      success: false,
      errorClass: "TERMINAL",
      errorCode: "ASYNC_EMAIL_SERVICE_SUPPRESSED",
      safeErrorMessage: "Recipient is suppressed and cannot be sent to",
      suppressed: true,
      suppressionReason: "EMAIL_SUPPRESSED_BY_ASYNC_EMAIL_SERVICE"
    };
  },
  classifyError: () => ({ errorClass: "TERMINAL", errorCode: "ASYNC_EMAIL_SERVICE_SUPPRESSED", safeErrorMessage: "suppressed" })
};

async function createEmailDelivery() {
  await upsertPolicy({ eventCode: "crm.lead.assigned", emailEnabled: true, inAppEnabled: false, pushEnabled: false });
  const event = await insertEvent({ recipients: [{ user_id: 104, email: "bounced@example.com", name: "Recipient" }] });
  const result = await planAndPersistForRecipient({ event, recipientUserId: 104 });
  const { rows } = await db.query("SELECT * FROM notification_deliveries WHERE request_id = $1 AND channel = 'EMAIL'", [result.request.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "CREATED"); // has a real email, planning does not suppress it itself
  return rows[0];
}

test("a downstream-suppressed EMAIL delivery is recorded SUPPRESSED with a safe reason - never retried, never sent to DLQ", async () => {
  const delivery = await createEmailDelivery();

  await processDeliveryJob({ deliveryId: delivery.id, rendered: delivery.rendered_snapshot, queueName: "notification-email", adapterOverride: suppressedEmailAdapter });

  const { rows: after1 } = await db.query("SELECT status, suppression_reason, completed_at, failed_at FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(after1[0].status, "SUPPRESSED");
  assert.equal(after1[0].suppression_reason, "EMAIL_SUPPRESSED_BY_ASYNC_EMAIL_SERVICE");
  assert.ok(after1[0].completed_at, "completed_at should be set so this delivery reads as resolved, not still in flight");
  assert.equal(after1[0].failed_at, null, "SUPPRESSED is not the same thing as FAILED_TERMINAL");

  const { rows: dlqRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_dlq_records WHERE delivery_id = $1", [delivery.id]);
  assert.equal(dlqRows[0].count, 0, "a suppression must never create a DLQ record - it is expected business behavior, not an operational failure");

  const { rows: attemptRows } = await db.query("SELECT success, retryable, error_class, error_code FROM notification_delivery_attempts WHERE delivery_id = $1", [delivery.id]);
  assert.equal(attemptRows.length, 1, "exactly one attempt is recorded, for audit visibility");
  assert.equal(attemptRows[0].success, false);
  assert.equal(attemptRows[0].retryable, false);
  assert.equal(attemptRows[0].error_code, "ASYNC_EMAIL_SERVICE_SUPPRESSED");
});

test("re-processing an already-SUPPRESSED delivery (a duplicate/replayed job) is idempotent - no second attempt is recorded", async () => {
  const delivery = await createEmailDelivery();
  await processDeliveryJob({ deliveryId: delivery.id, rendered: delivery.rendered_snapshot, queueName: "notification-email", adapterOverride: suppressedEmailAdapter });

  // Simulate BullMQ redelivering the same logical job (at-least-once delivery) - must be a
  // pure no-op, not a second dispatch attempt against the Email Service.
  await processDeliveryJob({ deliveryId: delivery.id, rendered: delivery.rendered_snapshot, queueName: "notification-email", adapterOverride: suppressedEmailAdapter });

  const { rows: attemptRows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_delivery_attempts WHERE delivery_id = $1", [delivery.id]);
  assert.equal(attemptRows[0].count, 1, "the second call must be skipped entirely by the idempotent-terminal-status guard");

  const { rows: statusRows } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(statusRows[0].status, "SUPPRESSED");
});

test("a suppressed EMAIL delivery does not affect other channels for the same request (channel independence)", async () => {
  await upsertPolicy({ eventCode: "crm.lead.assigned", emailEnabled: true, inAppEnabled: true, pushEnabled: false });
  const event = await insertEvent({ recipients: [{ user_id: 104, email: "bounced@example.com" }] });
  const result = await planAndPersistForRecipient({ event, recipientUserId: 104 });

  const { rows: emailRows } = await db.query("SELECT * FROM notification_deliveries WHERE request_id = $1 AND channel = 'EMAIL'", [result.request.id]);
  await processDeliveryJob({ deliveryId: emailRows[0].id, rendered: emailRows[0].rendered_snapshot, queueName: "notification-email", adapterOverride: suppressedEmailAdapter });

  const { rows: inAppRows } = await db.query("SELECT status FROM notification_deliveries WHERE request_id = $1 AND channel = 'IN_APP'", [result.request.id]);
  assert.equal(inAppRows.length, 1);
  assert.equal(inAppRows[0].status, "CREATED", "the IN_APP delivery must be untouched by the EMAIL channel's suppression");
});
