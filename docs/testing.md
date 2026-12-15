# Testing

- **Unit** (`tests/unit/`, `node --test`): pure functions with no I/O - retry backoff/jitter
  math, template variable validation/rendering.
- **Integration** (`tests/integration/`, `node --test --test-concurrency=1`): supertest against
  `createApp()` hitting a real Postgres + Redis (via `docker-compose.yml`, mapped to ports
  5445/6389 to avoid colliding with this platform's other running service containers).
  `--test-concurrency=1` is required - these tests share one database and `TRUNCATE` between
  each test, which deadlocks under Node's default parallel-file test execution.

## Setup

```bash
docker compose up -d
cp .env.example .env        # then set NOTIFICATION_SERVICE_API_TOKEN
npm run migrate

# one-time: create + migrate a separate test database (see .env.test)
docker exec notification-service-postgres psql -U postgres -c "CREATE DATABASE notification_service_test_db;"
DATABASE_URL="postgresql://postgres:postgres@localhost:5445/notification_service_test_db" node scripts/migrate.js

npm test               # unit
npm run test:integration
```

`tests/setup.js` is preloaded via `node --import` and loads `.env.test` with `override: true`
before any app module (including `dotenv/config` inside `src/config/env.js`) runs, so integration
tests always point at the test database/port/token regardless of what's in `.env`.

## What is covered today

- Auth/tenancy: missing/invalid token, missing tenant/org, nullable user_id for service actors,
  cross-tenant isolation on the feed.
- Idempotency: replayed `(source_service, event_id)`, replayed `Idempotency-Key` under a different
  `event_id`, invalid schema rejected before any write.
- Outbox: claim+publish+mark-PUBLISHED, `available_at` gating, crash-after-publish-before-status-
  update cannot double-enqueue (deterministic jobId).
- In-app feed: unread count, read, read-all, dismiss (soft, not delete), cross-user isolation.
- DLQ: refuse redrive of an already-succeeded delivery, refuse redrive when the channel isn't
  configured, refuse redrive of a non-OPEN record, resolve stores audit fields.
- Retry policy: exponential backoff within jitter bounds, hard attempt cap, TERMINAL never
  retries, AMBIGUOUS retried like RETRYABLE.
- Templates: required-variable validation, missing variable never renders as "undefined".

## What is NOT yet automated (manually verified via curl during development instead - see final
report for the exact commands/output)

Push+FCM end-to-end (device registration -> dispatch -> DLQ on terminal error was verified
manually since this environment has no real FCM credentials), presence TTL/suppression,
aggregation window finalize, digest execution, analytics reconciliation, and the published-
template-version immutability trigger. These are reasonable next additions - see the final
report's "known limitations" section.
