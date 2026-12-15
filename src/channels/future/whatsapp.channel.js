/** Placeholder only - no WhatsApp provider implementation. Not wired into any policy/registry usage path yet. */
export const whatsappChannel = {
  async validate() {
    return { valid: false, reason: "WhatsApp channel not implemented" };
  },
  async dispatch() {
    return {
      success: false,
      retryable: false,
      errorClass: "TERMINAL",
      errorCode: "CHANNEL_NOT_IMPLEMENTED",
      safeErrorMessage: "WhatsApp channel is not implemented"
    };
  },
  classifyError() {
    return { errorClass: "TERMINAL", errorCode: "CHANNEL_NOT_IMPLEMENTED", safeErrorMessage: "WhatsApp channel is not implemented" };
  },
  getCapabilities() {
    return { name: "WHATSAPP", requiresExternalDependency: true, configured: false };
  }
};
