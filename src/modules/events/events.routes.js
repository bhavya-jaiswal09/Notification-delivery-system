import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope, requireTenantScope } from "../../middleware/trustedScope.js";
import { createRateLimiter, scopeByTenantSource } from "../../middleware/rateLimit.js";
import { env } from "../../config/env.js";
import { validateEventIngestion } from "./events.validation.js";
import { insertEventDurably } from "./events.repository.js";
import { ok, fail } from "../../utils/respond.js";
import { ApiError } from "../../utils/apiError.js";
import { eventsIngestedTotal } from "../../config/metrics.js";

export const eventsRouter = Router();

const eventIngestionRateLimit = createRateLimiter({
  keyPrefix: "events",
  limitPerMinute: env.rateLimitEventsPerMinute,
  keyFn: scopeByTenantSource
});

eventsRouter.post(
  "/",
  authenticateStaticToken,
  trustedScope,
  requireTenantScope,
  eventIngestionRateLimit,
  async (req, res, next) => {
    try {
      const parsed = validateEventIngestion(req.body);
      if (!parsed.success) {
        return fail(res, 422, "Invalid event payload", {
          code: "INVALID_EVENT_SCHEMA",
          errors: parsed.error.flatten()
        });
      }

      const body = parsed.data;
      const idempotencyKey = req.get("Idempotency-Key") || null;

      // Security fix (code review): source_service is recorded from the TRUSTED
      // X-Source-Service header, never trusted from the body alone - otherwise any caller
      // holding the shared static token could claim to be a different source_service than
      // it actually is by lying in the body. The header is required and must agree with the
      // body's own source_service field (kept in the body for schema/documentation clarity).
      const headerSourceService = req.get("X-Source-Service");
      if (!headerSourceService) {
        return fail(res, 400, "X-Source-Service header is required", {
          code: "MISSING_SOURCE_SERVICE_HEADER"
        });
      }
      if (headerSourceService !== body.source_service) {
        return fail(res, 400, "X-Source-Service header does not match body.source_service", {
          code: "SOURCE_SERVICE_MISMATCH"
        });
      }

      const { event, duplicate } = await insertEventDurably({
        tenantId: req.context.tenantId,
        organizationId: req.context.organizationId,
        softwareId: req.context.softwareId,
        eventId: body.event_id,
        eventCode: body.event_code,
        eventVersion: body.event_version,
        sourceService: headerSourceService,
        actorUserId: body.actor_user_id ?? req.context.userId ?? null,
        entityType: body.entity?.type ?? null,
        entityId: body.entity?.id ?? null,
        payload: body,
        idempotencyKey,
        occurredAt: body.occurred_at ?? null
      });

      if (!duplicate) {
        eventsIngestedTotal.inc({ event_code: body.event_code });
      }

      return ok(
        res,
        { event_id: event.id, status: event.status, duplicate },
        undefined,
        202
      );
    } catch (error) {
      next(error instanceof ApiError ? error : error);
    }
  }
);
