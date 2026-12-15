import { CHANNELS } from "./channel.interface.js";
import { inAppChannel } from "./in-app/inApp.channel.js";
import { pushChannel } from "./push/push.channel.js";
import { emailChannel } from "./email/email.channel.js";
import { smsChannel } from "./future/sms.channel.js";
import { whatsappChannel } from "./future/whatsapp.channel.js";
import { webhookChannel } from "./webhook/webhook.channel.js";

const registry = new Map([
  [CHANNELS.IN_APP, inAppChannel],
  [CHANNELS.PUSH, pushChannel],
  [CHANNELS.EMAIL, emailChannel],
  [CHANNELS.SMS, smsChannel],
  [CHANNELS.WHATSAPP, whatsappChannel],
  [CHANNELS.WEBHOOK, webhookChannel]
]);

/** Central resolution point - orchestration/workers must never branch on channel string directly. */
export function getChannelAdapter(channel) {
  const adapter = registry.get(channel);
  if (!adapter) {
    throw new Error(`No channel adapter registered for: ${channel}`);
  }
  return adapter;
}

export function listChannelCapabilities() {
  return [...registry.values()].map((adapter) => adapter.getCapabilities());
}
