import { Router } from "express";
import { Queue } from "bullmq";
import { getRedisConnection, isRedisReady } from "../../config/redis.js";
import { QUEUE_NAMES } from "../../config/queues.js";
import db from "../../config/database.js";
import {
  registry,
  outboxBacklogGauge,
  queueDepthGauge,
  oldestWaitingJobAgeMsGauge,
  dlqOpenCountGauge,
  stuckJobsGauge,
  schedulerOverdueCountGauge,
  schedulerOverdueAgeMsGauge,
  dependencyUpGauge
} from "../../config/metrics.js";
import {
  getOutboxBacklog,
  getOpenDlqCount,
  getStuckOutboxCount,
  getStuckScheduleCount,
  getSchedulerHealth
} from "../../modules/analytics/analytics.repository.js";
import { logger } from "../../config/logger.js";

export const metricsRouter = Router();

const queueCache = new Map();
function getQueue(name) {
  if (!queueCache.has(name)) {
    queueCache.set(name, new Queue(name, { connection: getRedisConnection() }));
  }
  return queueCache.get(name);
}

/**
 * Refreshes every gauge from the exact same source queries /internal/queue-health already uses
 * (analytics.repository.js's getOutboxBacklog/getOpenDlqCount/getStuckOutboxCount/
 * getStuckScheduleCount/getSchedulerHealth, plus BullMQ's own getJobCounts) - one source of
 * truth for these numbers, never a second query path that can drift from the admin UI's own
 * values. Called once per /metrics scrape (not on a separate timer) - every underlying query is
 * already documented "cheap by design" (indexed, O(1) BullMQ counts), safe at a normal
 * Prometheus scrape cadence (15-60s).
 */
async function refreshGauges() {
  // Dependency liveness - same trivial checks /ready already uses (SELECT 1 / Redis ping),
  // exposed as their own gauge here too so a dependency outage is visible as a labeled metric
  // an alert rule can target directly, not just an eventual scrape failure on everything else.
  const [postgresUp, redisUp] = await Promise.all([
    db.query("SELECT 1").then(() => true).catch(() => false),
    isRedisReady().catch(() => false)
  ]);
  dependencyUpGauge.set({ dependency: "postgres" }, postgresUp ? 1 : 0);
  dependencyUpGauge.set({ dependency: "redis" }, redisUp ? 1 : 0);

  const results = await Promise.allSettled([
    getOutboxBacklog(),
    getOpenDlqCount(),
    getStuckOutboxCount(),
    getStuckScheduleCount(),
    getSchedulerHealth(),
    ...Object.values(QUEUE_NAMES).map(async (name) => {
      const queue = getQueue(name);
      const counts = await queue.getJobCounts("waiting", "active", "delayed", "failed", "completed");
      const [oldestWaiting] = await queue.getJobs(["waiting"], 0, 0);
      return { name, counts, oldestWaitingAgeMs: oldestWaiting ? Date.now() - oldestWaiting.timestamp : 0 };
    })
  ]);

  const [outboxResult, dlqResult, stuckOutboxResult, stuckScheduleResult, schedulerResult, ...queueResults] = results;

  if (outboxResult.status === "fulfilled") {
    outboxBacklogGauge.reset();
    for (const row of outboxResult.value) {
      outboxBacklogGauge.set({ queue_name: row.queue_name }, row.pending);
    }
  } else {
    logger.warn({ err: outboxResult.reason }, "metrics: failed to refresh outbox backlog gauge");
  }

  if (dlqResult.status === "fulfilled") {
    dlqOpenCountGauge.set(dlqResult.value);
  } else {
    logger.warn({ err: dlqResult.reason }, "metrics: failed to refresh DLQ open count gauge");
  }

  if (stuckOutboxResult.status === "fulfilled") {
    stuckJobsGauge.set({ type: "outbox" }, stuckOutboxResult.value);
  } else {
    logger.warn({ err: stuckOutboxResult.reason }, "metrics: failed to refresh stuck outbox gauge");
  }

  if (stuckScheduleResult.status === "fulfilled") {
    stuckJobsGauge.set({ type: "schedules" }, stuckScheduleResult.value);
  } else {
    logger.warn({ err: stuckScheduleResult.reason }, "metrics: failed to refresh stuck schedules gauge");
  }

  if (schedulerResult.status === "fulfilled") {
    schedulerOverdueCountGauge.set(schedulerResult.value.overdue_pending_count);
    schedulerOverdueAgeMsGauge.set(schedulerResult.value.oldest_overdue_age_ms ?? 0);
  } else {
    logger.warn({ err: schedulerResult.reason }, "metrics: failed to refresh scheduler health gauges");
  }

  for (const result of queueResults) {
    if (result.status !== "fulfilled") {
      logger.warn({ err: result.reason }, "metrics: failed to refresh a queue depth gauge");
      continue;
    }
    const { name, counts, oldestWaitingAgeMs } = result.value;
    for (const [state, value] of Object.entries(counts)) {
      queueDepthGauge.set({ queue_name: name, state }, value);
    }
    oldestWaitingJobAgeMsGauge.set({ queue_name: name }, oldestWaitingAgeMs);
  }
}

// Deliberately NO authenticateStaticToken here - a real Prometheus scraper does not send the
// service's internal bearer token by default, and every value exposed here is already
// aggregate/operational (counts, latencies), never tenant data, template content, or any
// per-recipient identifiable information - the same "safe to expose without the internal
// token" bar /health and /ready already use. Restricting scrape access is a network-level
// concern (firewall/VPC/Prometheus scrape target allowlist), same as any other /metrics
// endpoint in the Prometheus ecosystem - never solved by asking Prometheus to hold a secret.
metricsRouter.get("/metrics", async (req, res, next) => {
  try {
    await refreshGauges();
    res.set("Content-Type", registry.contentType);
    res.end(await registry.metrics());
  } catch (error) {
    next(error);
  }
});
