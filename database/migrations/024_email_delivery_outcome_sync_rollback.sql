DROP INDEX IF EXISTS idx_notification_deliveries_email_outcome_pending;
ALTER TABLE notification_deliveries DROP COLUMN IF EXISTS email_outcome_resolved_at;
ALTER TABLE notification_deliveries DROP COLUMN IF EXISTS email_outcome_synced_at;
ALTER TABLE notification_deliveries DROP COLUMN IF EXISTS email_outcome_status;
