import { hasForegroundPresence } from "../modules/presence/presence.service.js";

/**
 * Decides whether a PUSH should be suppressed because the recipient is currently
 * foreground IN THIS SAME SOFTWARE. In-App delivery is never affected by this - it
 * stays independent/durable. A null/missing softwareId (e.g. an event ingested before
 * a producer sent X-Software-Id) can never match a live presence key - presence
 * heartbeats always carry a real software_id - so such deliveries are simply never
 * suppressed by this check, which is the safe default (push proceeds).
 */
export async function resolvePushSuppression({ tenantId, organizationId, userId, softwareId, sendPushWhenForeground }) {
  if (sendPushWhenForeground) {
    return { suppressed: false };
  }
  if (!softwareId) {
    return { suppressed: false };
  }
  const foreground = await hasForegroundPresence({ tenantId, organizationId, userId, softwareId });
  if (foreground) {
    return { suppressed: true, reason: "USER_FOREGROUND" };
  }
  return { suppressed: false };
}
