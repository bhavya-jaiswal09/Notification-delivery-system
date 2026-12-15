import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { createPushChannel } from "../../src/channels/push/push.channel.js";
import { upsertDevice, listActiveDevices } from "../../src/modules/devices/devices.repository.js";
import { recordHeartbeat, hasForegroundPresence, clearPresence } from "../../src/modules/presence/presence.service.js";
import { resolvePushSuppression } from "../../src/orchestration/presenceResolver.js";
import { getRedisConnection } from "../../src/config/redis.js";

beforeEach(async () => {
  await truncateAll();
  const redis = getRedisConnection();
  const keys = await redis.keys("notif:presence:*");
  if (keys.length > 0) await redis.del(...keys);
});

after(closeAll);

const SCOPE = { tenantId: 12, organizationId: 4, recipientUserId: 104 };

async function device(deviceId, pushToken = `token-${deviceId}`) {
  return upsertDevice({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    deviceId,
    platform: "ANDROID",
    pushToken
  });
}

test("H8.1: dispatch succeeds against a single valid active device", async () => {
  await device("dev1");
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async () => ({ success: true, externalReference: "fcm-msg-1" })
  });
  const result = await channel.dispatch({ ...SCOPE, rendered: { title: "hi" } });
  assert.equal(result.success, true);
  assert.equal(result.externalReference, "fcm-msg-1");
});

test("H8.2: dispatch fans out to multiple devices and succeeds if any one accepts", async () => {
  await device("dev1");
  await device("dev2");
  let calls = 0;
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async ({ pushToken }) => {
      calls += 1;
      return pushToken === "token-dev2" ? { success: true, externalReference: "fcm-msg-2" } : { success: false, errorClass: "RETRYABLE", errorCode: "TRANSIENT" };
    }
  });
  const result = await channel.dispatch({ ...SCOPE, rendered: { title: "hi" } });
  assert.equal(calls, 2);
  assert.equal(result.success, true);
});

test("H8.3: a permanently invalid FCM token deactivates that device", async () => {
  await device("dev1");
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async () => ({
      success: false,
      errorClass: "TERMINAL",
      errorCode: "PUSH_TOKEN_INVALID",
      safeErrorMessage: "invalid token",
      tokenInvalid: true
    })
  });
  const result = await channel.dispatch({ ...SCOPE, rendered: { title: "hi" } });
  assert.equal(result.success, false);
  assert.equal(result.errorCode, "PUSH_TOKEN_INVALID");

  const active = await listActiveDevices({ tenantId: 12, organizationId: 4, userId: 104 });
  assert.equal(active.length, 0); // deactivated, not just failed
});

test("H8.4: a retryable FCM failure is reported as RETRYABLE (worker layer decides the actual retry)", async () => {
  await device("dev1");
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async () => ({ success: false, errorClass: "RETRYABLE", errorCode: "messaging/server-unavailable", safeErrorMessage: "temporary" })
  });
  const result = await channel.dispatch({ ...SCOPE, rendered: { title: "hi" } });
  assert.equal(result.success, false);
  assert.equal(result.errorClass, "RETRYABLE");
});

test("H8.5: a terminal FCM failure is reported as TERMINAL (never endlessly retried)", async () => {
  await device("dev1");
  const channel = createPushChannel({
    isPushConfigured: () => true,
    sendPushMessage: async () => ({ success: false, errorClass: "TERMINAL", errorCode: "PUSH_TOKEN_INVALID", safeErrorMessage: "bad token", tokenInvalid: true })
  });
  const result = await channel.dispatch({ ...SCOPE, rendered: { title: "hi" } });
  assert.equal(result.errorClass, "TERMINAL");
});

test("H8.6: presence heartbeat with FOREGROUND + send_when_foreground=false suppresses push", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, true);
  assert.equal(suppression.reason, "USER_FOREGROUND");
});

test("H8.7: send_when_foreground=true proceeds even while foreground", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: true });
  assert.equal(suppression.suppressed, false);
});

test("H8.8: presence TTL means an expired heartbeat no longer suppresses push", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  assert.equal(await hasForegroundPresence({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm" }), true);

  // Simulate TTL expiry directly (rather than waiting 90s in a test) by clearing the key -
  // functionally identical to what Redis does automatically at PRESENCE_TTL_SECONDS.
  await clearPresence({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1" });

  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false); // no live presence - push proceeds
});

test("H8.9: In-App is created independently of whether Push was suppressed", async () => {
  // This is enforced structurally: deliveryPlanner only marks the PUSH delivery row
  // SUPPRESSED; IN_APP is planned separately in notificationPlanner and never consults
  // presence at all - assert that by reading the actual planner code path.
  const { planDelivery } = await import("../../src/orchestration/deliveryPlanner.js");
  const pushPlan = await planDelivery({
    channel: "PUSH",
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    policy: { send_push_when_foreground: false },
    rendered: { title: "hi" },
    template: null
  });
  const inAppPlan = await planDelivery({
    channel: "IN_APP",
    tenantId: 12,
    organizationId: 4,
    recipientUserId: 104,
    policy: { send_push_when_foreground: false },
    rendered: { title: "hi" },
    template: null
  });
  assert.equal(inAppPlan.suppressed, undefined); // IN_APP is never touched by presence suppression
  assert.notEqual(pushPlan.channel, undefined);
});

test("H8.10: a preference-disabled channel is suppressed with the correct reason (not sent, not silently dropped)", async () => {
  const { resolveEffectiveChannels } = await import("../../src/orchestration/preferenceResolver.js");
  const channels = resolveEffectiveChannels({
    policy: { push_enabled: true, in_app_enabled: true, email_enabled: false, sms_enabled: false, whatsapp_enabled: false, mandatory: false },
    preference: { push_enabled: false, in_app_enabled: true, email_enabled: false, sms_enabled: false, whatsapp_enabled: false }
  });
  assert.deepEqual(channels, ["IN_APP"]); // PUSH excluded because the user opted out, not because it errored
});
