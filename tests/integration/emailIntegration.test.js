import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "./helpers.js";
import { upsertPolicy } from "../../src/modules/policies/policies.repository.js";
import { planAndPersistForRecipient } from "../../src/orchestration/notificationPlanner.js";
import { findOrCreateTemplate, createDraftVersion, publishVersion } from "../../src/modules/templates/templates.repository.js";
import { finalizeAggregationGroup } from "../../src/modules/aggregation/aggregation.service.js";
import { addEventToBucket, buildBucketKey } from "../../src/modules/aggregation/aggregation.repository.js";
import { createSubscription } from "../../src/modules/digests/digests.repository.js";
import { executeDigest } from "../../src/modules/digests/digests.service.js";

beforeEach(truncateAll);
after(closeAll);

async function insertEvent({ eventCode = "crm.lead.assigned", recipients, tenantId = 12, organizationId = 4, actorUserId = null }) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, actor_user_id, payload, status)
     VALUES ($1,$2,$3,$4,1,'lead-service',$5,$6,'RECEIVED') RETURNING *`,
    [tenantId, organizationId, `evt_${Date.now()}_${Math.random()}`, eventCode, actorUserId, { data: { lead_name: "Rahul" }, recipients }]
  );
  return rows[0];
}

test("a recipient with an email produces an EMAIL delivery with the correct pass-through payload", async () => {
  await upsertPolicy({ eventCode: "crm.lead.assigned", emailEnabled: true, inAppEnabled: false, pushEnabled: false });
  const event = await insertEvent({
    recipients: [{ user_id: 104, email: "agent@example.com", name: "Agent 104" }],
    actorUserId: 101
  });

  const result = await planAndPersistForRecipient({ event, recipientUserId: 104 });
  assert.ok(result.request);

  const { rows } = await db.query("SELECT * FROM notification_deliveries WHERE request_id = $1 AND channel = 'EMAIL'", [result.request.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "CREATED");
  assert.equal(rows[0].rendered_snapshot.templateCode, "crm_lead_assigned"); // default mapping from event_code
  assert.equal(rows[0].rendered_snapshot.recipientEmail, "agent@example.com");
  assert.equal(rows[0].rendered_snapshot.recipientName, "Agent 104");
  assert.equal(rows[0].rendered_snapshot.actorUserId, 101);
  assert.deepEqual(rows[0].rendered_snapshot.data, { lead_name: "Rahul" });
});

test("a recipient with NO email suppresses the EMAIL delivery with NO_RECIPIENT_EMAIL, never attempts a send", async () => {
  await upsertPolicy({ eventCode: "crm.lead.assigned", emailEnabled: true, inAppEnabled: true, pushEnabled: false });
  const event = await insertEvent({ recipients: [{ user_id: 104 }] }); // no email field

  const result = await planAndPersistForRecipient({ event, recipientUserId: 104 });

  const { rows } = await db.query("SELECT status, suppression_reason FROM notification_deliveries WHERE request_id = $1 AND channel = 'EMAIL'", [result.request.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "SUPPRESSED");
  assert.equal(rows[0].suppression_reason, "NO_RECIPIENT_EMAIL");

  // No outbox row for a suppressed delivery - it must never reach a worker.
  const { rows: outboxRows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_outbox o
     JOIN notification_deliveries d ON d.id = o.aggregate_id AND o.aggregate_type = 'notification_delivery'
     WHERE d.id = $1`,
    [rows[0].id]
  );
  assert.equal(outboxRows[0].count, 0);
});

test("a published EMAIL template's channel_metadata.async_email_template_code overrides the default event_code mapping", async () => {
  await upsertPolicy({ eventCode: "crm.lead.assigned", emailEnabled: true, inAppEnabled: false, pushEnabled: false });
  const template = await findOrCreateTemplate({
    tenantId: 12,
    organizationId: 4,
    templateCode: "lead_assigned_email",
    eventCode: "crm.lead.assigned",
    channel: "EMAIL"
  });
  const version = await createDraftVersion({
    templateId: template.id,
    bodyTemplate: "unused - Email Service renders its own content",
    channelMetadata: { async_email_template_code: "custom_lead_assigned_v2" }
  });
  await publishVersion(version.id);

  const event = await insertEvent({ recipients: [{ user_id: 104, email: "agent@example.com" }] });
  const result = await planAndPersistForRecipient({ event, recipientUserId: 104 });

  const { rows } = await db.query("SELECT rendered_snapshot FROM notification_deliveries WHERE request_id = $1 AND channel = 'EMAIL'", [result.request.id]);
  assert.equal(rows[0].rendered_snapshot.templateCode, "custom_lead_assigned_v2");
});

test("aggregation-originated notifications never include EMAIL (no durable recipient-email source for an aggregate)", async () => {
  await upsertPolicy({
    eventCode: "crm.lead.updated_email_test",
    emailEnabled: true,
    inAppEnabled: true,
    pushEnabled: false,
    aggregationMode: "WINDOW",
    aggregationWindowSeconds: 60
  });
  const event = await insertEvent({ eventCode: "crm.lead.updated_email_test", recipients: [{ user_id: 104, email: "agent@example.com" }] });

  const bucketKey = buildBucketKey({ tenantId: 12, organizationId: 4, recipientUserId: 104, eventCode: "crm.lead.updated_email_test" });
  await addEventToBucket({ bucketKey, tenantId: 12, organizationId: 4, recipientUserId: 104, eventCode: "crm.lead.updated_email_test", eventDbId: event.id, windowSeconds: 60 });

  const request = await finalizeAggregationGroup(bucketKey);
  assert.ok(request);

  const { rows } = await db.query("SELECT channel FROM notification_deliveries WHERE request_id = $1", [request.id]);
  assert.ok(!rows.some((r) => r.channel === "EMAIL"), "EMAIL must not appear in an aggregated delivery set");
  assert.ok(rows.some((r) => r.channel === "IN_APP"));
});

test("digest-originated notifications never include EMAIL (no durable recipient-email source for a digest run)", async () => {
  const subscription = await createSubscription({
    tenantId: 12,
    organizationId: 4,
    userId: 104,
    digestCode: "daily_summary",
    frequency: "DAILY",
    enabledChannels: ["IN_APP", "EMAIL"]
  });
  await insertEvent({ recipients: [{ user_id: 104, email: "agent@example.com" }] });

  const { rows: scheduleRows } = await db.query(
    `INSERT INTO notification_schedules (tenant_id, organization_id, schedule_type, reference_id, run_at, status)
     VALUES (12, 4, 'DIGEST', $1, NOW(), 'CLAIMED') RETURNING id`,
    [subscription.id]
  );

  const request = await executeDigest(subscription, scheduleRows[0].id);
  assert.ok(request);

  const { rows } = await db.query("SELECT channel FROM notification_deliveries WHERE request_id = $1", [request.id]);
  assert.ok(!rows.some((r) => r.channel === "EMAIL"));
  assert.ok(rows.some((r) => r.channel === "IN_APP"));
});
