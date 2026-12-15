import { test } from "node:test";
import assert from "node:assert/strict";
import { computeNextRunAt } from "../../src/modules/digests/digests.service.js";

test("DAILY honors preferred_time in the subscription's timezone, not just now+24h", () => {
  const sub = { frequency: "DAILY", timezone: "Asia/Kolkata", preferred_time: "09:00" };
  // 03:00 UTC = 08:30 IST - before 09:00 IST today, so next run should be TODAY 09:00 IST = 03:30 UTC.
  const from = new Date("2026-03-01T03:00:00Z");
  const next = computeNextRunAt(sub, from);
  assert.equal(next.toISOString(), "2026-03-01T03:30:00.000Z");
});

test("DAILY rolls to tomorrow when the preferred time has already passed today", () => {
  const sub = { frequency: "DAILY", timezone: "Asia/Kolkata", preferred_time: "09:00" };
  // 10:00 UTC = 15:30 IST - after 09:00 IST today, so next run is TOMORROW 09:00 IST.
  const from = new Date("2026-03-01T10:00:00Z");
  const next = computeNextRunAt(sub, from);
  assert.equal(next.toISOString(), "2026-03-02T03:30:00.000Z");
});

test("DAILY defaults to 09:00 local when preferred_time is not set", () => {
  const sub = { frequency: "DAILY", timezone: "UTC", preferred_time: null };
  const from = new Date("2026-03-01T03:00:00Z");
  const next = computeNextRunAt(sub, from);
  assert.equal(next.toISOString(), "2026-03-01T09:00:00.000Z");
});

test("WEEKLY honors preferred_day_of_week (0=Sunday) and preferred_time together", () => {
  // 2026-03-01 is a Sunday. Target day = 1 (Monday), 09:00 UTC.
  const sub = { frequency: "WEEKLY", timezone: "UTC", preferred_time: "09:00", preferred_day_of_week: 1 };
  const from = new Date("2026-03-01T00:00:00Z"); // Sunday
  const next = computeNextRunAt(sub, from);
  assert.equal(next.getUTCDay(), 1); // Monday
  assert.equal(next.toISOString(), "2026-03-02T09:00:00.000Z");
});

test("WEEKLY rolls to next week when today IS the target day but the time already passed", () => {
  // 2026-03-02 is a Monday. Target day = Monday, but it's already 15:00 and preferred time is 09:00.
  const sub = { frequency: "WEEKLY", timezone: "UTC", preferred_time: "09:00", preferred_day_of_week: 1 };
  const from = new Date("2026-03-02T15:00:00Z"); // Monday afternoon
  const next = computeNextRunAt(sub, from);
  assert.equal(next.toISOString(), "2026-03-09T09:00:00.000Z"); // next Monday
});

test("WEEKLY fires later the same day when today is the target day and the time has NOT passed", () => {
  const sub = { frequency: "WEEKLY", timezone: "UTC", preferred_time: "09:00", preferred_day_of_week: 1 };
  const from = new Date("2026-03-02T03:00:00Z"); // Monday morning, before 09:00
  const next = computeNextRunAt(sub, from);
  assert.equal(next.toISOString(), "2026-03-02T09:00:00.000Z"); // later today
});

test("HOURLY ignores preferred_time and always advances exactly one hour", () => {
  const sub = { frequency: "HOURLY", timezone: "UTC", preferred_time: "09:00" };
  const from = new Date("2026-03-01T03:17:00Z");
  const next = computeNextRunAt(sub, from);
  assert.equal(next.toISOString(), "2026-03-01T04:17:00.000Z");
});

test("an invalid stored timezone falls back to UTC instead of throwing", () => {
  const sub = { frequency: "DAILY", timezone: "Not/A_Real_Zone", preferred_time: "09:00" };
  const from = new Date("2026-03-01T03:00:00Z");
  assert.doesNotThrow(() => computeNextRunAt(sub, from));
});

test("DST: DAILY 09:00 America/New_York produces different UTC offsets before/after the DST boundary", () => {
  const sub = { frequency: "DAILY", timezone: "America/New_York", preferred_time: "09:00" };
  const beforeDst = computeNextRunAt(sub, new Date("2026-03-01T00:00:00Z")); // EST, UTC-5
  const afterDst = computeNextRunAt(sub, new Date("2026-03-15T00:00:00Z")); // EDT, UTC-4
  assert.equal(beforeDst.toISOString(), "2026-03-01T14:00:00.000Z"); // 09:00 EST = 14:00 UTC
  assert.equal(afterDst.toISOString(), "2026-03-15T13:00:00.000Z"); // 09:00 EDT = 13:00 UTC
});
