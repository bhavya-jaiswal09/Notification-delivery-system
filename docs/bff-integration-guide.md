# BFF Integration Guide

The current, complete picture of how `bff-service-triostack-suite` integrates with this
service - both the consumer-facing surface (frontend/mobile-driven) and the Super Admin
surface (10 separate admin route families). Supersedes `docs/bff-integration-report.md` (kept
as the original Phase-11 EMAIL-handoff-specific historical record) as the day-to-day reference.

## Two integration styles, never mixed

1. **Consumer-facing** (`bff-service-triostack-suite/src/routes/notification.routes.js`,
   mounted at `/api/notifications`): `authenticateSession` + `requireTenantAccess` - a real
   logged-in user's own session. Scope (`tenant_id`/`organization_id`/`user_id`) comes from the
   verified session, **never** from the request body/query.
2. **Super Admin** (10 separate route files, each mounted at `/api/admin/notifications/*`):
   `requireSuperAdmin()` only - no tenant/org session exists for a Super Admin, so scope is
   resolved from the admin's own **explicit query/body params** instead
   (`tenantId`/`organizationId`/`softwareId`), forwarded as trusted headers. **Never** trust a
   browser-supplied header directly - only query/body params, validated by
   `requireSuperAdmin()` gating who can even reach the controller.

Both styles proxy through the same `notificationProxy.service.js#forward()` helper - a static
internal token (`NOTIFICATION_SERVICE_API_TOKEN`, held only in the BFF's own `.env`, never sent
to the browser) plus `X-Tenant-Id`/`X-Organization-Id`/`X-Software-Id`/`X-User-Id` headers
built from whichever of the two styles above is in play. The browser **never** talks to
notification-service directly.

## Consumer-facing routes (`/api/notifications`)

| Method | Path | notification-service target |
|---|---|---|
| `GET` | `/unread-count` | `/internal/notifications/unread-count` |
| `POST` | `/read-all` | `/internal/notifications/read-all` |
| `GET` | `/` | `/internal/notifications` (the feed) |
| `GET` / `PATCH` | `/:id`, `/:id/read`, `/:id/dismiss` | `/internal/notifications/:id` |
| `POST` / `DELETE` | `/devices`, `/devices/:deviceId` | `/internal/devices` |
| `POST` | `/presence` | `/internal/presence` |
| `GET` / `PUT` | `/preferences` | `/internal/preferences` |
| `GET` / `POST` / `PATCH` / `DELETE` | `/digest-subscriptions[/:id]` | `/internal/digest-subscriptions` |

`X-Software-Id` is required on every one of these (`requireTenantAccess`'s own subscription gate
needs it) even though not every downstream table is itself software-scoped - see
`notification.controller.js`'s own comment for the full reasoning.

## Super Admin routes (`/api/admin/notifications/*`)

Every one of these is `requireSuperAdmin()`-gated and, where it mutates state, calls
`sendAuditLog()` (fire-and-forget, best-effort - never blocks the response on the audit
service being up).

| Base path | Controller | Covers |
|---|---|---|
| `/templates` | `notificationTemplatesAdmin` | Event template draft/publish/rollback lifecycle |
| `/policies` | `notificationPoliciesAdmin` | Event policy CRUD + `/resolve` (platform/tenant/org resolution preview) |
| `/analytics` | `notificationAnalyticsAdmin` | Overview/channels/priority/events/event-codes/templates/aggregation/digests/retries/dlq - all bounded-date-range, server-side aggregated |
| `/dlq` | `notificationDlqAdmin` | List/get/trace/redrive/bulk-redrive/resolve - see `docs/dlq-redrive-runbook.md` |
| `/deliveries` | `notificationDeliveriesAdmin` | Delivery Explorer - search by deliveryId/requestId/eventId, generic lifecycle trace (shares one implementation with DLQ's own trace) |
| `/digests` | `notificationDigestsAdmin` | Digest subscription admin browse/history (separate surface from the consumer-facing one - can see across every user) + create/update/deactivate (reuses the consumer write path with an admin-resolved target user) |
| `/queue-health` | `notificationQueueHealthAdmin` | Real-time BullMQ/outbox/DLQ/scheduler health - platform-wide only, no scope headers sent at all (matches the downstream route's own no-`trustedScope` design) |
| `/webhooks` | `notificationWebhooksAdmin` | WEBHOOK endpoint CRUD (URL/signing secret/timeout) - always requires tenant+org, no platform tier |
| `/retention` | `notificationRetentionAdmin` | Retention policy status + manual cleanup trigger - platform-wide, no scope |
| `/events` | `notificationEventsAdmin` | Event Inspector - browse/detail/safe-replay, see `docs/event-catalog.md` |

## Adding a new admin route family

The established pattern, followed by every file above (copy the closest existing one rather
than inventing a new shape):

1. **notification-service side**: a new `xAdmin.routes.js` (separate from any consumer-facing
   router for the same resource), `authenticateStaticToken` + `trustedScope` (add
   `requireTenantScope` only if the resource genuinely has no platform-wide tier - webhooks and
   digests do, policies/templates/analytics/dlq/deliveries/queue-health/retention/events don't).
2. **BFF side**: `xAdmin.controller.js` with an `adminScope(req)` helper reading
   `tenantId`/`organizationId`/`softwareId` from `req.query`/`req.body` (never headers), a
   `handleError` wrapping `DownstreamServiceUnavailableError` as `503`, and `sendAuditLog()` on
   every mutating action; `xAdmin.routes.js` behind `requireSuperAdmin()`; mount in `app.js`
   under `/api/admin/notifications/<resource>`.
3. **Frontend side**: functions in
   `frontend-triostacksuite-main/apps/web/src/modules/admin/services/notificationAdmin.service.js`,
   a page under `apps/web/src/modules/admin/pages/`, a route in
   `apps/web/src/modules/admin/routes.jsx` (no sidebar entry needed - every notification admin
   page is reachable by direct URL only, matching `email-templates`/`whatsapp-webhook`'s own
   precedent).

## Testing

Every admin controller has a matching `tests/notification*AdminProxy.test.js` in the BFF repo -
a real HTTP loopback server standing in for notification-service, asserting: scope resolved
from explicit params (never headers), the exact downstream path/method, and a `503` (not a raw
error) on a downstream failure. Copy the closest existing one for a new route family rather
than writing the pattern from scratch.
