CREATE TABLE IF NOT EXISTS notification_deliveries (
  id BIGSERIAL PRIMARY KEY,
  request_id BIGINT NOT NULL REFERENCES notification_requests(id),
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  recipient_user_id BIGINT NOT NULL,
  channel VARCHAR(20) NOT NULL CHECK (channel IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP', 'WEBHOOK')),
  status VARCHAR(30) NOT NULL DEFAULT 'CREATED' CHECK (status IN (
    'CREATED', 'QUEUED', 'PROCESSING', 'ACCEPTED', 'SUCCEEDED',
    'RETRY_WAIT', 'SUPPRESSED', 'FAILED_TERMINAL', 'DLQ'
  )),
  suppression_reason VARCHAR(100),
  template_id BIGINT,
  template_version_id BIGINT,
  external_reference VARCHAR(255),
  accepted_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_request_id
  ON notification_deliveries (request_id);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_recipient
  ON notification_deliveries (tenant_id, organization_id, recipient_user_id, channel);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status
  ON notification_deliveries (status, created_at);
