import { test } from "node:test";
import assert from "node:assert/strict";
import { computeNextRetryDelayMs, hasExhaustedRetries, shouldRetry } from "../../src/retry/retryPolicy.js";

test("computeNextRetryDelayMs follows exponential backoff within jitter bounds", () => {
  // base=30000, max=7200000, jitter=20% (from .env.test)
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const expected = Math.min(30000 * Math.pow(2, attempt - 1), 7200000);
    const jitterRange = expected * 0.2;
    const delay = computeNextRetryDelayMs(attempt);
    assert.ok(delay >= expected - jitterRange - 1, `attempt ${attempt}: ${delay} below lower jitter bound`);
    assert.ok(delay <= expected + jitterRange + 1, `attempt ${attempt}: ${delay} above upper jitter bound`);
  }
});

test("computeNextRetryDelayMs caps at maxDelayMs for large attempt numbers", () => {
  const delay = computeNextRetryDelayMs(20);
  assert.ok(delay <= 7200000 * 1.2 + 1);
});

test("hasExhaustedRetries respects NOTIFICATION_RETRY_MAX_ATTEMPTS", () => {
  assert.equal(hasExhaustedRetries(5), false);
  assert.equal(hasExhaustedRetries(6), true);
  assert.equal(hasExhaustedRetries(7), true);
});

test("shouldRetry: TERMINAL never retries regardless of attempt count", () => {
  assert.equal(shouldRetry("TERMINAL", 1), false);
});

test("shouldRetry: RETRYABLE retries until attempt cap", () => {
  assert.equal(shouldRetry("RETRYABLE", 1), true);
  assert.equal(shouldRetry("RETRYABLE", 5), true);
  assert.equal(shouldRetry("RETRYABLE", 6), false);
});

test("shouldRetry: AMBIGUOUS retries like RETRYABLE (caller must guard non-idempotent side effects)", () => {
  assert.equal(shouldRetry("AMBIGUOUS", 1), true);
  assert.equal(shouldRetry("AMBIGUOUS", 6), false);
});
