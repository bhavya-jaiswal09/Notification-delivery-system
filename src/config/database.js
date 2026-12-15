import pg from "pg";
import { env } from "./env.js";

const { Pool, types } = pg;

// BIGINT (OID 20) as JS number. Internal IDs are BIGSERIAL but never approach
// Number.MAX_SAFE_INTEGER in practice; matches the platform's Lead-Service convention.
types.setTypeParser(20, (value) => parseInt(value, 10));

export function createPool(connectionString = env.databaseUrl) {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000
  });
  pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL pool error", error);
  });
  return pool;
}

let activePool = createPool();

export function setPool(pool) {
  activePool = pool;
}

export function getPool() {
  return activePool;
}

const db = {
  query: (...args) => activePool.query(...args),
  async withTransaction(fn) {
    const client = await activePool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
  end: () => activePool.end()
};

export default db;
