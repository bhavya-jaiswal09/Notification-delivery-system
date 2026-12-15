# Chaos / load tests

Real infrastructure failure and load tests - not logical simulations. These are **excluded**
from `npm test` and `npm run test:integration` (they live outside `tests/unit/`/
`tests/integration/`, so neither glob picks them up) because they are slow, require Docker,
and are destructive to whatever else is using the same containers concurrently.

## Running

```
docker-compose up -d          # notification-service-postgres / notification-service-redis
CHAOS_TESTS=1 npm run test:chaos
```

**Never run this alongside `npm test`/`npm run test:integration` (or another chaos run) against
the same Docker containers.** They share the exact same Postgres/Redis (see `.env.test`) and
every suite aggressively `TRUNCATE`s tables in its own `beforeEach` - a genuine, observed
failure mode during this suite's own development: running the integration suite while a chaos
burst-load test was mid-flight silently corrupted both runs' results (spurious integration test
failures, and a burst test that reported "0 deliveries processed" because its own in-progress
rows were truncated out from under it by the other suite). Run one test suite at a time against
these containers.

**Run `burstLoad.chaos.test.js` standalone, not as part of a combined `npm run test:chaos` run,
for meaningful numbers.** Also observed during this suite's own development: running it
immediately after other chaos tests that already stressed the same shared Docker containers
(e.g. `concurrentWorkers.chaos.test.js`'s own 300 real deliveries moments earlier) measurably
slows the DISPATCH planning stage well past its standalone baseline - real infrastructure
contention, not a flaky assertion. This mirrors real practice: you don't run a production load
test while also running a chaos-restart drill against the same cluster. Use:
```
CHAOS_TESTS=1 npm run test:chaos -- tests/chaos/burstLoad.chaos.test.js
```

Each file also has its own header comment explaining exactly what it proves and why it's built
the way it is. Run one file at a time while tuning:

```
CHAOS_TESTS=1 npm run test:chaos -- tests/chaos/postgresRestart.chaos.test.js
```

## What's here

| File | Proves |
|---|---|
| `postgresRestart.chaos.test.js` | A real `docker restart notification-service-postgres` mid-run - the app's shared `pg.Pool` self-heals with no manual intervention, and a real write succeeds afterward. |
| `redisRestart.chaos.test.js` | A real `docker restart notification-service-redis` mid-run - ioredis's shared connection self-heals, and the outbox publisher successfully publishes to Redis again afterward. |
| `workerCrash.chaos.test.js` | A worker whose active job is abandoned mid-processing (force-closed, lock never released) - BullMQ's real stalled-job detection + a second worker instance completes the delivery exactly once. Lock/stalled intervals are shortened for the test only; production uses BullMQ's real 30s defaults unless tuned. |
| `burstLoad.chaos.test.js` | A real burst of N concurrent events (`CHAOS_BURST_SIZE`, default 2000) through the real HTTP layer, outbox, dispatch worker, and delivery processor (fake channel adapter standing in only for the FCM/SMTP/webhook network call) - proves no data loss, no duplicate delivery, and reports real throughput numbers. Run at `CHAOS_BURST_SIZE=10000` / `=50000` for the actual burst sizes this feature was scoped against - see `docs/observability.md`'s Load Testing Results section for numbers from an actual run in this environment (explicitly NOT claimed as production-representative hardware). |

## Scenarios already covered elsewhere (not duplicated here)

Per the original request's scenario list, these are proven at the logical/integration level
already, with real DB-level concurrency (`FOR UPDATE SKIP LOCKED`) or real replay of the actual
code path - re-implementing them as a second, OS-process-level chaos test would be redundant
effort for the same confidence:

| Scenario | Where it's proven |
|---|---|
| Duplicate event replay | `tests/integration/idempotency.test.js`, `tests/integration/replaySafety.test.js` |
| Scheduler duplicate tick | `tests/integration/digests.test.js` ("H10.3", "H10.5" - claim-state dedup under concurrent `Promise.all` calls) |
| Outbox publisher crash (claim-state recovery) | `tests/integration/outbox.test.js` (stale-claim recovery, crash-after-publish-before-status-update safety) |
| Multiple workers concurrently processing | `tests/integration/outbox.test.js` / `tests/integration/digests.test.js` (`FOR UPDATE SKIP LOCKED` proven under real concurrent claims) |
| FCM temporary outage (error classification + retry) | `tests/integration/pushAttempts.test.js`, `tests/integration/acceptanceScenario.test.js` (stage 4: RETRYABLE failure -> retry -> recovery) |

## Known limitations of this suite

- `workerCrash.chaos.test.js` simulates a crash via forced disconnect (`worker.close(true)`),
  not a literal `SIGKILL` of a separate OS process - this exercises BullMQ's real stalled-job
  mechanism faithfully, but a true OS-level process crash (e.g. an OOM kill) was not separately
  reproduced. Building that would mean spawning `node src/queues/workers/index.js` as a real
  child process and signaling it - a reasonable follow-up if this distinction ever matters for
  a specific incident postmortem.
- `burstLoad.chaos.test.js`'s delivery stage uses a fake channel adapter (no real FCM/SMTP/
  webhook call) - it measures this service's own pipeline throughput, not the actual downstream
  provider's capacity under load, which is out of this service's control to prove or fix.
- All four tests ran against this workspace's local Docker containers on a single dev machine -
  the reported throughput numbers are NOT a production capacity claim. Re-run against your real
  target infrastructure before using any number here for capacity planning.
