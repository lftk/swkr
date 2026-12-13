import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SqlMigration } from "./migrations-embed.ts";
import { getEmbeddedMigrations } from "./migrations-embed.ts" with { type: "macro" };

export type { SqlMigration } from "./migrations-embed.ts";

export const MIGRATIONS: readonly SqlMigration[] = getEmbeddedMigrations();
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

interface OpenDatabaseOptions {
  /** Explicitly harden the parent directory to mode 0700 even if it already existed. */
  hardenDir?: boolean;
}

const EXPECTED_TABLES = [
  "accounts",
  "worker_crons",
  "worker_kv",
  "worker_logs",
  "worker_secrets",
  "worker_state",
  "worker_timers",
] as const;

function validateMigrationList(migrations: readonly SqlMigration[]): number {
  if (migrations.length === 0) {
    throw new Error("Migration list cannot be empty");
  }
  for (let i = 0; i < migrations.length; i++) {
    const expected = i + 1;
    const migration = migrations[i]!;
    if (migration.version !== expected) {
      throw new Error(
        `Migration versions must be contiguous starting at 1 (expected ${expected}, got ${migration.version} in "${migration.name}")`,
      );
    }
  }
  return migrations[migrations.length - 1]!.version;
}

function runMigrationsInTransaction(
  db: Database,
  migrations: readonly SqlMigration[],
  dbPath: string,
): number {
  const latest = validateMigrationList(migrations);
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  const version = row?.user_version ?? 0;

  if (version < 0 || version > latest) {
    throw new Error(`Unsupported database schema version ${version} (expected <= ${latest})`);
  }

  if (version === 0) {
    const existing = db
      .query<{ name: string }, []>(
        `SELECT name FROM sqlite_master
         WHERE type IN ('table', 'index', 'view', 'trigger')
           AND name NOT GLOB 'sqlite_*'
         LIMIT 1`,
      )
      .get();
    if (existing) {
      throw new Error(
        `Database "${dbPath}" is non-empty with schema version 0 (found "${existing.name}"). Remove or rebuild the database for Schema v${latest}.`,
      );
    }
  }

  for (const migration of migrations) {
    if (migration.version <= version) continue;
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to apply migration ${migration.name}: ${detail}`, { cause: err });
    }
  }

  return latest;
}

/**
 * Apply any pending sequential SQL migrations to an open SQLite database inside
 * an immediate transaction, advancing `PRAGMA user_version` at each step.
 */
export function applyMigrations(
  db: Database,
  migrations: readonly SqlMigration[] = MIGRATIONS,
  dbPath = ":memory:",
): number {
  return db
    .transaction(() => runMigrationsInTransaction(db, migrations, dbPath))
    .immediate();
}

function chmodStrict(path: string, mode: number): void {
  if (process.platform === "win32") return;
  if (!existsSync(path)) return;
  chmodSync(path, mode);
}

function hardenDatabasePermissions(dbPath: string, hardenDir = false): void {
  if (dbPath === ":memory:") return;
  if (hardenDir) {
    chmodStrict(dirname(dbPath), 0o700);
  }
  chmodStrict(dbPath, 0o600);
  chmodStrict(`${dbPath}-wal`, 0o600);
  chmodStrict(`${dbPath}-shm`, 0o600);
}

export function openDatabase(dbPath: string, opts: OpenDatabaseOptions = {}): Database {
  let createdDir = false;
  if (dbPath !== ":memory:") {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      createdDir = true;
    }
    if (createdDir || opts.hardenDir) {
      chmodStrict(dir, 0o700);
    }
  }

  const db = new Database(dbPath, { create: true });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;
    `);

    db.transaction(() => {
      const schemaVersion = runMigrationsInTransaction(db, MIGRATIONS, dbPath);

      const tables = db
        .query<
          { name: string },
          []
        >("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
        .all();
      if (
        tables.length !== EXPECTED_TABLES.length ||
        tables.some(({ name }, i) => name !== EXPECTED_TABLES[i])
      ) {
        throw new Error(`Database "${dbPath}" does not match schema v${schemaVersion}`);
      }
    }).immediate();

    hardenDatabasePermissions(dbPath, createdDir || Boolean(opts.hardenDir));
  } catch (err) {
    db.close();
    throw err;
  }

  return db;
}
