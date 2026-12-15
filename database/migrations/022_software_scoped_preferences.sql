-- Preferences were tenant+org+user scoped only (see migration 021's own comment on the same
-- gap for the feed, fixed there but explicitly NOT extended to preferences at the time) - a
-- user turning PUSH off for CRM would silently turn it off for HRMS too, since both products
-- resolve against the exact same global preference row. software_id is captured from the same
-- trusted X-Software-Id header preferences.routes.js already receives (via trustedScope) but
-- never persisted. Nullable, like the feed's own software_id: a NULL-software preference row
-- is a genuine platform-wide default, never collapsed with a specific software's row.
ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS software_id VARCHAR(100);

-- The old unique index conflated "no software" and "any software" - replace it so
-- (tenant, org, user, software, event_code, category) is the real uniqueness key. Two
-- different software_ids for the same user/event_code/category are now able to coexist.
DROP INDEX IF EXISTS uq_notification_preferences_scope;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_preferences_scope
  ON notification_preferences (
    tenant_id, organization_id, user_id, COALESCE(software_id, ''),
    COALESCE(event_code, ''), COALESCE(category, '')
  );

CREATE INDEX IF NOT EXISTS idx_notification_preferences_software
  ON notification_preferences (tenant_id, organization_id, user_id, software_id);
