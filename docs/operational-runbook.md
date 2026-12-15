# Operational Runbook

One entry per alert defined in `deploy/prometheus/alerts.yml` (see `docs/observability.md` for
the full metrics/alerting writeup). Each entry: what fired, what to check first, what to do.
Every metric/endpoint referenced here is real and already built - nothing in this document is
aspirational.

## NotificationOutboxBacklogHigh / NotificationOutboxBacklogCritical

**Fired when**: `notification_outbox_backlog` (sum across queues) stays above 500 (warning) or
5000 (critical) for 5+ minutes.

1. Check the `notification-outbox` PM2 process is actually running: `pm2 status
   notification-outbox` (or your deployment's equivalent). If it's not running, start it -
   this alone is the most common cause.
2. If it IS running, check `/internal/queue-health` or the Queue/Outbox Operations admin page
   (`/admin/notifications/queue-health`) for `stuck_jobs.outbox` - a non-zero, non-shrinking
   value means the publisher process is alive but stuck (see `NotificationStuckOutboxRows`
   below).
3. Check Postgres/Redis health (`notification_dependency_up` metric, or `/ready`) - the
   publisher can't claim/publish if either is down.
4. If none of the above, check the `notification-outbox` process's own logs for repeated claim
   errors.

## NotificationStuckOutboxRows

**Fired when**: outbox rows have been `CLAIMED` past the stale-claim window (60s) without
progressing, for 5+ minutes.

The publisher's own `recoverStaleClaims()` sweep (runs every ~10 polls) should have already
reverted these to `PENDING`. A non-zero, non-shrinking value means the `notification-outbox`
process itself is down or wedged (its own sweep can't run if nothing is polling). Same first
check as above: is the process actually running?

## NotificationQueueOldestWaitingJobTooOld / NotificationQueueDepthHigh

**Fired when**: a job has waited 5+ minutes without being picked up, or a queue has 1000+
waiting/delayed jobs for 10+ minutes.

1. Identify which queue (`queue_name` label) - `notification-dispatch`,
   `notification-inapp`, `notification-push`, `notification-email`, `notification-webhook`,
   `notification-aggregation`, or `notification-digest`.
2. Check `notification-worker` (the PM2 process running every channel worker,
   `src/queues/workers/index.js`) is actually running.
3. If running but genuinely can't keep up: check `QUEUE_CONCURRENCY` in `src/config/queues.js`
   against real traffic volume - see `docs/observability.md` §4's load-testing numbers for a
   real-world reference point (a clean 10k-event burst completes end to end in ~4.5 minutes at
   default concurrency).
4. For `notification-dispatch` specifically: also check the Postgres connection pool
   (`src/config/database.js`'s `max: 10`) isn't the actual bottleneck before raising worker
   concurrency alone - the two are set to match on purpose.

## NotificationDLQGrowthRateHigh / NotificationDLQOpenBacklogHigh

**Fired when**: 50+ new DLQ records in 15 minutes, or 200+ records sitting `OPEN` for 15+
minutes.

See `docs/dlq-redrive-runbook.md` for full triage - short version: check
`notification_dlq_records_total` `by (channel, failure_category)` (or the DLQ admin page's own
filters) first. A spike is almost always one root cause, not many unrelated failures.

## NotificationSchedulerStalled

**Fired when**: any schedule has been `PENDING` past its own `run_at` for 5+ minutes.

The scheduler (`notification-scheduler` PM2 process, `scheduler.runner.js`) ticks every 30s -
5 minutes overdue is a strong "process is down" signal, not normal jitter.

1. Check the process is running.
2. **If on Windows**: confirm the process is actually the fixed entrypoint - a known bug
   (fixed, but worth knowing if debugging an old deployment) meant `node
   src/modules/schedules/scheduler.runner.js` silently did nothing at all on Windows before the
   `pathToFileURL()` fix (see `notifications.repository.js`'s own commit history / this doc's
   git blame for context). Not a concern on Linux, which is the real production target.
3. Once restarted, every affected digest/aggregation-finalize/deferred-notification schedule
   catches up automatically on the next tick - no manual intervention needed beyond restarting
   the process.

## NotificationStuckSchedules

**Fired when**: any schedule has been `CLAIMED` without executing for 10+ minutes.

Unlike the outbox, `notification_schedules` has **no automatic stale-claim recovery** (a known,
documented gap - `analytics.repository.js`'s `getStuckScheduleCount()` own comment). These stay
stuck until manually re-run. To recover one: identify the schedule
(`SELECT * FROM notification_schedules WHERE status = 'CLAIMED' AND claimed_at < NOW() -
INTERVAL '10 minutes'`), then manually set it back to `PENDING`
(`UPDATE notification_schedules SET status = 'PENDING', claimed_at = NULL WHERE id = ...`) so
the scheduler's next tick reclaims it - safe, since the underlying digest/aggregation execution
is itself replay-safe (migration 019's unique constraint).

## NotificationDependencyDown

**Fired when**: `notification_dependency_up{dependency=...}` is `0` for 1+ minute.

- `dependency="postgres"`: every write path is failing right now. Check the Postgres
  container/instance is up and reachable at the configured `DATABASE_URL`. This is the single
  highest-severity notification-service incident category - page immediately if not already
  paged.
- `dependency="redis"`: outbox/queues/rate limiter are degraded. The rate limiter fails OPEN by
  default (`RATE_LIMIT_FAIL_OPEN=true`) - meaning requests keep flowing unthrottled during a
  Redis outage, which is its own risk (an abuse-scale burst would go unthrottled). Check Redis
  is reachable at `REDIS_HOST`/`REDIS_PORT`.
- Cross-check `/ready` on the affected instance to confirm this isn't a single scrape blip
  before escalating.

## NotificationServiceUnreachable

**Fired when**: Prometheus can't scrape the target's `/metrics` at all for 2+ minutes.

Different from `NotificationDependencyDown` (a reachable process reporting a bad dependency) -
this means the process itself may be down, or is hung badly enough to not answer HTTP at all.
Check the process is running; if it is but unresponsive, check for an unhandled event-loop
block (a very large unbounded query somewhere) before restarting - restarting loses the
diagnostic opportunity.

## NotificationChannelErrorRateHigh

**Fired when**: a channel's error rate (`terminal`+`retryable` outcomes / total) exceeds 25%
over 10 minutes.

1. Identify the channel (`channel` label).
2. Check `notification_dlq_records_total` `by (failure_code)` for that channel over the same
   window - the specific failure code (see `docs/dlq-redrive-runbook.md`'s table) usually tells
   you immediately whether this is a downstream provider outage (FCM/Async Email
   Service/a specific webhook endpoint) or a real configuration regression on this service's
   side.
3. A downstream provider outage is not something to "fix" here beyond confirming retries will
   naturally recover once the provider is healthy again.

## NotificationChannelLatencyP95High

**Fired when**: p95 delivery latency for a channel exceeds 10s over 10 minutes.

Lower urgency than the error-rate alert alone - a slow-but-succeeding provider, not a failure.
Cross-check alongside `NotificationChannelErrorRateHigh` for the same channel; if both fire
together, treat as a downstream provider degradation, not two separate issues.

## General incident checklist

1. `GET /ready` on the affected instance(s) - confirms Postgres/Redis reachability in one call.
2. `GET /internal/queue-health` (or the Queue/Outbox Operations admin page) - the single
   richest snapshot of pipeline health: per-queue depth, outbox backlog, stuck jobs, scheduler
   overdue count, DLQ open count.
3. Check which of the four PM2 processes (`notification-api`, `notification-outbox`,
   `notification-worker`, `notification-scheduler` - see `docs/deployment-guide.md`) is
   actually implicated before restarting all of them - each is independent and a restart of
   one never affects delivery correctness of the others (every hop is replay-safe by design,
   see `docs/reliability-hardening.md`), but an unnecessary restart still loses in-flight work
   for no reason.
4. For anything DLQ-related, `docs/dlq-redrive-runbook.md`. For anything event-planning-related
   (an event that seems to have never dispatched to some/all recipients), the Event Inspector
   admin page (`/admin/notifications/events`) shows exactly which declared recipients were
   never planned, and its "Replay" action safely fills in only what's missing.
