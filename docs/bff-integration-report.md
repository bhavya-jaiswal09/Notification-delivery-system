# BFF / Domain Service Integration Report

This is the authoritative contract for anything calling Notification Service - written for
whoever builds `notificationProxy.service.js` in `bff-service-triostack-suite`, and for domain
services (CRM, Payment, Calendar, LMS, Ticket, ...) that will POST events directly or via the BFF.

## Auth

```
Authorization: Bearer <NOTIFICATION_SERVICE_API_TOKEN>
```

Static, per-caller-service token, compared with `crypto.timingSafeEqual` (never a plain `===`).
The header is deleted from `req.headers` immediately after validation so it can never leak into
logs downstream (same convention as `profile-service`'s `auth.js`).

## Trusted headers

```
X-Tenant-Id: <positive integer>       required for tenant-owned operations
X-Organization-Id: <positive integer> required for tenant-owned operations
X-User-Id: <positive integer>         optional - absent for SERVICE/SYSTEM actors
X-Software-Id: <string>               optional
X-Source-Service: <string>            REQUIRED on event ingestion - must equal body.source_service
X-Request-Id: <string>                optional - echoed back, auto-generated if absent
Idempotency-Key: <string>             optional but strongly recommended on event ingestion
```

`X-Source-Service` is required (not optional) specifically on `POST /internal/notification-events`
and must match `body.source_service` exactly - a mismatch is rejected with `400
SOURCE_SERVICE_MISMATCH`. This is a trust boundary: source_service is recorded from the header,
never taken from the body alone, so a caller holding the shared static token can't claim to be a
different source_service than its own. `Idempotency-Key` uniqueness is scoped per
tenant+organization+source_service (not global) - the same key string is safe to reuse across
different tenants.

This is the **PascalCase** convention (`X-Tenant-Id`, not `tenant_id`) - it matches
`Lead-Service`'s header style and this task's own explicit spec. If the BFF's actual outgoing
client code differs, that's a real inconsistency to resolve before wiring the proxy - see
`docs/integration.md`.

Values are never trusted from the request body - `trustedScope` middleware builds
`req.context` from headers only and `requireTenantScope` rejects tenant-owned requests missing
`X-Tenant-Id`/`X-Organization-Id`. No fake/default tenant, org, or user is ever invented.

## EMAIL channel

Wired to the Asynchronous Email Service (`Triostack-Global-Suite/Asynchronous-email-service`) -
see `src/channels/email/email.channel.js` and `docs/integration.md`'s "Sending an event" section
for the `recipients[].email` requirement. Still returns `CHANNEL_NOT_CONFIGURED` (terminal, no
silent drop) if `ASYNC_EMAIL_SERVICE_URL`/`ASYNC_EMAIL_SERVICE_API_TOKEN` aren't set. As of the
Email Service's current phase, it accepts and queues `TEMPLATE` mode requests but cannot yet
execute the actual send (its own template-rendering phase isn't built) - accepted-and-queued is
the correct/verifiable boundary from this service's side either way; actual delivery is entirely
that service's responsibility.

## What this service does NOT do (by design, this phase)

- No SMTP/email provider code - Notification Service only ever calls the Asynchronous Email
  Service's HTTP API; it never touches SMTP, a provider, or credentials directly.
- No Kafka/RabbitMQ/SNS/SQS - HTTP ingestion only, broker-neutral by design.
- No frontend/BFF UI code.

## Port

`8500` locally (see `.env.example`) - chosen as the next free slot after the highest
`*_SERVICE_URL` port already registered in `bff-service-triostack-suite/.env.example` (8410 /
3031 at time of writing).
