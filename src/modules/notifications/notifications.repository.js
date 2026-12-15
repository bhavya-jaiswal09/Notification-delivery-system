import db from "../../config/database.js";
import { QUEUE_NAMES } from "../../config/queues.js";

const CHANNEL_QUEUE = Object.freeze({
  IN_APP: QUEUE_NAMES.IN_APP,
  PUSH: QUEUE_NAMES.PUSH,
  EMAIL: QUEUE_NAMES.EMAIL,
  WEBHOOK: QUEUE_NAMES.WEBHOOK,
  SMS: QUEUE_NAMES.DLQ, // still-future channels have no worker yet; routed nowhere until implemented
  WHATSAPP: QUEUE_NAMES.DLQ
});

/**
 * The transactional-outbox write for Phase 6: request + deliveries + one outbox row
 * per delivery, all in one COMMIT. Only after this commits is the notification durably
 * accepted - the BullMQ jobs are published afterwards by the outbox publisher.
 *
 * REPLAY-SAFE (hardening H2, extended for digests per code review): backed by unique
 * indexes on notification_requests(event_id, recipient_user_id),
 * notification_requests(schedule_id, recipient_user_id), and
 * notification_deliveries(request_id, channel) (migrations 018 + 019). Calling this twice
 * for the same (event, recipient) - e.g. a dispatch job retried after a later recipient in
 * the same loop failed - or the same (schedule, recipient) - e.g. a crashed digest run
 * manually retried - reuses the existing request via ON CONFLICT DO NOTHING + a follow-up
 * SELECT, and only INSERTs the channels that don't already have a delivery row.
 * Already-existing channels are left untouched (no new outbox row, no re-dispatch) since
 * their original outbox row already carries them to a worker exactly once.
 *
 * eventId and scheduleId are mutually exclusive (event-driven requests set eventId;
 * digest-driven requests set scheduleId) - exactly one ON CONFLICT target applies per call.
 * Aggregation-originated requests (both null) have no request-level conflict target here;
 * they're already guarded upstream by the aggregation group's finalized-flag + lock.
 */
export async function createRequestWithDeliveries({
  tenantId,
  organizationId,
  softwareId,
  recipientUserId,
  eventId,
  scheduleId,
  eventCode,
  aggregationGroupId,
  digestSubscriptionId,
  priority,
  entityType,
  entityId,
  data,
  channels
}) {
  return db.withTransaction(async (client) => {
    let request;
    let reused = false;

    const conflictClause = eventId
      ? "ON CONFLICT (event_id, recipient_user_id) WHERE event_id IS NOT NULL DO NOTHING"
      : scheduleId
        ? "ON CONFLICT (schedule_id, recipient_user_id) WHERE schedule_id IS NOT NULL DO NOTHING"
        : "";

    const insertResult = await client.query(
      `INSERT INTO notification_requests (
         tenant_id, organization_id, software_id, recipient_user_id, event_id, schedule_id, event_code,
         aggregation_group_id, digest_subscription_id, priority, entity_type, entity_id, data, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'CREATED')
       ${conflictClause}
       RETURNING *`,
      [
        tenantId,
        organizationId,
        softwareId ?? null,
        recipientUserId,
        eventId ?? null,
        scheduleId ?? null,
        eventCode,
        aggregationGroupId ?? null,
        digestSubscriptionId ?? null,
        priority ?? "NORMAL",
        entityType ?? null,
        entityId ?? null,
        data ?? {}
      ]
    );

    if (insertResult.rows.length > 0) {
      request = insertResult.rows[0];
    } else if (eventId) {
      const existing = await client.query(
        `SELECT * FROM notification_requests WHERE event_id = $1 AND recipient_user_id = $2`,
        [eventId, recipientUserId]
      );
      request = existing.rows[0];
      reused = true;
    } else {
      const existing = await client.query(
        `SELECT * FROM notification_requests WHERE schedule_id = $1 AND recipient_user_id = $2`,
        [scheduleId, recipientUserId]
      );
      request = existing.rows[0];
      reused = true;
    }

    const deliveries = [];
    for (const channelPlan of channels) {
      const deliveryResult = await client.query(
        `INSERT INTO notification_deliveries (
           request_id, tenant_id, organization_id, software_id, recipient_user_id, channel, status,
           suppression_reason, template_id, template_version_id, rendered_snapshot
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (request_id, channel) DO NOTHING
         RETURNING *`,
        [
          request.id,
          tenantId,
          organizationId,
          softwareId ?? null,
          recipientUserId,
          channelPlan.channel,
          channelPlan.suppressed ? "SUPPRESSED" : "CREATED",
          channelPlan.suppressionReason ?? null,
          channelPlan.templateId ?? null,
          channelPlan.templateVersionId ?? null,
          channelPlan.rendered ?? {}
        ]
      );

      if (deliveryResult.rows.length === 0) {
        // This channel already has a delivery from an earlier attempt - it was (or will be)
        // carried to a worker by its original outbox row already. Never re-create it, never
        // re-publish it here.
        continue;
      }

      const delivery = deliveryResult.rows[0];
      deliveries.push({ ...delivery, rendered: channelPlan.rendered });

      if (!channelPlan.suppressed) {
        await client.query(
          `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status)
           VALUES ('notification_delivery', $1, 'notification.delivery.created', $2, $3, 'PENDING')`,
          [
            delivery.id,
            CHANNEL_QUEUE[channelPlan.channel] || QUEUE_NAMES.DLQ,
            JSON.stringify({ deliveryId: delivery.id, rendered: channelPlan.rendered })
          ]
        );
      }
    }

    return { request, deliveries, reused };
  });
}

