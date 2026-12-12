import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { runPostgresMigrations } from "./postgres-migrations.js";

const previousInitialSchemaChecksum =
  "14bad32e2bc112a76b518dddc6590a1ee33ca6b34a4f85a920871e1ae8d1c8f2";

function createPool(appliedChecksum: string) {
  const statements: string[] = [];
  const client = {
    async query(statement: string) {
      statements.push(statement);
      return {
        rows: statement.includes("SELECT version, checksum")
          ? [{ version: "001", checksum: appliedChecksum }]
          : [],
      };
    },
    release() {},
  };
  return {
    pool: { connect: async () => client } as unknown as Pool,
    statements,
  };
}

describe("PostgreSQL schema migration checksums", () => {
  it("accepts the original initial-schema checksum after moving index creation out", async () => {
    const { pool, statements } = createPool(previousInitialSchemaChecksum);

    await runPostgresMigrations(pool);

    expect(
      statements.some((statement) => statement.includes("INSERT INTO schema_migrations")),
    ).toBe(false);
  });

  it("still rejects unexpected changes to an applied migration", async () => {
    const { pool } = createPool("a".repeat(64));

    await expect(runPostgresMigrations(pool)).rejects.toThrow(
      "Migration 001_initial schema checksum changed",
    );
  });
});
