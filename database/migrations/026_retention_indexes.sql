-- Supporting indexes for the retention/cleanup job (src/modules/retention/). Every retention
-- delete is a bounded, batched age-based scan - these indexes keep each batch cheap regardless
-- of table size, the same "cheap by design" bar the rest of this service's periodic jobs
-- (outbox stale-claim sweep, queue-health gauges) already hold themselves to.
CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_created_at
  ON notification_delivery_attempts (created_at);

CREATE INDEX IF NOT EXISTS idx_notification_push_attempts_created_at
  ON notification_push_attempts (created_at);

-- Retention keys off resolved_at (RESOLVED + retention window), distinct from the existing
-- (status, created_at) index which backs the DLQ list view's own "open records, newest first"
-- query.
CREATE INDEX IF NOT EXISTS idx_notification_dlq_records_resolved_at
  ON notification_dlq_records (resolved_at)
  WHERE status = 'RESOLVED';

-- Two distinct retention rules for in_app_notifications (read vs never-read - see
-- retention.service.js) need two distinct partial indexes to stay cheap for both.
CREATE INDEX IF NOT EXISTS idx_in_app_notifications_read_at
  ON in_app_notifications (read_at)
  WHERE read_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_in_app_notifications_unread_created_at
  ON in_app_notifications (created_at)
  WHERE read_at IS NULL;
