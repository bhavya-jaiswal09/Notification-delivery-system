# Phase 11 — EMAIL channel → Asynchronous Email Service handoff

Phases 0-10 (on the Email Service side) are frozen. This phase makes Notification Service's EMAIL
channel the authoritative caller of the independent `asynchronous-email-service`, closes one real
gap the audit found (suppression handling), and fixes one real idempotency gap in the shared
delivery processor. Phase 12 (legacy email retirement / final cutover) is explicitly **not**
started here.

## Audit finding: this integration already existed

Before writing any code, the actual repository was audited (not assumed from documentation). The
finding: `src/channels/email/email.channel.js` + `src/queues/workers/deliveryProcessor.js` +
`src/retry/retryPolicy.js` already implement essentially everything Phase 11 asks for -
independent service, HTTP client (no SMTP/nodemailer anywhere in this repo), per-delivery
deterministic `Idempotency-Key`, tenant/org header propagation from `trustedScope.js`'s trusted
context (never browser-supplied), RETRYABLE/TERMINAL/AMBIGUOUS classification feeding the shared
bounded-backoff retry pipeline, DLQ on exhaustion, `external_reference` correlation column already
present (no migration needed), and full test coverage
(`tests/integration/emailChannel.test.js`, `emailIntegration.test.js`).

**What Phase 11 actually did**, given that starting point:

1. Verified the existing contract against the Email Service's real, current API (not a
   hypothetical one) and found it correct in every respect except one.
2. Found and fixed the one real gap: **suppression handling** (see below) - the Email Service's
   Phase 10 acceptance-time suppression check was returning a 422 that the existing code could not
   distinguish from an ordinary validation 422, so a suppressed recipient would have been recorded
   as an ordinary `FAILED_TERMINAL` → `DLQ`, contrary to spec.
3. Found and fixed a second real gap while implementing the first: the shared
   `processDeliveryJob`'s idempotent-reprocessing guard did not include the new `SUPPRESSED`
   status, so a duplicate/replayed BullMQ job for an already-suppressed delivery would have
   re-attempted dispatch instead of being skipped.
4. Proved the whole contract - including the fix - against a real running
   `asynchronous-email-service` instance (real PostgreSQL, real HTTP, no mocks) in addition to each
   repo's own test suite.

No new HTTP client, no new environment variables, no migration, no BFF changes, and no frontend
changes were needed - the existing implementation already satisfied the architecture this phase
specifies.

## Architecture (unchanged, confirmed correct)

```
Application/Business Service
        v
Notification Service (orchestrator: policy, preference, aggregation, template_code selection)
        v
Asynchronous Email Service (rendering, provider selection, suppression, queueing, delivery)
        v
PostgreSQL Outbox -> Email Worker -> Provider Adapter -> SMTP / future provider
```

Notification Service decides *that* an EMAIL notification is required and *what template_code and
business data* it needs. The Email Service decides *how* it is rendered, accepted, suppressed,
queued, and delivered. Notification Service never touches SMTP, never decrypts provider
credentials, never resolves a template version, and never queries the Email Service's suppression
list directly - it only reacts to what `POST /internal/emails` returns.

## Environment (already correct, unchanged)

```
ASYNC_EMAIL_SERVICE_URL=http://127.0.0.1:9120
ASYNC_EMAIL_SERVICE_API_TOKEN=<must equal the Email Service's INTERNAL_SERVICE_TOKEN_NOTIFICATION>
ASYNC_EMAIL_SERVICE_TIMEOUT_MS=15000
```

`src/config/env.js`'s `isEmailConfigured()` gates the channel on both being present; `.env.example`
already documents this block. `.env.test` explicitly blanks these three vars so a developer's real
`.env` values can never leak into a test run (dotenv's default `config()` only sets keys not
already in `process.env`).

## Authentication and scope propagation (already correct, unchanged)

Server-to-server only, no BFF in this path. `email.channel.js`'s `buildHeaders()`:

