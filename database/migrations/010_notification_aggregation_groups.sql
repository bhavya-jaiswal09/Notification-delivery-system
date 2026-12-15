CREATE TABLE IF NOT EXISTS notification_aggregation_groups (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  recipient_user_id BIGINT NOT NULL,
  event_code VARCHAR(255) NOT NULL,
  entity_type VARCHAR(100),
  entity_id VARCHAR(255),
  bucket_key VARCHAR(500) NOT NULL,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  window_ends_at TIMESTAMPTZ NOT NULL,
  event_ids JSONB NOT NULL DEFAULT '[]',
  event_count INTEGER NOT NULL DEFAULT 0,
  finalized BOOLEAN NOT NULL DEFAULT FALSE,
  finalized_at TIMESTAMPTZ,
  resulting_request_id BIGINT REFERENCES notification_requests(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_aggregation_groups_open_bucket
  ON notification_aggregation_groups (bucket_key)
  WHERE finalized = FALSE;

CREATE INDEX IF NOT EXISTS idx_notification_aggregation_groups_window_ends
  ON notification_aggregation_groups (window_ends_at)
  WHERE finalized = FALSE;
