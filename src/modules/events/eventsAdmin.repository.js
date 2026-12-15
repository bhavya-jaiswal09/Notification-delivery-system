import db from "../../config/database.js";

/**
 * Optional tenant/organization/software scope filter - same convention as
 * deliveries.repository.js's scopedConditions (a Super Admin platform-wide view omits all
 * three).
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
 * Admin browse - deliberately NOT requireTenantScope (a Super Admin platform-wide view needs
 * to work with no tenant/org at all), same convention as every other admin list surface built
 * this session (policies/digests/webhooks/deliveries). Direct-id lookups (eventId/event_id) are
 * cheap indexed reads and exempt from the date-range requirement that a plain browse enforces
 * at the route layer - same split as deliveries.routes.js's own validateDateRangeIfBrowsing.
 */
export async function listEventsForAdmin({ tenantId, organizationId, softwareId, eventCode, sourceService, status, dateFrom, dateTo, limit = 50, cursor }) {
  const scoped = scopedConditions({ tenantId, organizationId, softwareId }, "e", 1);
  const conditions = [...scoped.conditions];
  const values = [...scoped.values];
  let idx = scoped.nextIdx;

  if (eventCode) {
    conditions.push(`e.event_code = $${idx}`);
    values.push(eventCode);
    idx += 1;
  }
  if (sourceService) {
    conditions.push(`e.source_service = $${idx}`);
    values.push(sourceService);
    idx += 1;
  }
  if (status) {
    conditions.push(`e.status = $${idx}`);
    values.push(status);
    idx += 1;
  }
  if (dateFrom) {
    conditions.push(`e.created_at >= $${idx}`);
    values.push(dateFrom);
    idx += 1;
  }
  if (dateTo) {
    conditions.push(`e.created_at <= $${idx}`);
    values.push(dateTo);
    idx += 1;
  }
  if (cursor) {
    conditions.push(`e.id < $${idx}`);
    values.push(cursor);
    idx += 1;
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  values.push(limit);

  const { rows } = await db.query(
    `SELECT e.id, e.tenant_id, e.organization_id, e.software_id, e.event_id, e.event_code,
            e.event_version, e.source_service, e.status, e.occurred_at, e.created_at,
            (SELECT COUNT(*)::int FROM notification_requests r WHERE r.event_id = e.id) AS request_count
     FROM notification_events e
     ${where}
     ORDER BY e.id DESC
     LIMIT $${idx}`,
    values
  );
  return rows;
}

/**
 * Full admin detail for one event: the raw row (payload included - never redacted, this is
 * the event producer's own business data, not a credential or rendered template content the
 * way rendered_snapshot/push tokens are) plus every request/delivery/template-version it has
 * actually produced so far, AND the event's own DECLARED recipients (from payload.recipients,
 * the same source resolveRecipients() reads) so an admin can see at a glance which declared
 * recipients never got a request at all - the exact signal that makes "replay" a meaningful,
 * targeted action rather than a blind retry.
 */
export async function getEventDetailForAdmin(id, { tenantId, organizationId, softwareId } = {}) {
  const scoped = scopedConditions({ tenantId, organizationId, softwareId }, "e", 2);
  const conditions = [`e.id = $1`, ...scoped.conditions];

  const { rows: eventRows } = await db.query(
    `SELECT * FROM notification_events e WHERE ${conditions.join(" AND ")}`,
    [id, ...scoped.values]
  );
  const event = eventRows[0];
  if (!event) return null;

  const { rows: requests } = await db.query(
    `SELECT r.*,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', d.id, 'channel', d.channel, 'status', d.status,
                  'suppression_reason', d.suppression_reason,
                  'template_id', d.template_id, 'template_version_id', d.template_version_id,
                  'template_version_number', tv.version_number,
                  'template_version_status', tv.status,
                  'template_channel', t.channel,
                  'external_reference', d.external_reference,
                  'created_at', d.created_at, 'completed_at', d.completed_at, 'failed_at', d.failed_at
                ) ORDER BY d.channel
              ) FILTER (WHERE d.id IS NOT NULL),
              '[]'
            ) AS deliveries
     FROM notification_requests r
     LEFT JOIN notification_deliveries d ON d.request_id = r.id
     LEFT JOIN notification_template_versions tv ON tv.id = d.template_version_id
     LEFT JOIN notification_templates t ON t.id = d.template_id
     WHERE r.event_id = $1
     GROUP BY r.id
     ORDER BY r.recipient_user_id`,
    [id]
  );

  return { event, requests };
}
