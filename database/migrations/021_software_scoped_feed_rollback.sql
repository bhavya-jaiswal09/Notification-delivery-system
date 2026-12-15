DROP INDEX IF EXISTS idx_in_app_notifications_feed;
CREATE INDEX IF NOT EXISTS idx_in_app_notifications_feed
  ON in_app_notifications (tenant_id, organization_id, user_id, created_at DESC);

ALTER TABLE in_app_notifications DROP COLUMN IF EXISTS software_id;
ALTER TABLE notification_deliveries DROP COLUMN IF EXISTS software_id;
ALTER TABLE notification_requests DROP COLUMN IF EXISTS software_id;
ALTER TABLE notification_events DROP COLUMN IF EXISTS software_id;
