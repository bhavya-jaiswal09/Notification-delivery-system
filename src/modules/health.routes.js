import { Router } from "express";
import db from "../config/database.js";
import { isRedisReady } from "../config/redis.js";

export const healthRouter = Router();

// Liveness: process alive. Does NOT require Postgres/Redis/FCM/Email Service.
healthRouter.get("/health", (req, res) => {
  res.status(200).json({ success: true, data: { status: "UP", service: "notification-service" } });
});

// Readiness: Postgres + Redis must be reachable. FCM/Email Service are NOT required.
healthRouter.get("/ready", async (req, res) => {
  const checks = { database: false, redis: false };

  try {
    await db.query("SELECT 1");
    checks.database = true;
  } catch {
    checks.database = false;
  }

  checks.redis = await isRedisReady();

  const ready = checks.database && checks.redis;
  res.status(ready ? 200 : 503).json({
    success: ready,
    data: { status: ready ? "READY" : "UNAVAILABLE", checks }
  });
});
