# Architecture

```
Domain Services (CRM, Payment, Calendar, LMS, Ticket, ...)
        |
        | POST /internal/notification-events
        | Authorization: Bearer <NOTIFICATION_SERVICE_API_TOKEN>
        | X-Tenant-Id / X-Organization-Id / X-User-Id / X-Source-Service
        v
+-------------------------------------------------------------+
|                    NOTIFICATION SERVICE                     |
|                                                               |
|  notification-api      REST ingestion, feed, admin APIs      |
|  notification-outbox   claims PENDING outbox rows, publishes |
|                        deterministic BullMQ jobs             |
|  notification-worker   dispatch / in-app / push / email      |
|                        retry classification, aggregation     |
|                        finalize                               |
|  notification-scheduler durable digest/schedule execution    |
|                                                               |
|  PostgreSQL (durable source of truth - 17 tables)             |
|  Redis + BullMQ (queues, presence, aggregation buckets only) |
+-------------------------------------------------------------+
        |
        v
  IN_APP -> PostgreSQL (in_app_notifications)
  PUSH   -> FCM
  EMAIL  -> Asynchronous Email Service (wired - POST /internal/emails, TEMPLATE mode only)
  SMS / WHATSAPP / WEBHOOK -> interface placeholders only
```

## Request flow (event to delivery)

1. Domain service POSTs an event to `/internal/notification-events`.
2. `authenticateStaticToken` validates the Bearer token (constant-time compare); `trustedScope`
   builds `req.context` from `X-Tenant-Id`/`X-Organization-Id`/`X-User-Id`/etc; `requireTenantScope`
   rejects tenant-owned requests missing tenant/org.
3. The event is validated (zod schema) and persisted with the outbox row in ONE transaction
   (`insertEventDurably`) - `202 Accepted` is returned immediately, orchestration continues async.
4. `notification-outbox` publisher claims `PENDING` rows (`FOR UPDATE SKIP LOCKED`), publishes a
   BullMQ job with a deterministic `jobId`, and only then marks the row `PUBLISHED`.
5. The dispatch worker loads the event, resolves recipients, and for each recipient runs the
   orchestration engine (`eventPolicyResolver` -> `preferenceResolver` -> `presenceResolver` ->
   `templateResolver` -> `deliveryPlanner`) to decide channels and render content.
6. `createRequestWithDeliveries` writes `notification_requests` + `notification_deliveries` +
   one outbox row per delivery, all in one transaction (the Phase 6 transactional outbox pattern).
7. The outbox publisher publishes those delivery jobs; channel workers (`notification-inapp`,
   `notification-push`, `notification-email`) process them via the shared `deliveryProcessor`,
   which records every attempt, applies the centralized retry policy, and creates a
   `notification_dlq_records` row once a delivery is exhausted or terminal.

## Why PostgreSQL is the source of truth

Every state transition that matters operationally (event received, request created, delivery
succeeded/failed, DLQ) is a row in PostgreSQL BEFORE any BullMQ job is published for it, and the
BullMQ job ID is always derived from the PostgreSQL row's ID. If Redis is unreachable, writes still
commit; if Redis loses its queue state, the outbox publisher/scheduler can always be recovered by
polling PostgreSQL for `PENDING`/undelivered rows. Redis/BullMQ is never consulted as a system of
record - only as a work queue.
