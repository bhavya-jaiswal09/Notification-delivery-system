import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { createRequestWithDeliveries } from "../../src/modules/notifications/notifications.repository.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";
import { planAndPersistForRecipient } from "../../src/orchestration/notificationPlanner.js";
import { addEventToBucket, buildBucketKey } from "../../src/modules/aggregation/aggregation.repository.js";

beforeEach(truncateAll);
after(closeAll);

async function insertEvent({ eventCode = "crm.lead.assigned", tenantId = 12, organizationId = 4 } = {}) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES ($1,$2,$3,$4,1,'lead-service',$5,'RECEIVED') RETURNING *`,
    [tenantId, organizationId, `evt_${Date.now()}_${Math.random()}`, eventCode, { data: { lead_id: 981 } }]
  );
  return rows[0];
}

test("H2: replaying createRequestWithDeliveries for the same (event, recipient) does not duplicate the request", async () => {
  const event = await insertEvent();
  const channels = [{ channel: "IN_APP", rendered: { title: "hi" } }];

  const first = await createRequestWithDeliveries({
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventId: event.id,
    eventCode: event.event_code,
    data: {},
    channels
  });
  assert.equal(first.reused, false);
  assert.equal(first.deliveries.length, 1);

  const second = await createRequestWithDeliveries({
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventId: event.id,
    eventCode: event.event_code,
    data: {},
    channels
  });
  assert.equal(second.reused, true);
  assert.equal(second.request.id, first.request.id);
  assert.equal(second.deliveries.length, 0); // IN_APP already existed - nothing new created

  const { rows: requestRows } = await db.query(
    "SELECT COUNT(*)::int AS count FROM notification_requests WHERE event_id = $1 AND recipient_user_id = 104",
    [event.id]
  );
  assert.equal(requestRows[0].count, 1);

  const { rows: deliveryRows } = await db.query(
    "SELECT COUNT(*)::int AS count FROM notification_deliveries WHERE request_id = $1",
    [first.request.id]
  );
  assert.equal(deliveryRows[0].count, 1);

  const { rows: outboxRows } = await db.query(
    "SELECT COUNT(*)::int AS count FROM notification_outbox WHERE aggregate_id = $1",
    [first.deliveries[0].id]
  );
  assert.equal(outboxRows[0].count, 1); // exactly one outbox row - never re-published
});

test("H2: retry after a missing channel backfills only the missing channel, not a duplicate of the existing one", async () => {
  const event = await insertEvent();

  // First attempt only planned IN_APP (simulating a crash before PUSH was planned).
  const first = await createRequestWithDeliveries({
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventId: event.id,
    eventCode: event.event_code,
    data: {},
    channels: [{ channel: "IN_APP", rendered: { title: "hi" } }]
  });

  // Retry re-plans BOTH channels (as the real dispatch worker would).
  const second = await createRequestWithDeliveries({
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventId: event.id,
    eventCode: event.event_code,
    data: {},
    channels: [
      { channel: "IN_APP", rendered: { title: "hi" } },
      { channel: "PUSH", rendered: { title: "hi" } }
    ]
  });

  assert.equal(second.request.id, first.request.id);
  assert.equal(second.deliveries.length, 1);
  assert.equal(second.deliveries[0].channel, "PUSH");

  const { rows } = await db.query(
    "SELECT channel FROM notification_deliveries WHERE request_id = $1 ORDER BY channel",
    [first.request.id]
  );
  assert.deepEqual(rows.map((r) => r.channel), ["IN_APP", "PUSH"]);
});

test("H2 full scenario: dispatch-worker-style loop over multiple recipients is safe to fully replay after a late failure", async () => {
  const event = await insertEvent();
  const recipients = [104, 105, 106];

  // Simulate the real per-recipient loop, succeeding for 104 and 105.
  for (const recipientUserId of [104, 105]) {
    await planAndPersistForRecipient({ event, recipientUserId });
  }
  // 106 "fails" (not simulated here - the point is the retry below re-runs ALL of them).

  // Replay the ENTIRE loop, as the dispatch worker does on retry.
  for (const recipientUserId of recipients) {
    await planAndPersistForRecipient({ event, recipientUserId });
  }

  const { rows } = await db.query(
    "SELECT recipient_user_id, COUNT(*)::int AS count FROM notification_requests WHERE event_id = $1 GROUP BY recipient_user_id",
    [event.id]
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.count, 1, `recipient ${row.recipient_user_id} has ${row.count} requests, expected 1`);
  }
});

test("H2: re-entering the same event into an open aggregation bucket does not inflate event_count", async () => {
  const bucketKey = buildBucketKey({
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "crm.lead.updated",
    entityType: "lead",
    entityId: "981"
  });

  const first = await addEventToBucket({
    bucketKey,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "crm.lead.updated",
    entityType: "lead",
    entityId: "981",
    eventDbId: 555,
    windowSeconds: 60
  });
  assert.equal(first.group.event_count, 1);

  // Replay with the SAME eventDbId (simulating a retried dispatch job re-entering the bucket).
  const second = await addEventToBucket({
    bucketKey,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "crm.lead.updated",
    entityType: "lead",
    entityId: "981",
    eventDbId: 555,
    windowSeconds: 60
  });
  assert.equal(second.group.event_count, 1); // NOT 2 - duplicate entry rejected

  // A genuinely different event still increments normally.
  const third = await addEventToBucket({
    bucketKey,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "crm.lead.updated",
    entityType: "lead",
    entityId: "981",
    eventDbId: 556,
    windowSeconds: 60
  });
  assert.equal(third.group.event_count, 2);
});

test("code review fix: claimDeliveryForProcessing is atomic - a delivery already fully SUCCEEDED can never be re-dispatched, even under a genuinely concurrent call, closing the old check-then-act gap", async () => {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (12, 4, 104, 'crm.lead.assigned', '{}') RETURNING id`
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, 12, 4, 104, 'PUSH', 'SUCCEEDED', '{}') RETURNING id`,
    [reqRows[0].id]
  );
  const deliveryId = delRows[0].id;

  let dispatchCalls = 0;
  const fakeAdapter = {
    async dispatch() {
      dispatchCalls += 1;
      return { success: true, externalReference: "should-never-run" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };

  // Two truly concurrent replayed/duplicate jobs for an already-terminal delivery (e.g. a
  // BullMQ at-least-once redelivery after the job had already fully completed) - neither
  // should ever re-dispatch.
  await Promise.all([
    processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-push", adapterOverride: fakeAdapter }),
    processDeliveryJob({ deliveryId, rendered: {}, queueName: "notification-push", adapterOverride: fakeAdapter })
  ]);

  assert.equal(dispatchCalls, 0, "an already-SUCCEEDED delivery is never re-dispatched, under concurrency or otherwise");

  const { rows: attempts } = await db.query("SELECT COUNT(*)::int AS count FROM notification_delivery_attempts WHERE delivery_id = $1", [deliveryId]);
  assert.equal(attempts[0].count, 0);
});

// Deliberately NOT asserted as a "must never happen" case: two truly concurrent calls for a
// delivery that is NOT yet terminal (still CREATED, or redelivered by BullMQ while genuinely
// still PROCESSING) CAN both legitimately dispatch - see
// tests/chaos/concurrentWorkers.chaos.test.js's own comment. Blocking that would break real
// crash recovery (tests/chaos/workerCrash.chaos.test.js proves BullMQ's stalled-job
// redelivery of a PROCESSING delivery is required, not optional). Final-state convergence
// (IN_APP's ON CONFLICT DO NOTHING, EMAIL's Idempotency-Key, WEBHOOK's X-Webhook-Id) is what
// actually protects data/external-side-effect integrity in that case, not dispatch-level
// exclusion.
