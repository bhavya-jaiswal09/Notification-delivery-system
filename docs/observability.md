# Production Observability

Status snapshot, honestly: before this work, structured logging was already production-grade;
metrics, alerting, and real (not just logical) failure/load testing did not exist at all. This
document covers what was built, what real numbers came out of it, and what's still genuinely
open.

## 1. Metrics

`prom-client` (chosen over the newer, official `@prometheus-io/client` - see
`src/config/metrics.js`'s own comment for why: the latter is a young 0.x package with a tiny
adoption base as of this writing; revisit once it has real production mileage).

`GET /metrics` (mounted in `src/app.js`, implemented in
`src/modules/observability/metrics.routes.js`) exposes:

- Node.js default process metrics (CPU, memory, event loop lag, GC) via
  `collectDefaultMetrics`.
- `notification_delivery_attempts_total{channel,outcome}` - counter, every attempt
  (`success|retryable|terminal|ambiguous|suppressed`).
- `notification_delivery_latency_ms{channel}` - histogram, **the per-channel latency**
  requirement.
- `notification_dlq_records_total{channel,failure_category}` - counter.
- `notification_events_ingested_total{event_code}` - counter (new events only, never
  double-counts an idempotent replay).
- `notification_outbox_backlog{queue_name}` - gauge, refreshed live at scrape time from the
  same query `/internal/queue-health` uses.
- `notification_queue_depth{queue_name,state}` / `notification_queue_oldest_waiting_job_age_ms{queue_name}`
  - gauges, real BullMQ `getJobCounts()`.
- `notification_dlq_open_count` - gauge.
- `notification_stuck_jobs{type}` (`outbox|schedules`) - gauge.
- `notification_scheduler_overdue_pending_count` / `notification_scheduler_oldest_overdue_age_ms`
  - gauges, a proxy for scheduler liveness (see `analytics.repository.js`'s
  `getSchedulerHealth()` - the scheduler has no heartbeat of its own).
- `notification_dependency_up{dependency}` (`postgres|redis`) - gauge, the same trivial
  liveness checks `/ready` already runs.
- `notification_http_request_duration_ms{method,route,status_code}` - histogram, every request
  (`src/middleware/metricsMiddleware.js`), labeled by Express's own normalized route
  (`req.baseUrl + req.route.path`) - never the raw URL, to avoid unbounded cardinality from
  path params.

