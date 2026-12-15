import { env } from "../config/env.js";

/**
 * delay = min(baseDelay * 2^(attempt-1), maxDelay) + randomJitter(±jitterPercent%)
 * attempt is 1-indexed (the attempt that just failed).
 */
export function computeNextRetryDelayMs(attemptNumber) {
  const exponential = env.retryBaseDelayMs * Math.pow(2, attemptNumber - 1);
  const capped = Math.min(exponential, env.retryMaxDelayMs);
  const jitterRange = capped * (env.retryJitterPercent / 100);
  const jitter = (Math.random() * 2 - 1) * jitterRange; // +/- jitterRange
  return Math.max(0, Math.round(capped + jitter));
}

export function hasExhaustedRetries(attemptNumber) {
  return attemptNumber >= env.retryMaxAttempts;
}

export function shouldRetry(errorClass, attemptNumber) {
  if (errorClass === "TERMINAL") return false;
  if (hasExhaustedRetries(attemptNumber)) return false;
  // AMBIGUOUS is retried like RETRYABLE but callers must never re-run non-idempotent
  // side effects blindly - each channel adapter is responsible for that guarantee.
  return true;
}
