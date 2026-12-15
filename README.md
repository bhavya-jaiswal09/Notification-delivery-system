# Notification Service

## What this service actually does

Other Triostack services (CRM, Payment, Calendar, Ticket, ...) don't send notifications
themselves. When something notification-worthy happens — a lead gets assigned, a payment
comes in, an appointment is booked — they send **one HTTP request** describing "this thing
happened" to this service, and this service figures out the rest:

- **Who** should be told (the recipients on the event)
- **Whether** they should be told at all (their preferences, quiet hours, mandatory-event rules)
- **How** they should be told (in-app feed item? push notification? both?)
- **What** it should say (rendered from a template, or a safe fallback if none exists)
- **When** it's safe to actually send (e.g. don't push if the user's app is already open)
- **What to do if sending fails** (retry a few times with increasing delays, then give up safely)

Think of it as the one place all "hey, tell this user something" logic lives, instead of every
other service reinventing it.

## The three channels today

| Channel | Status |
|---|---|
| **IN_APP** | Fully working. Writes a row the frontend reads for a notification bell/feed. |
| **PUSH** | Fully working, but needs real Firebase (FCM) credentials to actually send. |
| **EMAIL** | Wired to the separate Asynchronous Email Service (`ASYNC_EMAIL_SERVICE_URL`) — this service decides who/why/channel and hands off template_code + data + the recipient's address; it never touches SMTP itself. Requires the event to carry the recipient's email (see "Sending an email" below) - notification-service has no user directory of its own. |

## The big idea in one picture

```
Some other service (e.g. Lead-Service)
        |
        |  "hey, a lead got assigned to user 104"
        v
+----------------------------------------------------+
|                 NOTIFICATION SERVICE                |
|                                                      |
|  1. Save the event durably (so nothing is lost)      |
|  2. Figure out who/how/what (see above)              |
|  3. Save the plan durably too, THEN                  |
|  4. Hand it to a background worker to actually send  |
+----------------------------------------------------+
        |
        v
  In-app feed row created   /   Push notification sent (or safely retried, or given up on)
```

