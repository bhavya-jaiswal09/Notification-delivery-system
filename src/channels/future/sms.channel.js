/** Placeholder only - no SMS provider implementation. Not wired into any policy/registry usage path yet. */
export const smsChannel = {
  async validate() {
    return { valid: false, reason: "SMS channel not implemented" };
  },
  async dispatch() {
    return {
      success: false,
      retryable: false,
      errorClass: "TERMINAL",
      errorCode: "CHANNEL_NOT_IMPLEMENTED",
      safeErrorMessage: "SMS channel is not implemented"
    };
  },
  classifyError() {
    return { errorClass: "TERMINAL", errorCode: "CHANNEL_NOT_IMPLEMENTED", safeErrorMessage: "SMS channel is not implemented" };
  },
  getCapabilities() {
    return { name: "SMS", requiresExternalDependency: true, configured: false };
  }
};
