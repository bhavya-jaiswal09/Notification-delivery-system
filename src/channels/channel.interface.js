/**
 * @typedef {Object} ChannelAdapter
 * @property {(context: object) => Promise<{valid: boolean, reason?: string}>} validate
 * @property {(delivery: object) => Promise<{success: boolean, retryable?: boolean, errorClass?: 'RETRYABLE'|'TERMINAL'|'AMBIGUOUS', errorCode?: string, safeErrorMessage?: string, externalReference?: string}>} dispatch
 * @property {(error: any) => {errorClass: 'RETRYABLE'|'TERMINAL'|'AMBIGUOUS', errorCode: string, safeErrorMessage: string}} classifyError
 * @property {() => {name: string, requiresExternalDependency: boolean, configured: boolean}} getCapabilities
 */

export const CHANNELS = Object.freeze({
  IN_APP: "IN_APP",
  PUSH: "PUSH",
  EMAIL: "EMAIL",
  SMS: "SMS",
  WHATSAPP: "WHATSAPP",
  WEBHOOK: "WEBHOOK"
});
