-- (6) Outbox claim-state redesign: separates "claim the row" (short transaction, holds a
-- row lock only briefly) from "publish to Redis" (no open transaction/lock while waiting on
-- the network). A CLAIMED row that never reaches PUBLISHED (publisher crashed mid-flight)
-- is recovered by a stale-claim sweep that reverts it to PENDING for reclaiming - safe to
-- republish because the BullMQ jobId stays deterministic (see deliveryJobId()).
ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_status_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_status_check
  CHECK (status IN ('PENDING', 'CLAIMED', 'PUBLISHED', 'FAILED'));

ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_notification_outbox_stale_claims
  ON notification_outbox (claimed_at)
  WHERE status = 'CLAIMED';

-- (5) Per-device push outcome history: a PUSH delivery fans out to every active device for a
-- recipient and is considered SUCCEEDED if any one device accepts it - that's the right
-- business outcome, but it previously discarded which specific devices succeeded/failed and
-- why. This table keeps that detail for analytics/debugging without changing delivery-level
-- success semantics.
CREATE TABLE IF NOT EXISTS notification_push_attempts (
  id BIGSERIAL PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES notification_deliveries(id),
  delivery_attempt_id BIGINT REFERENCES notification_delivery_attempts(id),
  device_id VARCHAR(255) NOT NULL,
  push_token VARCHAR(500) NOT NULL,
  success BOOLEAN NOT NULL,
  error_class VARCHAR(20) CHECK (error_class IN ('RETRYABLE', 'TERMINAL', 'AMBIGUOUS')),
  error_code VARCHAR(100),
  external_reference VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notification_push_attempts_delivery_id
  ON notification_push_attempts (delivery_id);
