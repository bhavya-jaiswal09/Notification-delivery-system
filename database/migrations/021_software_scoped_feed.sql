-- Notifications were tenant+org+user scoped only, with no software dimension anywhere in
-- the schema - a lead-assigned (CRM) notification and a leave-approved (HRMS) notification
-- for the same user in the same org were indistinguishable, so a per-product feed (e.g. the
-- CRM Topbar bell) could not help but show both. software_id is captured at event ingestion
-- time from the trusted X-Software-Id header (already parsed by trustedScope.js, just never
-- persisted anywhere) and carried through request -> delivery -> in-app row so the feed can
-- be filtered per product. Nullable throughout: a platform-wide/cross-software notification
-- (if one is ever needed) is still representable as software_id IS NULL.
ALTER TABLE notification_events ADD COLUMN IF NOT EXISTS software_id VARCHAR(100);
ALTER TABLE notification_requests ADD COLUMN IF NOT EXISTS software_id VARCHAR(100);
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS software_id VARCHAR(100);
ALTER TABLE in_app_notifications ADD COLUMN IF NOT EXISTS software_id VARCHAR(100);

-- The feed's primary access pattern gains a software_id filter - extend the existing index.
DROP INDEX IF EXISTS idx_in_app_notifications_feed;
CREATE INDEX IF NOT EXISTS idx_in_app_notifications_feed
  ON in_app_notifications (tenant_id, organization_id, user_id, software_id, created_at DESC);
