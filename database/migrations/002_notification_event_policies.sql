CREATE TABLE IF NOT EXISTS notification_event_policies (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT,
  organization_id BIGINT,
  event_code VARCHAR(255) NOT NULL,
  priority VARCHAR(20) NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW', 'NORMAL', 'HIGH', 'CRITICAL')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  email_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sms_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  whatsapp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  webhook_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  aggregation_mode VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (aggregation_mode IN ('NONE', 'WINDOW', 'DIGEST')),
  aggregation_window_seconds INTEGER,
  digest_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  send_push_when_foreground BOOLEAN NOT NULL DEFAULT FALSE,
  mandatory BOOLEAN NOT NULL DEFAULT FALSE,
  template_code VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Scope precedence resolved in app code: organization override -> tenant override -> platform default (tenant_id/organization_id NULL).
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_event_policies_scope
  ON notification_event_policies (
    COALESCE(tenant_id, -1), COALESCE(organization_id, -1), event_code
  );

CREATE INDEX IF NOT EXISTS idx_notification_event_policies_event_code
  ON notification_event_policies (event_code);
