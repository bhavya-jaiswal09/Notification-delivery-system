import { resolveEventPolicy } from "./eventPolicyResolver.js";
import { resolveUserPreference, resolveEffectiveChannels, isWithinQuietHours } from "./preferenceResolver.js";
import { resolvePushSuppression } from "./presenceResolver.js";
import { resolveTemplate, validateTemplateVariables, renderTemplateString } from "./templateResolver.js";
import { planDelivery } from "./deliveryPlanner.js";
import { createRequestWithDeliveries } from "../modules/notifications/notifications.repository.js";
import { enterAggregationBucket } from "../modules/aggregation/aggregation.service.js";
import { resolveWebhookEndpoint } from "../modules/webhooks/webhookEndpoints.repository.js";
import { logger } from "../config/logger.js";

const NON_AGGREGATABLE_EVENT_PREFIXES = ["otp.", "security.", "payment.payment_failed"];

function isCriticalEvent(eventCode, policy) {
  return policy.priority === "CRITICAL" || NON_AGGREGATABLE_EVENT_PREFIXES.some((p) => eventCode.startsWith(p));
}

function humanizeEventCode(eventCode) {
  return eventCode.split(".").join(" ").replace(/_/g, " ");
}

function renderChannelContent(channel, template, data, eventCode) {
  if (!template) {
    // No published template for this event/channel: safe generic fallback, never "undefined".
    return {
      title: humanizeEventCode(eventCode),
      body: undefined,
      data
    };
  }
  validateTemplateVariables(template.variable_schema, data);
  return {
    title: renderTemplateString(template.title_template, data),
    body: template.body_template ? renderTemplateString(template.body_template, data) : undefined,
    data
  };
}

/** domain.entity.action -> domain_entity_action, the Asynchronous Email Service's
 * template_code format (see its TEMPLATE_CODE_RE) - used only as a fallback default when
 * no explicit override is configured. */
function defaultAsyncEmailTemplateCode(eventCode) {
  return eventCode.replace(/\./g, "_");
}

function findRecipientContact(payload, recipientUserId) {
  const recipients = Array.isArray(payload?.recipients) ? payload.recipients : [];
  return recipients.find((r) => r.user_id === recipientUserId) || null;
}

/**
 * EMAIL is intentionally NOT rendered here - the Asynchronous Email Service owns its own
 * template system and rendering (see docs/bff-integration-report.md and
 * src/channels/email/email.channel.js). This builds the pass-through payload it expects:
 * template_code + raw data + the recipient's actual address (which notification-service has
 * no directory of its own for - it only exists if the event producer included it).
 *
 * Returns { suppressed: true, suppressionReason } instead of throwing when email can't be
 * planned (no address, no template code available) - a missing capability is not a failure,
 * it's a state the delivery should durably record.
 */
function planEmailContent({ template, data, eventCode, contact, actorUserId }) {
  if (!contact?.email) {
    return { suppressed: true, suppressionReason: "NO_RECIPIENT_EMAIL" };
  }
  const templateCode = template?.channel_metadata?.async_email_template_code || defaultAsyncEmailTemplateCode(eventCode);
  return {
    rendered: {
      templateCode,
      data,
      recipientEmail: contact.email,
      recipientName: contact.name || null,
      // The email service's X-User-Id means "who triggered this" (the actor), not the
      // recipient - only set when a real person triggered the event (SERVICE actor omits it).
      actorUserId: actorUserId ?? null
    }
  };
}

/**
 * Suppressed (never throws) exactly like planEmailContent when there is nothing to send to -
 * "no webhook endpoint configured for this tenant/org/event" is an expected, common state
 * (most tenants never configure one), not a failure. Checked again, live, at actual dispatch
 * time (webhook.channel.js) rather than trusting this planning-time snapshot - this call exists
 * purely to avoid creating an outbox row + queue job that would always fail the same way for a
 * tenant that has never configured any webhook integration.
 */
async function planWebhookContent({ tenantId, organizationId, softwareId, eventCode, data }) {
  const endpoint = await resolveWebhookEndpoint({ tenantId, organizationId, softwareId, eventCode });
  if (!endpoint) {
    return { suppressed: true, suppressionReason: "NO_WEBHOOK_ENDPOINT_CONFIGURED" };
  }
  return { rendered: { data } };
}

