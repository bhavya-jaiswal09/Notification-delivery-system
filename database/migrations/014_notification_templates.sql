CREATE TABLE IF NOT EXISTS notification_templates (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT,
  organization_id BIGINT,
  template_code VARCHAR(255) NOT NULL,
  event_code VARCHAR(255) NOT NULL,
  channel VARCHAR(20) NOT NULL CHECK (channel IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP', 'WEBHOOK')),
  current_published_version_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Scope precedence resolved in app code: organization override -> tenant override -> platform default.
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_templates_scope
  ON notification_templates (
    COALESCE(tenant_id, -1), COALESCE(organization_id, -1), event_code, channel
  );

CREATE INDEX IF NOT EXISTS idx_notification_templates_code
  ON notification_templates (template_code);
