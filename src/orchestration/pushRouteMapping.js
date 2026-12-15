/**
 * Central event_code -> mobile push tap-routing mapping. Real, live gap this closes: before
 * this file, push.channel.js sent `data.type = delivery.eventCode` verbatim (e.g.
 * "crm.lead.assigned") - the CRM mobile app's tap router only recognizes a small FIXED
 * vocabulary (`NOTIFICATION_TYPES` in triostack_crm_mobile_app/src/types/notifications.ts:
 * whatsapp_message, followup_upcoming, followup_overdue, followup_assigned, lead_activity,
 * system), so every real push's `type` never matched, normalized to 'unknown', and
 * `resolveNotificationRoute()` returned null - a tap on a real notification never navigated
 * anywhere. That mobile-side file's own doc comment already named this exact mismatch as a
 * known, unclosed gap; this is the other half of the fix.
 *
 * Deliberately CODE-level, not a DB-admin-editable table (unlike policies/templates/webhook
 * endpoints): the mobile app's route TYPES are fixed by its own release cycle - adding a
 * genuinely new one requires new screen/navigation code and an app store release, so an admin
 * being able to type an arbitrary string here would silently break navigation on whatever app
 * version doesn't support it. Same reasoning as NON_AGGREGATABLE_EVENT_PREFIXES and
 * defaultAsyncEmailTemplateCode() in notificationPlanner.js.
 *
 * Every value in MOBILE_NOTIFICATION_TYPES is copied EXACTLY from the mobile app's own
 * NOTIFICATION_TYPES - never invented independently. Mapping is convention-driven off the
 * platform's own "<software>.<entity>.<action>" event_code shape (documented repeatedly
 * elsewhere in this service, e.g. NotificationPoliciesPage.jsx's identical comment) rather than
 * an exhaustive hardcoded event_code list, so a real future event_code that follows the
 * convention maps correctly without a code change here. Anything genuinely unmapped (a
 * different software's event, or a shape this function doesn't recognize) returns
 * `type: null` - push.channel.js falls back to sending the raw event_code, which the mobile
 * app already safely treats as 'unknown' (no navigation, never a crash) - never a regression
 * from today's behavior for a code that was never going to route correctly anyway.
 */
const MOBILE_NOTIFICATION_TYPES = new Set([
  "whatsapp_message",
  "followup_upcoming",
  "followup_overdue",
  "followup_assigned",
  "lead_activity",
  "system"
]);

/**
 * @param {{eventCode: string, entityType?: string|null, entityId?: string|null}} params
 * @returns {{type: string|null, entityParams: Record<string,string>}}
 *   entityParams uses the EXACT camelCase field names the mobile router reads off
 *   `notification.data` (leadId, followupId - see notificationRouter.ts) - a generic
 *   {entityType, entityId} pair alone is not something the mobile app can route with on its
 *   own, this is the second half of the mismatch, not just the `type` string.
 */
export function resolvePushRoute({ eventCode, entityType, entityId }) {
  const entityParams = {};
  if (entityId) {
    if (entityType === "lead") entityParams.leadId = String(entityId);
    else if (entityType === "followup") entityParams.followupId = String(entityId);
  }

  const [software, entity, action] = String(eventCode || "").split(".");
  if (software !== "crm") {
    // hrms.*, or any other software's event - no CRM mobile screen exists to map onto.
    return { type: null, entityParams };
  }

  if (entity === "lead") {
    // Every lead event_code (assigned/updated/whatever future action) maps to the mobile
    // app's single, action-agnostic "something about a lead changed" type - matches
    // notificationRouter.ts's own semantics (lead_activity is not further split by action).
    return { type: "lead_activity", entityParams };
  }

  if (entity === "followup") {
    const candidate = `followup_${action}`;
    return { type: MOBILE_NOTIFICATION_TYPES.has(candidate) ? candidate : null, entityParams };
  }

  // whatsapp (CRM-internal conversation) events: no real event_code integration exists for
  // this yet anywhere in notification-service (confirmed - no producer ever ingests one), so
  // deliberately not mapped rather than guessing at connectionId/senderKey extraction for an
  // event shape that has never been observed. Add a case here once a real whatsapp event
  // producer exists, using its actual field names - not before.

  return { type: null, entityParams };
}
