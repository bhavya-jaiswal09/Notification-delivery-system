import { getRedisConnection } from "../../config/redis.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

// software_id is a required segment, never collapsed/omitted - presence is scoped
// per product (CRM foreground must never suppress an HRMS push for the same user) the
// same way the notification feed itself is scoped (see database/migrations/021).
function presenceKey(tenantId, organizationId, userId, softwareId, deviceId) {
  return `notif:presence:${tenantId}:${organizationId}:${userId}:${softwareId}:${deviceId}`;
}

export async function recordHeartbeat({ tenantId, organizationId, userId, softwareId, deviceId, state, appCode }) {
  const redis = getRedisConnection();
  const key = presenceKey(tenantId, organizationId, userId, softwareId, deviceId);
  const value = JSON.stringify({
    state,
    software_id: softwareId,
    app_code: appCode ?? null,
    last_seen_at: new Date().toISOString()
  });
  await redis.set(key, value, "EX", env.presenceTtlSeconds);
}

export async function clearPresence({ tenantId, organizationId, userId, softwareId, deviceId }) {
  const redis = getRedisConnection();
  await redis.del(presenceKey(tenantId, organizationId, userId, softwareId, deviceId));
}

/**
 * TTL is the authoritative signal (a crashed/killed app never sends BACKGROUND).
 * Returns true only if ANY of the user's devices/tabs for THIS software currently
 * reports FOREGROUND within a live (non-expired) key - a device open in CRM never
 * counts toward HRMS's presence, and vice versa.
 *
 * Fails OPEN (returns false, i.e. "not foreground") on a Redis error - missing
 * presence certainty must never cause a real push notification to be suppressed/lost.
 */
export async function hasForegroundPresence({ tenantId, organizationId, userId, softwareId }) {
  try {
    const redis = getRedisConnection();
    const pattern = `notif:presence:${tenantId}:${organizationId}:${userId}:${softwareId}:*`;
    const keys = await scanKeys(redis, pattern);
    if (keys.length === 0) return false;

    const values = await redis.mget(...keys);
    return values.some((raw) => {
      if (!raw) return false;
      try {
        return JSON.parse(raw).state === "FOREGROUND";
      } catch {
        return false;
      }
    });
  } catch (error) {
    logger.warn({ err: error, tenantId, organizationId, userId, softwareId }, "Presence lookup failed - failing open (push proceeds)");
    return false;
  }
}

// SCAN instead of KEYS - non-blocking, safe under production load.
async function scanKeys(redis, pattern) {
  const found = [];
  let cursor = "0";
  do {
    const [nextCursor, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
    cursor = nextCursor;
    found.push(...keys);
  } while (cursor !== "0");
  return found;
}
