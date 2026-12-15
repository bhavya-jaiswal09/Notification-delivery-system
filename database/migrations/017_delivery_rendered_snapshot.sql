-- Durable snapshot of the rendered channel content at delivery-creation time, so retries
-- (BullMQ redelivery of the same job) and manual DLQ redrive never need to re-render from a
-- template that may have changed since, and never lose content if the job payload is gone.
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS rendered_snapshot JSONB;
