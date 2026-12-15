import { env, isEmailConfigured } from "../../config/env.js";
import { logger } from "../../config/logger.js";

/**
 * Live integration with the Asynchronous Email Service (docs/integration.md §2 on that
 * repo). Notification Service decides WHO/WHY/CHANNEL/policy; it never renders content or
 * touches SMTP - template_code + raw data are handed over and the Email Service renders and
 * sends. See notificationPlanner.js's planEmailContent() for how `rendered` is built.
 *
 * Idempotency-Key uses a colon (`notification-delivery:<id>`) - valid there since it's just
 * an HTTP header VALUE, not a BullMQ job ID (BullMQ job IDs use a dash instead - see
 * src/config/queues.js's deliveryJobId() - the two are deliberately different formats).
 * Because every request carries this deterministic key, retrying after ANY transport-level
 * failure (timeout, connection reset, 5xx) is always safe - the Email Service returns the
 * original result (200 + Idempotent-Replay) instead of sending twice, even if the original
 * attempt actually succeeded server-side but the response was lost. That's why transport
 * failures are classified RETRYABLE below rather than AMBIGUOUS.
 */
const buildIdempotencyKey = (deliveryId) => `notification-delivery:${deliveryId}`;

function buildHeaders(delivery) {
  const headers = {
    Authorization: `Bearer ${env.asyncEmailServiceApiToken}`,
    "X-Tenant-Id": String(delivery.tenantId),
    "X-Organization-Id": String(delivery.organizationId),
    "Idempotency-Key": buildIdempotencyKey(delivery.id),
    "Content-Type": "application/json"
  };
  // X-User-Id there means "who triggered this" (the actor), not the recipient - only sent
  // when a real person triggered the event; absent -> the Email Service defaults actor to
  // SERVICE on its side, which is correct for system-generated notifications.
  if (delivery.rendered?.actorUserId) {
    headers["X-User-Id"] = String(delivery.rendered.actorUserId);
  }
  return headers;
}

