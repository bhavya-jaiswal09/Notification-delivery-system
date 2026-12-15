-- Real WEBHOOK channel (was a placeholder - src/channels/future/webhook.channel.js always
-- returned CHANNEL_NOT_IMPLEMENTED, and resolveEffectiveChannels() never even considered it).
-- A webhook endpoint is an integration-level target (event -> third-party URL), never a
-- personal per-user destination, so it lives in its own table rather than notification_devices
-- or notification_preferences.
--
-- Resolution tier: an exact event_code match wins over a tenant/org(/software)-wide wildcard
-- (event_code IS NULL matches every event) - same "most specific wins" convention as
-- eventPolicyResolver.js/templateResolver.js, just one axis (event_code) instead of scope tier,
-- because a webhook endpoint is always tenant+organization scoped (an integration always
-- belongs to one company's account, never a PLATFORM-wide default).
CREATE TABLE IF NOT EXISTS notification_webhook_endpoints (
  id BIGSERIAL PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  organization_id BIGINT NOT NULL,
  software_id VARCHAR(100),
  event_code VARCHAR(150),
  url TEXT NOT NULL,
  -- AES-256-GCM ciphertext (iv:authTag:ciphertext, base64) - see src/utils/secretEncryption.js.
  -- The plaintext signing secret is NEVER stored, NEVER returned by any read API, and NEVER
  -- logged - only used in-process at dispatch time to compute the HMAC signature.
  signing_secret_encrypted TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 60000),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One endpoint per (tenant, organization, software tier, event_code tier) - matches the
-- COALESCE-based uniqueness convention already used for digest subscriptions (migration 023)
-- and preferences (migration 022).
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_webhook_endpoints_scope
  ON notification_webhook_endpoints (tenant_id, organization_id, COALESCE(software_id, ''), COALESCE(event_code, ''));

CREATE INDEX IF NOT EXISTS idx_notification_webhook_endpoints_lookup
  ON notification_webhook_endpoints (tenant_id, organization_id, active)
  WHERE active = TRUE;
