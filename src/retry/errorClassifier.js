const RETRYABLE_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN"
]);

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

const TERMINAL_CODES = new Set([
  "INVALID_TEMPLATE",
  "MISSING_REQUIRED_VARIABLE",
  "CHANNEL_DISABLED",
  "CHANNEL_NOT_CONFIGURED",
  "RECIPIENT_INVALID",
  "PUSH_TOKEN_INVALID",
  "NO_ACTIVE_DEVICES",
  "INVALID_TRUSTED_SCOPE",
  "UNAUTHORIZED"
]);

/**
 * Generic fallback classifier for adapters that throw raw errors instead of returning
 * a normalized {errorClass, errorCode, safeErrorMessage} result. Channel adapters should
 * prefer classifying inline (see push.channel.js), but this covers unexpected throws.
 */
export function classifyError(error) {
  const code = error?.code;
  const httpStatus = error?.response?.status || error?.statusCode;

  if (error?.name === "TemplateVariableError") {
    return { errorClass: "TERMINAL", errorCode: "MISSING_REQUIRED_VARIABLE", safeErrorMessage: "Template variable validation failed" };
  }
  if (code === "57P03" || code === "53300") {
    // Postgres "cannot connect now" / "too many connections" - transient.
    return { errorClass: "RETRYABLE", errorCode: code, safeErrorMessage: "Database temporarily unavailable" };
  }
  if (code && TERMINAL_CODES.has(code)) {
    return { errorClass: "TERMINAL", errorCode: code, safeErrorMessage: "Non-retryable error" };
  }
  if (code && RETRYABLE_CODES.has(code)) {
    return { errorClass: "RETRYABLE", errorCode: code, safeErrorMessage: "Transient network error" };
  }
  if (httpStatus && RETRYABLE_HTTP_STATUSES.has(httpStatus)) {
    return { errorClass: "RETRYABLE", errorCode: `HTTP_${httpStatus}`, safeErrorMessage: "Transient upstream error" };
  }
  if (httpStatus && httpStatus >= 400 && httpStatus < 500) {
    return { errorClass: "TERMINAL", errorCode: `HTTP_${httpStatus}`, safeErrorMessage: "Non-retryable client error" };
  }

  // Unknown shape - side effect may or may not have happened; never assume safe to retry blindly.
  return { errorClass: "AMBIGUOUS", errorCode: "UNKNOWN_ERROR", safeErrorMessage: "Unclassified error" };
}
