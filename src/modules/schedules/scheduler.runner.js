import { pathToFileURL } from "node:url";
import { seedDigestSchedules, executeDueSchedules, recoverOverdueAggregationGroups } from "./schedules.service.js";
import { syncEmailOutcomes } from "../deliveries/emailOutcomeSync.service.js";
import { maybeRunRetentionCleanup } from "../retention/retention.service.js";
import db from "../../config/database.js";
import { getRedisConnection } from "../../config/redis.js";
import { logger } from "../../config/logger.js";

const POLL_INTERVAL_MS = 30_000;

let shuttingDown = false;
let sleepResolve = null;

export async function runSchedulerLoop() {
  logger.info("Scheduler starting");
  while (!shuttingDown) {
    try {
      await seedDigestSchedules();
      const executed = await executeDueSchedules();
      if (executed > 0) {
        logger.info({ executed }, "Executed due schedules");
      }
      const recovered = await recoverOverdueAggregationGroups();
      if (recovered > 0) {
        logger.warn({ recovered }, "Recovered aggregation groups whose scheduled finalize job was lost");
      }
      const emailOutcomesSynced = await syncEmailOutcomes();
      if (emailOutcomesSynced > 0) {
        logger.info({ emailOutcomesSynced }, "Synced EMAIL delivery outcomes from the Asynchronous Email Service");
      }
      // Gated internally to RETENTION_INTERVAL_HOURS (default 24h) - most ticks return null
      // immediately, this is not a real per-tick cost.
      await maybeRunRetentionCleanup();
    } catch (error) {
      logger.error({ err: error }, "Scheduler tick failed");
    }
    if (shuttingDown) break;
    await new Promise((resolve) => {
      sleepResolve = resolve;
      setTimeout(resolve, POLL_INTERVAL_MS);
    });
    sleepResolve = null;
  }
  logger.info("Scheduler loop stopped");
}

async function shutdown(signal) {
  logger.info(`${signal} received, stopping scheduler gracefully`);
  shuttingDown = true;
  if (sleepResolve) sleepResolve(); // wake the loop immediately instead of waiting out the poll interval
  try {
    await db.end();
    await getRedisConnection().quit();
  } catch (error) {
    logger.error({ err: error }, "Error during scheduler shutdown");
  } finally {
    process.exit(0);
  }
}

// Cross-platform entrypoint check (code review fix - see src/outbox/publisher.js's identical
// fix and comment for the real bug this closes: the naive file://+argv[1] concatenation never
// matches on Windows, so this loop silently never started there).
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  runSchedulerLoop();
}
