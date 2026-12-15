import db from "../../config/database.js";

export const inAppChannel = {
  async validate() {
    return { valid: true };
  },

  /**
   * delivery: { id, requestId, tenantId, organizationId, recipientUserId, rendered: {title, body, category, icon, imageUrl, entityType, entityId, deepLink, expiresAt} }
   * No external dependency - creates the row and marks the delivery succeeded.
   */
  async dispatch(delivery) {
    const { rendered } = delivery;
    // ON CONFLICT (delivery_id) DO NOTHING: defense in depth against a delivery job somehow
    // being processed twice concurrently (see migration 018) - one in-app row per delivery, ever.
    await db.query(
      `INSERT INTO in_app_notifications (
         tenant_id, organization_id, software_id, user_id, notification_request_id, delivery_id,
         title, body, category, icon, image_url, entity_type, entity_id, deep_link, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (delivery_id) DO NOTHING`,
      [
        delivery.tenantId,
        delivery.organizationId,
        delivery.softwareId ?? null,
        delivery.recipientUserId,
        delivery.requestId,
        delivery.id,
        rendered.title,
        rendered.body ?? null,
        rendered.category ?? null,
        rendered.icon ?? null,
        rendered.imageUrl ?? null,
        rendered.entityType ?? null,
        rendered.entityId ?? null,
        rendered.deepLink ?? null,
        rendered.expiresAt ?? null
      ]
    );
    return { success: true };
  },

  classifyError(error) {
    // In-App has no external dependency; any failure here is a bug/DB outage, not a
    // recipient/content problem, so treat as retryable rather than burning the delivery.
    return { errorClass: "RETRYABLE", errorCode: "IN_APP_WRITE_FAILED", safeErrorMessage: "Failed to persist in-app notification" };
  },

  getCapabilities() {
    return { name: "IN_APP", requiresExternalDependency: false, configured: true };
  }
};
