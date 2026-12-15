CREATE TABLE IF NOT EXISTS notification_devices (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  device_id VARCHAR(255) NOT NULL,
  platform VARCHAR(20) NOT NULL CHECK (platform IN ('ANDROID', 'IOS', 'WEB')),
  push_token VARCHAR(500) NOT NULL,
  app_code VARCHAR(100),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_devices_user_device
  ON notification_devices (tenant_id, organization_id, user_id, device_id);

CREATE INDEX IF NOT EXISTS idx_notification_devices_active_user
  ON notification_devices (tenant_id, organization_id, user_id)
  WHERE active = TRUE;

CREATE INDEX IF NOT EXISTS idx_notification_devices_push_token
  ON notification_devices (push_token);
