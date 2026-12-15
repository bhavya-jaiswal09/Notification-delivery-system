CREATE TABLE IF NOT EXISTS notification_outbox (
  id BIGSERIAL PRIMARY KEY,
  aggregate_type VARCHAR(50) NOT NULL,
  aggregate_id BIGINT NOT NULL,
  event_type VARCHAR(100) NOT NULL,
  queue_name VARCHAR(100) NOT NULL,
  payload JSONB NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED')),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Publisher claims batches with: SELECT ... WHERE status='PENDING' AND available_at <= NOW() FOR UPDATE SKIP LOCKED
CREATE INDEX IF NOT EXISTS idx_notification_outbox_claim
  ON notification_outbox (status, available_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_notification_outbox_aggregate
  ON notification_outbox (aggregate_type, aggregate_id);
