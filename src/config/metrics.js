import client from "prom-client";

/**
 * Central Prometheus metrics registry - the foundation the alerting rules (see
 * docs/observability.md) and Grafana dashboards are built on. One registry per process; every
 * PM2 app (notification-api, notification-outbox, notification-worker, notification-scheduler)
 * exposes its OWN /metrics on its own port (see health.routes.js's mount) - Prometheus scrapes
 * each process separately (standard multi-process pattern; there is no cross-process metric
 * aggregation inside this service itself, that's what Prometheus itself is for).
 *
 * Chose `prom-client` (not the newer `@prometheus-io/client`, the officially-renamed
 * successor) deliberately: prom-client is the long-established, extremely widely deployed
 * package every existing Node/Prometheus integration example assumes; the replacement is a
 * genuinely young 0.x package with a tiny adoption base as of this writing. Revisit this choice
 * once @prometheus-io/client has real production mileage - nothing here is hard to port later,
 * every custom metric below only depends on prom-client's stable `Counter`/`Histogram`/`Gauge`
 * API, not anything exotic.
 */
export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "notification_service_" });

registry.setDefaultLabels({ service: "notification-service" });

// --- Delivery outcomes (per channel) - the "per-channel latency" requirement, plus enough to
// alert on a channel-specific error-rate spike (e.g. FCM/webhook) without needing a log scrape. ---
export const deliveryAttemptsTotal = new client.Counter({
  name: "notification_delivery_attempts_total",
  help: "Total delivery attempts, by channel and outcome",
  labelNames: ["channel", "outcome"], // outcome: success | retryable | terminal | ambiguous | suppressed
  registers: [registry]
});

export const deliveryLatencyMs = new client.Histogram({
  name: "notification_delivery_latency_ms",
  help: "Delivery attempt latency in milliseconds, by channel",
  labelNames: ["channel"],
  buckets: [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000],
  registers: [registry]
});

export const dlqRecordsTotal = new client.Counter({
  name: "notification_dlq_records_total",
  help: "Total DLQ records created, by channel and failure category",
  labelNames: ["channel", "failure_category"],
  registers: [registry]
});

export const eventsIngestedTotal = new client.Counter({
  name: "notification_events_ingested_total",
  help: "Total events accepted at /internal/notification-events",
  labelNames: ["event_code"],
  registers: [registry]
});

// --- Queue/outbox/scheduler health as real gauges (mirrors /internal/queue-health's own
// queries - same "cheap, indexed, safe to call on a scrape cadence" reasoning that route's own
// comment already documents; computed live at scrape time via a Prometheus `collect()` hook
// rather than a separate updater process, so there is exactly one source of truth per number,
// never a second one that can drift out of sync with the admin UI). ---
export const outboxBacklogGauge = new client.Gauge({
  name: "notification_outbox_backlog",
  help: "Pending (unpublished) outbox rows, by queue_name",
  labelNames: ["queue_name"],
  registers: [registry]
});

export const queueDepthGauge = new client.Gauge({
  name: "notification_queue_depth",
  help: "BullMQ job counts, by queue and state",
  labelNames: ["queue_name", "state"], // state: waiting | active | delayed | failed | completed
  registers: [registry]
});

export const oldestWaitingJobAgeMsGauge = new client.Gauge({
  name: "notification_queue_oldest_waiting_job_age_ms",
  help: "Age in ms of the oldest waiting job, by queue",
  labelNames: ["queue_name"],
  registers: [registry]
});

export const dlqOpenCountGauge = new client.Gauge({
  name: "notification_dlq_open_count",
  help: "Currently OPEN (unresolved, unredriven) DLQ records, platform-wide",
  registers: [registry]
});

export const stuckJobsGauge = new client.Gauge({
  name: "notification_stuck_jobs",
  help: "Rows CLAIMED past their stale-claim window without progressing, by type",
  labelNames: ["type"], // type: outbox | schedules
  registers: [registry]
});

export const schedulerOverdueCountGauge = new client.Gauge({
  name: "notification_scheduler_overdue_pending_count",
  help: "PENDING schedules whose run_at has already passed - a proxy for scheduler liveness/backlog",
  registers: [registry]
});

export const schedulerOverdueAgeMsGauge = new client.Gauge({
  name: "notification_scheduler_oldest_overdue_age_ms",
  help: "Age in ms of the oldest overdue PENDING schedule (0/absent when none are overdue)",
  registers: [registry]
});

export const dependencyUpGauge = new client.Gauge({
  name: "notification_dependency_up",
  help: "1 if the dependency answered a trivial liveness check on this scrape, 0 otherwise",
  labelNames: ["dependency"], // dependency: postgres | redis
  registers: [registry]
});

// --- HTTP request duration (every route, for general API health/latency) ---
export const httpRequestDurationMs = new client.Histogram({
  name: "notification_http_request_duration_ms",
  help: "HTTP request duration in milliseconds",
  labelNames: ["method", "route", "status_code"],
  buckets: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [registry]
});