// Joins the parent request's event_code/entity_type/entity_id (aliased to avoid colliding
// with any future same-named delivery column) so the PUSH channel can put a real `type`/
// entity context into the FCM data payload - without this, a real device has nothing to
// route a tapped notification by (see push.channel.js). Purely additive: every existing
// caller (dlq.routes.js) only reads the delivery's own named columns, which are unchanged.
export async function getDeliveryById(id) {
  const { rows } = await db.query(
    `SELECT d.*, r.event_code AS request_event_code, r.entity_type AS request_entity_type,
            r.entity_id AS request_entity_id
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     WHERE d.id = $1`,
    [id]
  );
  return rows[0] || null;
}

/**
 * Atomic claim (code review fix - real race found via chaos-level real-process testing,
 * tests/chaos/concurrentWorkers.chaos.test.js): the previous pattern (a plain SELECT to check
 * "is this delivery already terminal", then a SEPARATE UPDATE to PROCESSING) was check-then-act,
 * not atomic - two concurrent callers could both pass the SELECT's terminal-status check before
 * either UPDATE committed. This closes that for the terminal statuses (a delivery already fully
 * resolved can never be re-dispatched due to the gap).
 *
 * Deliberately does NOT also exclude 'PROCESSING' from being re-claimable - that was this
 * fix's first draft, and it was wrong: tests/chaos/workerCrash.chaos.test.js proves (and
 * production genuinely relies on) BullMQ's own stalled-job redelivery reassigning a job stuck
 * in PROCESSING (its original worker crashed and can never transition it away) to a new
 * worker. Excluding PROCESSING here would have permanently orphaned exactly that delivery -
 * silently worse than the narrow race it was trying to close. A stalled-job redelivery
 * genuinely racing the still-alive original attempt (the scenario concurrentWorkers.chaos.
 * test.js exercises) can still produce two attempt rows for one delivery - accepted, not
 * "fixed" further, because the alternative breaks real crash recovery; the channels most at
 * risk (EMAIL via Idempotency-Key, WEBHOOK via X-Webhook-Id) are already protected against a
 * duplicate EXTERNAL send from this, and IN_APP's own ON CONFLICT DO NOTHING (inApp.channel.js)
 * prevents duplicate DATA. PUSH has no equivalent idempotency key upstream (FCM has none to
 * give it) - a real, narrow, documented residual risk, not silently glossed over.
 */
export async function claimDeliveryForProcessing(id) {
  const { rows } = await db.query(
    `UPDATE notification_deliveries SET status = 'PROCESSING', updated_at = NOW()
     WHERE id = $1 AND status NOT IN ('SUCCEEDED', 'FAILED_TERMINAL', 'DLQ', 'SUPPRESSED')
     RETURNING *`,
    [id]
  );
  return rows[0] || null;
}

export async function updateDeliveryStatus(id, status, extra = {}) {
  const fields = ["status = $2"];
  const values = [id, status];
  let idx = 3;
  for (const [key, value] of Object.entries(extra)) {
    fields.push(`${key} = $${idx}`);
    values.push(value);
    idx += 1;
  }
  await db.query(
    `UPDATE notification_deliveries SET ${fields.join(", ")}, updated_at = NOW() WHERE id = $1`,
    values
  );
}