function buildBody(delivery) {
  const { rendered } = delivery;
  return {
    template_code: rendered.templateCode,
    recipients: [{ type: "to", email: rendered.recipientEmail, ...(rendered.recipientName ? { name: rendered.recipientName } : {}) }],
    data: rendered.data || {},
    priority: "transactional",
    metadata: { notification_delivery_id: delivery.id }
  };
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const TERMINAL_STATUSES = new Set([400, 401, 403, 404, 409, 413, 422]);

async function parseErrorBody(response) {
  try {
    const data = await response.json();
    return {
      safeErrorMessage: data?.error?.message || data?.message || `HTTP ${response.status}`,
      errorCode: data?.error?.code || null
    };
  } catch {
    return { safeErrorMessage: `HTTP ${response.status}`, errorCode: null };
  }
}

export const emailChannel = {
  async validate() {
    if (!isEmailConfigured()) {
      return { valid: false, reason: "CHANNEL_NOT_CONFIGURED" };
    }
    return { valid: true };
  },

  /**
   * delivery: { id, tenantId, organizationId, rendered: {templateCode, data, recipientEmail,
   * recipientName, actorUserId} } - see notificationPlanner.js. A delivery with no
   * recipientEmail never reaches here (suppressed upstream with NO_RECIPIENT_EMAIL).
   */
  async dispatch(delivery) {
    if (!isEmailConfigured()) {
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: "CHANNEL_NOT_CONFIGURED",
        safeErrorMessage: "ASYNC_EMAIL_SERVICE_URL / ASYNC_EMAIL_SERVICE_API_TOKEN not configured"
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), env.asyncEmailServiceTimeoutMs);

    let response;
    try {
      response = await fetch(new URL("/internal/emails", env.asyncEmailServiceUrl), {
        method: "POST",
        headers: buildHeaders(delivery),
        body: JSON.stringify(buildBody(delivery)),
        signal: controller.signal
      });
    } catch (error) {
      const isTimeout = error.name === "AbortError";
      logger.warn({ deliveryId: delivery.id, err: error.message, timeout: isTimeout }, "Asynchronous Email Service request failed");
      return {
        success: false,
        errorClass: "RETRYABLE",
        errorCode: isTimeout ? "ASYNC_EMAIL_SERVICE_TIMEOUT" : "ASYNC_EMAIL_SERVICE_NETWORK_ERROR",
        safeErrorMessage: isTimeout ? "Asynchronous Email Service request timed out" : "Could not reach the Asynchronous Email Service"
      };
    } finally {
      clearTimeout(timeout);
    }

    if (response.ok) {
      const data = await response.json();
      return { success: true, externalReference: String(data?.data?.email_id ?? "") };
    }

    const { safeErrorMessage, errorCode: serviceErrorCode } = await parseErrorBody(response);

    // Phase 11 (spec §16): the Email Service's Phase 10 acceptance-time
    // suppression check returns 422 with a distinct machine-readable
    // error.code ("SUPPRESSED") specifically so this is never confused with
    // an ordinary validation 422 (invalid template data) - never inferred by
    // matching on the error message. Callers must record SUPPRESSED (never
    // retry, never treat as a transient/DLQ-worthy failure) - see
    // deliveryProcessor.js's dedicated branch for this flag.
    if (serviceErrorCode === "SUPPRESSED") {
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: "ASYNC_EMAIL_SERVICE_SUPPRESSED",
        safeErrorMessage,
        suppressed: true,
        suppressionReason: "EMAIL_SUPPRESSED_BY_ASYNC_EMAIL_SERVICE"
      };
    }

    if (TERMINAL_STATUSES.has(response.status)) {
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: `ASYNC_EMAIL_SERVICE_HTTP_${response.status}`,
        safeErrorMessage
      };
    }
    if (RETRYABLE_STATUSES.has(response.status) || response.status >= 500) {
      return {
        success: false,
        errorClass: "RETRYABLE",
        errorCode: `ASYNC_EMAIL_SERVICE_HTTP_${response.status}`,
        safeErrorMessage
      };
    }
    return {
      success: false,
      errorClass: "AMBIGUOUS",
      errorCode: `ASYNC_EMAIL_SERVICE_HTTP_${response.status}`,
      safeErrorMessage
    };
  },

  classifyError(error) {
    return {
      errorClass: error?.errorClass || "RETRYABLE",
      errorCode: error?.errorCode || "ASYNC_EMAIL_SERVICE_DISPATCH_FAILED",
      safeErrorMessage: error?.safeErrorMessage || "Asynchronous Email Service dispatch failed"
    };
  },

  /**
   * Delivery-feedback sync (docs/phase-11's Option A decision, now revisited with a real
   * consumer - see emailOutcomeSync.service.js): queries the Email Service's own
   * `GET /internal/emails/:id` for the CURRENT status of an already-handed-off email
   * (QUEUED/PROCESSING/RETRY_WAIT/ACCEPTED/DELIVERED/PARTIALLY_DELIVERED/BOUNCED/COMPLAINED/
   * FAILED_TERMINAL/CANCELLED/SUPPRESSED - architecture.md §5's frozen enum). This is a
   * deliberately NEW, narrow grant (Phase 13 hardening on the Email Service side scoped
   * Notification Service to POST-only "until a real caller exists" - this is that caller).
   * Returns `{ status }` on success, `{ status: "DELIVERY_UNKNOWN" }` for a definite 404/scope
   * miss (stop polling, don't retry forever), or `null` for a transient failure (network/5xx -
   * caller should just try again next sync tick, never mark an outcome from a guess).
   */
  async queryStatus(delivery) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), env.asyncEmailServiceTimeoutMs);
    try {
      const response = await fetch(new URL(`/internal/emails/${delivery.externalReference}`, env.asyncEmailServiceUrl), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${env.asyncEmailServiceApiToken}`,
          "X-Tenant-Id": String(delivery.tenantId),
          "X-Organization-Id": String(delivery.organizationId)
        },
        signal: controller.signal
      });

      if (response.status === 404) {
        logger.warn({ deliveryId: delivery.id, emailId: delivery.externalReference }, "Email Service has no record of this email_id (or it is out of scope) - giving up on outcome sync for this delivery");
        return { status: "DELIVERY_UNKNOWN" };
      }
      if (!response.ok) {
        logger.warn({ deliveryId: delivery.id, status: response.status }, "Email outcome sync: non-OK response, will retry next tick");
        return null;
      }
      const data = await response.json();
      const status = data?.data?.email?.status;
      if (!status) {
        logger.warn({ deliveryId: delivery.id }, "Email outcome sync: response had no email.status, will retry next tick");
        return null;
      }
      return { status };
    } catch (error) {
      logger.warn({ deliveryId: delivery.id, err: error.message }, "Email outcome sync: request failed, will retry next tick");
      return null;
    } finally {
      clearTimeout(timeout);
    }
  },

  getCapabilities() {
    return { name: "EMAIL", requiresExternalDependency: true, configured: isEmailConfigured() };
  },

  buildIdempotencyKey
};

export const asyncEmailServiceConfig = {
  url: env.asyncEmailServiceUrl,
  timeoutMs: env.asyncEmailServiceTimeoutMs
};
