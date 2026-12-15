-- Delivery-feedback sync (Option B from docs/phase-11-notification-email-handoff.md's own
-- decision record): notification_deliveries.status stops at SUCCEEDED the moment the Async
-- Email Service ACCEPTS a handoff - it never meant "delivered to the mailbox". These columns
-- add real downstream visibility (DELIVERED/BOUNCED/COMPLAINED/etc.) WITHOUT touching that
-- status column or its CHECK constraint - status still drives retry/DLQ/idempotent-reprocessing
-- logic exactly as before; email_outcome_* is purely additive read-model state populated by a
-- background poll (see emailOutcomeSync.service.js), never written by the dispatch path itself.
--
-- Enum values are an exact copy of the Email Service's own frozen email_messages.status list
-- (architecture.md §5: QUEUED -> PROCESSING -> RETRY_WAIT -> ACCEPTED -> DELIVERED /
-- PARTIALLY_DELIVERED; terminal: BOUNCED, COMPLAINED, FAILED_TERMINAL, CANCELLED, SUPPRESSED) -
-- plus one Notification-Service-local addition, DELIVERY_UNKNOWN, used only when this service
-- gives up polling (a genuine 404/scope-miss, or the row aged past the poll window) - never
-- invented as an Email Service value.
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS email_outcome_status VARCHAR(30)
  CHECK (email_outcome_status IN (
    'QUEUED', 'PROCESSING', 'RETRY_WAIT', 'ACCEPTED', 'DELIVERED', 'PARTIALLY_DELIVERED',
    'BOUNCED', 'COMPLAINED', 'FAILED_TERMINAL', 'CANCELLED', 'SUPPRESSED', 'DELIVERY_UNKNOWN'
  ));

ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS email_outcome_synced_at TIMESTAMPTZ;
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS email_outcome_resolved_at TIMESTAMPTZ;

-- Backs the sync job's own claim query: bounded to EMAIL deliveries that have actually been
-- handed off (SUCCEEDED, meaning a real external_reference/email_id exists) and have not yet
-- reached a terminal outcome - never a scan of the whole table.
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_email_outcome_pending
  ON notification_deliveries (channel, email_outcome_synced_at)
  WHERE channel = 'EMAIL' AND status = 'SUCCEEDED' AND email_outcome_resolved_at IS NULL;
