CREATE TABLE IF NOT EXISTS notification_digest_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  digest_code VARCHAR(255) NOT NULL,
  frequency VARCHAR(20) NOT NULL CHECK (frequency IN ('HOURLY', 'DAILY', 'WEEKLY')),
  timezone VARCHAR(100) NOT NULL DEFAULT 'UTC',
  preferred_time TIME,
  preferred_day_of_week SMALLINT CHECK (preferred_day_of_week BETWEEN 0 AND 6),
  enabled_channels JSONB NOT NULL DEFAULT '["IN_APP"]',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_digest_subscriptions_scope
  ON notification_digest_subscriptions (tenant_id, organization_id, user_id, digest_code);

CREATE INDEX IF NOT EXISTS idx_notification_digest_subscriptions_active
  ON notification_digest_subscriptions (active, frequency);
