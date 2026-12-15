CREATE TABLE IF NOT EXISTS notification_preferences (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  event_code VARCHAR(255),
  category VARCHAR(100),
  email_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sms_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  whatsapp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  quiet_hours_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  quiet_hours_start TIME,
  quiet_hours_end TIME,
  timezone VARCHAR(100) NOT NULL DEFAULT 'UTC',
  digest_mode VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (digest_mode IN ('NONE', 'HOURLY', 'DAILY', 'WEEKLY')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_preferences_scope
  ON notification_preferences (
    tenant_id, organization_id, user_id, COALESCE(event_code, ''), COALESCE(category, '')
  );

CREATE INDEX IF NOT EXISTS idx_notification_preferences_user
  ON notification_preferences (tenant_id, organization_id, user_id);
