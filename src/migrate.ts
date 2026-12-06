import { Pool } from "pg";
import { loadConfig } from "./shared/config.js";
import { runPostgresMigrations } from "./repositories/postgres-migrations.js";

const config = loadConfig();
if (!config.postgresUrl) {
  throw new Error("DATABASE_URL must be configured");
}

const pool = new Pool({ connectionString: config.postgresUrl });
try {
  await runPostgresMigrations(pool);
  console.log("PostgreSQL migrations completed");
} finally {
  await pool.end();
}
