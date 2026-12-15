import db from "../../config/database.js";
import { resolveEventPolicy } from "../../orchestration/eventPolicyResolver.js";
import { resolveUserPreference } from "../../orchestration/preferenceResolver.js";

/**
 * Optional tenant/organization/software scope filter, shared by both the list/search endpoint
 * and the trace endpoint - every filter is optional (a Super Admin platform-wide view omits
 * all three), matching the exact same convention as analytics.repository.js/dlq.repository.js.
 */
function scopedConditions({ tenantId, organizationId, softwareId }, alias, startIdx) {
  const conditions = [];
  const values = [];
  let idx = startIdx;
  if (tenantId) {
    conditions.push(`${alias}.tenant_id = $${idx}`);
    values.push(tenantId);
    idx += 1;
  }
  if (organizationId) {
    conditions.push(`${alias}.organization_id = $${idx}`);
    values.push(organizationId);
    idx += 1;
  }
  if (softwareId) {
    conditions.push(`${alias}.software_id = $${idx}`);
    values.push(softwareId);
    idx += 1;
  }
  return { conditions, values, nextIdx: idx };
}

/**
 * Search/browse deliveries - the entry point for the Delivery Audit / Trace Explorer UI
 * (find the delivery you actually want to trace). Direct-id filters (deliveryId/requestId/
 * eventId) are cheap indexed lookups and don't require a date range; a plain browse (no id
 * filter at all) DOES require one, same bounded-scan protection as analytics.repository.js -
 * see deliveries.routes.js's own validation for why.
 *
 * `eventId` matches either the internal numeric notification_events.id or the source system's
 * own external event_id string (whichever the caller has on hand) - tried as a numeric match
 * first (id), then as a string match (event_id), never both at once (a numeric-looking string
 * could coincidentally collide with an unrelated event's id).
 */
export async function listDeliveries({
  tenantId,
  organizationId,
  softwareId,
  dateFrom,
  dateTo,
  channel,
  status,
  deliveryId,
  requestId,
  eventId,
  limit
}) {
  const scoped = scopedConditions({ tenantId, organizationId, softwareId }, "d", 1);
  const conditions = [...scoped.conditions];
  const values = [...scoped.values];
  let idx = scoped.nextIdx;

  if (deliveryId) {
    conditions.push(`d.id = $${idx}`);
    values.push(deliveryId);
    idx += 1;
  }
  if (requestId) {
    conditions.push(`d.request_id = $${idx}`);
    values.push(requestId);
    idx += 1;
  }
  if (eventId) {
    if (/^\d+$/.test(String(eventId))) {
      conditions.push(`r.event_id = $${idx}`);
      values.push(Number(eventId));
    } else {
      conditions.push(`ev.event_id = $${idx}`);
      values.push(eventId);
    }
    idx += 1;
  }
  if (channel) {
    conditions.push(`d.channel = $${idx}`);
    values.push(channel);
    idx += 1;
  }
  if (status) {
    conditions.push(`d.status = $${idx}`);
    values.push(status);
    idx += 1;
  }
  if (dateFrom) {
    conditions.push(`d.created_at >= $${idx}`);
    values.push(dateFrom);
    idx += 1;
  }
  if (dateTo) {
    conditions.push(`d.created_at <= $${idx}`);
    values.push(dateTo);
    idx += 1;
  }

  values.push(limit);
  const { rows } = await db.query(
    `SELECT d.id, d.request_id, d.tenant_id, d.organization_id, d.software_id, d.channel,
            d.status, d.suppression_reason, d.created_at, d.completed_at,
            r.event_code, r.priority, r.event_id
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     LEFT JOIN notification_events ev ON ev.id = r.event_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY d.id DESC
     LIMIT $${idx}`,
    values
  );
  return rows;
}

/**
 * The generic delivery lifecycle trace - a superset of dlq.repository.js's
 * getDeliveryLifecycleTrace (which now delegates here, see that file). Works for ANY
 * delivery regardless of outcome (succeeded, suppressed, aggregated, still retrying, or
 * DLQ'd), not just failures. Assembles:
 *   event -> policy decision (live re-resolution, see policy_decision.is_live_resolution) ->
 *   preference decision (same caveat) -> request (aggregation/digest linkage) -> delivery ->
 *   rendered snapshot metadata -> attempts -> per-device provider results (PUSH only) ->
 *   suppression reason (on the delivery row itself) -> DLQ history -> operator actions
 *   (redrive/resolve history, part of the DLQ records).
 *
 * Scoped identically to dlq.repository.js: returns null if the delivery falls outside the
 * caller's tenant/organization/software, never partial data.
 */
