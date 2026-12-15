import { sendPushMessage as defaultSendPushMessage } from "./fcm.adapter.js";
import { deactivateDeviceByToken, listActiveDevices } from "../../modules/devices/devices.repository.js";
import { isPushConfigured as defaultIsPushConfigured } from "../../config/env.js";
import { resolvePushRoute } from "../../orchestration/pushRouteMapping.js";

/**
 * Factory (hardening H8): accepts injected sendPushMessage/isPushConfigured so tests can
 * exercise the full fan-out/retry-classification/token-deactivation logic with a fake FCM
 * response instead of requiring real Firebase credentials. The registry uses the real
 * defaults; tests import createPushChannel directly with fakes.
 */
export function createPushChannel({ sendPushMessage = defaultSendPushMessage, isPushConfigured = defaultIsPushConfigured } = {}) {
  return {
    async validate({ tenantId, organizationId, recipientUserId }) {
      const devices = await listActiveDevices({ tenantId, organizationId, userId: recipientUserId });
      if (devices.length === 0) {
        return { valid: false, reason: "No active devices registered" };
      }
      return { valid: true };
    },

    /**
     * delivery: { tenantId, organizationId, recipientUserId, eventCode, entityType, entityId,
     * rendered: {title, body, data} }
     * Fans out to all active devices for the recipient. Considered accepted if FCM accepts
     * on at least one device; per-device invalid tokens are deactivated individually.
     */
    async dispatch(delivery) {
      if (!isPushConfigured()) {
        return {
          success: false,
          errorClass: "TERMINAL",
          errorCode: "CHANNEL_NOT_CONFIGURED",
          safeErrorMessage: "FCM is not configured for this environment"
        };
      }

      const devices = await listActiveDevices({
        tenantId: delivery.tenantId,
        organizationId: delivery.organizationId,
        userId: delivery.recipientUserId
      });

      if (devices.length === 0) {
        return {
          success: false,
          errorClass: "TERMINAL",
          errorCode: "NO_ACTIVE_DEVICES",
          safeErrorMessage: "Recipient has no active devices"
        };
      }

      // A real device needs more than title/body to route a tapped notification - `type` is
      // now the mobile app's own known routing vocabulary (see pushRouteMapping.js), not the
      // raw event_code, plus normalized entity id fields (leadId/followupId) the mobile
      // router reads directly. event_code/entity_type/entity_id still ride along too (never
      // discarded - useful for debugging/future clients), alongside the event's own
      // rendered.data fields (never overwritten - a real event data key always wins over
      // these synthesized ones, though a collision is not expected in practice). Omitted
      // (rather than sent as literal "undefined") when the source column is null.
      const pushRoute = resolvePushRoute({
        eventCode: delivery.eventCode,
        entityType: delivery.entityType,
        entityId: delivery.entityId
      });
      const routingContext = Object.fromEntries(
        Object.entries({
          type: pushRoute.type || delivery.eventCode,
          event_code: delivery.eventCode,
          notification_id: String(delivery.id),
          entity_type: delivery.entityType,
          entity_id: delivery.entityId,
          ...pushRoute.entityParams
        }).filter(([, v]) => v !== null && v !== undefined)
      );

      const results = await Promise.all(
        devices.map(async (device) => {
          const result = await sendPushMessage({
            pushToken: device.push_token,
            title: delivery.rendered.title,
            body: delivery.rendered.body,
            data: { ...routingContext, ...delivery.rendered.data }
          });
          if (result.tokenInvalid) {
            await deactivateDeviceByToken(device.push_token);
          }
          return { ...result, deviceId: device.device_id, pushToken: device.push_token };
        })
      );

      // Per-device outcome history (code review addition): the delivery-level result below
      // only reports the overall SUCCEEDED/FAILED outcome (any-device-accepted semantics,
      // intentionally coarse - see docs/reliability-hardening.md), but deviceResults carries
      // full per-device detail through to deliveryProcessor.js for durable analytics.
      const deviceResults = results.map((r) => ({
        deviceId: r.deviceId,
        pushToken: r.pushToken,
        success: Boolean(r.success),
        errorClass: r.errorClass ?? null,
        errorCode: r.errorCode ?? null,
        externalReference: r.externalReference ?? null
      }));

      const accepted = results.find((r) => r.success);
      if (accepted) {
        return { success: true, externalReference: accepted.externalReference, deviceResults };
      }

      // FCM acceptance != user seeing it, but here ALL devices failed - report the most
      // informative (least ambiguous) failure so retry classification stays truthful.
      const worst =
        results.find((r) => r.errorClass === "RETRYABLE") ||
        results.find((r) => r.errorClass === "AMBIGUOUS") ||
        results[0];
      return { success: false, ...worst, deviceResults };
    },

    classifyError(error) {
      return {
        errorClass: error?.errorClass || "AMBIGUOUS",
        errorCode: error?.errorCode || "PUSH_DISPATCH_FAILED",
        safeErrorMessage: error?.safeErrorMessage || "Push dispatch failed"
      };
    },

    getCapabilities() {
      return { name: "PUSH", requiresExternalDependency: true, configured: isPushConfigured() };
    }
  };
}

export const pushChannel = createPushChannel();
