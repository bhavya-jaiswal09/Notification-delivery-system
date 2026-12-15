# Event Catalog

This service has no fixed, hardcoded list of valid event codes - any `event_code` matching the
naming pattern is accepted from any authenticated internal caller (see `docs/integration.md`).
This catalog documents the codes that are **actually real today** - either directly referenced
in this repo's own tests/tooling, or accepted by a real downstream mapping - never a speculative
list of codes nothing currently produces or consumes.

## Naming convention

`<software>.<entity>.<action>` - enforced by `events.validation.js`'s
`EVENT_CODE_PATTERN = /^[a-z0-9]+\.[a-z0-9]+\.[a-z0-9_]+$/` (lowercase, exactly two dots,
underscores allowed only in the action segment). The `<software>` prefix is a convention, not a
real database column on every table - some admin surfaces (Policies, DLQ, Templates) display it
as a derived "software" badge purely by parsing this prefix, never as an enforced/validated
relationship. Real `software_id` scoping (a genuine column, enforced) exists separately on
devices, preferences, digest subscriptions, and webhook endpoints (migrations 021-023, 025).

## Real event codes in use

| event_code | software | Used by | Notes |
|---|---|---|---|
| `crm.lead.assigned` | crm | Tests, `pushRouteMapping.js` | Maps to mobile push type `lead_activity` |
| `crm.lead.updated` | crm | Tests, `pushRouteMapping.js` | Maps to mobile push type `lead_activity` (any `crm.lead.*` action does) |
| `crm.followup.upcoming` | crm | `pushRouteMapping.js` (convention-mapped, no producer wired yet) | Maps to mobile push type `followup_upcoming` |
| `crm.followup.overdue` | crm | `pushRouteMapping.js` (convention-mapped, no producer wired yet) | Maps to mobile push type `followup_overdue` |
| `crm.followup.assigned` | crm | `pushRouteMapping.js` (convention-mapped, no producer wired yet) | Maps to mobile push type `followup_assigned` |
| `hrms.leave.approved` | hrms | Tests only | No real HRMS producer wired to this service yet - used purely to prove software-scope isolation from CRM events |

**Anything else is a genuinely valid event_code too** - this service has no allowlist. A new
event code from any producer works immediately for IN_APP delivery (policy defaults to enabled,
see `eventPolicyResolver.js`); PUSH tap-routing (`pushRouteMapping.js`) and a published Template
are the two things that need an explicit addition on the notification-service/mobile side
before a genuinely new event_code gets full treatment - see `docs/channel-contracts.md`.

## Adding a new event code

1. **Producer side**: pick a code following the convention, POST it per
   `docs/integration.md`. Nothing on this service needs to change for basic IN_APP delivery to
   work immediately.
2. **Want push tap-to-navigate to work?** Add a mapping entry to
   `src/orchestration/pushRouteMapping.js` - only if the mobile app has (or will have) a real
   screen for it; this is deliberately code-level, not admin-editable (see that file's own
   comment for why).
3. **Want channel-specific rendered content (a real title/body per channel) instead of the
   generic event_code-derived fallback?** Publish a Template for this event_code via the
   Templates admin UI (`/admin/notifications/templates`) - per channel, per scope tier.
4. **Want it to actually control aggregation/digest/mandatory/webhook behavior?** Configure an
   Event Policy (`/admin/notifications/policies`) for this event_code. The hardcoded platform
   default (`eventPolicyResolver.js`'s `PLATFORM_DEFAULT_POLICY`, used until a real policy row
   exists at any scope tier) is: `enabled=true`, `priority=NORMAL`, `push_enabled=true`,
   `in_app_enabled=true`, and **every other channel (email/sms/whatsapp/webhook) defaults
   `false`** - a new event_code is IN_APP+PUSH-only until someone explicitly opts it into
   EMAIL/WEBHOOK/etc. via a policy.

## Event payload schema

See `docs/channel-contracts.md`'s "Event ingestion payload" section for the full field-by-field
schema (`events.validation.js`'s real Zod contract, not paraphrased).