export async function getDeliveryTrace(deliveryId, { tenantId, organizationId, softwareId } = {}) {
  const scoped = scopedConditions({ tenantId, organizationId, softwareId }, "d", 2);
  const conditions = [`d.id = $1`, ...scoped.conditions];

  const { rows: deliveryRows } = await db.query(
    `SELECT d.*, r.event_code, r.priority, r.entity_type, r.entity_id, r.aggregation_group_id,
            r.digest_subscription_id, r.event_id AS internal_event_id, r.recipient_user_id AS request_recipient_user_id,
            ev.event_id AS external_event_id, ev.status AS event_status, ev.occurred_at AS event_occurred_at,
            ev.source_service AS event_source_service
     FROM notification_deliveries d
     JOIN notification_requests r ON r.id = d.request_id
     LEFT JOIN notification_events ev ON ev.id = r.event_id
     WHERE ${conditions.join(" AND ")}`,
    [deliveryId, ...scoped.values]
  );
  const delivery = deliveryRows[0];
  if (!delivery) return null;

  const [attemptsRes, dlqRecordsRes, pushAttemptsRes] = await Promise.all([
    db.query(`SELECT * FROM notification_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC`, [deliveryId]),
    db.query(`SELECT * FROM notification_dlq_records WHERE delivery_id = $1 ORDER BY id ASC`, [deliveryId]),
    delivery.channel === "PUSH"
      ? db.query(
          `SELECT id, device_id, success, error_class, error_code, external_reference, created_at,
                  RIGHT(push_token, 6) AS push_token_fingerprint
           FROM notification_push_attempts WHERE delivery_id = $1 ORDER BY id ASC`,
          [deliveryId]
        )
      : Promise.resolve({ rows: [] })
  ]);

  // Live re-resolution, not a historical/point-in-time record - notification-service does not
  // durably store "what policy/preference applied at send time," only the outcome (channels
  // chosen, priority) on the request row itself. Labeled explicitly so an operator never
  // mistakes this for what actually happened if the policy/preference has since changed.
  let policyDecision = null;
  let preferenceDecision = null;
  try {
    policyDecision = {
      is_live_resolution: true,
      ...(await resolveEventPolicy({ tenantId: delivery.tenant_id, organizationId: delivery.organization_id, eventCode: delivery.event_code }))
    };
  } catch {
    policyDecision = null;
  }
  if (delivery.request_recipient_user_id) {
    try {
      preferenceDecision = {
        is_live_resolution: true,
        ...(await resolveUserPreference({
          tenantId: delivery.tenant_id,
          organizationId: delivery.organization_id,
          softwareId: delivery.software_id,
          userId: delivery.request_recipient_user_id,
          eventCode: delivery.event_code,
          category: null
        }))
      };
    } catch {
      preferenceDecision = null;
    }
  }

  return {
    delivery,
    policy_decision: policyDecision,
    preference_decision: preferenceDecision,
    attempts: attemptsRes.rows,
    provider_results: pushAttemptsRes.rows,
    dlq_records: dlqRecordsRes.rows
  };
}

// --- Email delivery-outcome sync (migration 024) ---

/**
 * Bounded claim query for the background sync job (emailOutcomeSync.service.js): only EMAIL
 * deliveries that were actually handed off (SUCCEEDED + a real external_reference/email_id),
 * not yet resolved to a terminal outcome, and not synced within the last `minIntervalMinutes`
 * - so a still-pending email is polled on a throttled cadence, never every single scheduler
 * tick. Backed by idx_notification_deliveries_email_outcome_pending.
 */
export async function listEmailDeliveriesPendingOutcomeSync({ limit = 50, minIntervalMinutes = 5 } = {}) {
  const { rows } = await db.query(
    `SELECT id, tenant_id, organization_id, external_reference, created_at
     FROM notification_deliveries
     WHERE channel = 'EMAIL' AND status = 'SUCCEEDED' AND external_reference IS NOT NULL
       AND email_outcome_resolved_at IS NULL
       AND (email_outcome_synced_at IS NULL OR email_outcome_synced_at < NOW() - ($1 || ' minutes')::interval)
     ORDER BY email_outcome_synced_at ASC NULLS FIRST, id ASC
     LIMIT $2`,
    [minIntervalMinutes, limit]
  );
  return rows;
}

/** Records a resolved (terminal) or still-pending (non-terminal) outcome. `resolved: true` stops future polling for this delivery. */
export async function recordEmailOutcome(deliveryId, { status, resolved }) {
  await db.query(
    `UPDATE notification_deliveries
     SET email_outcome_status = $2,
         email_outcome_synced_at = NOW(),
         email_outcome_resolved_at = CASE WHEN $3 THEN NOW() ELSE email_outcome_resolved_at END
     WHERE id = $1`,
    [deliveryId, status, resolved]
  );
}

/** A transient sync failure (network/5xx) - bump synced_at only, so the throttle above naturally backs off; outcome status is left untouched rather than guessed. */
export async function recordEmailOutcomeSyncAttemptFailed(deliveryId) {
  await db.query(`UPDATE notification_deliveries SET email_outcome_synced_at = NOW() WHERE id = $1`, [deliveryId]);
}
