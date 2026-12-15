# Lifecycle / State Machines

## Event status

```
RECEIVED -> PROCESSING -> PROCESSED
                        -> IGNORED   (no valid recipients)
                        -> FAILED    (planning threw - see known limitations: not auto-retried)
          -> AGGREGATING (conceptual - actual aggregation state lives on notification_aggregation_groups)
```

## Delivery status

```
CREATED -> QUEUED -> PROCESSING -> ACCEPTED -> SUCCEEDED
                                 -> RETRY_WAIT -> (back to PROCESSING on next attempt)
                                 -> FAILED_TERMINAL -> DLQ
         -> SUPPRESSED  (preference/quiet-hours/foreground-presence suppressed before create)
```

`SUPPRESSED` deliveries are created directly in that terminal state and never enter a queue - no
outbox row is written for them, so they never reach a worker.

## Template version lifecycle

```
DRAFT -> PUBLISHED -> ARCHIVED
```

- DRAFT versions are freely editable (`PATCH /internal/templates/versions/:id`).
- PUBLISHED versions are immutable (DB trigger blocks content mutation) - to change content,
  create a new DRAFT version and publish it, which updates `current_published_version_id`.
- `rollback` re-points `current_published_version_id` to an older version by `version_number`
  without touching either version row - it does not create a new version.

## DLQ record lifecycle

```
OPEN -> REDRIVEN (redrive_count incremented, delivery re-queued)
OPEN -> RESOLVED (resolution_note recorded, no redelivery)
```

Redrive is refused (409, no state change) when: the underlying delivery already `SUCCEEDED`, the
DLQ record is not `OPEN`, or the delivery's channel adapter reports `configured: false`.

## Aggregation group lifecycle

```
(open bucket, finalized=FALSE) -> finalized=TRUE, resulting_request_id set
```

A bucket is created on the first event that matches its `(tenant, org, user, event_code, entity)`
key; the window is fixed from that first event (later events extend `event_count`/`event_ids`,
never `window_ends_at`), guaranteeing every bucket eventually finalizes even under continuous
event arrival.
