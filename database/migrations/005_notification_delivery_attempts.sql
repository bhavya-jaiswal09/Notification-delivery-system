CREATE TABLE IF NOT EXISTS notification_delivery_attempts (
  id BIGSERIAL PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES notification_deliveries(id),
  attempt_number INTEGER NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  success BOOLEAN,
  retryable BOOLEAN,
  error_class VARCHAR(20) CHECK (error_class IN ('RETRYABLE', 'TERMINAL', 'AMBIGUOUS')),
  error_code VARCHAR(100),
  safe_error_message TEXT,
  latency_ms INTEGER,
  next_retry_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_delivery_id
  ON notification_delivery_attempts (delivery_id, attempt_number);

CREATE INDEX IF NOT EXISTS idx_notification_delivery_attempts_next_retry
  ON notification_delivery_attempts (next_retry_at)
  WHERE next_retry_at IS NOT NULL;
