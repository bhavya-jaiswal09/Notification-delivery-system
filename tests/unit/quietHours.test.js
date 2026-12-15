import { test } from "node:test";
import assert from "node:assert/strict";
import { isWithinQuietHours, isValidTimezone } from "../../src/orchestration/preferenceResolver.js";

function pref(overrides) {
  return {
    quiet_hours_enabled: true,
    quiet_hours_start: "22:00",
    quiet_hours_end: "07:00",
    timezone: "UTC",
    ...overrides
  };
}

test("disabled quiet hours is never active", () => {
  assert.equal(isWithinQuietHours(pref({ quiet_hours_enabled: false }), new Date("2026-01-01T23:00:00Z")), false);
});

test("overnight range: correctly active late at night and early morning, inactive midday (UTC)", () => {
  const p = pref({ timezone: "UTC" });
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T23:30:00Z")), true); // 23:30 UTC
  assert.equal(isWithinQuietHours(p, new Date("2026-01-02T03:00:00Z")), true); // 03:00 UTC
  assert.equal(isWithinQuietHours(p, new Date("2026-01-02T12:00:00Z")), false); // noon UTC
  assert.equal(isWithinQuietHours(p, new Date("2026-01-02T07:00:00Z")), false); // exactly end - exclusive
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T22:00:00Z")), true); // exactly start - inclusive
});

test("same-day range: 09:00 -> 17:00 active only within that window", () => {
  const p = pref({ quiet_hours_start: "09:00", quiet_hours_end: "17:00" });
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T10:00:00Z")), true);
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T20:00:00Z")), false);
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T03:00:00Z")), false);
});

test("timezone conversion: 23:30 UTC is quiet in UTC but NOT quiet in America/New_York (UTC-5)", () => {
  // 23:30 UTC on Jan 1 = 18:30 EST on Jan 1 - outside a 22:00->07:00 window.
  const p = pref({ timezone: "America/New_York" });
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T23:30:00Z")), false);
  // 04:30 UTC on Jan 2 = 23:30 EST on Jan 1 - inside the window.
  assert.equal(isWithinQuietHours(p, new Date("2026-01-02T04:30:00Z")), true);
});

test("timezone conversion: Asia/Kolkata (UTC+5:30, no DST) offsets correctly", () => {
  const p = pref({ timezone: "Asia/Kolkata", quiet_hours_start: "22:00", quiet_hours_end: "07:00" });
  // 17:00 UTC = 22:30 IST - inside the window.
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T17:00:00Z")), true);
  // 10:00 UTC = 15:30 IST - outside the window.
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T10:00:00Z")), false);
});

test("DST transition: America/New_York correctly shifts offset across a DST boundary", () => {
  const p = pref({ timezone: "America/New_York", quiet_hours_start: "22:00", quiet_hours_end: "07:00" });
  // 2026-03-08 is a DST-transition date in the US (EST->EDT). Confirm the same UTC instant
  // maps to a different local hour before/after the transition rather than a fixed offset.
  const beforeDst = new Date("2026-03-01T03:30:00Z"); // EST (UTC-5) -> 22:30 local, quiet
  const afterDst = new Date("2026-03-15T03:30:00Z"); // EDT (UTC-4) -> 23:30 local, still quiet
  assert.equal(isWithinQuietHours(p, beforeDst), true);
  assert.equal(isWithinQuietHours(p, afterDst), true);
  // But a time that's quiet under EST and not under EDT proves the offset actually shifted:
  // 02:30 UTC = 21:30 EST (not yet quiet) vs 22:30 EDT (quiet).
  assert.equal(isWithinQuietHours(p, new Date("2026-03-01T02:30:00Z")), false);
  assert.equal(isWithinQuietHours(p, new Date("2026-03-15T02:30:00Z")), true);
});

test("invalid timezone in stored preference data fails open (never suppresses a send)", () => {
  const p = pref({ timezone: "Not/A_Real_Zone" });
  assert.equal(isWithinQuietHours(p, new Date("2026-01-01T23:30:00Z")), false);
});

test("isValidTimezone accepts valid IANA zones and rejects garbage", () => {
  assert.equal(isValidTimezone("Asia/Kolkata"), true);
  assert.equal(isValidTimezone("America/New_York"), true);
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("Not/A_Real_Zone"), false);
  assert.equal(isValidTimezone(""), false);
  assert.equal(isValidTimezone(null), false);
});