**Known, real limitation**: only `notification-api` (`src/server.js`) runs an HTTP server and
therefore exposes `/metrics`. `notification-outbox`, `notification-worker`, and
`notification-scheduler` (the other three PM2 apps in `ecosystem.config.js`) are long-running
loops with no HTTP server at all - their health is currently only visible through the gauges
above (which reflect shared DB/Redis state, not those specific processes' own liveness) and PM2/
log-level monitoring. Giving each of those processes its own `/metrics` is a real, scoped-out
follow-up, not silently forgotten - see `deploy/prometheus/prometheus.yml.example`'s own comment.

Verified for real, not just written: `tests/integration/metrics.test.js` (7 tests) - the
endpoint is unauthenticated (a real Prometheus scraper sends no bearer token, matching
`/health`/`/ready`'s own convention), every metric type is present, and several gauges/counters
are proven against real seeded DB rows and a real `processDeliveryJob` call.

## 2. Structured logs

Unchanged - already solid before this work. `pino`, JSON in production, redaction configured
(`src/config/logger.js`'s `REDACT_PATHS`: authorization headers, tokens, push tokens, FCM
private key, Email Service token). Every hot path already logs with consistent context objects.

## 3. Alerting

`deploy/prometheus/alerts.yml` - 13 real PromQL alert rules across 6 groups, every one targeting
a metric that actually exists (listed above), validated to parse as real Prometheus rule syntax.
`deploy/prometheus/prometheus.yml.example` and `alertmanager.yml.example` are copy-and-adapt
templates (not read by anything in this repo) showing how to wire scraping + routing to
Slack/PagerDuty.

| Your requirement | Alert(s) |
|---|---|
| Outbox backlog | `NotificationOutboxBacklogHigh` (>500, 5m), `NotificationOutboxBacklogCritical` (>5000, 5m) |
| Queue age | `NotificationQueueOldestWaitingJobTooOld` (oldest waiting job >5min old), `NotificationQueueDepthHigh` |
| FCM error spikes | `NotificationChannelErrorRateHigh` (>25% error rate over 10m, `by (channel)` - covers PUSH/EMAIL/WEBHOOK all at once, not just FCM) |
| DLQ growth | `NotificationDLQGrowthRateHigh` (>50 new records/15m), `NotificationDLQOpenBacklogHigh` (>200 open, 15m) |
| Scheduler failure | `NotificationSchedulerStalled` (any overdue PENDING schedule, 5m - the scheduler ticks every 30s, so 5m overdue is a strong down signal), `NotificationStuckSchedules` |
| Redis/Postgres health | `NotificationDependencyDown` (per-dependency, 1m), `NotificationServiceUnreachable` (Prometheus can't scrape the process at all) |
| Per-channel latency | `NotificationChannelLatencyP95High` (p95 >10s over 10m, `by (channel)`) |
| Outbox stuck jobs (bonus, not explicitly requested but directly enabled by the queue-health work) | `NotificationStuckOutboxRows` |

**Every threshold is a starting point, not tuned against real production traffic** - none
exists in this workspace to tune against. Adjust once real traffic volume is known; treat the
numbers above as reasonable defaults, not validated SLOs.

## 4. Load and failure testing

`tests/chaos/` - see that directory's own `README.md` for the full breakdown, gating
(`CHAOS_TESTS=1 npm run test:chaos`), and which scenarios were already proven at the logical/
integration level before this work (duplicate event replay, scheduler duplicate tick, outbox
publisher crash via claim-state recovery, multiple workers concurrently via `FOR UPDATE SKIP
LOCKED`) and therefore weren't rebuilt as a second, redundant chaos test.

Newly built and **actually run** in this environment (not just written):

- **Postgres restart** - a real `docker restart notification-service-postgres` mid-test; the
  app's own `pg.Pool` self-healed with no manual intervention (~1.8s total test time).
- **Redis restart** - a real `docker restart notification-service-redis` mid-test; ioredis's
  shared connection self-healed, and the outbox publisher successfully published to Redis
  again afterward (~1.4s total test time).
- **Worker crash during delivery** - BullMQ's real stalled-job recovery mechanism (not a
  logical mock): a worker's active job is abandoned via a forced disconnect (lock never
  released, exactly what happens when the OS kills a process mid-job), and a second, independent
  worker instance completes the delivery exactly once (~1.8s test time, using shortened
  lock/stalled intervals for the test only - production uses BullMQ's real 30s defaults).
- **10k/50k notification burst** - see the results table below.

### Load testing results (this environment, NOT a production capacity claim)

Ran on this workspace's local Docker containers (single dev machine) - re-run against your real
target infrastructure before using these numbers for capacity planning.

**Correction to an earlier version of this document**: an initial 10k run appeared to show
`DISPATCH` planning throughput collapsing to ~16.75 events/sec and never finishing within 5
minutes. Investigating that finding (rather than taking it at face value) found the real cause:
a **test-infrastructure bug**, not a production one. `notification_outbox` rows get a
deterministic BullMQ jobId (`publisher.js`'s `notification-outbox-${row.id}`); repeated chaos
test runs in the same long-lived session `TRUNCATE ... RESTART IDENTITY` Postgres (resetting
row ids back to 1) without ever clearing Redis/BullMQ's own job history for the same queue. A
fresh outbox row can end up reusing the exact id (and therefore jobId) of an earlier run's
already-`completed` BullMQ job - `queue.add()` with an existing completed jobId is a **silent
no-op**, so the row is marked `PUBLISHED` (no error surfaces) while nothing was actually
enqueued, and the dispatch worker has nothing to pick up. `burstLoad.chaos.test.js` now
obliterates every queue before each run to close this - production's own Postgres id sequence
is of course never truncated/restarted, so this was never a real risk there, only an artifact
of this dev session's repeated chaos-test cycles against one shared Redis instance. The
corrected, clean numbers below replace the retracted ones.

| Burst size | Event ingest | Outbox publish | Planning (dispatch worker) | Delivery processing | Result |
|---|---|---|---|---|---|
| 500 | 396 events/sec | 2.1s | 2.0s (**~245 events/sec**) | 548 deliveries/sec | Pass - 0 data loss, 0 duplicates, 12.3s total |
| 10,000 | 411 events/sec (24.4s) | 10,000 rows in 37.3s | 86.4s (**~115.7 events/sec**) | 20,000 in 48.7s (**~411/sec**) | **Pass - 0 data loss, 0 duplicates, 269.6s (4.5min) total** |

**Actual finding**: `notification-service`'s pipeline handles a genuine 10,000-event burst
correctly end to end - every event ingested, planned, and delivered with zero data loss and
zero duplicates, in well under 5 minutes. `QUEUE_CONCURRENCY[QUEUE_NAMES.DISPATCH] = 10`
(`src/config/queues.js`) is not the bottleneck it first appeared to be at that scale. A
50,000-event run was not executed in this session (time budget), but extrapolating from the
clean, stable 10k planning rate (~115.7 events/sec) projects roughly 7-8 minutes for planning
alone - worth an explicit real run before treating that as validated, per the standard load-
testing rule of not trusting extrapolation over measurement for a number that matters.

## 5. What's still genuinely open

- A real 50,000-event burst run, to confirm the ~115.7 events/sec planning rate extrapolation
  from the clean 10k run (see §4) actually holds at that scale rather than assuming it does.
- Per-process `/metrics` for notification-outbox/notification-worker/notification-scheduler
  (see §1's limitation).
- Alert thresholds are unvalidated defaults (see §3).
- The `NotificationQueueOldestWaitingJobTooOld` alert's 5-minute threshold (§3) was picked
  before the corrected 10k numbers existed - worth a second look now that a real 10k burst is
  known to clear in well under that window end-to-end.
- No Grafana dashboard JSON was built - the metrics exist for one to be built against, but
  nothing here does that translation. A reasonable next step once real traffic exists to
  visualize.
- A true OS-level (`SIGKILL`) worker crash was not separately reproduced (see
  `tests/chaos/README.md`'s "Known limitations").
