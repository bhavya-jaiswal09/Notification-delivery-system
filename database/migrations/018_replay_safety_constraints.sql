-- Reliability hardening (H2): durable uniqueness so per-recipient planning can be replayed
-- safely after any crash/retry without duplicating requests, deliveries, or in-app rows.

-- One request per (event, recipient) for direct event-driven planning. NULL event_id covers
-- aggregation/digest-originated requests, which are guarded by their own mechanisms
-- (aggregation_groups.finalized flag + lock; digest replay-safety is a separate follow-up -
-- see docs/reliability-hardening.md).
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_requests_event_recipient
  ON notification_requests (event_id, recipient_user_id)
  WHERE event_id IS NOT NULL;

-- One delivery per (request, channel) - lets retry "fill in" a missing channel without
-- ever re-creating a channel that already has a delivery row.
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_deliveries_request_channel
  ON notification_deliveries (request_id, channel);

-- Defense in depth: even if two workers somehow raced the same delivery job, only one
-- in-app row can ever exist for it.
CREATE UNIQUE INDEX IF NOT EXISTS uq_in_app_notifications_delivery_id
  ON in_app_notifications (delivery_id);
