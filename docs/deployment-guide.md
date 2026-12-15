# Migration / Deployment Guide

## Process topology

Four independent PM2 apps (`ecosystem.config.js`), each a `node` process, `instances: 1` -
deliberately single-instance per app (see `docs/observability.md`'s notes on per-process
metrics visibility and the chaos-testing findings around concurrent-instance behavior):

| App | Script | Role |
|---|---|---|
| `notification-api` | `src/server.js` | HTTP API - event ingestion, admin routes, `/health`, `/ready`, `/metrics` |
| `notification-outbox` | `src/outbox/publisher.js` | Claims `PENDING` outbox rows, publishes them to BullMQ |
| `notification-worker` | `src/queues/workers/index.js` | Runs every BullMQ Worker (dispatch, IN_APP, PUSH, EMAIL, WEBHOOK, aggregation) |
| `notification-scheduler` | `src/modules/schedules/scheduler.runner.js` | Ticks every 30s: seeds/executes digest schedules, recovers overdue aggregation groups, syncs EMAIL delivery outcomes, runs retention cleanup (gated to once/24h) |

Only `notification-api` runs an HTTP server - the other three are long-running loops with no
`/metrics` endpoint of their own (a known, documented gap, see `docs/observability.md` §1).

## Environment variables

Required (the service fails to boot without these):

- `DATABASE_URL` - Postgres connection string
- `NOTIFICATION_SERVICE_API_TOKEN` - the static bearer token every internal caller (BFF, domain
  services) authenticates with

Everything else has a safe default and degrades a specific capability rather than failing to
boot when unset:

| Capability | Env vars | Degrades to when unset |
|---|---|---|
| PUSH (FCM) | `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` | `CHANNEL_NOT_CONFIGURED` (TERMINAL, immediate) - see `docs/firebase-setup.md` |
| EMAIL | `ASYNC_EMAIL_SERVICE_URL`, `ASYNC_EMAIL_SERVICE_API_TOKEN`, `ASYNC_EMAIL_SERVICE_TIMEOUT_MS` | Same |
| WEBHOOK | `WEBHOOK_SECRET_ENCRYPTION_KEY`, `WEBHOOK_DEFAULT_TIMEOUT_MS` | Same - also blocks creating new webhook endpoints (503) |
| Redis (queues, rate limiter, presence) | `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Default `127.0.0.1:6379` - a real deployment must set these explicitly |
| Retry tuning | `NOTIFICATION_RETRY_MAX_ATTEMPTS`, `NOTIFICATION_RETRY_BASE_DELAY_MS`, `NOTIFICATION_RETRY_MAX_DELAY_MS`, `NOTIFICATION_RETRY_JITTER_PERCENT` | Sensible defaults (6 attempts, 30s base, 2h max) |
| Presence | `PRESENCE_TTL_SECONDS`, `PRESENCE_HEARTBEAT_EXPECTED_SECONDS` | 90s / 60s |
| Aggregation | `AGGREGATION_DEFAULT_WINDOW_SECONDS` | 60s |
| Rate limiting | `RATE_LIMIT_EVENTS_PER_MINUTE`, `RATE_LIMIT_PRESENCE_PER_MINUTE`, `RATE_LIMIT_GENERAL_PER_MINUTE`, `RATE_LIMIT_FAIL_OPEN` | 300/6000/600 per minute, fails open |
| Retention | `RETENTION_*` (see `docs/retention.md`) | The documented default policy |
| Ingestion body size | `NOTIFICATION_MAX_JSON_BODY_SIZE` | `256kb` |

Full reference with inline comments: `.env.example`.

## First-time setup (fresh environment)

```bash
git clone <repo> && cd notification-service
npm install
cp .env.example .env   # fill in DATABASE_URL, NOTIFICATION_SERVICE_API_TOKEN at minimum
npm run migrate        # applies every migration in database/migrations/, in filename order
pm2 start ecosystem.config.js
```

`npm run migrate` (`scripts/migrate.js`) is idempotent - tracks applied migrations in its own
`schema_migrations` table, safe to run repeatedly (re-running applies only new migrations).

## Deploying a new release

1. `git pull` (or however your CI delivers the new code) on the target host(s).
2. `npm install` (if dependencies changed).
3. `npm run migrate` - **before** restarting any process. Every migration in this repo is
   written additively (new columns/tables/indexes, `IF NOT EXISTS` throughout) - no migration
   in this codebase has required a maintenance window or blocked on a long-running lock, but
   always verify a new migration's own SQL before a production run regardless.
4. `pm2 restart ecosystem.config.js` (or `pm2 reload` for a zero-downtime restart of
   `notification-api` specifically - the other three apps have no HTTP traffic to preserve
   continuity for, a plain restart is fine).

Order does not matter between the four apps - every hop (outbox -> queue -> worker,
scheduler tick, event ingestion) is replay-safe (`docs/reliability-hardening.md`), so a stale
`notification-worker` still running against a newly-migrated schema for a few seconds during
rollout is not a correctness risk, only a brief propagation delay.

## Rollback

1. `git checkout <previous-tag>` (or redeploy the previous build artifact).
2. Only run `npm run migrate:rollback` if the new release's migration genuinely needs
   reverting (rare, given the additive-only convention above) - most rollbacks just need the
   old code pointed at the same, already-migrated schema, since new columns/tables the old code
   doesn't know about are harmless to leave in place.
3. `pm2 restart ecosystem.config.js`.

`scripts/rollback.js` (`npm run migrate:rollback`) reverts exactly one migration (the most
recently applied) per invocation, running its paired `..._rollback.sql` file - run it multiple
times to revert multiple migrations, in reverse order.

## Database

17 tables, 28 migrations (`database/migrations/001` through `028` as of this writing - check
`ls database/migrations/*.sql | grep -v rollback | wc -l` for the current real count, don't
trust a stale number in documentation). Full schema reference: `docs/database.md`.

## Verifying a deployment

1. `GET /health` - process alive (no dependencies checked).
2. `GET /ready` - Postgres + Redis reachable (`200` or `503`).
3. `GET /metrics` - confirms `notification-api` specifically is healthy and instrumented.
4. Send one real test event (`docs/integration.md`) through a non-production tenant/org and
   confirm it reaches `PROCESSED` status and produces the expected delivery/channel outcome via
   the Delivery Explorer or Event Inspector admin pages.
5. If PUSH/EMAIL/WEBHOOK credentials changed in this deploy, confirm each channel's
   `getCapabilities().configured` via a real send, not just that the service booted (see each
   channel's own setup doc - `docs/firebase-setup.md` for PUSH; EMAIL/WEBHOOK have no separate
   setup doc since they don't need an external console walkthrough, just env vars).

## CI / test gates before merging

- `npm test` - unit suite
- `npm run test:integration` - real Postgres/Redis, run against `.env.test`'s dedicated test
  database (never the dev/prod one)
- `npm run test:chaos` (optional, not part of normal CI - see `tests/chaos/README.md`) - real
  Docker container restarts, real process crashes, real concurrent-process races. Requires
  `docker-compose up -d` and `CHAOS_TESTS=1`; slow (minutes), destructive to whatever else uses
  the same containers concurrently - a deliberate, occasional validation run, not a per-commit
  gate.
