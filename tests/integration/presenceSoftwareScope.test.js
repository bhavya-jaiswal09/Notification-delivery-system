import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { recordHeartbeat, hasForegroundPresence, clearPresence } from "../../src/modules/presence/presence.service.js";
import { resolvePushSuppression } from "../../src/orchestration/presenceResolver.js";
import { getRedisConnection } from "../../src/config/redis.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(async () => {
  await truncateAll();
  const redis = getRedisConnection();
  const keys = await redis.keys("notif:presence:*");
  if (keys.length > 0) await redis.del(...keys);
});

after(closeAll);

test("1: heartbeat over POST /internal/presence creates a CRM-scoped presence key", async () => {
  const res = await request
    .post("/internal/presence")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ device_id: "dev1", state: "FOREGROUND" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.acknowledged, true);

  const foreground = await hasForegroundPresence({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm" });
  assert.equal(foreground, true);
});

test("1b: heartbeat is rejected without X-Software-Id", async () => {
  const res = await request
    .post("/internal/presence")
    .set(tenantHeaders({ userId: 104 }))
    .send({ device_id: "dev1", state: "FOREGROUND" });
  assert.equal(res.status, 400);
});

test("2: a second heartbeat refreshes the TTL rather than requiring a fresh key", async () => {
  const redis = getRedisConnection();
  await request.post("/internal/presence").set(tenantHeaders({ userId: 104, softwareId: "crm" })).send({ device_id: "dev1", state: "FOREGROUND" });
  const key = "notif:presence:12:4:104:crm:dev1";
  const ttl1 = await redis.ttl(key);
  assert.ok(ttl1 > 0);

  // Let TTL tick down, then refresh - the key's TTL must go back up rather than continuing to decay.
  await redis.expire(key, 5);
  await request.post("/internal/presence").set(tenantHeaders({ userId: 104, softwareId: "crm" })).send({ device_id: "dev1", state: "FOREGROUND" });
  const ttl2 = await redis.ttl(key);
  assert.ok(ttl2 > 5);
});

test("3: CRM foreground presence suppresses a CRM push", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, true);
  assert.equal(suppression.reason, "USER_FOREGROUND");
});

test("4: CRM foreground presence does NOT suppress an HRMS push for the same user", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "hrms", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false);
});

test("5: HRMS foreground presence does NOT suppress a CRM push for the same user", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "hrms", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false);
});

test("6: another user's CRM presence does not suppress this user's CRM push", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 999, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false);
});

test("7: another tenant's CRM presence does not suppress this tenant's CRM push", async () => {
  await recordHeartbeat({ tenantId: 999, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false);
});

test("8: another organization's CRM presence does not suppress this organization's CRM push", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 999, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false);
});

test("9: TTL expiry allows push again (no live presence -> not suppressed)", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  assert.equal(await hasForegroundPresence({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm" }), true);

  // Simulate TTL expiry directly rather than waiting out PRESENCE_TTL_SECONDS in a test -
  // functionally identical to what Redis does automatically once the TTL lapses.
  await clearPresence({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1" });

  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
  assert.equal(suppression.suppressed, false);
});

test("10: send_push_when_foreground=true bypasses suppression even while foreground", async () => {
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: true });
  assert.equal(suppression.suppressed, false);
});

test("11: a Redis lookup failure fails OPEN - push proceeds rather than being suppressed on uncertain presence", async () => {
  const redis = getRedisConnection();
  const originalScan = redis.scan.bind(redis);
  redis.scan = async () => {
    throw new Error("simulated Redis outage");
  };
  try {
    const suppression = await resolvePushSuppression({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", sendPushWhenForeground: false });
    assert.equal(suppression.suppressed, false);
  } finally {
    redis.scan = originalScan;
  }
});

test("12: IN_APP is still planned as normal when PUSH would be suppressed by presence", async () => {
  // Structural check (same style as H8.9): presence is consulted only inside the PUSH
  // branch of deliveryPlanner.planDelivery - IN_APP's plan never calls resolvePushSuppression
  // at all, so a CRM-foreground user still gets their IN_APP row created even though their
  // PUSH delivery for the same event would come back marked SUPPRESSED.
  await recordHeartbeat({ tenantId: 12, organizationId: 4, userId: 104, softwareId: "crm", deviceId: "dev1", state: "FOREGROUND" });
  const { planDelivery } = await import("../../src/orchestration/deliveryPlanner.js");

  const pushPlan = await planDelivery({
    channel: "PUSH",
    tenantId: 12,
    organizationId: 4,
    softwareId: "crm",
    recipientUserId: 104,
    policy: { send_push_when_foreground: false },
    rendered: { title: "Lead assigned" },
    template: null
  });
  assert.equal(pushPlan.suppressed, true);
  assert.equal(pushPlan.suppressionReason, "USER_FOREGROUND");

  const inAppPlan = await planDelivery({
    channel: "IN_APP",
    tenantId: 12,
    organizationId: 4,
    softwareId: "crm",
    recipientUserId: 104,
    policy: { send_push_when_foreground: false },
    rendered: { title: "Lead assigned" },
    template: null
  });
  assert.equal(inAppPlan.suppressed, undefined);
});