export async function insertDeliveryAttempt({
  deliveryId,
  attemptNumber,
  completedAt,
  success,
  retryable,
  errorClass,
  errorCode,
  safeErrorMessage,
  latencyMs,
  nextRetryAt
}) {
  const { rows } = await db.query(
    `INSERT INTO notification_delivery_attempts (
       delivery_id, attempt_number, completed_at, success, retryable,
       error_class, error_code, safe_error_message, latency_ms, next_retry_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING id`,
    [
      deliveryId,
      attemptNumber,
      completedAt ?? null,
      success,
      retryable ?? null,
      errorClass ?? null,
      errorCode ?? null,
      safeErrorMessage ?? null,
      latencyMs ?? null,
      nextRetryAt ?? null
    ]
  );
  return rows[0].id;
}

export async function countAttempts(deliveryId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM notification_delivery_attempts WHERE delivery_id = $1`,
    [deliveryId]
  );
  return rows[0].count;
}

// --- In-App feed queries ---

// userId === null means an organization-wide aggregate (a tenant/company-owner session -
// see notifications.routes.js) - every user's notifications in the org, not one person's.
export async function listInAppNotifications({ tenantId, organizationId, softwareId, userId, filter, category, cursor, limit }) {
  const conditions = ["tenant_id = $1", "organization_id = $2"];
  const values = [tenantId, organizationId];
  let idx = 3;

  if (userId) {
    conditions.push(`user_id = $${idx}`);
    values.push(userId);
    idx += 1;
  }
  if (softwareId) {
    conditions.push(`software_id = $${idx}`);
    values.push(softwareId);
    idx += 1;
  }
  if (filter === "UNREAD") {
    conditions.push("read_at IS NULL AND dismissed_at IS NULL");
  } else if (filter === "READ") {
    conditions.push("read_at IS NOT NULL");
  }
  if (category) {
    conditions.push(`category = $${idx}`);
    values.push(category);
    idx += 1;
  }
  if (cursor) {
    conditions.push(`id < $${idx}`);
    values.push(cursor);
    idx += 1;
  }

  values.push(limit);
  const { rows } = await db.query(
    `SELECT * FROM in_app_notifications WHERE ${conditions.join(" AND ")}
     ORDER BY id DESC LIMIT $${idx}`,
    values
  );
  return rows;
}

// userId === null means an organization-wide aggregate (see listInAppNotifications above).
export async function getUnreadCount({ tenantId, organizationId, softwareId, userId }) {
  const conditions = ["tenant_id = $1", "organization_id = $2", "read_at IS NULL", "dismissed_at IS NULL"];
  const values = [tenantId, organizationId];
  if (userId) {
    conditions.push(`user_id = $${values.length + 1}`);
    values.push(userId);
  }
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count FROM in_app_notifications WHERE ${conditions.join(" AND ")}`,
    values
  );
  return rows[0].count;
}

export async function getInAppNotificationById({ tenantId, organizationId, softwareId, userId, id }) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3", "user_id = $4"];
  const values = [id, tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `SELECT * FROM in_app_notifications WHERE ${conditions.join(" AND ")}`,
    values
  );
  return rows[0] || null;
}

export async function markRead({ tenantId, organizationId, softwareId, userId, id }) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3", "user_id = $4"];
  const values = [id, tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `UPDATE in_app_notifications SET read_at = NOW(), seen_at = COALESCE(seen_at, NOW())
     WHERE ${conditions.join(" AND ")}
     RETURNING *`,
    values
  );
  return rows[0] || null;
}

export async function markAllRead({ tenantId, organizationId, softwareId, userId }) {
  const conditions = ["tenant_id = $1", "organization_id = $2", "user_id = $3", "read_at IS NULL"];
  const values = [tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `UPDATE in_app_notifications SET read_at = NOW(), seen_at = COALESCE(seen_at, NOW())
     WHERE ${conditions.join(" AND ")}
     RETURNING id`,
    values
  );
  return rows.length;
}

export async function dismiss({ tenantId, organizationId, softwareId, userId, id }) {
  const conditions = ["id = $1", "tenant_id = $2", "organization_id = $3", "user_id = $4"];
  const values = [id, tenantId, organizationId, userId];
  if (softwareId) {
    conditions.push(`software_id = $${values.length + 1}`);
    values.push(softwareId);
  }
  const { rows } = await db.query(
    `UPDATE in_app_notifications SET dismissed_at = NOW()
     WHERE ${conditions.join(" AND ")}
     RETURNING *`,
    values
  );
  return rows[0] || null;
}
