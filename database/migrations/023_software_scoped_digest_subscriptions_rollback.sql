DROP INDEX IF EXISTS idx_notification_digest_subscriptions_software;
DROP INDEX IF EXISTS uq_notification_digest_subscriptions_scope;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_digest_subscriptions_scope
  ON notification_digest_subscriptions (tenant_id, organization_id, user_id, digest_code);

ALTER TABLE notification_digest_subscriptions DROP COLUMN IF EXISTS software_id;