Steps 1 and 3 are the important part: **everything is saved to the database first**, and only
*then* handed off to a background queue to be processed. That way, if the server crashes, gets
restarted, or a network blip happens, nothing is lost — the database always knows the true state,
and a background job can always pick up where things left off. (If you've heard the term
"transactional outbox pattern," that's exactly this.)

## The pieces, in plain terms

This one codebase runs as **four separate processes** (see "Running it locally" below for how to
start each one — you don't need to run all four to understand what they do, just to know they
exist):

| Process | What it does | How to run it |
|---|---|---|
| **API** | The REST server other services and the frontend talk to. | `npm start` |
| **Outbox publisher** | Watches the database for newly-saved work and hands it to the background queue. | `npm run outbox` |
| **Worker** | Actually sends things — writes the in-app row, calls Firebase for push, retries failures. | `npm run worker` |
| **Scheduler** | Runs on a timer for things that happen periodically, like digest emails. | `npm run scheduler` |

Two supporting pieces of infrastructure (not code you write, just software this service depends
on — `docker compose up -d` starts both for you):

- **PostgreSQL** — the database. This is the source of truth. If it's not in Postgres, it didn't
  happen.
- **Redis** — powers the background job queue ([BullMQ](https://docs.bullmq.io)) and a couple of
  short-lived things like "is this user's app currently open right now" (see Presence below).
  Redis is disposable — if it were wiped, nothing important would be permanently lost, because
  Postgres already has the durable record.

## Key concepts, explained

**Event** — the "something happened" message another service sends in
(`POST /internal/notification-events`). Example: `crm.lead.assigned`.

**Policy** — the rules for one event type: which channels are allowed, whether it can be grouped
with similar events (see Aggregation), whether it's mandatory (can't be turned off by the user).
Configurable per-tenant, or a sensible platform-wide default if nobody's customized it.

**Preference** — one user's personal settings: "don't push me between 10pm and 7am," "don't email
me for this kind of event," etc. Policy decides what's *possible*; preference decides what this
*specific person* wants.

**Request** and **Delivery** — one **event** for one **recipient** becomes one **request**
("notify user 104 about this"), which becomes one **delivery** *per channel* ("send this via
IN_APP" and, separately, "send this via PUSH"). Each delivery is tracked and retried independently
— a failed push doesn't affect whether the in-app item was created.

**Presence** — the frontend/app periodically tells this service "I'm open right now" (a
heartbeat, every 30-60 seconds). If a push would arrive while the user is already looking at the
app, it's skipped (they don't need a phone notification for something already on their screen) —
unless the event is marked mandatory. This is stored in Redis with a short expiry, so if the app
crashes and stops sending heartbeats, the service naturally "forgets" it was open after ~90
seconds and pushes resume normally.

**Retry / DLQ (Dead Letter Queue)** — if sending a push fails because of something temporary (the
network blipped), it's retried automatically with increasing delays (30s, then 2min, then 10min,
and so on). If it fails because of something permanent (the device's push token is invalid), it's
never pointlessly retried — it goes straight to the DLQ, a table of "here's exactly what failed
and why," which an operator can inspect and manually redrive later if appropriate.

**Aggregation** — if the same kind of event happens repeatedly in a short window (e.g. 5 leads
updated in 30 seconds), they're collapsed into a single "5 leads were updated" notification
instead of spamming 5 separate ones.

**Digest** — a user can opt into "just email/notify me a daily summary" instead of individual
notifications; this runs on a timer via the scheduler process.

## Running it locally, step by step

```bash
# 1. Start the database and job queue (Docker containers, isolated on non-default ports
#    so they don't collide with any other service you might have running locally)
docker compose up -d

# 2. Copy the example environment file and fill in a couple of values (see below)
cp .env.example .env

# 3. Install dependencies
npm install

# 4. Create the database tables
npm run migrate

# 5. Start the four processes (in four separate terminals, or use PM2 - see below)
npm start          # the API server, http://localhost:8500
npm run outbox      # the outbox publisher
npm run worker      # the background worker
npm run scheduler   # the digest scheduler
```

**What you need to fill into `.env` before it'll do anything useful:**

- `NOTIFICATION_SERVICE_API_TOKEN` — any random secret string. Generate one with:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Every request to
  this service must send it as `Authorization: Bearer <that value>`.
- `FCM_PROJECT_ID` / `FCM_CLIENT_EMAIL` / `FCM_PRIVATE_KEY` — only needed if you want real push
  notifications to actually send. Without these, the service still runs fine — push attempts
  just fail safely (with a clear reason: "not configured") instead of crashing anything.
  See `docs/bff-integration-report.md` for where these come from.
- `ASYNC_EMAIL_SERVICE_URL` / `ASYNC_EMAIL_SERVICE_API_TOKEN` — only needed if you want real
  emails to actually send. The token must match that service's own
  `INTERNAL_SERVICE_TOKEN_NOTIFICATION` env var (it has a dedicated caller identity for this
  service, separate from the BFF's token). Without these, EMAIL deliveries fail safely with
  `CHANNEL_NOT_CONFIGURED` instead of crashing anything.

Everything else in `.env.example` already has a sensible default for local development.

### Sending an email

Unlike IN_APP/PUSH, EMAIL needs the recipient's actual email address - notification-service has
no user directory of its own to look one up. The event producer must include it directly on the
recipient:

```json
"recipients": [{ "user_id": 104, "email": "agent@example.com", "name": "Agent 104" }]
```

If it's missing, that recipient's EMAIL delivery is created but `SUPPRESSED` with reason
`NO_RECIPIENT_EMAIL` (check `notification_deliveries.suppression_reason` - suppressed deliveries
never fail and never reach the DLQ, they're simply never attempted).
notification-service never renders the email content itself - it sends a `template_code`
(defaulted from the event_code, e.g. `crm.lead.assigned` → `crm_lead_assigned`, or overridden via
a published EMAIL template's `channel_metadata.async_email_template_code`) plus the raw event
`data`, and the Asynchronous Email Service owns rendering and sending. Aggregated and digest
notifications never include EMAIL yet - there's no durable per-recipient email address to draw on
outside a single event's payload (see `docs/reliability-hardening.md`).

**Running all four at once with PM2** (a process manager — handles restarts, logs, etc. for you):

```bash
npm install -g pm2       # one-time, if you don't have it
pm2 start ecosystem.config.js
pm2 logs                 # see what all four processes are doing
pm2 stop all
```

## Checking it's actually working

```bash
curl http://localhost:8500/health   # "is the process alive" - should always say UP
curl http://localhost:8500/ready    # "can it reach Postgres and Redis" - should say READY
```

If `/ready` says `UNAVAILABLE`, check that `docker compose up -d` actually started both
containers (`docker ps` should show `notification-service-postgres` and
`notification-service-redis`), and that `.env` points at the right ports (5445 for Postgres,
6389 for Redis, matching `docker-compose.yml`).

## Folder structure, briefly

```
src/
  server.js, app.js       the API process entry point
  config/                 env vars, database connection, Redis connection, logger
  middleware/              auth check, rate limiting, error handling
  modules/                 one folder per feature area (events, notifications/feed, devices,
                           presence, preferences, templates, policies, dlq, analytics, digests,
                           schedules) - each has its own routes + database queries
  orchestration/           the "who/how/what/when" decision-making logic described above
  channels/                one file per delivery channel (in-app, push, email, and placeholders
                           for future SMS/WhatsApp/webhook), all behind a common interface
  queues/                  background job definitions (producers add jobs, workers process them)
  outbox/                  the process that moves saved-in-Postgres work into the job queue
  retry/                   the backoff-timing math and error classification logic

database/migrations/       one numbered .sql file per schema change, plus a matching rollback
tests/unit/                fast tests with no database - pure logic
tests/integration/          tests that spin up the real API against a real test database
docs/                       longer-form docs (see below) - read these once you want more detail
postman/                    a ready-to-import Postman collection for manually trying the API
```

## Running the tests

```bash
npm test                  # fast, no database needed
npm run test:integration  # needs a separate test database - see docs/testing.md for one-time setup
```

## Want more detail?

This README is the "get oriented" version. For depth:

- [`docs/architecture.md`](docs/architecture.md) — the full request flow, and why Postgres (not
  Redis) is treated as the source of truth.
- [`docs/api.md`](docs/api.md) — every endpoint, what it expects, what it returns.
- [`docs/database.md`](docs/database.md) — every table and why it exists.
- [`docs/integration.md`](docs/integration.md) / [`docs/bff-integration-report.md`](docs/bff-integration-report.md) —
  exactly how another service or the BFF should call this one (headers, auth, etc.).
- [`docs/lifecycle.md`](docs/lifecycle.md) — the state machines (what states can an event/delivery/
  template/DLQ record be in, and how does it move between them).
- [`docs/reliability-hardening.md`](docs/reliability-hardening.md) — what happens if a worker
  crashes mid-task, and why it's safe (no duplicate notifications).
- [`docs/testing.md`](docs/testing.md) — full test setup and what's covered.
