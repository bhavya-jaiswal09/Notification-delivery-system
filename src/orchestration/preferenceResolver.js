import { DateTime } from "luxon";
import db from "../config/database.js";

const CHANNEL_PREF_FIELD = Object.freeze({
  IN_APP: "in_app_enabled",
  PUSH: "push_enabled",
  EMAIL: "email_enabled",
  SMS: "sms_enabled",
  WHATSAPP: "whatsapp_enabled"
});

/**
 * Loads the user's preference row: event-specific override, else category-level, else
 * platform-default (all channels enabled, no quiet hours) when the user never set one.
 * Scoped by softwareId (migration 022) - a CRM-specific preference row never applies to an
 * HRMS event for the same user, and vice versa; a NULL-software row (if one exists) is a
 * genuine cross-software default, matched only when no software-specific row exists.
 */
export async function resolveUserPreference({ tenantId, organizationId, softwareId, userId, eventCode, category }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_preferences
     WHERE tenant_id = $1 AND organization_id = $2 AND user_id = $3
       AND (software_id = $6 OR software_id IS NULL)
       AND (event_code = $4 OR (event_code IS NULL AND category = $5) OR (event_code IS NULL AND category IS NULL))
     ORDER BY
       (software_id IS NOT NULL) DESC,
       (event_code IS NOT NULL) DESC,
       (category IS NOT NULL) DESC
     LIMIT 1`,
    [tenantId, organizationId, userId, eventCode, category, softwareId ?? null]
  );

  if (rows.length > 0) return rows[0];

  return {
    email_enabled: true,
    push_enabled: true,
    in_app_enabled: true,
    sms_enabled: false,
    whatsapp_enabled: false,
    quiet_hours_enabled: false,
    quiet_hours_start: null,
    quiet_hours_end: null,
    timezone: "UTC",
    digest_mode: "NONE"
  };
}

/**
 * Combines policy + preference: policy gates whether a channel is offered at all;
 * preference gates whether the user personally wants it. mandatory=true bypasses
 * the user's opt-out for that event, per explicit policy flag only.
 *
 * WEBHOOK is deliberately NOT in CHANNEL_PREF_FIELD and is handled separately below: it is an
 * integration-level target (a third-party endpoint configured by an admin), not a personal
 * destination like a user's own email/push/in-app feed - there is no "recipient" to have an
 * opt-out preference for it, so it is included whenever the policy alone allows it, with no
 * preference gate at all (and, correspondingly, notificationPlanner.js never lets a user's
 * quiet hours suppress it either - see that file's own comment on the same reasoning).
 */
export function resolveEffectiveChannels({ policy, preference }) {
  const channels = [];
  for (const [channel, prefField] of Object.entries(CHANNEL_PREF_FIELD)) {
    const policyField = `${channel.toLowerCase()}_enabled`;
    const policyAllows = Boolean(policy[policyField]);
    if (!policyAllows) continue;

    const userWants = Boolean(preference[prefField]);
    if (userWants || policy.mandatory) {
      channels.push(channel);
    }
  }
  if (policy.webhook_enabled) {
    channels.push("WEBHOOK");
  }
  return channels;
}

/**
 * Timezone-correct quiet hours (hardening H6). Converts the instant `now` into the user's
 * IANA timezone via luxon (backed by the host's ICU tz database, so DST transitions are
 * handled correctly without any hand-rolled offset math), then compares wall-clock HH:mm
 * within that zone - correctly handling both same-day (09:00->17:00) and overnight
 * (22:00->07:00) ranges.
 *
 * An invalid/unknown timezone is treated as quiet hours NOT active (fail open, never fail
 * closed on bad config data) - isValidTimezone() should be used at write time (preferences
 * PUT, digest subscription create/update) to reject bad input before it's ever stored.
 */
export function isWithinQuietHours(preference, now = new Date()) {
  if (!preference.quiet_hours_enabled || !preference.quiet_hours_start || !preference.quiet_hours_end) {
    return false;
  }

  const zone = preference.timezone || "UTC";
  const zoned = DateTime.fromJSDate(now, { zone });
  if (!zoned.isValid) {
    return false; // invalid timezone in stored data - never let bad config suppress a send
  }

  const nowMinutes = zoned.hour * 60 + zoned.minute;
  const [startH, startM] = String(preference.quiet_hours_start).split(":").map(Number);
  const [endH, endM] = String(preference.quiet_hours_end).split(":").map(Number);
  const startMinutes = startH * 60 + startM;
  const endMinutes = endH * 60 + endM;

  if (startMinutes === endMinutes) {
    return true; // 24h quiet hours (start === end) is a valid, if unusual, configuration
  }
  if (startMinutes < endMinutes) {
    return nowMinutes >= startMinutes && nowMinutes < endMinutes; // same-day range
  }
  return nowMinutes >= startMinutes || nowMinutes < endMinutes; // overnight range, wraps midnight
}

export function isValidTimezone(timezone) {
  if (typeof timezone !== "string" || !timezone) return false;
  return DateTime.local().setZone(timezone).isValid;
}
