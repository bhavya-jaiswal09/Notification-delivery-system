import pino from "pino";
import { env } from "./env.js";

const REDACT_PATHS = [
  "req.headers.authorization",
  "*.authorization",
  "*.token",
  "*.serviceToken",
  "*.push_token",
  "*.fcmPrivateKey",
  "*.FCM_PRIVATE_KEY",
  "*.asyncEmailServiceApiToken"
];

export const logger = pino({
  level: env.isTest ? "silent" : env.nodeEnv === "production" ? "info" : "debug",
  redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
  transport:
    env.nodeEnv === "development"
      ? { target: "pino-pretty", options: { colorize: true, translateTime: "HH:MM:ss" } }
      : undefined
});

export default logger;
