import crypto from "crypto";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { isWebhookEncryptionConfigured, decryptSecret } from "../../utils/secretEncryption.js";
import { resolveWebhookEndpoint } from "../../modules/webhooks/webhookEndpoints.repository.js";

/**
 * Real WEBHOOK channel - event -> notification policy (webhook_enabled) -> a third-party
 * endpoint configured in notification_webhook_endpoints. Replaces the old
 * src/channels/future/webhook.channel.js placeholder (CHANNEL_NOT_IMPLEMENTED for every call,
 * now deleted) - see channel.registry.js for the import.
 *
 * Design choices, explicit:
 * - The target endpoint is resolved LIVE at dispatch time (by tenant/org/software/event_code),
 *   never frozen into rendered_snapshot at planning time - a retry of a failed delivery always
 *   targets whatever endpoint/secret/URL is currently configured, same "live re-resolution"
 *   convention as policy_decision/preference_decision in the trace builder. If the endpoint has
 *   since been deleted/deactivated, that is recorded as SUPPRESSED (not a DLQ-worthy failure -
 *   an admin removing an integration is expected behavior, not an operational bug), same
 *   pattern as the EMAIL channel's downstream-suppression handling (Phase 11).
 * - Idempotency: X-Webhook-Id is the delivery's own id - stable across every retry attempt of
 *   the SAME delivery (only attempt_number changes, never the delivery id), so a receiver can
 *   dedupe a retried webhook the same way the Email Service dedupes on Idempotency-Key.
 * - Signing: HMAC-SHA256 over `${timestamp}.${rawBody}` (binds the timestamp into the
 *   signature, Stripe/GitHub-style, so a captured signature+body pair can't be replayed at an
 *   arbitrary later time) using the endpoint's own decrypted signing secret. The secret is
 *   decrypted in-process only for the duration of this one dispatch call, never logged, never
 *   included in rendered_snapshot or any error message.
 */
function buildSignature(secret, timestamp, rawBody) {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

const RETRYABLE_STATUSES = new Set([408, 425, 429, 502, 503, 504]);
const TERMINAL_STATUSES = new Set([400, 401, 403, 404, 405, 409, 410, 413, 422]);

export const webhookChannel = {
  async validate() {
    if (!isWebhookEncryptionConfigured()) {
      return { valid: false, reason: "CHANNEL_NOT_CONFIGURED" };
    }
    return { valid: true };
  },

  /**
   * delivery: { id, tenantId, organizationId, softwareId, eventCode, entityType, entityId,
   * requestId, rendered: { data } } - see notificationPlanner.js's planWebhookContent. `data`
   * is the same business payload every other channel's template renders from - the receiver
   * gets the raw event data, not a pre-rendered message (there is no "webhook template" the
   * way EMAIL/PUSH have one; the third party owns how it interprets the payload).
   */
  async dispatch(delivery) {
    if (!isWebhookEncryptionConfigured()) {
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: "CHANNEL_NOT_CONFIGURED",
        safeErrorMessage: "WEBHOOK_SECRET_ENCRYPTION_KEY not configured"
      };
    }

    const endpoint = await resolveWebhookEndpoint({
      tenantId: delivery.tenantId,
      organizationId: delivery.organizationId,
      softwareId: delivery.softwareId,
      eventCode: delivery.eventCode
    });

    if (!endpoint) {
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: "WEBHOOK_ENDPOINT_NOT_CONFIGURED",
        safeErrorMessage: "No active webhook endpoint configured for this tenant/organization/event",
        suppressed: true,
        suppressionReason: "WEBHOOK_ENDPOINT_NOT_CONFIGURED"
      };
    }

    let secret;
    try {
      secret = decryptSecret(endpoint.signing_secret_encrypted);
    } catch (error) {
      logger.error({ deliveryId: delivery.id, endpointId: endpoint.id, err: error.message }, "Failed to decrypt webhook signing secret");
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: "WEBHOOK_SECRET_DECRYPT_FAILED",
        safeErrorMessage: "Could not decrypt the configured signing secret"
      };
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      event_code: delivery.eventCode,
      entity_type: delivery.entityType ?? null,
      entity_id: delivery.entityId ?? null,
      occurred_at: new Date().toISOString(),
      data: delivery.rendered?.data ?? {},
      delivery_id: delivery.id,
      request_id: delivery.requestId
    });
    const signature = buildSignature(secret, timestamp, body);

    const timeoutMs = endpoint.timeout_ms || env.webhookDefaultTimeoutMs;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Id": String(delivery.id),
          "X-Webhook-Timestamp": String(timestamp),
          "X-Webhook-Signature": `sha256=${signature}`,
          "X-Webhook-Event": delivery.eventCode
        },
        body,
        signal: controller.signal
      });
    } catch (error) {
      const isTimeout = error.name === "AbortError";
      logger.warn({ deliveryId: delivery.id, endpointId: endpoint.id, err: error.message, timeout: isTimeout }, "Webhook request failed");
      return {
        success: false,
        errorClass: "RETRYABLE",
        errorCode: isTimeout ? "WEBHOOK_TIMEOUT" : "WEBHOOK_NETWORK_ERROR",
        safeErrorMessage: isTimeout ? `Webhook endpoint did not respond within ${timeoutMs}ms` : "Could not reach the webhook endpoint"
      };
    } finally {
      clearTimeout(timeout);
    }

    if (response.ok) {
      return { success: true };
    }

    // Never include the third party's response body in safeErrorMessage - it is arbitrary,
    // untrusted, attacker-influenceable content (the whole point of a webhook is that a
    // third-party server controls this response), so only the HTTP status is ever surfaced.
    const safeErrorMessage = `Webhook endpoint responded HTTP ${response.status}`;

    if (TERMINAL_STATUSES.has(response.status)) {
      return { success: false, errorClass: "TERMINAL", errorCode: `WEBHOOK_HTTP_${response.status}`, safeErrorMessage };
    }
    if (RETRYABLE_STATUSES.has(response.status) || response.status >= 500) {
      return { success: false, errorClass: "RETRYABLE", errorCode: `WEBHOOK_HTTP_${response.status}`, safeErrorMessage };
    }
    return { success: false, errorClass: "AMBIGUOUS", errorCode: `WEBHOOK_HTTP_${response.status}`, safeErrorMessage };
  },

  classifyError(error) {
    return {
      errorClass: error?.errorClass || "RETRYABLE",
      errorCode: error?.errorCode || "WEBHOOK_DISPATCH_FAILED",
      safeErrorMessage: error?.safeErrorMessage || "Webhook dispatch failed"
    };
  },

  getCapabilities() {
    return { name: "WEBHOOK", requiresExternalDependency: true, configured: isWebhookEncryptionConfigured() };
  },

  buildSignature
};
