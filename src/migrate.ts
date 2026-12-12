import { Pool } from "pg";
import { loadConfig } from "./shared/config.js";
import {
  runPostgresDataUpdates,
  runPostgresIndexBuilds,
  runPostgresMigrations,
  runPostgresSeeds,
} from "./repositories/postgres-migrations.js";

const config = loadConfig();
if (!config.postgresUrl) {
  throw new Error("DATABASE_URL must be configured");
}

  const stage = process.argv[2] ?? "schema";
const runStage = {
  schema: runPostgresMigrations,
  data: runPostgresDataUpdates,
  indexes: runPostgresIndexBuilds,
  seed: runPostgresSeeds,
}[stage];
if (!runStage) {
  throw new Error(`Unknown PostgreSQL task "${stage}". Use schema, data, indexes, or seed.`);
}

const pool = new Pool({ connectionString: config.postgresUrl });
try {
  await runStage(pool);
  console.log(`PostgreSQL ${stage} step completed`);
} finally {
  await pool.end();
}
