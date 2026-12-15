DROP INDEX IF EXISTS uq_notification_events_idempotency_key_scoped;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_events_idempotency_key
  ON notification_events (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

DROP INDEX IF EXISTS uq_notification_requests_schedule_recipient;
ALTER TABLE notification_requests DROP COLUMN IF EXISTS schedule_id;
