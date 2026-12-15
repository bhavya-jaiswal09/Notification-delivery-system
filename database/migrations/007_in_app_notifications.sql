CREATE TABLE IF NOT EXISTS in_app_notifications (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  notification_request_id BIGINT NOT NULL REFERENCES notification_requests(id),
  delivery_id BIGINT NOT NULL REFERENCES notification_deliveries(id),
  title VARCHAR(255) NOT NULL,
  body TEXT,
  category VARCHAR(100),
  icon VARCHAR(255),
  image_url VARCHAR(500),
  entity_type VARCHAR(100),
  entity_id VARCHAR(255),
  deep_link VARCHAR(500),
  seen_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_in_app_notifications_feed
  ON in_app_notifications (tenant_id, organization_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_in_app_notifications_unread
  ON in_app_notifications (tenant_id, organization_id, user_id)
  WHERE read_at IS NULL AND dismissed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_in_app_notifications_category
  ON in_app_notifications (tenant_id, organization_id, user_id, category);
