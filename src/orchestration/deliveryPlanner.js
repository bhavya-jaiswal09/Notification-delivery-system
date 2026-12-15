import { resolvePushSuppression } from "./presenceResolver.js";

/**
 * Decides the per-channel delivery record shape before it's persisted: whether PUSH
 * should be suppressed for foreground presence, and attaches the resolved template ids.
 */
export async function planDelivery({ channel, tenantId, organizationId, softwareId, recipientUserId, policy, rendered, template }) {
  const base = {
    channel,
    rendered,
    templateId: template?.template_id ?? null,
    templateVersionId: template?.id ?? null
  };

  if (channel !== "PUSH") {
    return base;
  }

  const suppression = await resolvePushSuppression({
    tenantId,
    organizationId,
    softwareId,
    userId: recipientUserId,
    sendPushWhenForeground: policy.send_push_when_foreground
  });

  if (suppression.suppressed) {
    return { ...base, suppressed: true, suppressionReason: suppression.reason };
  }
  return base;
}
