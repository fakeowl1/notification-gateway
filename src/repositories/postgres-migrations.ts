import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";

export interface PostgresMigration {
  version: string;
  name: string;
  checksum: string;
  sql: string;
}

const legacyChecksums: Readonly<Record<string, readonly string[]>> = {
  "schema_migrations:001_initial schema": [
    "14bad32e2bc112a76b518dddc6590a1ee33ca6b34a4f85a920871e1ae8d1c8f2",
  ],
};

export async function runPostgresMigrations(
  pool: Pool,
  migrationsDirectory = join(process.cwd(), "migrations"),
): Promise<void> {
  await runSqlStage(pool, migrationsDirectory, "schema_migrations", true);
}

export async function runPostgresDataUpdates(
  pool: Pool,
  updatesDirectory = join(process.cwd(), "data-updates"),
): Promise<void> {
  await runSqlStage(pool, updatesDirectory, "data_updates", true);
}

export async function runPostgresIndexBuilds(
  pool: Pool,
  indexBuildsDirectory = join(process.cwd(), "index-builds"),
): Promise<void> {
  await runSqlStage(pool, indexBuildsDirectory, "index_builds", false);
}

export async function runPostgresSeeds(
  pool: Pool,
  seedsDirectory = join(process.cwd(), "seeds"),
): Promise<void> {
  await runSqlStage(pool, seedsDirectory, "seed_runs", true);
}

async function runSqlStage(
  pool: Pool,
  directory: string,
  trackingTable: "schema_migrations" | "data_updates" | "index_builds" | "seed_runs",
  transactional: boolean,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('notification_gateway_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${trackingTable} (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const migrations = await loadMigrations(directory);
    const applied = await client.query<{ version: string; checksum: string }>(
      `SELECT version, checksum FROM ${trackingTable}`,
    );
    const appliedByVersion = new Map(applied.rows.map((row) => [row.version, row.checksum]));

    for (const migration of migrations) {
      const existingChecksum = appliedByVersion.get(migration.version);
      if (existingChecksum !== undefined) {
        const key = `${trackingTable}:${migration.version}_${migration.name}`;
        const knownLegacyChecksums = legacyChecksums[key] ?? [];
        if (
          existingChecksum !== migration.checksum &&
          !knownLegacyChecksums.includes(existingChecksum)
        ) {
          throw new Error(`Migration ${migration.version}_${migration.name} checksum changed`);
        }
        continue;
      }

      if (transactional) await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO ${trackingTable} (version, name, checksum)
           VALUES ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum],
        );
        if (transactional) await client.query("COMMIT");
      } catch (error) {
        if (transactional) await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext('notification_gateway_migrations'))");
    } finally {
      client.release();
    }
  }
}

export async function loadMigrations(migrationsDirectory: string): Promise<PostgresMigration[]> {
  const files = await readdir(migrationsDirectory, { withFileTypes: true });
  const sqlFiles = files
    .filter((file) => file.isFile() && file.name.endsWith(".sql"))
    .map((file) => file.name)
    .sort((left, right) => left.localeCompare(right));

  const migrations: PostgresMigration[] = [];
  for (const filename of sqlFiles) {
    const match = /^(\d+)_(.+)\.sql$/.exec(filename);
    if (!match) throw new Error(`Invalid migration filename: ${filename}`);
    const [, version, name] = match;
    if (!version || !name) throw new Error(`Invalid migration filename: ${filename}`);
    const sql = await readFile(join(migrationsDirectory, filename), "utf8");
    migrations.push({
      version,
      name: name.replaceAll("_", " "),
      checksum: createHash("sha256").update(sql).digest("hex"),
      sql,
    });
  }
  return migrations;
}
