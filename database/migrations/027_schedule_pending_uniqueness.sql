-- Real bug found by chaos-level load testing (tests/chaos/schedulerDuplicateTick.chaos.test.js):
-- upsertPendingSchedule() was a plain SELECT-then-INSERT (check-then-act), not atomic. Every
-- EXISTING test that exercised it called it sequentially ("await seedDigestSchedules(); await
-- seedDigestSchedules() again"), which trivially passes because the first INSERT commits
-- before the second SELECT runs - it never actually tested concurrent execution. Under TRUE
-- concurrency (20 simultaneous calls via Promise.all), all 20 SELECTs ran before any INSERT
-- committed, and all 20 proceeded to INSERT - 20 duplicate PENDING schedules for the same
-- digest subscription, which would each be independently claimed and executed, producing
-- duplicate digest notifications. This is the actual guard that was missing.
--
-- A partial unique index (only among PENDING rows) is correct here, not a full unique
-- constraint on (schedule_type, reference_id): a digest subscription legitimately gets a NEW
-- schedule row every cycle after its previous one reaches EXECUTED/FAILED/CANCELLED - only ONE
-- PENDING row per (schedule_type, reference_id) may ever exist at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_schedules_pending
  ON notification_schedules (schedule_type, reference_id)
  WHERE status = 'PENDING';
