# Database

PostgreSQL is the durable source of truth. All internal identifiers are `BIGSERIAL`/`BIGINT`,
parsed as JS numbers (not strings) via `pg.types.setTypeParser(20, parseInt)` - matches the
Lead-Service convention already in use on this platform. External identifiers (FCM tokens, event
IDs, entity IDs) are `VARCHAR`, never coerced to BIGINT.

## Tables (17 total, migrations `001`-`028`)

| Table | Purpose |
|---|---|
| `notification_events` | Durable event intake. Unique on `(source_service, event_id)` and on `idempotency_key`. |
| `notification_event_policies` | Per event_code channel/aggregation/mandatory policy, scoped org > tenant > platform default. |
| `notification_requests` | One logical notification per recipient per event/digest/aggregation. |
| `notification_deliveries` | One row per channel per request. Carries `rendered_snapshot` (durable copy of rendered content for safe retry/redrive). |
| `notification_delivery_attempts` | Full attempt history: latency, error class/code, next_retry_at. |
| `notification_outbox` | Transactional outbox. `status`, `available_at`, claimed via `FOR UPDATE SKIP LOCKED`. |
| `in_app_notifications` | The in-app feed. Indexed for unread lookups per tenant/org/user. |
| `notification_devices` | Push tokens, one row per device, deactivated (not deleted) on invalid-token. |
| `notification_preferences` | Per-user channel/quiet-hours/digest preference, event or category scoped. |
| `notification_aggregation_groups` | Open/finalized short-window aggregation buckets (durable; Redis only schedules the finalize job). |
| `notification_digest_subscriptions` | Per-user digest frequency/timezone/channels. |
| `notification_schedules` | Durable scheduler queue (digest execution today; extensible to deferred notifications). |
| `notification_dlq_records` | One row per exhausted/terminal delivery, with redrive/resolve audit trail. |
| `notification_templates` | Template identity per event_code+channel, scoped org > tenant > platform. |
| `notification_template_versions` | DRAFT/PUBLISHED/ARCHIVED versions. A trigger blocks content mutation of PUBLISHED rows. |

## Notable constraints

- `notification_template_versions` has a `BEFORE UPDATE` trigger
  (`prevent_published_template_version_mutation`) that raises if a PUBLISHED version's
  `body_template`/`subject_template`/`title_template`/`variable_schema`/`channel_metadata` changes.
- Scope-precedence tables (`notification_event_policies`, `notification_templates`,
  `notification_preferences`) use a `COALESCE(tenant_id, -1)` unique index so exactly one
  platform-default row (both NULL) can exist per key alongside per-tenant/per-org overrides.
- `notification_aggregation_groups.bucket_key` has a unique index scoped to `WHERE finalized =
  FALSE` - only one open bucket can exist per (tenant, org, user, event, entity) at a time.

## Migration tooling

Raw `.sql` files under `database/migrations/`, named `NNN_description.sql` with a matching
`NNN_description_rollback.sql`. Applied/tracked via a `schema_migrations` table
(`scripts/migrate.js`, `scripts/rollback.js`) - mirrors the Lead-Service convention rather than
profile-service's untracked single-file style, since tracked migrations are safer for a service
with 17 tables.
