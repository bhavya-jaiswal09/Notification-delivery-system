import "dotenv/config";

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`Env var ${name} must be an integer`);
  return parsed;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  isTest: process.env.NODE_ENV === "test",
  port: int("PORT", 8500),

  databaseUrl: required("DATABASE_URL"),

  redisHost: process.env.REDIS_HOST || "127.0.0.1",
  redisPort: int("REDIS_PORT", 6379),
  redisPassword: process.env.REDIS_PASSWORD || undefined,

  serviceToken: required("NOTIFICATION_SERVICE_API_TOKEN"),

  retryMaxAttempts: int("NOTIFICATION_RETRY_MAX_ATTEMPTS", 6),
  retryBaseDelayMs: int("NOTIFICATION_RETRY_BASE_DELAY_MS", 30_000),
  retryMaxDelayMs: int("NOTIFICATION_RETRY_MAX_DELAY_MS", 7_200_000),
  retryJitterPercent: int("NOTIFICATION_RETRY_JITTER_PERCENT", 20),

  presenceTtlSeconds: int("PRESENCE_TTL_SECONDS", 90),
  presenceHeartbeatExpectedSeconds: int("PRESENCE_HEARTBEAT_EXPECTED_SECONDS", 60),

  aggregationDefaultWindowSeconds: int("AGGREGATION_DEFAULT_WINDOW_SECONDS", 60),

  fcmProjectId: process.env.FCM_PROJECT_ID || undefined,
  fcmClientEmail: process.env.FCM_CLIENT_EMAIL || undefined,
  fcmPrivateKey: process.env.FCM_PRIVATE_KEY
    ? process.env.FCM_PRIVATE_KEY.replace(/\\n/g, "\n")
    : undefined,

  // Downstream target is the (future, not-yet-built) Asynchronous Email Service - named
  // explicitly to distinguish it from any other/legacy synchronous email sender on this
  // platform. See src/channels/email/email.channel.js.
  asyncEmailServiceUrl: process.env.ASYNC_EMAIL_SERVICE_URL || undefined,
  asyncEmailServiceApiToken: process.env.ASYNC_EMAIL_SERVICE_API_TOKEN || undefined,
  asyncEmailServiceTimeoutMs: int("ASYNC_EMAIL_SERVICE_TIMEOUT_MS", 15_000),

  // WEBHOOK channel (src/channels/webhook/webhook.channel.js) - a third-party integration
  // target, not a downstream Triostack service, so there is no shared static token here: each
  // notification_webhook_endpoints row carries its own per-endpoint signing secret instead.
  webhookSecretEncryptionKey: process.env.WEBHOOK_SECRET_ENCRYPTION_KEY || undefined,
  webhookDefaultTimeoutMs: int("WEBHOOK_DEFAULT_TIMEOUT_MS", 10_000),

  // Human-readable size string (e.g. "256kb") - passed straight through to express.json({limit}),
  // which parses it via the same `bytes` library body-parser already depends on.
  maxJsonBodySize: process.env.NOTIFICATION_MAX_JSON_BODY_SIZE || "256kb",

  rateLimitEventsPerMinute: int("RATE_LIMIT_EVENTS_PER_MINUTE", 300),
  rateLimitPresencePerMinute: int("RATE_LIMIT_PRESENCE_PER_MINUTE", 6000),
  rateLimitGeneralPerMinute: int("RATE_LIMIT_GENERAL_PER_MINUTE", 600),
  // Default true: an internal service going fully unavailable because its rate-limiter's
  // Redis dependency is down is worse than rate limiting being temporarily disabled. Set to
  // false to fail closed (reject with 503) instead - see src/middleware/rateLimit.js.
  rateLimitFailOpen: (process.env.RATE_LIMIT_FAIL_OPEN ?? "true") !== "false",

  // --- Retention / cleanup (src/modules/retention/) ---
  // Defaults match the platform's own documented policy example exactly (events/delivery
  // attempts 90d, read notifications 180d, DLQ until resolved + retention). Two additions
  // beyond that example, both real gaps it left open and both explicitly documented in
  // docs/retention.md rather than silently assumed: retentionUnreadNotificationsDays (a
  // never-read notification would otherwise never be deleted at all) and
  // retentionAnalyticsRawDays (notification_requests/notification_deliveries/
  // notification_push_attempts - the raw rows the Analytics/DLQ/Delivery-Explorer admin
  // surfaces query directly; there is no separate pre-aggregated analytics table in this
  // schema to apply a distinct policy to instead).
  retentionEventsDays: int("RETENTION_EVENTS_DAYS", 90),
  retentionDeliveryAttemptsDays: int("RETENTION_DELIVERY_ATTEMPTS_DAYS", 90),
  retentionAnalyticsRawDays: int("RETENTION_ANALYTICS_RAW_DAYS", 90),
  retentionReadNotificationsDays: int("RETENTION_READ_NOTIFICATIONS_DAYS", 180),
  retentionUnreadNotificationsDays: int("RETENTION_UNREAD_NOTIFICATIONS_DAYS", 365),
  retentionDlqAfterResolutionDays: int("RETENTION_DLQ_AFTER_RESOLUTION_DAYS", 30),
  retentionIntervalHours: int("RETENTION_INTERVAL_HOURS", 24),
  retentionBatchSize: int("RETENTION_BATCH_SIZE", 5000)
};

export const isPushConfigured = () =>
  Boolean(env.fcmProjectId && env.fcmClientEmail && env.fcmPrivateKey);

export const isEmailConfigured = () =>
  Boolean(env.asyncEmailServiceUrl && env.asyncEmailServiceApiToken);
