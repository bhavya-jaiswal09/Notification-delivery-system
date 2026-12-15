/**
 * Extracts the distinct recipient user IDs declared on the inbound event payload.
 * Notification Service does not invent recipients - the source event is authoritative.
 */
export function resolveRecipients(eventPayload) {
  const recipients = Array.isArray(eventPayload?.recipients) ? eventPayload.recipients : [];
  const userIds = recipients
    .map((r) => r.user_id)
    .filter((id) => Number.isInteger(id) && id > 0);
  return [...new Set(userIds)];
}
