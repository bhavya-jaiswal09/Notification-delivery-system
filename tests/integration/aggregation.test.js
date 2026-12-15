import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { enterAggregationBucket, finalizeAggregationGroup } from "../../src/modules/aggregation/aggregation.service.js";
import { findOverdueUnfinalizedGroups } from "../../src/modules/aggregation/aggregation.repository.js";
import { recoverOverdueAggregationGroups } from "../../src/modules/schedules/schedules.service.js";
import { planAndPersistForRecipient } from "../../src/orchestration/notificationPlanner.js";
import { upsertPolicy } from "../../src/modules/policies/policies.repository.js";

beforeEach(truncateAll);
after(closeAll);

async function insertEvent({ eventCode, tenantId = 12, organizationId = 4, entityId = "981" }) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, entity_type, entity_id, payload, status)
     VALUES ($1,$2,$3,$4,1,'lead-service','lead',$5,$6,'RECEIVED') RETURNING *`,
    [tenantId, organizationId, `evt_${Date.now()}_${Math.random()}`, eventCode, entityId, { data: { lead_id: entityId }, recipients: [{ user_id: 104 }] }]
  );
  return rows[0];
}

test("H9.1/H9.2: multiple compatible events entering the same window collapse into one final notification", async () => {
  await upsertPolicy({ eventCode: "crm.lead.updated", aggregationMode: "WINDOW", aggregationWindowSeconds: 60, inAppEnabled: true, pushEnabled: false });

  const e1 = await insertEvent({ eventCode: "crm.lead.updated" });
  const e2 = await insertEvent({ eventCode: "crm.lead.updated" });
  const e3 = await insertEvent({ eventCode: "crm.lead.updated" });

  const r1 = await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });
  const r2 = await planAndPersistForRecipient({ event: e2, recipientUserId: 104 });
  const r3 = await planAndPersistForRecipient({ event: e3, recipientUserId: 104 });
  assert.deepEqual(r1, { deferred: "AGGREGATION_WINDOW" });
  assert.deepEqual(r2, { deferred: "AGGREGATION_WINDOW" });
  assert.deepEqual(r3, { deferred: "AGGREGATION_WINDOW" });

  const { rows: groupRows } = await db.query("SELECT * FROM notification_aggregation_groups");
  assert.equal(groupRows.length, 1); // same bucket
  assert.equal(groupRows[0].event_count, 3);

  const finalRequest = await finalizeAggregationGroup(groupRows[0].bucket_key);
  assert.ok(finalRequest);

  const { rows: requestRows } = await db.query("SELECT * FROM notification_requests");
  assert.equal(requestRows.length, 1); // ONE aggregate notification, not 3
  assert.equal(requestRows[0].aggregation_group_id, groupRows[0].id);
});

test("H9.3: source events remain durable in notification_events after finalize", async () => {
  await upsertPolicy({ eventCode: "crm.lead.updated2", aggregationMode: "WINDOW", aggregationWindowSeconds: 60 });
  const e1 = await insertEvent({ eventCode: "crm.lead.updated2" });
  await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });

  const { rows: before } = await db.query("SELECT * FROM notification_aggregation_groups");
  await finalizeAggregationGroup(before[0].bucket_key);

  const { rows: eventsAfter } = await db.query("SELECT * FROM notification_events WHERE id = $1", [e1.id]);
  assert.equal(eventsAfter.length, 1); // not deleted
});

test("H9.4/H9.5: duplicate/concurrent finalize calls for the same bucket produce exactly one final notification", async () => {
  await upsertPolicy({ eventCode: "crm.lead.updated3", aggregationMode: "WINDOW", aggregationWindowSeconds: 60 });
  const e1 = await insertEvent({ eventCode: "crm.lead.updated3" });
  await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });

  const { rows } = await db.query("SELECT * FROM notification_aggregation_groups");
  const bucketKey = rows[0].bucket_key;

  // Simulate two workers racing the same finalize job concurrently.
  const [resultA, resultB] = await Promise.all([finalizeAggregationGroup(bucketKey), finalizeAggregationGroup(bucketKey)]);
  const succeeded = [resultA, resultB].filter(Boolean);
  assert.equal(succeeded.length, 1); // only one actually finalized

  // A third, sequential "duplicate job" call after both is a safe no-op.
  const resultC = await finalizeAggregationGroup(bucketKey);
  assert.equal(resultC, null);

  const { rows: requestRows } = await db.query("SELECT * FROM notification_requests");
  assert.equal(requestRows.length, 1);
});

test("H9.6: different recipients get different buckets, each finalizing independently", async () => {
  await upsertPolicy({ eventCode: "crm.lead.updated4", aggregationMode: "WINDOW", aggregationWindowSeconds: 60 });
  const e1 = await insertEvent({ eventCode: "crm.lead.updated4" });

  await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });
  await planAndPersistForRecipient({ event: e1, recipientUserId: 105 });

  const { rows } = await db.query("SELECT * FROM notification_aggregation_groups ORDER BY recipient_user_id");
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].bucket_key, rows[1].bucket_key);
});

test("H9.7: different entities under the same event_code get different buckets", async () => {
  await upsertPolicy({ eventCode: "crm.lead.updated5", aggregationMode: "WINDOW", aggregationWindowSeconds: 60 });
  const e1 = await insertEvent({ eventCode: "crm.lead.updated5", entityId: "111" });
  const e2 = await insertEvent({ eventCode: "crm.lead.updated5", entityId: "222" });

  await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });
  await planAndPersistForRecipient({ event: e2, recipientUserId: 104 });

  const { rows } = await db.query("SELECT * FROM notification_aggregation_groups");
  assert.equal(rows.length, 2);
});

test("H9.8: a CRITICAL-priority event bypasses aggregation entirely, even with aggregation_mode=WINDOW", async () => {
  await upsertPolicy({ eventCode: "payment.payment.failed_critical", aggregationMode: "WINDOW", aggregationWindowSeconds: 60, priority: "CRITICAL", inAppEnabled: true });
  const e1 = await insertEvent({ eventCode: "payment.payment.failed_critical" });

  const result = await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });
  assert.ok(result.request); // created immediately, not deferred

  const { rows: groupRows } = await db.query("SELECT * FROM notification_aggregation_groups");
  assert.equal(groupRows.length, 0); // no bucket was ever created
});

test("H9.9: a bucket past its window but never finalized (simulated lost Redis job) is recovered by the durable sweep", async () => {
  await upsertPolicy({ eventCode: "crm.lead.updated6", aggregationMode: "WINDOW", aggregationWindowSeconds: 60 });
  const e1 = await insertEvent({ eventCode: "crm.lead.updated6" });
  await planAndPersistForRecipient({ event: e1, recipientUserId: 104 });

  // Force the window into the past, simulating "the delayed BullMQ job that should have
  // fired never did" (Redis flush/crash) - the durable Postgres row is all that's needed.
  await db.query("UPDATE notification_aggregation_groups SET window_ends_at = NOW() - INTERVAL '2 minutes'");

  const overdueBefore = await findOverdueUnfinalizedGroups();
  assert.equal(overdueBefore.length, 1);

  const recovered = await recoverOverdueAggregationGroups();
  assert.equal(recovered, 1);

  const { rows: groupRows } = await db.query("SELECT finalized FROM notification_aggregation_groups");
  assert.equal(groupRows[0].finalized, true);

  const { rows: requestRows } = await db.query("SELECT * FROM notification_requests");
  assert.equal(requestRows.length, 1);
});
