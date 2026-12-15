CREATE TABLE IF NOT EXISTS notification_events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  event_id VARCHAR(255) NOT NULL,
  event_code VARCHAR(255) NOT NULL,
  event_version INTEGER NOT NULL,
  source_service VARCHAR(100) NOT NULL,
  actor_user_id BIGINT,
  entity_type VARCHAR(100),
  entity_id VARCHAR(255),
  payload JSONB NOT NULL,
  idempotency_key VARCHAR(255),
  occurred_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status VARCHAR(30) NOT NULL DEFAULT 'RECEIVED'
    CHECK (status IN ('RECEIVED', 'PROCESSING', 'AGGREGATING', 'PROCESSED', 'IGNORED', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_events_source_event
  ON notification_events (source_service, event_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_events_idempotency_key
  ON notification_events (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notification_events_tenant_org_code
  ON notification_events (tenant_id, organization_id, event_code);

CREATE INDEX IF NOT EXISTS idx_notification_events_status_created
  ON notification_events (status, created_at);
