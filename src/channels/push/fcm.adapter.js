import admin from "firebase-admin";
import { env, isPushConfigured } from "../../config/env.js";
import { logger } from "../../config/logger.js";

let app;

function getApp() {
  if (!isPushConfigured()) return null;
  if (!app) {
    app = admin.initializeApp(
      {
        credential: admin.credential.cert({
          projectId: env.fcmProjectId,
          clientEmail: env.fcmClientEmail,
          privateKey: env.fcmPrivateKey
        })
      },
      "notification-service-fcm"
    );
  }
  return app;
}

const PERMANENT_TOKEN_ERROR_CODES = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered"
]);

const RETRYABLE_ERROR_CODES = new Set([
  "messaging/internal-error",
  "messaging/server-unavailable",
  "messaging/quota-exceeded",
  "messaging/unavailable"
]);

/**
 * Sends a single push message. Returns a normalized result - never throws for expected
 * FCM-side failures (permanently invalid token, transient outage); throws only for
 * genuine adapter misconfiguration/programmer error.
 */
export async function sendPushMessage({ pushToken, title, body, data }) {
  const fcmApp = getApp();
  if (!fcmApp) {
    return {
      success: false,
      errorClass: "TERMINAL",
      errorCode: "CHANNEL_NOT_CONFIGURED",
      safeErrorMessage: "FCM credentials are not configured"
    };
  }

  try {
    const messageId = await admin.messaging(fcmApp).send({
      token: pushToken,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)]))
    });
    return { success: true, externalReference: messageId };
  } catch (error) {
    const code = error?.errorInfo?.code || error?.code || "unknown";
    logger.warn({ code, message: error.message }, "FCM send failed");

    if (PERMANENT_TOKEN_ERROR_CODES.has(code)) {
      return {
        success: false,
        errorClass: "TERMINAL",
        errorCode: "PUSH_TOKEN_INVALID",
        safeErrorMessage: "Push token is permanently invalid or unregistered",
        tokenInvalid: true
      };
    }
    if (RETRYABLE_ERROR_CODES.has(code)) {
      return {
        success: false,
        errorClass: "RETRYABLE",
        errorCode: code,
        safeErrorMessage: "Temporary FCM delivery failure"
      };
    }
    return {
      success: false,
      errorClass: "AMBIGUOUS",
      errorCode: code,
      safeErrorMessage: "Unrecognized FCM error"
    };
  }
}
