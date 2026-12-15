import Redis from "ioredis";
import { env } from "./env.js";

let sharedConnection;

/**
 * BullMQ requires maxRetriesPerRequest: null on connections it manages.
 * This single connection is reused for queues/workers/presence/aggregation
 * so a Redis outage surfaces once, in one place.
 */
export function getRedisConnection() {
  if (!sharedConnection) {
    sharedConnection = new Redis({
      host: env.redisHost,
      port: env.redisPort,
      password: env.redisPassword,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: false
    });
    sharedConnection.on("error", (error) => {
      console.error("Redis connection error", error.message);
    });
  }
  return sharedConnection;
}

export async function isRedisReady() {
  try {
    const conn = getRedisConnection();
    const pong = await conn.ping();
    return pong === "PONG";
  } catch {
    return false;
  }
}

export async function closeRedisConnection() {
  if (sharedConnection) {
    await sharedConnection.quit();
    sharedConnection = undefined;
  }
}
