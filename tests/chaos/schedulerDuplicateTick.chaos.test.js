// Real chaos test - TRUE concurrency (many simultaneous scheduler ticks via Promise.all against
// the real DB), simulating what would happen if two notification-scheduler instances somehow
// ran at once (a misconfiguration - ecosystem.config.js declares `instances: 1` deliberately -
// but this proves the DB-level guards hold even if that config is ever violated, rather than
// only relying on "there's only supposed to be one instance").
//
// Run: CHAOS_TESTS=1 npm run test:chaos
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import db from "../../src/config/database.js";
import { truncateAll, closeAll } from "../integration/helpers.js";
import { createSubscription } from "../../src/modules/digests/digests.repository.js";
import { seedDigestSchedules, executeDueSchedules } from "../../src/modules/schedules/schedules.service.js";
import { claimDueSchedules } from "../../src/modules/schedules/schedules.repository.js";

const enabled = process.env.CHAOS_TESTS === "1";
const skip = enabled ? false : "set CHAOS_TESTS=1 to run (requires Docker + docker-compose up -d)";

const CONCURRENCY = 20;

beforeEach(async () => {
  if (!enabled) return;
  await truncateAll();
});

after(async () => {
  if (!enabled) return;
  await closeAll();
});

test(`${CONCURRENCY} truly concurrent seedDigestSchedules() calls for the same subscription create exactly one PENDING schedule row - the actual DB-level guarantee, not seedDigestSchedules()'s own return value`, { skip }, async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY", enabledChannels: ["IN_APP"] });

  // NOTE: seedDigestSchedules()'s own return value is "how many due subscriptions this call's
  // OWN listActiveSubscriptionsDue() query saw," not "how many rows this call actually
  // inserted" - under true concurrency, several callers' SELECT can each see the subscription
  // as still-due before any of their INSERTs commit, so summing return values is NOT a
  // reliable signal here (this is a real, separate, more minor finding from the same chaos
  // run - the return value is only meaningful for a single-caller/sequential scheduler, which
  // is what this service actually runs, see ecosystem.config.js's `instances: 1`). The row
  // count below is the real guarantee: the migration 027 unique index on (schedule_type,
  // reference_id) WHERE status='PENDING' makes the actual INSERT atomic regardless of how
  // many callers' SELECTs raced ahead of it.
  await Promise.all(Array.from({ length: CONCURRENCY }, () => seedDigestSchedules()));

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM notification_schedules WHERE schedule_type = 'DIGEST'");
  assert.equal(rows[0].count, 1, "exactly one PENDING schedule row exists despite 20 truly concurrent seed calls - migration 027's unique index holds under real concurrency");
});

test(`${CONCURRENCY} truly concurrent claimDueSchedules() calls never double-claim the same due schedule (real FOR UPDATE SKIP LOCKED under real concurrency, not a mocked lock)`, { skip }, async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY", enabledChannels: ["IN_APP"] });
  await seedDigestSchedules();
  await db.query("UPDATE notification_schedules SET run_at = NOW() WHERE schedule_type = 'DIGEST'");

  const batches = await Promise.all(Array.from({ length: CONCURRENCY }, () => claimDueSchedules(20)));
  const totalClaimed = batches.reduce((sum, b) => sum + b.length, 0);
  assert.equal(totalClaimed, 1, "only ONE of 20 truly concurrent claim attempts actually got the single due schedule");
});

test(`${CONCURRENCY} truly concurrent executeDueSchedules() ticks produce exactly one digest notification for one due subscription, never one per tick`, { skip }, async () => {
  await createSubscription({ tenantId: 12, organizationId: 4, userId: 104, digestCode: "daily_summary", frequency: "DAILY", enabledChannels: ["IN_APP"] });
  await db.query(
    `INSERT INTO notification_events (tenant_id, organization_id, event_id, event_code, event_version, source_service, payload, status)
     VALUES (12, 4, $1, 'crm.lead.updated', 1, 'lead-service', $2, 'RECEIVED')`,
    [`evt_sched_dup_${Date.now()}`, { data: { lead_id: 1 }, recipients: [{ user_id: 104 }] }]
  );

  await seedDigestSchedules();
  await db.query("UPDATE notification_schedules SET run_at = NOW() WHERE schedule_type = 'DIGEST'");

  const executedCounts = await Promise.all(Array.from({ length: CONCURRENCY }, () => executeDueSchedules()));
  const totalExecuted = executedCounts.reduce((sum, n) => sum + n, 0);
  assert.equal(totalExecuted, 1, "exactly one of 20 concurrent ticks actually executed the one due schedule");

  const { rows: requests } = await db.query("SELECT COUNT(*)::int AS count FROM notification_requests WHERE digest_subscription_id IS NOT NULL");
  assert.equal(requests[0].count, 1, "exactly one digest notification request was created, not 20");
});
