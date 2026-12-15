import db from "../../config/database.js";

export function buildBucketKey({ tenantId, organizationId, recipientUserId, eventCode, entityType, entityId }) {
  return `${tenantId}:${organizationId}:${recipientUserId}:${eventCode}:${entityType || ""}:${entityId || ""}`;
}

/**
 * Adds one event to the open aggregation bucket, creating it if absent. The window is
 * fixed from the FIRST event (not extended by later ones) so a bucket always finalizes.
 */
export async function addEventToBucket({ bucketKey, tenantId, organizationId, recipientUserId, eventCode, entityType, entityId, eventDbId, windowSeconds }) {
  return db.withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT * FROM notification_aggregation_groups WHERE bucket_key = $1 AND finalized = FALSE FOR UPDATE`,
      [bucketKey]
    );

    if (existing.rows.length > 0) {
      const group = existing.rows[0];
      // Idempotent: a retried dispatch job re-entering the same event into the same open
      // bucket must not inflate event_count/event_ids with a duplicate eventDbId.
      if (group.event_ids.includes(eventDbId)) {
        return { group, created: false };
      }
      const eventIds = [...group.event_ids, eventDbId];
      const { rows } = await client.query(
        `UPDATE notification_aggregation_groups
         SET event_ids = $2, event_count = $3, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [group.id, JSON.stringify(eventIds), eventIds.length]
      );
      return { group: rows[0], created: false };
    }

    const windowEndsAt = new Date(Date.now() + windowSeconds * 1000);
    const { rows } = await client.query(
      `INSERT INTO notification_aggregation_groups (
         tenant_id, organization_id, recipient_user_id, event_code, entity_type, entity_id,
         bucket_key, window_ends_at, event_ids, event_count
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1)
       RETURNING *`,
      [tenantId, organizationId, recipientUserId, eventCode, entityType ?? null, entityId ?? null, bucketKey, windowEndsAt, JSON.stringify([eventDbId])]
    );
    return { group: rows[0], created: true };
  });
}

export async function claimGroupForFinalize(bucketKey) {
  const { rows } = await db.query(
    `SELECT * FROM notification_aggregation_groups WHERE bucket_key = $1 AND finalized = FALSE`,
    [bucketKey]
  );
  return rows[0] || null;
}

/**
 * Recovery sweep (H9): the ONLY durable record of an open aggregation bucket is this table -
 * the BullMQ delayed finalize job is a convenience, not the source of truth. If Redis loses
 * that job (flush, crash before the schedule persisted, TTL eviction under memory pressure),
 * this finds any bucket whose window has passed but was never finalized, so the scheduler can
 * re-trigger it. finalizeAggregationGroup() is itself idempotent (lock + finalized=FALSE
 * claim), so calling it again for an already-finalized bucket is always a safe no-op.
 */
export async function findOverdueUnfinalizedGroups(graceSeconds = 60) {
  const { rows } = await db.query(
    `SELECT * FROM notification_aggregation_groups
     WHERE finalized = FALSE AND window_ends_at <= NOW() - ($1 || ' seconds')::interval`,
    [graceSeconds]
  );
  return rows;
}

export async function markGroupFinalized(groupId, resultingRequestId) {
  await db.query(
    `UPDATE notification_aggregation_groups
     SET finalized = TRUE, finalized_at = NOW(), resulting_request_id = $2, updated_at = NOW()
     WHERE id = $1 AND finalized = FALSE`,
    [groupId, resultingRequestId ?? null]
  );
}
