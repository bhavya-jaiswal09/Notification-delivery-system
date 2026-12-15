# Reliability Hardening (H1-H15 pass)

This documents the hardening pass applied on top of the initial implementation, and the one
gap intentionally left open.

## H2: replay-safe orchestration (the critical fix)

**Root cause:** `notification_requests`/`notification_deliveries` had no uniqueness tying them to
`(event_id, recipient_user_id)` / `(request_id, channel)`. The dispatch worker's per-recipient
loop was safe to crash mid-transaction (each recipient's write was already atomic), but NOT safe
to replay across recipients - a retry after a late recipient's failure would re-loop over every
recipient, including ones that already succeeded, creating duplicate requests/deliveries.

**Fix:** migration `018_replay_safety_constraints.sql` adds:
- `UNIQUE (event_id, recipient_user_id) WHERE event_id IS NOT NULL` on `notification_requests`
- `UNIQUE (request_id, channel)` on `notification_deliveries`
- `UNIQUE (delivery_id)` on `in_app_notifications` (defense in depth)

`createRequestWithDeliveries` (`src/modules/notifications/notifications.repository.js`) now uses
`INSERT ... ON CONFLICT DO NOTHING` + a follow-up `SELECT` to reuse an existing request, and only
inserts the channels that don't already have a delivery row - a retry "fills in" what's missing
instead of duplicating what's already there. See `tests/integration/replaySafety.test.js`.

**Secondary bug found during the audit:** `addEventToBucket` (aggregation) appended the same
`eventDbId` twice into an open bucket on replay, inflating `event_count`. Fixed with a
de-duplication check before appending.

## H3: safe automatic dispatch retry

Now that H2 makes replay safe, dispatch queue jobs are published with BullMQ's own
`attempts`/custom `backoff` (reusing the same exponential+jitter formula as channel retries -
`src/retry/retryPolicy.js`). `dispatchWorker.js` classifies each planning failure: `TERMINAL`
marks the event `FAILED` immediately (no BullMQ retry wasted); `RETRYABLE`/`AMBIGUOUS` rethrows
so BullMQ retries the whole job. Once BullMQ's own attempt cap is exhausted, the worker's
`failed` listener marks the event `FAILED` for operator visibility.

## H9 follow-on: aggregation recovery sweep

Writing aggregation tests surfaced a related gap: the only durable record of an open bucket is
`notification_aggregation_groups` - the BullMQ delayed finalize job is a convenience, not the
source of truth. If Redis lost that job (flush, crash, TTL eviction), the bucket would never
auto-finalize. `recoverOverdueAggregationGroups()` (`schedules.service.js`) now runs on every
scheduler tick, finalizing any bucket whose window has passed but was never finalized -
`finalizeAggregationGroup` is already idempotent (lock + `finalized=FALSE` claim), so this is
always a safe no-op when the "real" job also fires normally.

## Known gap left open: digest execution replay-safety

`executeDigest` (`digests.service.js`) is NOT wrapped in the same request/delivery-level
idempotency as H2 - a crash between `createRequestWithDeliveries` and `markSubscriptionSent`
during digest execution could, if manually retried, re-collect the same event window and create
a second digest notification.

**Why this is lower priority than H2 was:** there is currently no automatic retry path that
would trigger this - `executeDueSchedules` marks a failed schedule row `FAILED` (not re-queued to
`PENDING`), so nothing automatically re-executes it. The risk only materializes if an operator
manually resets a `FAILED` digest schedule back to `PENDING`. Verified via
`tests/integration/digests.test.js` (H10.5) that concurrent/duplicate scheduler *ticks* cannot
double-execute a schedule (`FOR UPDATE SKIP LOCKED` on `notification_schedules` already prevents
that).

**Recommended follow-up** (not done in this pass, out of scope per the hardening brief's own
priority order): tie the digest-created request to the specific `notification_schedules.id` (not
just `digest_subscription_id`), so a manual re-execution can detect "this schedule run already
produced a request" the same way H2 does for events.
