# Channel Contracts

Every channel implements the same interface (`src/channels/channel.interface.js`):
`validate(context)`, `dispatch(delivery)`, `classifyError(error)`, `getCapabilities()`. Looked
up centrally via `src/channels/channel.registry.js` - orchestration code never branches on a
channel string directly.

## Event ingestion payload

`POST /internal/notification-events` - the one contract every producer integrates against. Full
schema, `src/modules/events/events.validation.js`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `event_id` | string, 1-255 chars | yes | Producer-assigned, unique per `(source_service, event_id)` - the idempotency key for event replay |
| `event_code` | string, matches `^[a-z0-9]+\.[a-z0-9]+\.[a-z0-9_]+$` | yes | See `docs/event-catalog.md` |
| `event_version` | positive integer | yes | Producer's own schema version for this event_code - not interpreted by this service |
| `source_service` | string, 1-100 chars | yes | Must match the trusted `X-Source-Service` header exactly (spoofing via body alone is rejected) |
| `occurred_at` | ISO 8601 datetime | no | When the event actually happened (vs. when it was ingested) |
| `actor_user_id` | positive integer or `null` | no | Who triggered this (a real user), omitted/null for system-generated events |
| `entity` | `{ type: string, id: string }` | no | What business entity this is about - surfaces in PUSH data payload and the event trace |
| `recipients` | array of `{ user_id: number, email?: string, name?: string }` | no (defaults `[]`) | `email` only needed if this event may reach the EMAIL channel - notification-service has no user directory of its own |
| `data` | arbitrary JSON object | no (defaults `{}`) | Passed through to template rendering and channel payloads verbatim |

Headers: `Authorization: Bearer <NOTIFICATION_SERVICE_API_TOKEN>`, `X-Tenant-Id`,
`X-Organization-Id`, `X-Software-Id`, `X-Source-Service` (must equal `body.source_service`),
optional `Idempotency-Key` (a second, independent idempotency dimension scoped per
tenant+org+source_service - see migration 019).

Response: `202 { success: true, data: { event_id: <db id>, status, duplicate: boolean } }` -
note `data.event_id` is the **database primary key** (a number), not an echo of the request's
own string `event_id` field. A replayed request (same `source_service`+`event_id`, or same
`Idempotency-Key`) returns the same `event_id` with `duplicate: true`, never a second row.

## IN_APP

- No external dependency, no configuration. `getCapabilities().configured` is always `true`.
- `dispatch()` writes one row to `in_app_notifications` (`ON CONFLICT (delivery_id) DO NOTHING`
  - migration 018 - at most one row per delivery, ever).
- Never suppressed by quiet hours (the durable feed stays available even during a recipient's
  configured do-not-disturb window).
