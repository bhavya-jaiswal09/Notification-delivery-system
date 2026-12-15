import crypto from "crypto";
import { env } from "../config/env.js";

/**
 * At-rest encryption for webhook signing secrets (notification_webhook_endpoints.
 * signing_secret_encrypted) - AES-256-GCM, one static key from WEBHOOK_SECRET_ENCRYPTION_KEY.
 *
 * Deliberately simpler than the Asynchronous Email Service's own credentialEncryption module
 * (no key-id/rotation scheme - single key only). That is a real, known limitation: rotating
 * WEBHOOK_SECRET_ENCRYPTION_KEY would make every previously-encrypted secret undecryptable.
 * Acceptable for this feature's actual current need (never storing a signing secret in
 * plaintext); a key-rotation scheme is a legitimate future enhancement if this table grows
 * enough rows to make manual re-entry impractical, not something to speculatively build now.
 */
const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // recommended for GCM

function getKey() {
  const raw = env.webhookSecretEncryptionKey;
  if (!raw) {
    throw new Error("WEBHOOK_SECRET_ENCRYPTION_KEY is not configured");
  }
  // Accept either a 32-byte hex string (64 chars) or any string, hashed down to 32 bytes -
  // hashing means an operator-chosen passphrase still works, never a hard requirement on
  // exact key formatting.
  return /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : crypto.createHash("sha256").update(raw).digest();
}

/** Returns "iv:authTag:ciphertext", all base64 - safe to store as a single TEXT column value. */
export function encryptSecret(plaintext) {
  const key = getKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${authTag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptSecret(stored) {
  const key = getKey();
  const [ivB64, authTagB64, ciphertextB64] = String(stored).split(":");
  if (!ivB64 || !authTagB64 || !ciphertextB64) {
    throw new Error("Malformed encrypted secret");
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(authTagB64, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertextB64, "base64")), decipher.final()]);
  return plaintext.toString("utf8");
}

export const isWebhookEncryptionConfigured = () => Boolean(env.webhookSecretEncryptionKey);
