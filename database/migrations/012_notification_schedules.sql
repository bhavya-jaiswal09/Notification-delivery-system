CREATE TABLE IF NOT EXISTS notification_schedules (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  schedule_type VARCHAR(30) NOT NULL CHECK (schedule_type IN ('DIGEST', 'AGGREGATION_FINALIZE', 'DEFERRED_NOTIFICATION')),
  reference_id BIGINT,
  run_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CLAIMED', 'EXECUTED', 'FAILED', 'CANCELLED')),
  claimed_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Scheduler claims due rows with: WHERE status='PENDING' AND run_at <= NOW() FOR UPDATE SKIP LOCKED
CREATE INDEX IF NOT EXISTS idx_notification_schedules_due
  ON notification_schedules (run_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_notification_schedules_type_reference
  ON notification_schedules (schedule_type, reference_id);
