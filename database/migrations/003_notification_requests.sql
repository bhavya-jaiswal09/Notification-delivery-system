CREATE TABLE IF NOT EXISTS notification_requests (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  recipient_user_id BIGINT NOT NULL,
  event_id BIGINT REFERENCES notification_events(id),
  event_code VARCHAR(255) NOT NULL,
  aggregation_group_id BIGINT,
  digest_subscription_id BIGINT,
  priority VARCHAR(20) NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW', 'NORMAL', 'HIGH', 'CRITICAL')),
  entity_type VARCHAR(100),
  entity_id VARCHAR(255),
  data JSONB NOT NULL DEFAULT '{}',
  status VARCHAR(30) NOT NULL DEFAULT 'CREATED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notification_requests_tenant_org_recipient
  ON notification_requests (tenant_id, organization_id, recipient_user_id);

CREATE INDEX IF NOT EXISTS idx_notification_requests_event_id
  ON notification_requests (event_id);

CREATE INDEX IF NOT EXISTS idx_notification_requests_created_at
  ON notification_requests (created_at);
