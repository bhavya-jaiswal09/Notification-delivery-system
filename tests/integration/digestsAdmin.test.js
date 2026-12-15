import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { createSubscription } from "../../src/modules/digests/digests.repository.js";
import { seedDigestSchedules } from "../../src/modules/schedules/schedules.service.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

test("GET /internal/digest-subscriptions-admin lists across ALL users in scope, unlike the end-user-facing endpoint (which requires one X-User-Id)", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 104, digestCode: "daily_summary", frequency: "DAILY" });
  await createSubscription({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 105, digestCode: "daily_summary", frequency: "DAILY" });

  const res = await request.get("/internal/digest-subscriptions-admin").set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 2);
});

test("GET /internal/digest-subscriptions-admin scoped by software never returns another software's subscriptions (CRM does not leak into HRMS)", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 104, digestCode: "daily_summary", frequency: "DAILY" });
  await createSubscription({ tenantId: 12, organizationId: 4, softwareId: "hrms", userId: 104, digestCode: "daily_summary", frequency: "DAILY" });

  const crmRes = await request.get("/internal/digest-subscriptions-admin").set(tenantHeaders({ softwareId: "crm" }));
  assert.equal(crmRes.body.data.length, 1);
  assert.equal(crmRes.body.data[0].software_id, "crm");

  const hrmsRes = await request.get("/internal/digest-subscriptions-admin").set(tenantHeaders({ softwareId: "hrms" }));
  assert.equal(hrmsRes.body.data.length, 1);
  assert.equal(hrmsRes.body.data[0].software_id, "hrms");
});

test("GET /internal/digest-subscriptions-admin filters by enabled/frequency/timezone/channel", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "a", frequency: "DAILY", timezone: "Asia/Kolkata", enabledChannels: ["IN_APP"] });
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 105, digestCode: "b", frequency: "WEEKLY", timezone: "UTC", preferredDayOfWeek: 1, enabledChannels: ["PUSH"] });
  await db.query("UPDATE notification_digest_subscriptions SET active = FALSE WHERE digest_code = 'b'");

  const frequencyRes = await request.get("/internal/digest-subscriptions-admin?frequency=WEEKLY").set(tenantHeaders());
  assert.equal(frequencyRes.body.data.length, 1);
  assert.equal(frequencyRes.body.data[0].digest_code, "b");

  const enabledRes = await request.get("/internal/digest-subscriptions-admin?enabled=true").set(tenantHeaders());
  assert.equal(enabledRes.body.data.length, 1);
  assert.equal(enabledRes.body.data[0].digest_code, "a");

  const timezoneRes = await request.get("/internal/digest-subscriptions-admin?timezone=Asia%2FKolkata").set(tenantHeaders());
  assert.equal(timezoneRes.body.data.length, 1);

  const channelRes = await request.get("/internal/digest-subscriptions-admin?channel=PUSH").set(tenantHeaders());
  assert.equal(channelRes.body.data.length, 1);
  assert.equal(channelRes.body.data[0].digest_code, "b");
});

test("GET /internal/digest-subscriptions-admin includes next_run_at once a schedule is seeded", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY" });
  await seedDigestSchedules();

  const res = await request.get("/internal/digest-subscriptions-admin").set(tenantHeaders());
  assert.ok(res.body.data[0].next_run_at);
});

test("a platform-wide caller (no tenant/org headers) sees subscriptions across every tenant", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "a", frequency: "DAILY" });
  await createSubscription({ tenantId: 999, organizationId: 1, userId: 500, digestCode: "b", frequency: "DAILY" });

  const res = await request.get("/internal/digest-subscriptions-admin").set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 2);
});

test("GET /:id/history 404s (not leaks) a subscription outside the caller's scope", async () => {
  const sub = await createSubscription({ tenantId: 999, organizationId: 1, userId: 500, digestCode: "a", frequency: "DAILY" });
  const res = await request.get(`/internal/digest-subscriptions-admin/${sub.id}/history`).set(tenantHeaders({ tenantId: 12, organizationId: 4 }));
  assert.equal(res.status, 404);
});

test("GET /:id/history returns the notification_schedules rows for that subscription (reusing the real scheduler data, no second table)", async () => {
  const sub = await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY" });
  await seedDigestSchedules();

  const res = await request.get(`/internal/digest-subscriptions-admin/${sub.id}/history`).set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].status, "PENDING");
});
