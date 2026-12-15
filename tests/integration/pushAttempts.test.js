import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { createPushChannel } from "../../src/channels/push/push.channel.js";
import { upsertDevice } from "../../src/modules/devices/devices.repository.js";
import { processDeliveryJob } from "../../src/queues/workers/deliveryProcessor.js";

beforeEach(truncateAll);
after(closeAll);

async function seedDelivery({ tenantId = 12, organizationId = 4, userId = 104, entityType = null, entityId = null } = {}) {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, entity_type, entity_id, data)
     VALUES ($1,$2,$3,'crm.lead.assigned',$4,$5,'{}') RETURNING id`,
    [tenantId, organizationId, userId, entityType, entityId]
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1,$2,$3,$4,'PUSH','CREATED','{"title":"hi"}') RETURNING *`,
    [reqRows[0].id, tenantId, organizationId, userId]
  );
  return delRows[0];
}

test("code review fix (per-device history): a successful push across 3 devices records one attempt row per device", async () => {
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devA", platform: "ANDROID", pushToken: "tokA" });
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devB", platform: "IOS", pushToken: "tokB" });
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devC", platform: "WEB", pushToken: "tokC" });

  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async ({ pushToken }) => {
      if (pushToken === "tokA") return { success: true, externalReference: "msg-A" };
      if (pushToken === "tokB") return { success: false, errorClass: "TERMINAL", errorCode: "PUSH_TOKEN_INVALID", tokenInvalid: true };
      return { success: false, errorClass: "RETRYABLE", errorCode: "messaging/server-unavailable" };
    }
  });

  const delivery = await seedDelivery();
  const result = await channel.dispatch({
    id: delivery.id,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    rendered: { title: "hi" }
  });

  // Delivery-level outcome stays coarse (any-device-accepted) ...
  assert.equal(result.success, true);

  // ... but per-device detail is available for the worker to persist.
  assert.equal(result.deviceResults.length, 3);
  const byDevice = Object.fromEntries(result.deviceResults.map((r) => [r.deviceId, r]));
  assert.equal(byDevice.devA.success, true);
  assert.equal(byDevice.devB.success, false);
  assert.equal(byDevice.devB.errorCode, "PUSH_TOKEN_INVALID");
  assert.equal(byDevice.devC.success, false);
  assert.equal(byDevice.devC.errorClass, "RETRYABLE");
});

test("dispatch sends the mapped mobile route type + normalized leadId, not the raw event_code - the tap-to-navigate mapping", async () => {
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devA", platform: "ANDROID", pushToken: "tokA" });

  let capturedData;
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async ({ data }) => {
      capturedData = data;
      return { success: true, externalReference: "msg-A" };
    }
  });

  const delivery = await seedDelivery({ entityType: "lead", entityId: "981" });
  await channel.dispatch({
    id: delivery.id,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "crm.lead.assigned",
    entityType: "lead",
    entityId: "981",
    rendered: { title: "hi", data: { lead_name: "Rahul" } }
  });

  assert.equal(capturedData.type, "lead_activity"); // mapped, not "crm.lead.assigned"
  assert.equal(capturedData.event_code, "crm.lead.assigned"); // raw code still carried, for debugging
  assert.equal(capturedData.leadId, "981"); // normalized for the mobile router
  assert.equal(capturedData.entity_type, "lead");
  assert.equal(capturedData.entity_id, "981");
  assert.equal(capturedData.lead_name, "Rahul"); // the event's own rendered.data still passes through unchanged
});

test("dispatch falls back to the raw event_code as `type` when unmapped - unchanged/safe behavior, mobile treats it as 'unknown'", async () => {
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devA", platform: "ANDROID", pushToken: "tokA" });

  let capturedData;
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async ({ data }) => {
      capturedData = data;
      return { success: true, externalReference: "msg-A" };
    }
  });

  const delivery = await seedDelivery();
  await channel.dispatch({
    id: delivery.id,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "hrms.leave.approved",
    entityType: "leave",
    entityId: "9",
    rendered: { title: "hi", data: {} }
  });

  assert.equal(capturedData.type, "hrms.leave.approved");
  assert.equal(capturedData.leadId, undefined);
  assert.equal(capturedData.followupId, undefined);
});

