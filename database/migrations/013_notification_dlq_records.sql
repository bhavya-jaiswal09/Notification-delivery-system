CREATE TABLE IF NOT EXISTS notification_dlq_records (
  id BIGSERIAL PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES notification_deliveries(id),
  channel VARCHAR(20) NOT NULL,
  failure_code VARCHAR(100),
  failure_category VARCHAR(20) CHECK (failure_category IN ('RETRYABLE', 'TERMINAL', 'AMBIGUOUS')),
  last_error_safe TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  first_failed_at TIMESTAMPTZ NOT NULL,
  last_failed_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'REDRIVEN', 'RESOLVED')),
  redrive_count INTEGER NOT NULL DEFAULT 0,
  last_redrive_at TIMESTAMPTZ,
  redriven_by BIGINT,
  resolution_note TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notification_dlq_records_delivery_id
  ON notification_dlq_records (delivery_id);

CREATE INDEX IF NOT EXISTS idx_notification_dlq_records_status
  ON notification_dlq_records (status, created_at);
