import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { createSubscription } from "../../src/modules/digests/digests.repository.js";
import { seedDigestSchedules, executeDueSchedules } from "../../src/modules/schedules/schedules.service.js";
import { claimDueSchedules } from "../../src/modules/schedules/schedules.repository.js";
import { executeDigest } from "../../src/modules/digests/digests.service.js";

beforeEach(truncateAll);
after(closeAll);

async function insertEvent({ tenantId = 12, organizationId = 4, softwareId = null, userId = 104, eventCode = "crm.lead.updated" }) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, software_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES ($1,$2,$3,$4,$5,1,'lead-service',$6,'RECEIVED') RETURNING *`,
    [tenantId, organizationId, softwareId, `evt_${Date.now()}_${Math.random()}`, eventCode, { data: { lead_id: 981 }, recipients: [{ user_id: userId }] }]
  );
  return rows[0];
}

test("H10.1/H10.2: seedDigestSchedules finds an active subscription and creates a due schedule; an inactive one is ignored", async () => {
  await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    timezone: "UTC",
    enabledChannels: ["IN_APP"]
  });
  await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 105,
    digestCode: "daily_summary",
    frequency: "DAILY",
    timezone: "UTC",
    enabledChannels: ["IN_APP"]
  });
  await db.query("UPDATE notification_digest_subscriptions SET active = FALSE WHERE user_id = 105");

  const seeded = await seedDigestSchedules();
  assert.equal(seeded, 1); // only the active subscription

  const { rows } = await db.query("SELECT * FROM notification_schedules WHERE schedule_type = 'DIGEST'");
  assert.equal(rows.length, 1);
});

test("H10.3: seedDigestSchedules does not create a second schedule while one is already PENDING (not due again yet)", async () => {
  await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });
  await seedDigestSchedules();
  const secondSeed = await seedDigestSchedules();
  assert.equal(secondSeed, 0);

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_schedules");
  assert.equal(rows[0].count, 1);
});

test("code review fix (migration 027): TRULY CONCURRENT seedDigestSchedules() calls (not just sequential ones) still create only one PENDING schedule row - upsertPendingSchedule is a race-safe atomic upsert, not a SELECT-then-INSERT", async () => {
  await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });

  // A sequential double-call (H10.3 above) can't catch this - the first INSERT commits well
  // before the second call's SELECT ever runs. This fires several calls at once instead, the
  // only way to actually exercise the race - see tests/chaos/schedulerDuplicateTick.chaos.test.js
  // for the same guarantee proven at higher (20-way) concurrency.
  await Promise.all(Array.from({ length: 5 }, () => seedDigestSchedules()));

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_schedules WHERE schedule_type = 'DIGEST'");
  assert.equal(rows[0].count, 1);
});

test("H10.4/H10.6: a due digest collects durable events and produces exactly one notification through the normal pipeline", async () => {
  await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });
  await insertEvent({});
  await insertEvent({});

  await seedDigestSchedules();
  // Force the schedule due NOW instead of waiting a full digest interval.
  await db.query("UPDATE notification_schedules SET run_at = NOW() WHERE schedule_type = 'DIGEST'");

  const executed = await executeDueSchedules();
  assert.equal(executed, 1);

  const { rows: requests } = await db.query("SELECT * FROM notification_requests");
  assert.equal(requests.length, 1); // ONE digest notification, not one per event
  assert.equal(requests[0].digest_subscription_id !== null, true);

  const { rows: deliveries } = await db.query("SELECT channel FROM notification_deliveries WHERE request_id = $1", [requests[0].id]);
  assert.deepEqual(deliveries.map((d) => d.channel), ["IN_APP"]); // matches the subscription's enabled_channels
});

test("H10.5: a schedule already CLAIMED by one tick is not claimed again by a concurrent tick (duplicate tick safety)", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY", enabledChannels: ["IN_APP"] });
  await seedDigestSchedules();
  await db.query("UPDATE notification_schedules SET run_at = NOW() WHERE schedule_type = 'DIGEST'");

  const [batchA, batchB] = await Promise.all([claimDueSchedules(20), claimDueSchedules(20)]);
  const totalClaimed = batchA.length + batchB.length;
  assert.equal(totalClaimed, 1); // FOR UPDATE SKIP LOCKED - only one tick got it
});

test("H10.7: an empty digest window (no events since last send) still marks the subscription sent, without creating a notification", async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY", enabledChannels: ["IN_APP"] });
  // No events inserted.
  await seedDigestSchedules();
  await db.query("UPDATE notification_schedules SET run_at = NOW() WHERE schedule_type = 'DIGEST'");

  await executeDueSchedules();

  const { rows: requests } = await db.query("SELECT * FROM notification_requests");
  assert.equal(requests.length, 0);

  const { rows: sub } = await db.query("SELECT last_sent_at FROM notification_digest_subscriptions");
  assert.ok(sub[0].last_sent_at); // still marked sent - won't re-scan the same empty window forever
});

test("code review fix: replaying executeDigest for the SAME schedule_id does not create a duplicate notification", async () => {
  const subscription = await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });
  await insertEvent({});

  await seedDigestSchedules();
  const { rows: scheduleRows } = await db.query("SELECT * FROM notification_schedules WHERE schedule_type = 'DIGEST'");
  const scheduleId = scheduleRows[0].id;

  const first = await executeDigest(subscription, scheduleId);
  assert.ok(first);

  // Simulate a manual/operator retry of the SAME schedule run (e.g. after a crash that
  // happened between createRequestWithDeliveries and markSubscriptionSent in a real run).
  const second = await executeDigest(subscription, scheduleId);
  assert.ok(second);
  assert.equal(second.id, first.id, "reused the same request instead of creating a duplicate");

  const { rows: requests } = await db.query(
    "SELECT COUNT(*)::int AS count FROM notification_requests WHERE schedule_id = $1",
    [scheduleId]
  );
  assert.equal(requests[0].count, 1);
});

test("software-scope fix: a CRM digest subscription only collects CRM events, never an HRMS event for the same user (real cross-product leak this closes)", async () => {
  const subscription = await createSubscription({
    tenantId: 12,
    organizationId: 4,
    softwareId: "crm",
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });
  await insertEvent({ softwareId: "crm", eventCode: "crm.lead.updated" });
  await insertEvent({ softwareId: "hrms", eventCode: "hrms.leave.approved" });

  const { rows: scheduleRows } = await db.query(
    `INSERT INTO notification_schedules (tenant_id, organization_id, schedule_type, reference_id, run_at, status)
     VALUES (12, 4, 'DIGEST', $1, NOW(), 'CLAIMED') RETURNING id`,
    [subscription.id]
  );
  const request = await executeDigest(subscription, scheduleRows[0].id);

  assert.ok(request);
  assert.equal(request.data.count, 1); // only the CRM event, not both
  assert.equal(request.data.items[0].event_code, "crm.lead.updated");
});

test("a NULL-software digest subscription (deliberate cross-software digest) still collects every software's events, unchanged from before migration 023", async () => {
  const subscription = await createSubscription({
    tenantId: 12,
    organizationId: 4,
    softwareId: null,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });
  await insertEvent({ softwareId: "crm", eventCode: "crm.lead.updated" });
  await insertEvent({ softwareId: "hrms", eventCode: "hrms.leave.approved" });

  const { rows: scheduleRows } = await db.query(
    `INSERT INTO notification_schedules (tenant_id, organization_id, schedule_type, reference_id, run_at, status)
     VALUES (12, 4, 'DIGEST', $1, NOW(), 'CLAIMED') RETURNING id`,
    [subscription.id]
  );
  const request = await executeDigest(subscription, scheduleRows[0].id);

  assert.equal(request.data.count, 2);
});

test("code review fix: two DIFFERENT schedule runs for the same subscription each get their own request", async () => {
  const subscription = await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP"]
  });

  async function insertScheduleRow() {
    const { rows } = await db.query(
      `INSERT INTO notification_schedules (tenant_id, organization_id, schedule_type, reference_id, run_at, status)
       VALUES (12, 4, 'DIGEST', $1, NOW(), 'CLAIMED') RETURNING id`,
      [subscription.id]
    );
    return rows[0].id;
  }

  await insertEvent({});
  const scheduleId1 = await insertScheduleRow();
  const run1 = await executeDigest(subscription, scheduleId1);

  await insertEvent({});
  const scheduleId2 = await insertScheduleRow();
  const run2 = await executeDigest({ ...subscription, last_sent_at: run1.created_at }, scheduleId2);

  assert.notEqual(run1.id, run2.id);
  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_requests");
  assert.equal(rows[0].count, 2);
});