```
Authorization: Bearer <ASYNC_EMAIL_SERVICE_API_TOKEN>
X-Tenant-Id: <delivery.tenantId>
X-Organization-Id: <delivery.organizationId>
Idempotency-Key: notification-delivery:<delivery.id>
X-User-Id: <delivery.rendered.actorUserId>   (only when a real person triggered the event)
```

`tenantId`/`organizationId` on the `delivery` row are themselves derived from
`trustedScope.js`'s trusted context at event-ingestion time, never from anything a browser
supplied. A system-generated notification (no `actorUserId`) omits `X-User-Id` entirely - the
Email Service's own default (`actorType: SERVICE` when no `X-User-Id` is present) is correct and
is never second-guessed here. `pino`'s redaction config
(`*.asyncEmailServiceApiToken` in `src/config/logger.js`) already keeps the token out of every log
line.

## Idempotency (already correct, unchanged)

`buildIdempotencyKey(deliveryId) = "notification-delivery:<deliveryId>"` - stable, reused on every
retry of the same logical delivery, never regenerated. `migration 017`'s `rendered_snapshot`
column guarantees the *content* sent on a retry is byte-identical to the original attempt too, so
the Email Service's idempotency-key-with-a-different-request-hash conflict (`409
IDEMPOTENCY_CONFLICT`) can only happen from a genuine bug, never an ordinary retry. `response.ok`
in `email.channel.js` already treats both a fresh `202` and a replayed `200 + Idempotent-Replay`
as success, extracting `email_id` from the same response shape either way - proven for real in
the cross-service smoke test below (scenario 2).

## Request contract (already correct, unchanged)

```json
{
  "template_code": "crm_lead_assigned",
  "recipients": [{ "type": "to", "email": "agent@example.com", "name": "Agent" }],
  "data": { "lead_name": "Rahul" },
  "priority": "transactional",
  "metadata": { "notification_delivery_id": 42 }
}
```

This is TEMPLATE mode only - `classification` is deliberately omitted (the Email Service's
default, `STANDARD`, is correct for an ordinary notification; `TEST` is never sent for a real
notification). No raw-HTML fallback path exists or is needed here; every notification EMAIL
delivery already has a `template_code` by the time it reaches this channel (`notificationPlanner.js`'s
`planEmailContent()` resolves it from a published EMAIL template's
`channel_metadata.async_email_template_code`, falling back to a documented default mapping from
`event_code` - see `docs/integration.md`).

## Template ownership (already correct, unchanged)

Canonical template ownership stays with the Email Service. Notification Service stores/references
`template_code` only; it does not resolve a version, does not render HTML, and does not maintain a
second authoritative EMAIL template. Exact-version freezing (a queued email always renders the
version that was published at *acceptance* time, even if a newer version is published before the
worker runs) is entirely the Email Service's Phase 7 guarantee - Notification Service never
resolves or references a version id, so there is nothing for it to interfere with.

## The gap found and fixed: suppression handling

**Before this phase:** the Email Service's Phase 10 acceptance-time suppression check rejects a
fully-suppressed send with `422 { error: { code: "UNPROCESSABLE", message: "..." } }` - the exact
same error code an ordinary invalid-template-data rejection also uses. `email.channel.js`
classified every 422 identically (`errorClass: "TERMINAL"`), and `deliveryProcessor.js` sent every
non-retryable failure down the same path: `FAILED_TERMINAL` → a DLQ record. A recipient who had
genuinely bounced or complained through the Email Service's Phase 10 webhook pipeline would show
up in the operational DLQ next to real bugs, and (per spec §16) that is explicitly wrong: a
suppression is expected business behavior, not an operational failure.

**Root cause:** this was a real, narrow gap in the Email Service's own error *contract* - not a
suppression-enforcement bug (Phase 10's suppression logic itself was already correct and
untouched) and not a Notification Service logic bug in isolation. A caller genuinely could not
distinguish the two 422 cases without inspecting the error message text, which the Email Service's
own team should never rely on a downstream caller doing.

**Fix, on the Email Service side** (`Asynchronous-email-service`, minimal and additive):
- `src/errors/errorCodes.js`: new error code `SUPPRESSED` (HTTP 422, same status as
  `UNPROCESSABLE` - no behavior change for existing callers that don't check the code).
- `src/errors/AppError.js`: new `AppError.suppressed(message, details)` static factory.
- `src/services/emailAcceptance.service.js`: the two suppression-rejection throws (single fully-
  suppressed recipient, all-recipients-suppressed) now use `AppError.suppressed()` instead of the
  generic `AppError.unprocessable()`. Message text and HTTP status are unchanged; only `error.code`
  changes, from `"UNPROCESSABLE"` to `"SUPPRESSED"`.
- Verified: full 319/319 unit + 101/101 integration suite still green on the Email Service side,
  plus two new assertions on `error.code === "SUPPRESSED"` in
  `tests/integration/webhookDelivery.test.js`.

**Fix, on the Notification Service side** (this repo):
- `src/channels/email/email.channel.js`: `parseErrorBody()` now also extracts `error.code` from
  the response. When it equals `"SUPPRESSED"`, `dispatch()` returns
  `{ success: false, errorClass: "TERMINAL", errorCode: "ASYNC_EMAIL_SERVICE_SUPPRESSED", suppressed: true, suppressionReason: "EMAIL_SUPPRESSED_BY_ASYNC_EMAIL_SERVICE" }`
  - a distinct, additive branch checked *before* the generic status-code classification, never by
    matching on the message string.
- `src/queues/workers/deliveryProcessor.js`: a new branch, checked before `shouldRetry()`, handles
  `result.suppressed === true` by recording exactly one delivery attempt (for audit visibility,
  `retryable: false`) and calling
  `updateDeliveryStatus(deliveryId, "SUPPRESSED", { suppression_reason, completed_at })` - the
  existing `SUPPRESSED` status value (already in the frozen `notification_deliveries` status enum,
  migration 004, previously only ever set at *planning* time for `NO_RECIPIENT_EMAIL`) is reused
  for this *dispatch-time* suppression rather than inventing a new status. **No retry is
  scheduled and no DLQ record is created** for this branch - it returns immediately after the
  status update.

**The second gap found while fixing the first:** `processDeliveryJob`'s idempotent-reprocessing
guard (`if (delivery.status === "SUCCEEDED" || "FAILED_TERMINAL" || "DLQ") return;`) did not
include `"SUPPRESSED"`. Since BullMQ delivers at-least-once, a duplicate/replayed job for an
already-suppressed delivery would have silently fallen through to a *second* real dispatch attempt
against the Email Service instead of being skipped as already-resolved. Fixed by adding
`"SUPPRESSED"` to that guard - a one-line, narrowly-scoped change with no effect on any other
status or channel. Proven in
`tests/integration/emailSuppression.test.js` ("re-processing an already-SUPPRESSED delivery... is
idempotent - no second attempt is recorded").

## Handoff status model (already correct, unchanged, extended by the fix above)

| Notification `notification_deliveries.status` | Meaning |
|---|---|
| `CREATED` | Planned, not yet dispatched |
| `PROCESSING` | Dispatch in flight |
| `SUCCEEDED` | Email Service accepted responsibility (202 QUEUED or 200 idempotent-replay) - **not** proof of final delivery |
| `RETRY_WAIT` | A RETRYABLE/AMBIGUOUS dispatch failure, backoff scheduled |
| `SUPPRESSED` | Either no recipient email at all (planning-time), or the Email Service rejected every recipient as suppressed (dispatch-time, this phase) |
| `FAILED_TERMINAL` → `DLQ` | A genuine non-retryable failure (invalid template data, auth misconfiguration, etc.) |

`SUCCEEDED` intentionally does not mean "delivered to the mailbox" - it means the Email Service
took ownership. This repo has no downstream delivery-feedback (DELIVERED/BOUNCED/COMPLAINED)
synchronization (see the decision below), so `SUCCEEDED` is where EMAIL delivery visibility
currently ends inside Notification Service, by design.

## Error classification (already correct, unchanged; now covers 3 buckets + suppression)

| Email Service response | `errorClass` | Retried? |
|---|---|---|
| Network error / timeout | `RETRYABLE` | yes (safe: same Idempotency-Key) |
| `429, 502, 503, 504`, or any `>= 500` | `RETRYABLE` | yes |
| `422` with `error.code = "SUPPRESSED"` | `TERMINAL` (`suppressed: true`) | **no** - recorded `SUPPRESSED`, no DLQ |
| `400, 401, 403, 404, 409, 413`, or `422` (any other code) | `TERMINAL` | no - `FAILED_TERMINAL` → `DLQ` |
| Anything else | `AMBIGUOUS` | per `retryPolicy.js` (bounded) |

401/403 are treated as configuration/security faults, not ordinary transient failures - `TERMINAL`
means `shouldRetry()` never retries them, so a bad token cannot become an unbounded retry storm.
The token itself is never logged (pino redaction) and never appears in any error surfaced to a
delivery record (`safeErrorMessage` is drawn only from the Email Service's own client-safe
response body).

## Retry ownership (already correct, unchanged)

Notification Service retries *only the handoff itself* (`deliveryProcessor.js`'s bounded
exponential backoff, `src/retry/retryPolicy.js`). Once the Email Service has returned a successful
accepted response, Notification Service stops - all further retry/reconciliation (outbox retries,
worker retries, provider retries, the Email Service's own DLQ, its reconciliation role) belongs
entirely to the Email Service. There is exactly one retry engine per hop; this phase did not add a
second one.

## Delivery-feedback synchronization: decision

Per the decision rule (store `email_id` and stop at the handoff status, vs. query-on-demand, vs.
full callback/event propagation - simplest correct option first): **Option A was chosen - store
`external_reference` (the Email Service's `email_id`) and keep the Notification-level status at
`SUCCEEDED`/`SUPPRESSED`/`FAILED_TERMINAL`.** No polling, no callback endpoint, and no new
reconciliation worker were added.

Reasoning: the audit found no existing Notification Service UI or consumer that reads a final
DELIVERED/BOUNCED/COMPLAINED state for EMAIL specifically - the only admin-facing delivery surface
in this repo is the generic DLQ list/redrive (`src/modules/dlq/`), which already works for EMAIL
via the shared `notification_deliveries`/`notification_delivery_attempts` model, and the in-app
feed API (`src/modules/notifications/notifications.routes.js`) has nothing to do with EMAIL at
all. Building bounded status reconciliation against
`GET /internal/emails/:emailId` for a requirement that does not exist yet would be speculative.
`email_id` is already durably stored (`external_reference`), so if a genuine downstream-status
requirement appears later, the correlation key needed to build Option B or C already exists -
nothing about this decision forecloses it.

## Multi-channel independence (already correct, unchanged, now proven for the new path too)

A suppressed/failed EMAIL delivery never affects other channels for the same
`notification_request` - each channel's delivery row and worker job are independent from creation
onward. Proven for the new suppression path specifically in
`tests/integration/emailSuppression.test.js` ("a suppressed EMAIL delivery does not affect other
channels for the same request").

## Files changed in this phase

**`asynchronous-email-service`** (all additive, no behavior change for existing callers):
- `src/errors/errorCodes.js` - new `SUPPRESSED` code.
- `src/errors/AppError.js` - new `AppError.suppressed()` factory.
- `src/services/emailAcceptance.service.js` - suppression rejections now use the new factory.
- `tests/integration/webhookDelivery.test.js` - two new `error.code === "SUPPRESSED"` assertions.

**`notification-service`** (this repo):
- `src/channels/email/email.channel.js` - detects `error.code === "SUPPRESSED"`, returns a
  distinct `suppressed: true` result.
- `src/queues/workers/deliveryProcessor.js` - new suppression branch (status `SUPPRESSED`, no
  retry, no DLQ); `SUPPRESSED` added to the idempotent-reprocessing guard.
- `tests/integration/emailChannel.test.js` - two new tests for the SUPPRESSED classification.
- `tests/integration/emailSuppression.test.js` (new file) - three integration tests: suppression
  recorded correctly with no DLQ, idempotent re-processing of an already-suppressed delivery,
  channel independence.
- `docs/phase-11-notification-email-handoff.md` (this file).

No migration was needed on either side. No BFF changes were needed (Notification Service already
calls the Email Service directly, server-to-server). No frontend changes were needed (no existing
Notification UI surfaces EMAIL-specific delivery status beyond the generic DLQ view, which already
works unchanged).

## Testing

- **Notification Service**: 30/30 unit, 109/109 integration (104 pre-existing + 5 new: 2 in
  `emailChannel.test.js`, 3 in `emailSuppression.test.js`). No regression in any other channel
  (IN_APP, PUSH, aggregation, digests, DLQ, presence, scheduling all covered by the same
  integration run).
- **Email Service**: 319/319 unit, 101/101 integration - unchanged from before this phase plus the
  two new suppression-code assertions.
- **Real cross-service smoke test** (manual verification for this phase, not a permanent file in
  either repo - neither repo's test convention spins up the other service): a real
  `asynchronous-email-service` `email-api` process was started against real PostgreSQL/Redis, and
  hit with the *exact* header/body shape `email.channel.js` sends. All five scenarios passed:
  1. Successful handoff: `202 QUEUED` + a real `email_id`.
  2. Lost-response idempotent replay: same `Idempotency-Key` → `200` + `Idempotent-Replay: true` +
     the identical `email_id`; exactly one `email_messages` row exists in the database.
  3. Suppression: after suppressing the recipient, the same template/recipient combination →
     `422` with `error.code = "SUPPRESSED"`.
  4. Wrong-scope isolation: the identical request replayed under a different tenant/org is
     rejected (no template exists in that scope - it can never resolve against another tenant's
     template).
  5. Null user: a system-generated notification (no `X-User-Id`) is accepted normally, with
     `user_id = NULL` and `actor_type = 'SERVICE'` recorded - no user was ever fabricated.

## Security audit

- [x] The Email Service token never reaches the frontend (server-to-server only, no BFF hop).
- [x] The token is never logged (pino redaction path already covered it; unchanged).
- [x] `tenant_id`/`organization_id` are never defaulted or fabricated - they come from
      `trustedScope.js`'s verified context, all the way through to the delivery row.
- [x] `X-User-Id` is never invented for a system-generated notification - omitted entirely rather
      than substituting `0`, `1`, or a service account id.
- [x] Notification Service cannot mutate another tenant's email - proven in the cross-service
      smoke test (scenario 4).
- [x] Suppression cannot be bypassed - Notification Service has no code path that reads or writes
      `email_suppressions`; it only reacts to what the Email Service's acceptance response says.
- [x] Provider credentials remain entirely inaccessible to Notification Service (no SMTP code
      exists in this repo at all).
- [x] Idempotency prevents duplicate sends under a lost/retried response - proven in the
      cross-service smoke test (scenario 2) and in `dispatchRetry.test.js`'s existing H2 coverage.

## Known risks / deferred items

- No downstream delivery-feedback (DELIVERED/BOUNCED/COMPLAINED) visibility inside Notification
  Service - a deliberate Option-A decision (see above), not an oversight. `external_reference`
  already carries the correlation key needed if this is required later.
- The Email Service's `SUPPRESSED` error code is a genuinely new, additive contract element; any
  *other* caller of `POST /internal/emails` that inspects `error.code` for the suppression case
  specifically (none currently exist besides this one) would need the same one-line check this
  phase added.
- Legacy/direct email code: none exists in this repository to deprecate - the audit confirmed
  there is no legacy synchronous email-service integration, no nodemailer, and no SMTP code
  anywhere in `notification-service`.

## Phase 12 handoff

Phase 12 (final cutover / legacy email retirement) was explicitly **not** started. There is no
legacy EMAIL integration in this repository to retire - Notification Service's EMAIL channel has
targeted the Asynchronous Email Service exclusively since before this phase began. What Phase 12
will find already in place: a correct, idempotent, suppression-aware handoff with full test
coverage on both sides and a proven real cross-service contract. What Phase 12 will still need to
decide for itself (out of scope here): whether any *other*, non-Notification-Service caller in the
platform still needs migrating off a legacy/direct email path, and whether the Option-A
delivery-feedback decision above should be revisited once a concrete downstream consumer exists.
