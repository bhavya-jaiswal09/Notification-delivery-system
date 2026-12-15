-- (1) Digest replay safety: ties a digest-generated request to the specific
-- notification_schedules row that produced it (one schedule row = one run), not just the
-- long-lived subscription. event_id-based replay protection (migration 018) doesn't cover
-- digest requests since their event_id is always NULL.
ALTER TABLE notification_requests ADD COLUMN IF NOT EXISTS schedule_id BIGINT
  REFERENCES notification_schedules(id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_requests_schedule_recipient
  ON notification_requests (schedule_id, recipient_user_id)
  WHERE schedule_id IS NOT NULL;

-- (2) Idempotency-Key uniqueness was global - two different tenants using the same key
-- string (e.g. both following the "event_code:entity_id:recipient_id" convention with
-- coincidentally identical values) could collide. Scope it per tenant+org+source_service.
DROP INDEX IF EXISTS uq_notification_events_idempotency_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_events_idempotency_key_scoped
  ON notification_events (tenant_id, organization_id, source_service, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