- Rendered fields: `title`, `body`, `category`, `icon`, `imageUrl`, `entityType`, `entityId`,
  `deepLink`, `expiresAt` - resolved from a published Template, or a safe humanized-event_code
  fallback when none exists (`notificationPlanner.js`'s `renderChannelContent`).

## PUSH (FCM)

- Requires `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` - see
  `docs/firebase-setup.md`. `getCapabilities().configured` is `false` without all three.
- Fans out to every active device for the recipient (`notification_devices`); considered
  accepted if FCM accepts on **at least one** device - per-device outcome recorded separately in
  `notification_push_attempts` (migration 020), an invalid token deactivates that one device
  without failing the whole delivery.
- Suppressed when the recipient is present in the foreground on **any** device, unless the
  policy's `send_push_when_foreground` is set (`presenceResolver.js`).
- **Tap-routing payload** (`push.channel.js`'s `routingContext`, merged into FCM `data`):
  `type` (mapped via `pushRouteMapping.js` to the CRM mobile app's known vocabulary - falls back
  to the raw `event_code` when unmapped, which the mobile app safely treats as `'unknown'`),
  `event_code` (always the raw code, for debugging), `notification_id` (the delivery id, stable
  across retries), `entity_type`/`entity_id`, plus `leadId`/`followupId` when the mapping
  resolves them - see `docs/event-catalog.md`'s "adding a new event code" for when a new
  event_code needs a mapping entry to get real tap-to-navigate.

## EMAIL (Asynchronous Email Service handoff)

- Requires `ASYNC_EMAIL_SERVICE_URL`, `ASYNC_EMAIL_SERVICE_API_TOKEN` (must equal that service's
  own `INTERNAL_SERVICE_TOKEN_NOTIFICATION`).
- **Not a raw send** - this service never touches SMTP. `dispatch()` calls
  `POST /internal/emails` on the Email Service with `{ template_code, recipients, data,
  priority: "transactional", metadata: { notification_delivery_id } }`, `Idempotency-Key:
  notification-delivery:<deliveryId>` (stable across retries - a lost-response retry replays
  the same `email_id`, never double-sends).
- A recipient with no `email` on the ingested payload is suppressed at planning time
  (`NO_RECIPIENT_EMAIL`), never even attempted.
- A downstream `422` with `error.code === "SUPPRESSED"` (a genuine bounce/complaint
  suppression) is recorded as delivery status `SUPPRESSED`, never retried, never sent to DLQ -
  distinct from an ordinary validation failure.
- **Delivery-feedback sync** (`src/modules/deliveries/emailOutcomeSync.service.js`): a
  background poll (via the scheduler loop) queries the Email Service's own status for each
  handed-off email and records the real outcome (`DELIVERED`/`BOUNCED`/`COMPLAINED`/etc.) onto
  `notification_deliveries.email_outcome_status` - visible in the Delivery Explorer trace.
  `notification_deliveries.status` itself stays at `SUCCEEDED` (handoff accepted), never
  reinterpreted by this sync.
- See `docs/phase-11-notification-email-handoff.md` for the full original integration writeup.

## WEBHOOK

- Requires `WEBHOOK_SECRET_ENCRYPTION_KEY` (encrypts the per-endpoint signing secret at rest -
  `src/utils/secretEncryption.js`) plus a real `notification_webhook_endpoints` row for the
  event's tenant/org(/software/event_code) - configured via `/admin/notifications/webhooks`.
- **Integration-level, not personal** - unlike every other channel, WEBHOOK fires once per
  *event*, not once per recipient (see `notificationPlanner.js`'s `isPrimaryRecipient` gating),
  is never gated by a recipient's own preference, and is never suppressed by quiet hours.
- Endpoint (URL + secret) is resolved **live at dispatch time**, never frozen at planning time -
  a retry always targets whatever is currently configured.
- Request: `POST <endpoint.url>` with `{ event_code, entity_type, entity_id, occurred_at, data,
  delivery_id, request_id }`. Headers: `X-Webhook-Id` (the delivery id - stable across retries,
  for receiver-side dedup), `X-Webhook-Timestamp` (unix seconds), `X-Webhook-Signature:
  sha256=<hex>` (`HMAC-SHA256(secret, "${timestamp}.${rawBody}")`), `X-Webhook-Event`.
- A deleted/deactivated endpoint at dispatch time is recorded `SUPPRESSED`
  (`WEBHOOK_ENDPOINT_NOT_CONFIGURED`), not retried - an admin removing an integration is
  expected behavior, not an operational failure.
- The third party's own response body is **never** included in any error message
  (`safeErrorMessage`) - only the HTTP status code, since it's untrusted, attacker-influenceable
  content.

## SMS / WHATSAPP

Placeholder adapters only (`src/channels/future/`) - `getCapabilities().configured` is always
`false`, `dispatch()` returns `CHANNEL_NOT_IMPLEMENTED` (TERMINAL, never retried). Policy fields
(`sms_enabled`/`whatsapp_enabled`) exist and are validated, but selecting them has no effect
until a real adapter is built - same "don't invent" boundary this whole service holds itself to
elsewhere.

## Shared delivery machinery (every real channel above)

- **Retry**: `RETRYABLE`/`TERMINAL`/`AMBIGUOUS` classification feeds one shared bounded-backoff
  policy (`src/retry/retryPolicy.js`) - never a per-channel retry loop.
- **DLQ**: retries exhausted or a TERMINAL failure -> `notification_dlq_records`, visible and
  redrivable at `/admin/notifications/dlq`.
- **Idempotency**: deterministic BullMQ jobId per delivery
  (`deliveryJobId()`), an atomic claim (`claimDeliveryForProcessing`) prevents an
  already-terminal delivery from ever being re-dispatched.
- **Latency**: every attempt's wall-clock time is recorded
  (`notification_delivery_latency_ms` Prometheus histogram, `by (channel)`).
