import { env } from "../../config/env.js";
import { getRedisConnection } from "../../config/redis.js";
import { buildBucketKey, addEventToBucket, claimGroupForFinalize, markGroupFinalized } from "./aggregation.repository.js";
import { scheduleAggregationFinalize } from "../../queues/producers/aggregationProducer.js";
import db from "../../config/database.js";
import { createRequestWithDeliveries } from "../notifications/notifications.repository.js";
import { resolveEventPolicy } from "../../orchestration/eventPolicyResolver.js";
import { resolveUserPreference, resolveEffectiveChannels } from "../../orchestration/preferenceResolver.js";
import { planDelivery } from "../../orchestration/deliveryPlanner.js";
import { resolveTemplate, renderTemplateString } from "../../orchestration/templateResolver.js";
import { logger } from "../../config/logger.js";

export async function enterAggregationBucket({ tenantId, organizationId, recipientUserId, eventCode, entityType, entityId, eventDbId, windowSeconds }) {
  const window = windowSeconds || env.aggregationDefaultWindowSeconds;
  const bucketKey = buildBucketKey({ tenantId, organizationId, recipientUserId, eventCode, entityType, entityId });

  const { group, created } = await addEventToBucket({
    bucketKey,
    tenantId,
    organizationId,
    recipientUserId,
    eventCode,
    entityType,
    entityId,
    eventDbId,
    windowSeconds: window
  });

  if (created) {
    const delayMs = new Date(group.window_ends_at).getTime() - Date.now();
    await scheduleAggregationFinalize({ bucketKey, delayMs });
  }

  return group;
}

const LOCK_TTL_MS = 30_000;

/**
 * Finalizes one aggregation bucket into a single notification_request. Idempotent:
 * a distributed lock + the finalized=FALSE claim guarantees concurrent finalize
 * attempts (e.g. duplicate BullMQ delivery) cannot produce two notifications.
 */
export async function finalizeAggregationGroup(bucketKey) {
  const redis = getRedisConnection();
  const lockKey = `notif:agg:lock:${bucketKey}`;
  const acquired = await redis.set(lockKey, "1", "PX", LOCK_TTL_MS, "NX");
  if (!acquired) {
    logger.debug({ bucketKey }, "Aggregation finalize already in progress elsewhere - skipping");
    return null;
  }

  try {
    const group = await claimGroupForFinalize(bucketKey);
    if (!group) {
      return null; // already finalized
    }

    const { rows: events } = await db.query(
      `SELECT * FROM notification_events WHERE id = ANY($1::bigint[])`,
      [group.event_ids]
    );
    if (events.length === 0) {
      await markGroupFinalized(group.id, null);
      return null;
    }

    const policy = await resolveEventPolicy({
      tenantId: group.tenant_id,
      organizationId: group.organization_id,
      eventCode: group.event_code
    });
    const preference = await resolveUserPreference({
      tenantId: group.tenant_id,
      organizationId: group.organization_id,
      userId: group.recipient_user_id,
      eventCode: group.event_code,
      category: policy.template_code || null
    });
    // EMAIL excluded here (code review follow-up while wiring the Asynchronous Email Service
    // integration): that channel needs the recipient's actual email address, which only the
    // originating event payload carries (see notificationPlanner.js) - an aggregate summary
    // across multiple events has no single durable source for it yet. Known limitation, not
    // a silent drop: aggregation was never promised for EMAIL and IN_APP/PUSH are unaffected.
    const channels = resolveEffectiveChannels({ policy, preference }).filter((c) => c !== "EMAIL");

    const aggregateData = {
      count: events.length,
      event_code: group.event_code,
      entity_type: group.entity_type,
      entity_id: group.entity_id,
      items: events.map((e) => e.payload?.data || {})
    };

    const channelPlans = [];
    for (const channel of channels.length > 0 ? channels : ["IN_APP"]) {
      const template = await resolveTemplate({
        tenantId: group.tenant_id,
        organizationId: group.organization_id,
        eventCode: group.event_code,
        channel
      });
      const rendered = template
        ? {
            title: renderTemplateString(template.title_template, aggregateData),
            body: template.body_template ? renderTemplateString(template.body_template, aggregateData) : undefined,
            data: aggregateData
          }
        : { title: `${events.length} updates: ${group.event_code}`, body: undefined, data: aggregateData };

      channelPlans.push(
        await planDelivery({
          channel,
          tenantId: group.tenant_id,
          organizationId: group.organization_id,
          recipientUserId: group.recipient_user_id,
          policy,
          rendered,
          template
        })
      );
    }

    const { request } = await createRequestWithDeliveries({
      tenantId: group.tenant_id,
      organizationId: group.organization_id,
      recipientUserId: group.recipient_user_id,
      eventId: null,
      eventCode: group.event_code,
      aggregationGroupId: group.id,
      priority: policy.priority,
      entityType: group.entity_type,
      entityId: group.entity_id,
      data: aggregateData,
      channels: channelPlans
    });

    await markGroupFinalized(group.id, request.id);
    return request;
  } finally {
    await redis.del(lockKey);
  }
}
