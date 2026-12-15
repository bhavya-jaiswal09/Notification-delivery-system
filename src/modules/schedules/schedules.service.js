import { listActiveSubscriptionsDue } from "../digests/digests.repository.js";
import { computeNextRunAt, executeDigest } from "../digests/digests.service.js";
import { upsertPendingSchedule, claimDueSchedules, markScheduleExecuted, markScheduleFailed } from "./schedules.repository.js";
import { findOverdueUnfinalizedGroups } from "../aggregation/aggregation.repository.js";
import { finalizeAggregationGroup } from "../aggregation/aggregation.service.js";
import db from "../../config/database.js";
import { logger } from "../../config/logger.js";

/** PostgreSQL notification_schedules is the durable source of truth - each digest
 * subscription always has exactly one PENDING schedule row; Redis/BullMQ is never
 * the only place a future digest run is recorded. */
export async function seedDigestSchedules() {
  const subscriptions = await listActiveSubscriptionsDue();
  for (const sub of subscriptions) {
    const runAt = computeNextRunAt(sub, sub.last_sent_at || new Date());
    await upsertPendingSchedule({
      tenantId: sub.tenant_id,
      organizationId: sub.organization_id,
      scheduleType: "DIGEST",
      referenceId: sub.id,
      runAt,
      payload: { digestSubscriptionId: sub.id }
    });
  }
  return subscriptions.length;
}

/**
 * Recovery sweep (H9/H2): catches aggregation buckets whose delayed BullMQ finalize job was
 * lost (Redis flush/crash) so a bucket can never get stuck open forever. finalizeAggregationGroup
 * is idempotent, so this is always safe to call even if the "real" job also fires normally.
 */
export async function recoverOverdueAggregationGroups() {
  const overdue = await findOverdueUnfinalizedGroups();
  for (const group of overdue) {
    try {
      await finalizeAggregationGroup(group.bucket_key);
    } catch (error) {
      logger.error({ err: error, bucketKey: group.bucket_key }, "Overdue aggregation group recovery failed");
    }
  }
  return overdue.length;
}

export async function executeDueSchedules() {
  const due = await claimDueSchedules(20);
  for (const schedule of due) {
    try {
      if (schedule.schedule_type === "DIGEST") {
        const { rows } = await db.query(
          `SELECT * FROM notification_digest_subscriptions WHERE id = $1`,
          [schedule.reference_id]
        );
        const subscription = rows[0];
        if (subscription && subscription.active) {
          await executeDigest(subscription, schedule.id);
        }
      }
      await markScheduleExecuted(schedule.id);
    } catch (error) {
      logger.error({ err: error, scheduleId: schedule.id }, "Schedule execution failed");
      await markScheduleFailed(schedule.id);
    }
  }
  return due.length;
}
