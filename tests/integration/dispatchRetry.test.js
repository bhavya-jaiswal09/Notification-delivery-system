import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Queue } from "bullmq";
import db from "../../src/config/database.js";
import { getRedisConnection } from "../../src/config/redis.js";
import { QUEUE_NAMES } from "../../src/config/queues.js";
import { truncateAll, closeAll } from "./helpers.js";
import { createDispatchWorker } from "../../src/queues/workers/dispatchWorker.js";
import { claimAndPublishBatch } from "../../src/outbox/publisher.js";
import { findOrCreateTemplate, createDraftVersion, publishVersion } from "../../src/modules/templates/templates.repository.js";

let worker;

before(() => {
  worker = createDispatchWorker();
});

beforeEach(async () => {
  await truncateAll();
  // notification_outbox.id (and therefore jobIds like "notification-outbox-1") resets to 1 on
  // every TRUNCATE ... RESTART IDENTITY, but Redis/BullMQ job history does not, and this test
  // file's worker stays live across tests - obliterating the queue mid-test races with jobs the
  // worker is actively processing. Instead, jump the sequence to a random high start each test
  // so this run's job IDs never collide with a previous run's (or this file's own earlier test's)
  // leftover job history in the shared test Redis.
  const offset = Math.floor(Math.random() * 1_000_000) + 1;
  await db.query(`ALTER SEQUENCE notification_outbox_id_seq RESTART WITH ${offset}`);
});

after(async () => {
  await worker.close();
  await closeAll();
});

function waitForEventStatus(eventId, statuses, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      const { rows } = await db.query("SELECT status FROM notification_events WHERE id = $1", [eventId]);
      if (statuses.includes(rows[0]?.status)) return resolve(rows[0].status);
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for status in [${statuses}], last saw ${rows[0]?.status}`));
      setTimeout(poll, 200);
    };
    poll();
  });
}

async function insertEventWithOutbox({ eventCode = "crm.lead.assigned", recipients = [{ user_id: 104 }], data = { lead_id: 981 } } = {}) {
  const { rows } = await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES (12, 4, $1, $2, 1, 'lead-service', $3, 'RECEIVED') RETURNING *`,
    [`evt_${Date.now()}_${Math.random()}`, eventCode, { data, recipients }]
  );
  const event = rows[0];
  await db.query(
    `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status)
     VALUES ('notification_event', $1, 'notification.event.received', 'notification-dispatch', $2, 'PENDING')`,
    [event.id, JSON.stringify({ eventId: event.id })]
  );
  return event;
}

test("H3: a TERMINAL planning error (missing required template variable) marks the event FAILED without retrying", async () => {
  const template = await findOrCreateTemplate({
    tenantId: 12,
    organizationId: 4,
    templateCode: "requires_var",
    eventCode: "crm.lead.assigned",
    channel: "IN_APP"
  });
  const version = await createDraftVersion({
    templateId: template.id,
    bodyTemplate: "{{required_but_missing}}",
    variableSchema: { required_but_missing: { type: "string", required: true } }
  });
  await publishVersion(version.id);

  // data intentionally omits `required_but_missing` -> renderChannelContent throws TERMINAL
  const event = await insertEventWithOutbox({ data: { lead_id: 981 } });
  await claimAndPublishBatch();

  const status = await waitForEventStatus(event.id, ["FAILED", "PROCESSED"]);
  assert.equal(status, "FAILED");

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_requests WHERE event_id = $1", [event.id]);
  assert.equal(rows[0].count, 0); // nothing partially created for the terminal failure

  const { rows: jobCheck } = await db.query("SELECT status FROM notification_outbox WHERE aggregate_id = $1", [event.id]);
  assert.equal(jobCheck[0].status, "PUBLISHED"); // published exactly once, not stuck re-publishing
});

test("H3: dispatch jobs are published with BullMQ attempts+custom backoff wired (RETRYABLE/AMBIGUOUS errors get retried, not just TERMINAL ones handled)", async () => {
  const event = await insertEventWithOutbox();
  await claimAndPublishBatch();

  const queue = new Queue(QUEUE_NAMES.DISPATCH, { connection: getRedisConnection() });
  // jobId is deterministic (notification-outbox-<outboxRowId>) - fetch the one just published.
  const { rows } = await db.query("SELECT id FROM notification_outbox WHERE aggregate_id = $1", [event.id]);
  assert.equal(rows.length, 1);
  const job = await queue.getJob(`notification-outbox-${rows[0].id}`);
  assert.ok(job, "expected the dispatch job to exist");
  assert.equal(job.opts.attempts, 6); // env.retryMaxAttempts from .env.test
  assert.deepEqual(job.opts.backoff, { type: "custom" });
});

test("H3: a normal event with no template requirement issue reaches PROCESSED", async () => {
  const event = await insertEventWithOutbox({ eventCode: "crm.lead.updated_noissue" });
  await claimAndPublishBatch();

  const status = await waitForEventStatus(event.id, ["FAILED", "PROCESSED"]);
  assert.equal(status, "PROCESSED");

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_requests WHERE event_id = $1", [event.id]);
  assert.equal(rows[0].count, 1);
});
