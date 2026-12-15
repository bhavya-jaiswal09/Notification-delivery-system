import { env } from "../../src/config/env.js";
import db from "../../src/config/database.js";
import { getRedisConnection } from "../../src/config/redis.js";

export const TOKEN = env.serviceToken;

export const AUTH_HEADERS = Object.freeze({
  Authorization: `Bearer ${TOKEN}`
});

export function tenantHeaders({ tenantId = 12, organizationId = 4, softwareId, userId, sourceService = "lead-service" } = {}) {
  const headers = { ...AUTH_HEADERS, "X-Tenant-Id": String(tenantId), "X-Organization-Id": String(organizationId) };
  if (softwareId) headers["X-Software-Id"] = String(softwareId);
  if (userId) headers["X-User-Id"] = String(userId);
  // Event ingestion now requires X-Source-Service to match body.source_service (code review
  // fix) - default here matches the "lead-service" value used throughout the test bodies.
  if (sourceService) headers["X-Source-Service"] = sourceService;
  return headers;
}

const TABLES = [
  "notification_delivery_attempts",
  "notification_dlq_records",
  "in_app_notifications",
  "notification_deliveries",
  "notification_requests",
  "notification_outbox",
  "notification_events",
  "notification_aggregation_groups",
  "notification_devices",
  "notification_preferences",
  "notification_event_policies",
  "notification_digest_subscriptions",
  "notification_webhook_endpoints",
  "notification_schedules",
  "notification_template_versions",
  "notification_templates"
];

export async function truncateAll() {
  await db.query(`TRUNCATE TABLE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
}

export async function closeAll() {
  await db.end();
  await getRedisConnection().quit();
}
