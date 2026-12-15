CREATE TABLE IF NOT EXISTS notification_template_versions (
  id BIGSERIAL PRIMARY KEY,
  template_id BIGINT NOT NULL REFERENCES notification_templates(id),
  version_number INTEGER NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  subject_template TEXT,
  title_template TEXT,
  body_template TEXT NOT NULL,
  variable_schema JSONB NOT NULL DEFAULT '{}',
  -- For EMAIL: a content-model reference only (e.g. {"content_type": "html", "layout": "default"}).
  -- Notification Service never renders/sends SMTP; this is handed to the future Email Service as-is.
  channel_metadata JSONB NOT NULL DEFAULT '{}',
  created_by BIGINT,
  published_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_template_versions_number
  ON notification_template_versions (template_id, version_number);

CREATE INDEX IF NOT EXISTS idx_notification_template_versions_published
  ON notification_template_versions (template_id, status)
  WHERE status = 'PUBLISHED';

ALTER TABLE notification_templates
  ADD CONSTRAINT fk_notification_templates_current_published_version
  FOREIGN KEY (current_published_version_id) REFERENCES notification_template_versions(id);
