# API Reference

Base URL: `http://localhost:8500` (dev). All `/internal/*` routes require:

```
Authorization: Bearer <NOTIFICATION_SERVICE_API_TOKEN>
```

Tenant-owned routes additionally require:

```
X-Tenant-Id: <bigint>
X-Organization-Id: <bigint>
```

Optional trusted headers: `X-User-Id`, `X-Software-Id`, `X-Request-Id` (echoed back; auto-generated
if absent), `X-Source-Service`, `Idempotency-Key`.

Response envelope: `{"success": true, "data": ..., "message"?: ...}` on success,
`{"success": false, "message": ..., "code"?: ...}` on failure.

## Health

- `GET /health` - liveness only (process alive). No dependency checks.
- `GET /ready` - readiness. Checks PostgreSQL + Redis. Does NOT require FCM or Email Service.
- `GET /internal/queue-health` - BullMQ job counts per queue + outbox backlog (requires auth).

## Event ingestion

- `POST /internal/notification-events` - ingest a business event. Returns `202` with
  `{event_id, status, duplicate}`. Idempotent on `(source_service, event_id)` and on
  `Idempotency-Key`.

## In-app feed

- `GET /internal/notifications?filter=ALL|UNREAD|READ&category=&cursor=&limit=`
- `GET /internal/notifications/unread-count`
- `GET /internal/notifications/:id`
- `PATCH /internal/notifications/:id/read`
- `POST /internal/notifications/read-all`
- `PATCH /internal/notifications/:id/dismiss`

All scoped to `X-Tenant-Id`/`X-Organization-Id`/`X-User-Id` - never cross-user.

## Devices (push)

- `POST /internal/devices` - upsert `{device_id, platform, push_token, app_code?}`.
- `DELETE /internal/devices/:deviceId` - deactivate.

## Presence

- `POST /internal/presence` - `{device_id, state: "FOREGROUND"|"BACKGROUND", app_code?}`.
  TTL-based (see `PRESENCE_TTL_SECONDS`); a crashed app is handled by TTL expiry, not a callback.

## Preferences

- `GET /internal/preferences`
- `PUT /internal/preferences` - `{event_code?, category?, email_enabled, push_enabled,
  in_app_enabled, sms_enabled, whatsapp_enabled, quiet_hours_enabled, quiet_hours_start,
  quiet_hours_end, timezone, digest_mode}`.

## Event policies

- `GET /internal/policies` - list effective policies at the caller's scope.
- `PUT /internal/policies` - upsert a policy (organization/tenant/platform scope resolved by
  whether `X-Tenant-Id`/`X-Organization-Id` are sent).

## Templates

- `GET /internal/templates`
- `GET /internal/templates/:id` - includes all versions.
- `POST /internal/templates/drafts` - `{template_code, event_code, channel, subject_template?,
  title_template?, body_template, variable_schema, channel_metadata}`.
- `PATCH /internal/templates/versions/:versionId` - edit a DRAFT only.
- `POST /internal/templates/versions/:versionId/preview` - `{data}` -> rendered content.
- `POST /internal/templates/versions/:versionId/publish` - DRAFT -> PUBLISHED (immutable after).
- `POST /internal/templates/versions/:versionId/archive`
- `POST /internal/templates/:id/rollback` - `{version_number}` re-points current published version.

## DLQ

- `GET /internal/dlq?status=&cursor=&limit=`
- `GET /internal/dlq/:id`
- `POST /internal/dlq/:id/redrive` - refuses if the delivery already succeeded, or the channel is
  not currently configured.
- `POST /internal/dlq/:id/resolve` - `{resolution_note?}`.

## Analytics

- `GET /internal/analytics/overview`
- `GET /internal/analytics/channels`
- `GET /internal/analytics/events`
- `GET /internal/analytics/templates`
- `GET /internal/analytics/aggregation`
- `GET /internal/analytics/digests`
- `GET /internal/analytics/retries`
- `GET /internal/analytics/dlq`

All analytics routes require tenant scope and read from PostgreSQL directly (no daily rollup
tables yet - see known limitations).
