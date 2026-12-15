import db from "../../config/database.js";
import { QUEUE_NAMES } from "../../config/queues.js";

const UNIQUE_VIOLATION = "23505";

/**
 * Persists the event and its outbox row for durable async orchestration in one transaction.
 * On idempotent replay (same source_service+event_id, or same idempotency_key), returns the
 * pre-existing row instead of inserting a duplicate - no duplicate outbox row is created.
 */
export async function insertEventDurably({
  tenantId,
  organizationId,
  softwareId,
  eventId,
  eventCode,
  eventVersion,
  sourceService,
  actorUserId,
  entityType,
  entityId,
  payload,
  idempotencyKey,
  occurredAt
}) {
  try {
    return await db.withTransaction(async (client) => {
      const insertResult = await client.query(
        `INSERT INTO notification_events (
           tenant_id, organization_id, software_id, event_id, event_code, event_version,
           source_service, actor_user_id, entity_type, entity_id, payload,
           idempotency_key, occurred_at, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'RECEIVED')
         ON CONFLICT (source_service, event_id) DO NOTHING
         RETURNING *`,
        [
          tenantId,
          organizationId,
          softwareId ?? null,
          eventId,
          eventCode,
          eventVersion,
          sourceService,
          actorUserId,
          entityType,
          entityId,
          payload,
          idempotencyKey,
          occurredAt
        ]
      );

      if (insertResult.rows.length === 0) {
        const existing = await client.query(
          `SELECT * FROM notification_events WHERE source_service = $1 AND event_id = $2`,
          [sourceService, eventId]
        );
        return { event: existing.rows[0], duplicate: true };
      }

      const event = insertResult.rows[0];

      await client.query(
        `INSERT INTO notification_outbox (aggregate_type, aggregate_id, event_type, queue_name, payload, status)
         VALUES ('notification_event', $1, 'notification.event.received', $2, $3, 'PENDING')`,
        [event.id, QUEUE_NAMES.DISPATCH, JSON.stringify({ eventId: event.id })]
      );

      return { event, duplicate: false };
    });
  } catch (error) {
    if (error.code === UNIQUE_VIOLATION) {
      // Concurrent duplicate, or an idempotency_key collision under a different event_id -
      // idempotency_key uniqueness is scoped per tenant+org+source_service (migration 019),
      // so the lookup must be scoped identically or it could return another tenant's event.
      const existing = await db.query(
        `SELECT * FROM notification_events WHERE source_service = $1 AND event_id = $2
         UNION ALL
         SELECT * FROM notification_events
         WHERE tenant_id = $4 AND organization_id = $5 AND source_service = $1 AND idempotency_key = $3
         LIMIT 1`,
        [sourceService, eventId, idempotencyKey, tenantId, organizationId]
      );
      if (existing.rows.length > 0) {
        return { event: existing.rows[0], duplicate: true };
      }
    }
    throw error;
  }
}

export async function findEventById(id) {
  const { rows } = await db.query(`SELECT * FROM notification_events WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function updateEventStatus(id, status) {
  await db.query(
    `UPDATE notification_events SET status = $2, updated_at = NOW() WHERE id = $1`,
    [id, status]
  );
}
