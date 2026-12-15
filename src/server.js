import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { getRedisConnection } from "./config/redis.js";
import db from "./config/database.js";

const app = createApp();

const server = app.listen(env.port, () => {
  logger.info(`notification-service listening on port ${env.port} (${env.nodeEnv})`);
});

async function shutdown(signal) {
  logger.info(`${signal} received, shutting down gracefully`);
  server.close(async () => {
    try {
      await db.end();
      await getRedisConnection().quit();
    } catch (error) {
      logger.error({ err: error }, "Error during shutdown");
    } finally {
      process.exit(0);
    }
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

export default server;
