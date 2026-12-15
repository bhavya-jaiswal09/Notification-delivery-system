import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createPool } from "../src/config/database.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "..", "database", "migrations");

async function run() {
  const pool = createPool();
  try {
    const { rows } = await pool.query(
      "SELECT filename FROM schema_migrations ORDER BY id DESC LIMIT 1"
    );
    if (rows.length === 0) {
      console.log("No migrations to roll back.");
      return;
    }
    const filename = rows[0].filename;
    const rollbackFile = filename.replace(".sql", "_rollback.sql");
    const rollbackPath = path.join(MIGRATIONS_DIR, rollbackFile);

    if (!fs.existsSync(rollbackPath)) {
      throw new Error(`Rollback file not found: ${rollbackFile}`);
    }

    const sql = fs.readFileSync(rollbackPath, "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("DELETE FROM schema_migrations WHERE filename = $1", [filename]);
      await client.query("COMMIT");
      console.log(`Rolled back migration: ${filename}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
