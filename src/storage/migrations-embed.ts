import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface SqlMigration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATION_FILE_PATTERN = /^(\d{4})_([a-z0-9][a-z0-9_-]*)\.sql$/;

export function loadMigrationsFromDir(dir: string): SqlMigration[] {
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  if (entries.length === 0) {
    throw new Error(`No SQL migration files found in "${dir}"`);
  }

  const migrations: SqlMigration[] = [];
  for (const name of entries) {
    const match = MIGRATION_FILE_PATTERN.exec(name);
    if (!match) {
      throw new Error(
        `Invalid migration filename "${name}" in "${dir}" (expected NNNN_description.sql)`,
      );
    }
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new Error(`Invalid migration version in "${name}" (must be >= 0001)`);
    }
    const sql = readFileSync(join(dir, name), "utf8");
    if (!sql.trim()) {
      throw new Error(`Migration file "${name}" is empty`);
    }
    migrations.push({ version, name, sql });
  }

  migrations.sort((a, b) => a.version - b.version);

  for (let i = 0; i < migrations.length; i++) {
    const expected = i + 1;
    const migration = migrations[i]!;
    if (migration.version !== expected) {
      throw new Error(
        `Migration versions must be contiguous starting at 1 (expected ${expected}, got ${migration.version} in "${migration.name}")`,
      );
    }
  }

  return migrations;
}

/**
 * Evaluated at bundle/compile time via Bun import attribute `{ type: "macro" }`,
 * inlining every SQL migration from `src/storage/migrations/` into the standalone binary.
 */
export function getEmbeddedMigrations(): SqlMigration[] {
  return loadMigrationsFromDir(resolve(import.meta.dir, "migrations"));
}
