import { DateTime } from "luxon";
import { collectDigestEvents, markSubscriptionSent } from "./digests.repository.js";
import { createRequestWithDeliveries } from "../notifications/notifications.repository.js";
import { resolveTemplate, renderTemplateString } from "../../orchestration/templateResolver.js";
import { logger } from "../../config/logger.js";

const FREQUENCY_MS = Object.freeze({
  HOURLY: 60 * 60 * 1000,
  DAILY: 24 * 60 * 60 * 1000,
  WEEKLY: 7 * 24 * 60 * 60 * 1000
});

function parsePreferredTime(preferredTime) {
  if (!preferredTime) return [9, 0]; // no time configured - default to 09:00 local
  const [h, m] = String(preferredTime).split(":").map(Number);
  return [Number.isInteger(h) ? h : 9, Number.isInteger(m) ? m : 0];
}

/** Stored as 0=Sunday..6=Saturday (JS Date convention, matches the zod schema in
 * digests.routes.js); luxon's .weekday is 1=Monday..7=Sunday. */
function toIsoWeekday(jsDayOfWeek) {
  if (jsDayOfWeek === null || jsDayOfWeek === undefined) return null;
  return jsDayOfWeek === 0 ? 7 : jsDayOfWeek;
}

/**
 * Computes the next run instant honoring the subscription's actual preferred_time,
 * timezone, and (for WEEKLY) preferred_day_of_week - not just "now + frequency" (fixed in
 * response to code review: the previous version ignored all three of these stored fields).
 * `from` is the anchor - normally the subscription's last_sent_at, so each run lands on the
 * correct next slot relative to the last one, not relative to whenever the scheduler happens
 * to tick.
 */
export function computeNextRunAt(subscription, from = new Date()) {
  const zone = subscription.timezone || "UTC";
  let nowZoned = DateTime.fromJSDate(from, { zone });
  if (!nowZoned.isValid) {
    // Invalid stored timezone - never throw/crash the scheduler over bad config data.
    nowZoned = DateTime.fromJSDate(from, { zone: "UTC" });
  }

  if (subscription.frequency === "HOURLY") {
    // Hourly has no "time of day" concept to honor - just the next hour boundary.
    return nowZoned.plus({ hours: 1 }).toJSDate();
  }

  const [hour, minute] = parsePreferredTime(subscription.preferred_time);

  if (subscription.frequency === "DAILY") {
    let candidate = nowZoned.set({ hour, minute, second: 0, millisecond: 0 });
    if (candidate <= nowZoned) candidate = candidate.plus({ days: 1 });
    return candidate.toJSDate();
  }

  // WEEKLY
  const targetIsoWeekday = toIsoWeekday(subscription.preferred_day_of_week);
  let candidate = nowZoned.set({ hour, minute, second: 0, millisecond: 0 });
  if (targetIsoWeekday !== null) {
    let dayDiff = targetIsoWeekday - candidate.weekday;
    if (dayDiff < 0) dayDiff += 7;
    candidate = candidate.plus({ days: dayDiff });
  }
  if (candidate <= nowZoned) {
    candidate = candidate.plus({ weeks: 1 });
  }
  return candidate.toJSDate();
}

/**
 * Executes one due digest: collects durable notification_events (PostgreSQL, not Redis)
 * for the window since the subscription's last send, builds one aggregate notification
 * request, and routes it through the SAME channel delivery infrastructure as any other
 * notification - no separate send path.
 *
 * Replay-safe (fixed in response to code review): the resulting request is tied to
 * `scheduleId` (the specific notification_schedules row for THIS run), not just
 * `digestSubscriptionId` - a subscription runs many times over its life, but one schedule
 * row is exactly one run. See migration 019 / notifications.repository.js for the
 * UNIQUE(schedule_id, recipient_user_id) constraint this relies on.
 */
export async function executeDigest(subscription, scheduleId) {
  const since = subscription.last_sent_at || new Date(Date.now() - FREQUENCY_MS[subscription.frequency]);
  const events = await collectDigestEvents({
    tenantId: subscription.tenant_id,
    organizationId: subscription.organization_id,
    softwareId: subscription.software_id,
    userId: subscription.user_id,
    since
  });

  if (events.length === 0) {
    await markSubscriptionSent(subscription.id);
    return null;
  }

  const digestData = {
    count: events.length,
    digest_code: subscription.digest_code,
    items: events.map((e) => ({ event_code: e.event_code, data: e.payload?.data || {} }))
  };

  // EMAIL excluded here (same reasoning as aggregation.service.js): it needs the
  // recipient's actual email address, which digest subscriptions don't durably store yet.
  // The digest CRUD API still accepts EMAIL in enabled_channels (a user's stated preference
  // may be honored later once that's added) - this is where it's silently skipped for now,
  // not silently promised.
  const enabledChannels = (Array.isArray(subscription.enabled_channels)
    ? subscription.enabled_channels
    : JSON.parse(subscription.enabled_channels || '["IN_APP"]')
  ).filter((c) => c !== "EMAIL");

  if (enabledChannels.length === 0) {
    // Everything the subscription wanted (e.g. EMAIL only) was filtered out above.
    await markSubscriptionSent(subscription.id);
    return null;
  }

  const channelPlans = [];
  for (const channel of enabledChannels) {
    const template = await resolveTemplate({
      tenantId: subscription.tenant_id,
      organizationId: subscription.organization_id,
      eventCode: subscription.digest_code,
      channel
    });
    const rendered = template
      ? {
          title: renderTemplateString(template.title_template, digestData),
          body: template.body_template ? renderTemplateString(template.body_template, digestData) : undefined,
          data: digestData
        }
      : { title: `Your ${subscription.frequency.toLowerCase()} digest (${events.length} updates)`, body: undefined, data: digestData };

    channelPlans.push({
      channel,
      rendered,
      templateId: template?.template_id ?? null,
      templateVersionId: template?.id ?? null
    });
  }

  const { request, reused } = await createRequestWithDeliveries({
    tenantId: subscription.tenant_id,
    organizationId: subscription.organization_id,
    softwareId: subscription.software_id,
    recipientUserId: subscription.user_id,
    eventId: null,
    scheduleId: scheduleId ?? null,
    eventCode: subscription.digest_code,
    digestSubscriptionId: subscription.id,
    priority: "NORMAL",
    entityType: null,
    entityId: null,
    data: digestData,
    channels: channelPlans
  });

  await markSubscriptionSent(subscription.id);
  logger.info({ subscriptionId: subscription.id, scheduleId, requestId: request.id, eventCount: events.length, reused }, "Digest executed");
  return request;
}
