# DLQ / Redrive Runbook

For production support triaging failed deliveries at `/admin/notifications/dlq`. A DLQ record
means a delivery either exhausted its bounded retries, or failed with a `TERMINAL`
classification on the first attempt - it will **never** be retried automatically. Every DLQ
record has a per-record audit trail (redrive/resolve actions) visible in that same admin page.

## Reading a DLQ record

| Field | Meaning |
|---|---|
| `channel` | Which channel failed - `docs/channel-contracts.md` has each channel's own error codes |
| `failure_category` | `TERMINAL` (will never succeed by retrying as-is) or `RETRYABLE`/`AMBIGUOUS` (exhausted retries, but may succeed now if the underlying issue cleared) |
| `failure_code` | A specific code - see the table below |
| `last_error_safe` | Human-readable, redacted message - never includes a token, push token, or the third party's raw response body |
| `attempt_count` | How many times this delivery was actually tried |
| `status` | `OPEN` (needs triage) -> `REDRIVEN` (retry queued, awaiting outcome) or `RESOLVED` (an operator decided no further action is needed) |

## Common failure codes and what to do

| `failure_code` | Channel | Category | What it means | Action |
|---|---|---|---|---|
| `CHANNEL_NOT_CONFIGURED` | any | TERMINAL | This service isn't configured for the channel at all (missing FCM/Email/Webhook-encryption-key env vars) | **Not a per-record problem** - this means EVERY delivery on this channel is failing. Check `/internal/queue-health` and this service's own env config immediately; redriving one record won't help until the underlying config is fixed |
| `PUSH_TOKEN_INVALID` | PUSH | TERMINAL | The device's FCM token was rejected (uninstalled app, revoked token) | Do not redrive - the device is already deactivated automatically (`deactivateDeviceByToken`). No action needed unless the user reports still expecting pushes, in which case check they re-registered a device |
| `ASYNC_EMAIL_SERVICE_SUPPRESSED` | EMAIL | TERMINAL, `suppressed:true` | The recipient bounced/complained previously - Email Service's own suppression list rejected the send | Do not redrive - redriving would still be rejected. Check `email_outcome_status` in the delivery trace for the bounce history; if the suppression is wrong, it must be corrected in the Email Service's own suppression list, not here |
| `ASYNC_EMAIL_SERVICE_HTTP_4xx` (400/401/403/404/409/413/422) | EMAIL | TERMINAL | Invalid request, auth failure, or bad template data | 401/403: check `ASYNC_EMAIL_SERVICE_API_TOKEN` matches the Email Service's `INTERNAL_SERVICE_TOKEN_NOTIFICATION`. Other 4xx: likely a template/data issue - check the delivery trace's `rendered_snapshot` |
| `ASYNC_EMAIL_SERVICE_HTTP_5xx`, `ASYNC_EMAIL_SERVICE_TIMEOUT`, `ASYNC_EMAIL_SERVICE_NETWORK_ERROR` | EMAIL | RETRYABLE (reached DLQ only after exhausting retries) | The Email Service was down/slow during the retry window | Check the Email Service is healthy now, then redrive - safe (`Idempotency-Key` prevents a duplicate send even if the original attempt actually landed) |
| `WEBHOOK_ENDPOINT_NOT_CONFIGURED` | WEBHOOK | TERMINAL, `suppressed:true` | The endpoint was deleted/deactivated between planning and dispatch | Do not redrive - if the endpoint should exist, recreate it at `/admin/notifications/webhooks`; this record itself will never succeed since it targets a config state that's gone |
| `WEBHOOK_HTTP_4xx` | WEBHOOK | TERMINAL | The receiving endpoint rejected the request | Check with whoever owns that endpoint - the signature/payload shape may need their-side changes. Never redrive blindly; the third party's response body is deliberately never surfaced here (untrusted content), only the status code |
| `WEBHOOK_HTTP_5xx`, `WEBHOOK_TIMEOUT`, `WEBHOOK_NETWORK_ERROR` | WEBHOOK | RETRYABLE | The receiving endpoint was down/slow | Confirm it's back up, then redrive |
| `IN_APP_WRITE_FAILED` | IN_APP | RETRYABLE | A DB write failed (should be rare - IN_APP has no external dependency) | Check Postgres health (`/internal/retention/status`'s implicit connectivity, or `/metrics`'s `notification_dependency_up{dependency="postgres"}`) before redriving |
| `CHANNEL_NOT_IMPLEMENTED` | SMS/WHATSAPP | TERMINAL | These channels are placeholders (`docs/channel-contracts.md`) | Never redrive - will never succeed until a real adapter exists. If real DLQ volume appears here, a policy has `sms_enabled`/`whatsapp_enabled` on for events that shouldn't have them yet |

## Redrive

- **Single record**: `POST /internal/dlq/:id/redrive` - goes through the exact same
  `deliveryProcessor.js` path a normal retry does, no separate/weaker code path. Refused with a
  clear reason if the underlying delivery already `SUCCEEDED` (never resend a success) or the
  channel isn't currently configured.
- **Bulk redrive**: `POST /internal/dlq/bulk-redrive` with `{ ids: [...] }`, bounded to 25
  records per request (`MAX_BULK_REDRIVE`). Automatically **skips** any record categorized
  `TERMINAL` - bulk redrive never blindly retries something that can never succeed; only use
  single-record redrive if you've specifically confirmed the underlying issue is fixed for a
  TERMINAL record.
- **Rate-limited**: redrive itself is rate-limited (`dlqRedriveRateLimit`, keyed per caller) to
  prevent an accidental retry storm.

## Resolve

`POST /internal/dlq/:id/resolve` with `{ resolution_note }` - marks the record handled without
retrying (e.g. "confirmed with the customer directly, no resend needed", or "this was the
`crm.lead.assigned` webhook bug, fixed in policy config, no action needed on this specific
record"). The note is required and shows up in the admin UI - always leave one, it's the only
record of *why* a DLQ item was closed without a successful delivery.

## When DLQ volume spikes

See `docs/operational-runbook.md`'s `NotificationDLQGrowthRateHigh` /
`NotificationDLQOpenBacklogHigh` alert entries - the short version: group by `channel` and
`failure_category` first (Analytics admin page, or `notification_dlq_records_total` metric `by
(channel, failure_category)`) before triaging individual records; a spike is almost always one
root cause (a misconfigured env var, a downstream outage, or a bad policy change), not dozens of
unrelated failures.
