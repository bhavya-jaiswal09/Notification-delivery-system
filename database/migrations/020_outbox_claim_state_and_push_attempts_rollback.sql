DROP TABLE IF EXISTS notification_push_attempts;

DROP INDEX IF EXISTS idx_notification_outbox_stale_claims;
ALTER TABLE notification_outbox DROP COLUMN IF EXISTS claimed_at;

ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_status_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_status_check
  CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED'));
