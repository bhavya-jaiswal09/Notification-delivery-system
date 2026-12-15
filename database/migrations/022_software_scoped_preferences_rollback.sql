DROP INDEX IF EXISTS idx_notification_preferences_software;
DROP INDEX IF EXISTS uq_notification_preferences_scope;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_preferences_scope
  ON notification_preferences (
    tenant_id, organization_id, user_id, COALESCE(event_code, ''), COALESCE(category, '')
  );

ALTER TABLE notification_preferences DROP COLUMN IF EXISTS software_id;
