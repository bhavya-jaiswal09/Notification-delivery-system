# Retention / Cleanup Policy

## Policy

| Data | Retention | Counted from | Env var |
|---|---|---|---|
| `notification_events` | 90 days | `created_at` | `RETENTION_EVENTS_DAYS` |
| `notification_delivery_attempts` | 90 days | `created_at` | `RETENTION_DELIVERY_ATTEMPTS_DAYS` |
| `notification_push_attempts` (per-device push results) | 90 days | `created_at` | shares `RETENTION_DELIVERY_ATTEMPTS_DAYS` - it's the same kind of per-attempt detail row, just PUSH-specific (migration 020) |
| **Analytics raw rows** (`notification_requests`, `notification_deliveries`) | 90 days | `created_at` | `RETENTION_ANALYTICS_RAW_DAYS` |
| Read in-app notifications | 180 days | `read_at` | `RETENTION_READ_NOTIFICATIONS_DAYS` |
| Unread in-app notifications *(addition - see below)* | 365 days | `created_at` | `RETENTION_UNREAD_NOTIFICATIONS_DAYS` |
| `notification_dlq_records` | until resolved, **+ 30 days** | `resolved_at` (OPEN/REDRIVEN are never auto-deleted, regardless of age) | `RETENTION_DLQ_AFTER_RESOLUTION_DAYS` |

Matches the example policy given for this work exactly on every row that example named. Two
additions beyond it, both real gaps the example left open, both configurable and documented
here rather than silently assumed:

- **"Analytics raw rows"** - the example named this category but this schema has no separate
  pre-aggregated analytics table to apply it to (every admin analytics view queries
  `notification_requests`/`notification_deliveries` directly - see
  `src/modules/analytics/analytics.repository.js`). Mapped to those two tables.
- **Unread notifications** - the example only specified a retention for *read* notifications. A
  notification that's never read would otherwise never be deleted at all under a literal
  reading of the example. Given a longer, separate default (365 days from `created_at`) so an
  ignored feed item still eventually clears, without being nearly as aggressive as the 180-day
  read-and-done case.

## Why deletion order matters (and is enforced, not assumed)

None of this schema's foreign keys are `ON DELETE CASCADE` (checked directly in the
migrations, not assumed) - `notification_deliveries.request_id`, `notification_delivery_
attempts.delivery_id`, `notification_dlq_records.delivery_id`, `in_app_notifications.delivery_id
/notification_request_id`, `notification_push_attempts.delivery_id/delivery_attempt_id`,
`notification_requests.event_id` are all plain `REFERENCES` (RESTRICT by default). A retention
job that deleted a parent before its children would hit a live FK violation; deleting a parent
before a **longer-retained** child (an unresolved DLQ record, or a read notification kept 180d
against a 90d delivery retention) would either violate the FK or silently orphan data a
surviving child still needs.

`src/modules/retention/retention.service.js`'s `runRetentionCleanup()` runs every table in
strict dependency order, leaves-first:

```
in_app_notifications (read + unread rules)
        v
notification_push_attempts
        v
notification_dlq_records (resolved + retention only)
        v
notification_delivery_attempts
        v
notification_deliveries  --\
        v                    NOT EXISTS checks against every table above -
notification_requests    --/  a row is skipped, never force-deleted, while
        v                    any dependent (of ANY age, from ANY retention rule)
notification_events         still references it
```

Every step is independently batched (`RETENTION_BATCH_SIZE`, default 5000 rows/statement, looped
until nothing more matches) - a large backlog on one table never holds one long transaction/lock
that blocks the others, the same bar the outbox publisher's own batching already holds itself
to. A single step's failure is logged and skipped, not fatal to the rest of the run.

## Running it

- **Scheduled**: the existing `scheduler.runner.js` loop (already ticking every 30s for digest/
  aggregation/email-outcome-sync work) calls `maybeRunRetentionCleanup()` every tick, which is a
  near-free no-op except once every `RETENTION_INTERVAL_HOURS` (default 24h) - no new PM2 app,
  reusing the existing periodic-housekeeping process (same precedent as the email-outcome-sync
  feature).
- **On demand**: `POST /internal/retention/status` / `/internal/retention/run` (Super Admin,
  platform-wide, no tenant/org scope - retention is a service-level policy, not per-tenant
  config) - proxied at `/api/admin/notifications/retention/{status,run}` in the BFF, with a
  minimal admin page at `/admin/notifications/retention` showing the policy table, pending-
  deletion preview counts, and a confirm-gated "Run cleanup now" button. The policy itself is
  **display-only** in that UI - it's an env-var/deploy-time decision, never editable from the
  browser (same as this admin surface's other code-level policy, e.g. aggregation's fixed
  grouping keys).

## Testing

`tests/integration/retention.test.js` (18 tests) - real Postgres, not mocked: per-table age-
cutoff correctness, the dependency-safety NOT EXISTS checks (an old delivery with an OPEN DLQ
record, or a still-unread not-yet-expired notification, is proven to survive a cleanup pass),
batching across more rows than one batch size, a full end-to-end tree (event -> request ->
delivery -> attempt -> resolved DLQ -> read notification, all old) proven to delete cleanly with
zero FK violations in one `runRetentionCleanup()` call, the scheduled-cadence gate, and both
admin routes.

## Known limitations

- No dry-run/backup step before a real `POST /run` - the admin UI's confirm dialog is the only
  safeguard against an accidental trigger. A "export before delete" option is a reasonable
  future addition if compliance/audit needs it, not built here.
- `lastRunAt`/`lastRunSummary` are in-memory only (single-instance PM2 app per `ecosystem.
  config.js`'s `instances: 1`) - a process restart loses "last run" history, though not
  correctness (retention is idempotent; the next scheduled run just starts its own fresh
  interval clock).
- Retention days are global, not per-tenant/per-software - a real requirement if a specific
  tenant ever needs a different (e.g. compliance-mandated longer) retention window; out of
  scope for this pass.
