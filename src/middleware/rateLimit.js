import { getRedisConnection } from "../config/redis.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { fail } from "../utils/respond.js";

/**
 * Fixed-window Redis counter rate limiter. No new infrastructure dependency - reuses the
 * Redis connection BullMQ already requires. A window is a Redis key that INCRs on every
 * request and EXPIREs after 60s from its first increment in that window.
 *
 * Never applied to workers/internal BullMQ execution - HTTP middleware only.
 *
 * Fail-open vs fail-closed (code review addition): when Redis itself is unavailable, the
 * default is to fail OPEN (let the request through) rather than fail closed, since an
 * internal-service API going fully unavailable over a rate-limiter dependency is worse than
 * rate limiting being temporarily disabled. This is configurable via RATE_LIMIT_FAIL_OPEN for
 * operators who'd rather fail closed, and every fail-open occurrence is now logged (it was
 * previously silent) so "Redis is down and rate limiting is off" is visible, not a surprise.
 */
export function createRateLimiter({ keyPrefix, limitPerMinute, keyFn }) {
  return async function rateLimit(req, res, next) {
    try {
      const identity = keyFn(req);
      if (identity === null) {
        // keyFn can opt a request out entirely (e.g. missing scope needed to key by) -
        // those requests are rejected upstream by other middleware anyway.
        return next();
      }

      const redis = getRedisConnection();
      const windowKey = `notif:ratelimit:${keyPrefix}:${identity}:${Math.floor(Date.now() / 60_000)}`;

      const count = await redis.incr(windowKey);
      if (count === 1) {
        await redis.expire(windowKey, 60);
      }

      res.setHeader("X-RateLimit-Limit", String(limitPerMinute));
      res.setHeader("X-RateLimit-Remaining", String(Math.max(0, limitPerMinute - count)));

      if (count > limitPerMinute) {
        return fail(res, 429, "Rate limit exceeded", { code: "RATE_LIMITED" });
      }
      return next();
    } catch (error) {
      logger.warn(
        { err: error.message, keyPrefix, path: req.path, failOpen: env.rateLimitFailOpen },
        env.rateLimitFailOpen
          ? "Rate limiter Redis check failed - failing OPEN (request allowed, rate limiting temporarily disabled for this request)"
          : "Rate limiter Redis check failed - failing CLOSED (request rejected)"
      );

      if (!env.rateLimitFailOpen) {
        return fail(res, 503, "Rate limiter temporarily unavailable", { code: "RATE_LIMITER_UNAVAILABLE" });
      }
      return next();
    }
  };
}

export function scopeByTenantSource(req) {
  const tenantId = req.context?.tenantId;
  const sourceService = req.get("X-Source-Service") || "unknown";
  if (!tenantId) return sourceService; // pre-scope requests still get a coarser bucket
  return `${sourceService}:${tenantId}`;
}

export function scopeByTenantUser(req) {
  const tenantId = req.context?.tenantId;
  const userId = req.context?.userId;
  if (!tenantId || !userId) return null;
  return `${tenantId}:${userId}`;
}

export function scopeByTenant(req) {
  return req.context?.tenantId ? String(req.context.tenantId) : null;
}

/** Tenant-scoped when available, otherwise a single shared "platform" bucket - used for
 * routes that are valid without tenant scope (e.g. platform-default template operations)
 * but still need abuse protection. */
export function scopeByTenantOrPlatform(req) {
  return req.context?.tenantId ? String(req.context.tenantId) : "platform";
}
