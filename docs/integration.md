# Integration Guide (for domain services / BFF)

For the full field-by-field payload schema and per-channel behavior, see
`docs/channel-contracts.md`; for real, currently-used event codes and how to add a new one, see
`docs/event-catalog.md`. This doc is the worked walkthrough.

## Sending an event

```
POST /internal/notification-events
Authorization: Bearer <NOTIFICATION_SERVICE_API_TOKEN>
X-Tenant-Id: 12
X-Organization-Id: 4
X-Software-Id: crm
X-User-Id: 101
X-Source-Service: lead-service
Idempotency-Key: crm.lead.assigned:981:104
Content-Type: application/json

{
  "event_id": "evt_01J...",
  "event_code": "crm.lead.assigned",
  "event_version": 1,
  "source_service": "lead-service",
  "occurred_at": "2026-09-11T10:30:00Z",
  "actor_user_id": 101,
  "entity": { "type": "lead", "id": "981" },
  "recipients": [{ "user_id": 104, "email": "agent@example.com", "name": "Agent 104" }],
  "data": { "lead_id": 981, "lead_name": "Rahul Sharma" }
}
```

`X-Software-Id` is optional at ingestion (an event with none is treated as platform-wide for
scoping purposes) but strongly recommended for any multi-product tenant - devices/preferences/
digest subscriptions/webhook endpoints are all genuinely software-scoped (real columns, not the
event_code-prefix convention), so a CRM event without `X-Software-Id` may not reach a
device that only registered for the `crm` software.

Returns `202 { success: true, data: { event_id, status: "RECEIVED", duplicate } }` immediately -
`data.event_id` is the **database id** (a number), not an echo of the request body's own string
`event_id`. Orchestration (policy/preference/aggregation/template resolution, delivery creation,
channel dispatch) happens asynchronously afterward. The caller never blocks on delivery outcome.

### Error responses

| Status | code | Meaning |
|---|---|---|
| `400` | `MISSING_SOURCE_SERVICE_HEADER` | `X-Source-Service` header missing |
| `400` | `SOURCE_SERVICE_MISMATCH` | Header doesn't match `body.source_service` (never trust the body alone for this) |
| `401` | - | Missing/invalid bearer token |
| `422` | `INVALID_EVENT_SCHEMA` | Failed Zod validation - `errors` carries the field-level detail |
| `429` | `RATE_LIMITED` | Exceeded `RATE_LIMIT_EVENTS_PER_MINUTE` (default 300/min) for this `source_service`+tenant - a fixed 60s Redis window, resets automatically; see `docs/operational-runbook.md` if this fires unexpectedly for a legitimate high-volume producer |

### Idempotency, two independent dimensions

1. `(source_service, event_id)` - a real unique constraint. A producer that always sends the
   same `event_id` for the same logical event gets this for free, no header needed.
2. `Idempotency-Key` (optional header) - scoped per tenant+org+source_service (migration 019).
   Useful when the producer can't guarantee a stable `event_id` across a retry (e.g. it
   generates a fresh one each attempt) but can guarantee a stable idempotency key.

Both collapse a replay to the exact same event row with `duplicate: true` - never a second
insert, never a second dispatch.

`recipients[].email`/`.name` are optional and only matter if the EMAIL channel applies to that
recipient - notification-service has no user directory of its own, so if you want EMAIL to work
for a recipient, the producer must include their address here. Omitting it is fine for events
that only need IN_APP/PUSH; the EMAIL delivery (if the policy enables it) is simply created
`SUPPRESSED` with reason `NO_RECIPIENT_EMAIL` rather than failing.

## Event naming

`domain.entity.action` - e.g. `crm.lead.assigned`, `calendar.appointment.created`,
`payment.payment.received`, `ticket.ticket.assigned`. `event_version` is mandatory so payload
shape changes can be introduced without breaking existing policies/templates keyed to an older
version (version-specific handling is not yet implemented - see known limitations).

## Recommended pattern for domain services (future work, not part of this service)

```
BEGIN
  UPDATE <business record>
  INSERT INTO <domain>_outbox_events (...)
COMMIT

<domain> outbox publisher -> POST /internal/notification-events
```

If Notification Service is down, the domain service's own transaction still succeeds - the domain
event stays pending in its own outbox and the publisher retries later. Notification Service does
not require Kafka/RabbitMQ; the HTTP contract is broker-neutral so a message broker could be
inserted between domain services and Notification Service later without changing this contract.

## BFF header convention

This service was built to match the platform's established `X-Tenant-Id`/`X-Organization-Id`/
`X-User-Id` (PascalCase) convention, the same one `Lead-Service` uses - not the lowercase
`tenant_id`/`organization_id` convention some other services use. A BFF proxy already exists
(`bff-service-triostack-suite/src/services/notificationProxy.service.js`, mounted at
`/api/notifications`) covering the feed/devices/presence/preferences/digest-subscriptions APIs -
event ingestion is called directly by domain services, not proxied through the BFF.
