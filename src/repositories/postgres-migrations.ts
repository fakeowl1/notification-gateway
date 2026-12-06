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

export async function runPostgresMigrations(
  pool: Pool,
  migrationsDirectory = join(process.cwd(), "migrations"),
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('notification_gateway_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const migrations = await loadMigrations(migrationsDirectory);
    const applied = await client.query<{ version: string; checksum: string }>(
      "SELECT version, checksum FROM schema_migrations",
    );
    const appliedByVersion = new Map(applied.rows.map((row) => [row.version, row.checksum]));

    for (const migration of migrations) {
      const existingChecksum = appliedByVersion.get(migration.version);
      if (existingChecksum !== undefined) {
        if (existingChecksum !== migration.checksum) {
          throw new Error(`Migration ${migration.version}_${migration.name} checksum changed`);
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, name, checksum)
           VALUES ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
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