/**
 * Plans and durably persists (via the transactional outbox) the notification for ONE
 * recipient of ONE event. Returns null when nothing was created (suppressed by
 * preferences/aggregation/digest - not an error).
 *
 * `isPrimaryRecipient` (default true - every caller except the multi-recipient dispatch loop
 * has exactly one recipient) gates WEBHOOK specifically: notification_requests/
 * notification_deliveries are modeled one-row-per-recipient (recipient_user_id NOT NULL), but a
 * webhook is an integration-level notification about the EVENT, not about any one recipient -
 * firing it once per recipient on a multi-recipient event (e.g. a lead reassigned to 3 users)
 * would call the same third-party endpoint 3 times for what is, from the integration's point of
 * view, one occurrence. Rather than changing the schema to allow a recipient-less request (a
 * much larger change), WEBHOOK is attached only to whichever recipient the dispatch worker
 * resolves first for that event - see dispatchWorker.js's own comment at the call site.
 */
export async function planAndPersistForRecipient({ event, recipientUserId, isPrimaryRecipient = true }) {
  const { tenant_id: tenantId, organization_id: organizationId, software_id: softwareId, event_code: eventCode, payload } = event;

  const policy = await resolveEventPolicy({ tenantId, organizationId, eventCode });
  if (!policy.enabled) {
    logger.debug({ eventCode }, "Policy disabled - event ignored for this scope");
    return null;
  }

  const preference = await resolveUserPreference({
    tenantId,
    organizationId,
    softwareId,
    userId: recipientUserId,
    eventCode,
    category: policy.template_code || null
  });

  const critical = isCriticalEvent(eventCode, policy);

  if (!critical && policy.aggregation_mode === "WINDOW") {
    await enterAggregationBucket({
      tenantId,
      organizationId,
      recipientUserId,
      eventCode,
      entityType: event.entity_type,
      entityId: event.entity_id,
      eventDbId: event.id,
      windowSeconds: policy.aggregation_window_seconds
    });
    return { deferred: "AGGREGATION_WINDOW" };
  }

  if (!critical && policy.digest_eligible && preference.digest_mode !== "NONE") {
    // Digest scheduler collects durable notification_events directly - nothing to persist now.
    return { deferred: "DIGEST" };
  }

  let channels = resolveEffectiveChannels({ policy, preference });
  if (channels.length === 0) {
    logger.debug({ eventCode, recipientUserId }, "No channels effective after preference resolution");
    return null;
  }

  const inQuietHours = isWithinQuietHours(preference);
  if (inQuietHours && !policy.mandatory) {
    // Quiet hours suppress PUSH/EMAIL/SMS/WHATSAPP, never IN_APP (durable feed stays
    // available) or WEBHOOK (not a personal channel - see resolveEffectiveChannels's own
    // comment; a recipient's own do-not-disturb window has no meaning for a third-party
    // integration endpoint).
    channels = channels.filter((c) => c === "IN_APP" || c === "WEBHOOK");
    if (channels.length === 0) return null;
  }

  const channelPlans = [];
  for (const channel of channels) {
    if (channel === "WEBHOOK") {
      if (!isPrimaryRecipient) continue; // see this function's own doc comment - fires once per event, not once per recipient
      const webhookPlan = await planWebhookContent({ tenantId, organizationId, softwareId, eventCode, data: payload.data || {} });
      if (webhookPlan.suppressed) {
        channelPlans.push({ channel, suppressed: true, suppressionReason: webhookPlan.suppressionReason, rendered: {} });
      } else {
        channelPlans.push({ channel, rendered: webhookPlan.rendered, templateId: null, templateVersionId: null });
      }
      continue;
    }

    const template = await resolveTemplate({ tenantId, organizationId, eventCode, channel });

    if (channel === "EMAIL") {
      const emailPlan = planEmailContent({
        template,
        data: payload.data || {},
        eventCode,
        contact: findRecipientContact(payload, recipientUserId),
        actorUserId: event.actor_user_id
      });
      if (emailPlan.suppressed) {
        channelPlans.push({ channel, suppressed: true, suppressionReason: emailPlan.suppressionReason, rendered: {} });
        continue;
      }
      channelPlans.push({
        channel,
        rendered: emailPlan.rendered,
        templateId: template?.template_id ?? null,
        templateVersionId: template?.id ?? null
      });
      continue;
    }

    const rendered = renderChannelContent(channel, template, payload.data || {}, eventCode);
    const plan = await planDelivery({
      channel,
      tenantId,
      organizationId,
      softwareId,
      recipientUserId,
      policy,
      rendered,
      template
    });
    channelPlans.push(plan);
  }

  const { request, deliveries } = await createRequestWithDeliveries({
    tenantId,
    organizationId,
    softwareId,
    recipientUserId,
    eventId: event.id,
    eventCode,
    priority: policy.priority,
    entityType: event.entity_type,
    entityId: event.entity_id,
    data: payload.data || {},
    channels: channelPlans
  });

  return { request, deliveries };
}
