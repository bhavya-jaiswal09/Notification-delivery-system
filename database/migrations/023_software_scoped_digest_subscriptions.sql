-- Real functional gap found while building Digest Administration: notification_digest_
-- subscriptions has no software_id, and collectDigestEvents (digests.repository.js) sweeps
-- EVERY notification_events row for the tenant+org+user since last_sent_at with NO filter on
-- which product it came from. A user with just ONE CRM digest subscription (and no HRMS one)
-- would have their HRMS events swept into that CRM digest too - the exact cross-product leak
-- this platform has been closing everywhere else (feed/presence/preferences, migrations
-- 021/022). software_id is nullable (a cross-software digest is still representable via NULL,
-- matching every other software-scoping migration this session) but the digests admin/consumer
-- routes require it on create, same convention as migration 022's preferences fix.
ALTER TABLE notification_digest_subscriptions ADD COLUMN IF NOT EXISTS software_id VARCHAR(100);

DROP INDEX IF EXISTS uq_notification_digest_subscriptions_scope;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_digest_subscriptions_scope
  ON notification_digest_subscriptions (tenant_id, organization_id, user_id, COALESCE(software_id, ''), digest_code);

CREATE INDEX IF NOT EXISTS idx_notification_digest_subscriptions_software
  ON notification_digest_subscriptions (tenant_id, organization_id, user_id, software_id);
