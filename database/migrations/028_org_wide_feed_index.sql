-- Tenant/company-owner sessions now read an organization-wide aggregate feed (no user_id
-- predicate) - see notifications.repository.js's listInAppNotifications/getUnreadCount and
-- notifications.routes.js. The existing idx_in_app_notifications_feed index leads with
-- user_id ahead of software_id/created_at, so an org-wide query (no user_id) can only use its
-- first two columns. This index matches the org-wide query's actual predicate + sort column
-- (id, not created_at - see listInAppNotifications's ORDER BY) directly.
CREATE INDEX IF NOT EXISTS idx_in_app_notifications_org_feed
  ON in_app_notifications (tenant_id, organization_id, software_id, id DESC);