test("code review fix (per-device history): processDeliveryJob persists one notification_push_attempts row per device", async () => {
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devA", platform: "ANDROID", pushToken: "tokA" });
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devB", platform: "IOS", pushToken: "tokB" });

  const delivery = await seedDelivery();
  const fakeAdapter = {
    async dispatch() {
      return {
        success: true,
        externalReference: "msg-A",
        deviceResults: [
          { deviceId: "devA", pushToken: "tokA", success: true, errorClass: null, errorCode: null, externalReference: "msg-A" },
          { deviceId: "devB", pushToken: "tokB", success: false, errorClass: "TERMINAL", errorCode: "PUSH_TOKEN_INVALID", externalReference: null }
        ]
      };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };

  await processDeliveryJob({ deliveryId: delivery.id, rendered: {}, queueName: "notification-push", adapterOverride: fakeAdapter });

  const { rows } = await db.query(
    "SELECT device_id, success, error_code, delivery_attempt_id FROM notification_push_attempts WHERE delivery_id = $1 ORDER BY device_id",
    [delivery.id]
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].device_id, "devA");
  assert.equal(rows[0].success, true);
  assert.ok(rows[0].delivery_attempt_id, "linked to the delivery_attempts row for this attempt");
  assert.equal(rows[1].device_id, "devB");
  assert.equal(rows[1].success, false);
  assert.equal(rows[1].error_code, "PUSH_TOKEN_INVALID");

  const { rows: deliveryRows } = await db.query("SELECT status FROM notification_deliveries WHERE id = $1", [delivery.id]);
  assert.equal(deliveryRows[0].status, "SUCCEEDED"); // delivery-level outcome unaffected
});

test("device-registration lifecycle prep: processDeliveryJob passes event_code/entity_type/entity_id through to the PUSH adapter for real-device routing", async () => {
  const delivery = await seedDelivery({ entityType: "lead", entityId: "981" });
  let capturedDelivery = null;
  const fakeAdapter = {
    async dispatch(deliveryArg) {
      capturedDelivery = deliveryArg;
      return { success: true, externalReference: "msg-A" };
    },
    classifyError: () => ({ errorClass: "AMBIGUOUS", errorCode: "UNKNOWN", safeErrorMessage: "unused" })
  };

  await processDeliveryJob({ deliveryId: delivery.id, rendered: { title: "hi" }, queueName: "notification-push", adapterOverride: fakeAdapter });

  assert.equal(capturedDelivery.eventCode, "crm.lead.assigned");
  assert.equal(capturedDelivery.entityType, "lead");
  assert.equal(capturedDelivery.entityId, "981");
});

test("push.channel.js merges event_code/entity context into the real FCM data payload, without dropping the event's own data fields", async () => {
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devA", platform: "ANDROID", pushToken: "tokA" });

  let capturedData = null;
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async ({ data }) => {
      capturedData = data;
      return { success: true, externalReference: "msg-A" };
    }
  });

  const result = await channel.dispatch({
    id: 4242,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    eventCode: "crm.lead.assigned",
    entityType: "lead",
    entityId: "981",
    rendered: { title: "hi", data: { lead_name: "Rahul Sharma" } }
  });

  assert.equal(result.success, true);
  assert.equal(capturedData.type, "lead_activity"); // mapped via pushRouteMapping.js - see the dedicated tap-routing tests above
  assert.equal(capturedData.event_code, "crm.lead.assigned");
  assert.equal(capturedData.notification_id, "4242");
  assert.equal(capturedData.entity_type, "lead");
  assert.equal(capturedData.entity_id, "981");
  assert.equal(capturedData.lead_name, "Rahul Sharma"); // the event's own data survives the merge
});

test("push.channel.js omits routing fields instead of sending literal 'undefined' when event_code/entity context is absent", async () => {
  await upsertDevice({ tenantId: 12, organizationId: 4, userId: 104, deviceId: "devA", platform: "ANDROID", pushToken: "tokA" });

  let capturedData = null;
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async ({ data }) => {
      capturedData = data;
      return { success: true, externalReference: "msg-A" };
    }
  });

  await channel.dispatch({
    id: 4243,
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    rendered: { title: "hi", data: {} }
  });

  assert.equal("type" in capturedData, false);
  assert.equal("entity_type" in capturedData, false);
  assert.equal("entity_id" in capturedData, false);
  assert.equal(capturedData.notification_id, "4243"); // always present - synthesized from delivery.id
});

test("code review fix (per-device history): a channel with no deviceResults (e.g. IN_APP) records nothing and does not error", async () => {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, recipient_user_id, event_code, data)
     VALUES (12, 4, 104, 'crm.lead.assigned', '{}') RETURNING id`
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, recipient_user_id, channel, status, rendered_snapshot)
     VALUES ($1, 12, 4, 104, 'IN_APP', 'CREATED', '{"title":"hi"}') RETURNING *`,
    [reqRows[0].id]
  );

  await processDeliveryJob({ deliveryId: delRows[0].id, rendered: {}, queueName: "notification-inapp" });

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_push_attempts");
  assert.equal(rows[0].count, 0);
});
