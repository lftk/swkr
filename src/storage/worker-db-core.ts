import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { constants, DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { DbBatchStatement } from "../runtime/worker-protocol.ts";
import {
  isValidWorkerName,
  WORKER_NAME_HINT,
  type DbParam,
  type DbRunResult,
} from "../sdk/index.ts";
import { canonicalizeFsPath } from "../worker-config.ts";

const DEFAULT_SYSTEM_DB_NAME = "swkr.db";
const WORKER_DB_ROOT_NAME = "worker-dbs";
const WORKER_DB_FILENAME = "db.sqlite";
const WORKER_DB_ACTIVE_LOCK = `${WORKER_DB_FILENAME}.active-lock`;
const WORKER_DB_FILES = [
  WORKER_DB_FILENAME,
  `${WORKER_DB_FILENAME}-wal`,
  `${WORKER_DB_FILENAME}-shm`,
  `${WORKER_DB_FILENAME}-journal`,
] as const;

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SQLITE_INT64 = -(1n << 63n);
const MAX_SQLITE_INT64 = (1n << 63n) - 1n;

const DENIED_PRAGMAS = new Set(["temp_store_directory", "data_store_directory"]);
const DENIED_WRITE_PRAGMAS = new Set(["soft_heap_limit", "hard_heap_limit"]);
const MUTATING_NOARG_PRAGMAS = new Set(["incremental_vacuum", "optimize", "wal_checkpoint"]);
/** Database-file metadata PRAGMAs whose values persist on disk across connection reopens. */
const PERSISTENT_METADATA_PRAGMAS = new Set(["user_version", "application_id", "schema_version"]);

/** SQLite read-only introspection PRAGMAs that accept a non-null argument (table/index/db name) without mutating state. */
const READ_ONLY_PRAGMAS = new Set([
  "collation_list",
  "compile_options",
  "database_list",
  "foreign_key_check",
  "foreign_key_list",
  "function_list",
  "index_info",
  "index_list",
  "index_xinfo",
  "integrity_check",
  "module_list",
  "pragma_list",
  "quick_check",
  "table_info",
  "table_list",
  "table_xinfo",
]);

const DML_AUTHORIZER_ACTIONS = new Set<number>([
  constants.SQLITE_INSERT,
  constants.SQLITE_UPDATE,
  constants.SQLITE_DELETE,
]);

const SESSION_STATE_ACTIONS = new Set<number>([
  constants.SQLITE_CREATE_TEMP_INDEX,
  constants.SQLITE_CREATE_TEMP_TABLE,
  constants.SQLITE_CREATE_TEMP_TRIGGER,
  constants.SQLITE_CREATE_TEMP_VIEW,
]);

const WRITE_AUTHORIZER_ACTIONS = new Set<number>([
  constants.SQLITE_INSERT,
  constants.SQLITE_UPDATE,
  constants.SQLITE_DELETE,
  constants.SQLITE_CREATE_INDEX,
  constants.SQLITE_CREATE_TABLE,
  constants.SQLITE_CREATE_TEMP_INDEX,
  constants.SQLITE_CREATE_TEMP_TABLE,
  constants.SQLITE_CREATE_TEMP_TRIGGER,
  constants.SQLITE_CREATE_TEMP_VIEW,
  constants.SQLITE_CREATE_TRIGGER,
  constants.SQLITE_CREATE_VIEW,
  constants.SQLITE_CREATE_VTABLE,
  constants.SQLITE_DROP_INDEX,
  constants.SQLITE_DROP_TABLE,
  constants.SQLITE_DROP_TEMP_INDEX,
  constants.SQLITE_DROP_TEMP_TABLE,
  constants.SQLITE_DROP_TEMP_TRIGGER,
  constants.SQLITE_DROP_TEMP_VIEW,
  constants.SQLITE_DROP_TRIGGER,
  constants.SQLITE_DROP_VIEW,
  constants.SQLITE_DROP_VTABLE,
  constants.SQLITE_ALTER_TABLE,
  constants.SQLITE_REINDEX,
  constants.SQLITE_ANALYZE,
]);

export interface DbExecOutcome<T> {
  result: T;
  mutated: boolean;
}

export interface DbMutatedError extends Error {
  dbMutated?: boolean;
}

export function markDbMutatedError<T>(err: T): T {
  if (err instanceof Error) {
    (err as DbMutatedError).dbMutated = true;
  }
  return err;
}

export function isDbMutatedError(err: unknown): boolean {
  return Boolean(err instanceof Error && (err as DbMutatedError).dbMutated);
}

export function isInMemoryDbPath(filePath: string): boolean {
  return filePath === ":memory:" || (filePath.startsWith("file:") && filePath.includes("mode=memory"));
}

export function assertWorkerDbName(workerName: string): void {
  if (!isValidWorkerName(workerName)) {
    throw new Error(`Invalid Worker name "${workerName}". ${WORKER_NAME_HINT}`);
  }
}

function chmodStrict(path: string, mode: number): void {
  if (process.platform === "win32") return;
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() && !st.isDirectory()) {
    throw new Error(`Refusing to change permissions on non-regular path: ${path}`);
  }
  chmodSync(path, mode);
}

export function assertRegularDbFilesIfPresent(dbFilePath: string): void {
  const candidates = [
    dbFilePath,
    `${dbFilePath}-wal`,
    `${dbFilePath}-shm`,
    `${dbFilePath}-journal`,
  ];
  for (const candidate of candidates) {
    const st = lstatSync(candidate, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink > 1)) {
      throw new Error(
        st.isFile()
          ? `Worker database file cannot be hard-linked: ${candidate}`
          : `Worker database file is not a regular file: ${candidate}`,
      );
    }
  }
}

function hardenDatabaseFiles(dbFilePath: string): void {
  assertRegularDbFilesIfPresent(dbFilePath);
  chmodStrict(dbFilePath, 0o600);
  chmodStrict(`${dbFilePath}-wal`, 0o600);
  chmodStrict(`${dbFilePath}-shm`, 0o600);
}

export function assertSafeRootDir(root: string): boolean {
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat) return false;
  if (!rootStat.isDirectory()) {
    throw new Error(`Refusing to use non-directory Worker database root: ${root}`);
  }
  return true;
}

export function ensurePrivateDir(dir: string): void {
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(`Expected directory at ${dir}`);
    }
    chmodStrict(dir, 0o700);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodStrict(dir, 0o700);
}

export function workerDbRootDir(systemDbPath: string): string {
  const resolved = canonicalizeFsPath(systemDbPath);
  const base = basename(resolved);
  const folderName =
    base === DEFAULT_SYSTEM_DB_NAME ? WORKER_DB_ROOT_NAME : `${base}.${WORKER_DB_ROOT_NAME}`;
  return resolve(dirname(resolved), folderName);
}

function isDescendantOrSame(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function pathsOverlap(a: string, b: string): boolean {
  return isDescendantOrSame(a, b) || isDescendantOrSame(b, a);
}

export function assertWorkerDbRootDoesNotOverlapWorkersDir(
  systemDbPath: string,
  workersDir: string,
): void {
  if (systemDbPath === ":memory:") return;
  const resolvedWorkerDbRoot = canonicalizeFsPath(workerDbRootDir(systemDbPath));
  const resolvedWorkersDir = canonicalizeFsPath(workersDir);
  if (pathsOverlap(resolvedWorkerDbRoot, resolvedWorkersDir)) {
    throw new Error(
      `Worker database directory "${resolvedWorkerDbRoot}" overlaps workersDir "${resolvedWorkersDir}". Configure distinct dbPath and workersDir.`,
    );
  }
}

export interface DbOwnerLock {
  readonly lockPath: string;
  release(): void;
}

const activeDbOwnerLocks = new Set<string>();

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const errcode = (err as { errcode?: unknown }).errcode;
  if (typeof errcode === "number" && (errcode & 0xff) === 5) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

/**
 * Acquires an exclusive OS-level + in-process ownership lock bound to `systemDbPath`.
 * Held by an active daemon container for its lifetime (and transiently by offline `--purge`),
 * and automatically released by the OS kernel if the owning process exits or crashes.
 */
export function acquireDatabaseOwnerLock(systemDbPath: string): DbOwnerLock | null {
  if (systemDbPath === ":memory:") return null;
  const canonicalDb = canonicalizeFsPath(systemDbPath);
  const lockPath = `${canonicalDb}.owner-lock`;

  const busyError = () =>
    new Error(
      `Database "${canonicalDb}" is currently owned by another active swkr process (possibly on a different socketPath); refusing uncoordinated access.`,
    );

  if (activeDbOwnerLocks.has(lockPath)) {
    throw busyError();
  }

  const parentDir = dirname(lockPath);
  const existingParent = lstatSync(parentDir, { throwIfNoEntry: false });
  if (!existingParent) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    chmodStrict(parentDir, 0o700);
  } else if (!existingParent.isDirectory()) {
    throw new Error(`Expected directory at ${parentDir}`);
  }

  const existingStat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (existingStat && (!existingStat.isFile() || existingStat.nlink > 1)) {
    throw new Error(`Refusing to use non-regular database owner lock file: ${lockPath}`);
  }

  let lockDb: DatabaseSync | null = null;
  try {
    lockDb = new DatabaseSync(lockPath, { timeout: 0 });
    chmodStrict(lockPath, 0o600);
    lockDb.exec("PRAGMA busy_timeout = 0");
    lockDb.exec("PRAGMA journal_mode = DELETE");
    lockDb.exec("PRAGMA locking_mode = EXCLUSIVE");
    lockDb.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    if (lockDb) {
      try {
        if (lockDb.isTransaction) lockDb.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors during failed lock acquisition.
      }
      try {
        lockDb.close();
      } catch {
        // Ignore close errors during failed lock acquisition.
      }
    }
    if (isSqliteBusyError(err)) {
      throw busyError();
    }
    throw err;
  }

  activeDbOwnerLocks.add(lockPath);
  let released = false;
  return {
    lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        if (lockDb && lockDb.isOpen) {
          if (lockDb.isTransaction) {
            try {
              lockDb.exec("ROLLBACK");
            } catch {
              // Ignore rollback errors during lock release.
            }
          }
          lockDb.close();
        }
      } finally {
        activeDbOwnerLocks.delete(lockPath);
      }
    },
  };
}

export function workerDbDir(systemDbPath: string, workerName: string): string {
  assertWorkerDbName(workerName);
  const root = workerDbRootDir(systemDbPath);
  const target = resolve(root, workerName);
  if (dirname(target) !== root) {
    throw new Error(`Invalid Worker database directory: ${target}`);
  }
  return target;
}

export function workerDbPath(systemDbPath: string, workerName: string): string {
  return join(workerDbDir(systemDbPath, workerName), WORKER_DB_FILENAME);
}

export function hasWorkerDatabase(systemDbPath: string, workerName: string): boolean {
  if (systemDbPath === ":memory:") return false;
  const root = workerDbRootDir(systemDbPath);
  if (!assertSafeRootDir(root)) return false;
  const dir = workerDbDir(systemDbPath, workerName);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) return false;
  if (!dirStat.isDirectory()) {
    throw new Error(`Refusing to inspect non-directory Worker database path: ${dir}`);
  }
  return WORKER_DB_FILES.some(
    (name) => lstatSync(join(dir, name), { throwIfNoEntry: false }) !== undefined,
  );
}

export class WorkerDbActiveLockBusyError extends Error {
  constructor(workerName: string) {
    super(
      `Worker "${workerName}" database is still in use by an active SQLite process; refusing to purge.`,
    );
    this.name = "WorkerDbActiveLockBusyError";
  }
}

export function purgeWorkerDatabase(
  systemDbPath: string,
  workerName: string,
  opts: { lockTimeoutMs?: number } = {},
): boolean {
  if (systemDbPath === ":memory:") return false;
  const root = workerDbRootDir(systemDbPath);
  if (!assertSafeRootDir(root)) return false;
  const dir = workerDbDir(systemDbPath, workerName);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) return false;
  if (!dirStat.isDirectory()) {
    throw new Error(`Refusing to purge non-directory Worker database path: ${dir}`);
  }

  const existingFiles: string[] = [];
  for (const name of WORKER_DB_FILES) {
    const filePath = join(dir, name);
    const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!fileStat) continue;
    if (!fileStat.isFile()) {
      throw new Error(`Refusing to purge non-regular Worker database file: ${filePath}`);
    }
    existingFiles.push(filePath);
  }

  // Confirm no live or orphaned SQLite child process still holds a shared lock on this worker DB.
  // Default lockTimeoutMs is 0 (non-blocking) so callers on an event loop never stall synchronously.
  const lockTimeoutMs = Math.max(0, Math.floor(opts.lockTimeoutMs ?? 0));
  const activeLockPath = join(dir, WORKER_DB_ACTIVE_LOCK);
  const activeLockStat = lstatSync(activeLockPath, { throwIfNoEntry: false });
  if (activeLockStat && (!activeLockStat.isFile() || activeLockStat.nlink > 1)) {
    throw new Error(`Refusing to purge non-regular Worker database lock file: ${activeLockPath}`);
  }
  let exclusiveLockDb: DatabaseSync | null = null;
  if (activeLockStat) {
    try {
      exclusiveLockDb = new DatabaseSync(activeLockPath, { timeout: lockTimeoutMs });
      exclusiveLockDb.exec(`PRAGMA busy_timeout = ${lockTimeoutMs}`);
      exclusiveLockDb.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      if (exclusiveLockDb) {
        try {
          if (exclusiveLockDb.isTransaction) exclusiveLockDb.exec("ROLLBACK");
        } catch {}
        try {
          exclusiveLockDb.close();
        } catch {}
      }
      if (isSqliteBusyError(err)) {
        throw new WorkerDbActiveLockBusyError(workerName);
      }
      throw err;
    }
  }

  let removed = false;
  try {
    for (const filePath of existingFiles) {
      unlinkSync(filePath);
      removed = true;
    }
  } finally {
    if (exclusiveLockDb) {
      try {
        if (exclusiveLockDb.isTransaction) exclusiveLockDb.exec("ROLLBACK");
      } catch {}
      try {
        exclusiveLockDb.close();
      } catch {}
    }
  }

  if (activeLockStat) {
    for (const lockFile of [activeLockPath, `${activeLockPath}-journal`]) {
      const st = lstatSync(lockFile, { throwIfNoEntry: false });
      if (st?.isFile()) {
        unlinkSync(lockFile);
      }
    }
  }

  try {
    rmdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") {
      throw err;
    }
  }

  return removed;
}

/**
 * Non-blocking asynchronous wrapper around `purgeWorkerDatabase` that polls asynchronously
 * if an orphaned SQLite child process is still exiting (avoiding synchronous event-loop stalls),
 * invoking `beforeEachAttempt` before every destructive retry to guard against concurrent reinstalls.
 */
export async function purgeWorkerDatabaseAsync(
  systemDbPath: string,
  workerName: string,
  opts: { graceWaitMs?: number; beforeEachAttempt?: () => void } = {},
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, opts.graceWaitMs ?? 600);
  while (true) {
    opts.beforeEachAttempt?.();
    try {
      return purgeWorkerDatabase(systemDbPath, workerName, { lockTimeoutMs: 0 });
    } catch (err) {
      if (err instanceof WorkerDbActiveLockBusyError && Date.now() < deadline) {
        await Bun.sleep(50);
        continue;
      }
      throw err;
    }
  }
}

export function normalizeDbParams(params: unknown): SQLInputValue[] {
  if (!Array.isArray(params)) {
    throw new TypeError("Database parameters must be an array");
  }
  const normalized: SQLInputValue[] = new Array(params.length);
  for (let i = 0; i < params.length; i++) {
    const value = params[i];
    if (value === null || typeof value === "string") {
      normalized[i] = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new TypeError(
          `Invalid DB parameter at index ${i}: non-finite number (${String(value)}) is not supported`,
        );
      }
      normalized[i] = value;
    } else if (typeof value === "bigint") {
      if (value < MIN_SQLITE_INT64 || value > MAX_SQLITE_INT64) {
        throw new RangeError(
          `Invalid DB parameter at index ${i}: bigint ${value} exceeds signed 64-bit SQLite integer range`,
        );
      }
      normalized[i] = value;
    } else if (typeof value === "boolean") {
      normalized[i] = value ? 1 : 0;
    } else if (value instanceof Uint8Array) {
      normalized[i] = value;
    } else {
      throw new TypeError(
        `Invalid DB parameter at index ${i}: expected string, number, bigint, boolean, null, or Uint8Array`,
      );
    }
  }
  return normalized;
}

/** Returns true if `sql` contains only whitespace and SQL comments (no executable tokens). */
export function isSqlEmptyOrCommentsOnly(sql: string): boolean {
  const len = sql.length;
  let i = 0;
  while (i < len) {
    const ch = sql[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i++;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    return false;
  }
  return true;
}

function isPreWriteLockError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const errcode = (err as { errcode?: unknown }).errcode;
  if (typeof errcode !== "number") return false;
  const primary = errcode & 0xff;
  // SQLITE_BUSY (5) or SQLITE_LOCKED (6)
  return primary === 5 || primary === 6;
}

function skipSqlTrivia(sql: string, start: number, skipSemicolons = false): number {
  const len = sql.length;
  let i = start;
  while (i < len) {
    const ch = sql[i]!;
    if (
      ch === "\uFEFF" ||
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\f" ||
      (skipSemicolons && ch === ";")
    ) {
      i++;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    break;
  }
  return i;
}

function readSqlWord(sql: string, start: number): { word: string; end: number } | null {
  const len = sql.length;
  if (start >= len) return null;
  let i = start;
  while (i < len && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
  if (i === start) return null;
  return { word: sql.slice(start, i).toUpperCase(), end: i };
}

/** Skip a balanced parenthesized SQL group starting at `sql[openIdx] === "("`. */
function skipSqlParenGroup(sql: string, openIdx: number): number {
  const len = sql.length;
  let i = openIdx + 1;
  let depth = 1;
  while (i < len && depth > 0) {
    const ch = sql[i]!;
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < len) {
        if (sql[i] === q) {
          if (sql[i + 1] === q) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < len && sql[i] !== "]") i++;
      if (i < len) i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return i;
}

function skipSqlIdentifierOrQuoted(sql: string, start: number): number {
  const len = sql.length;
  if (start >= len) return start;
  const ch = sql[start]!;
  if (ch === '"' || ch === "`" || ch === "'") {
    let i = start + 1;
    while (i < len) {
      if (sql[i] === ch) {
        if (sql[i + 1] === ch) {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i++;
    }
    return len;
  }
  if (ch === "[") {
    let i = start + 1;
    while (i < len && sql[i] !== "]") i++;
    return i < len ? i + 1 : len;
  }
  // SQLite allows ASCII `[A-Za-z_]` plus any non-ASCII Unicode character (`>= 0x80`) in unquoted identifiers.
  const firstCode = ch.charCodeAt(0);
  const isIdentStart =
    (firstCode >= 65 && firstCode <= 90) ||
    (firstCode >= 97 && firstCode <= 122) ||
    ch === "_" ||
    firstCode >= 0x80;
  if (!isIdentStart) return start;
  let i = start + 1;
  while (i < len) {
    const c = sql.charCodeAt(i);
    const isCont =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 95 || // _
      c === 36 || // $
      c >= 0x80;
    if (!isCont) break;
    i++;
  }
  return i;
}

/**
 * Determines whether a single SQL statement is a top-level DML statement
 * (`INSERT`, `REPLACE`, `UPDATE`, `DELETE`, or `WITH ... INSERT/REPLACE/UPDATE/DELETE`).
 * Non-DML statements (`SELECT`, `CREATE`, `DROP`, `ALTER`, `PRAGMA`, `EXPLAIN`, etc.)
 * do not update SQLite's `sqlite3_changes()` counter and must report 0 changes.
 */
function isTopLevelDmlStatement(sql: string): boolean {
  const len = sql.length;
  let i = skipSqlTrivia(sql, 0, true);
  let tok = readSqlWord(sql, i);
  if (!tok) return false;

  if (tok.word === "WITH") {
    i = skipSqlTrivia(sql, tok.end);
    const maybeRec = readSqlWord(sql, i);
    if (maybeRec?.word === "RECURSIVE") {
      i = skipSqlTrivia(sql, maybeRec.end);
    }
    while (i < len) {
      const nextPos = skipSqlIdentifierOrQuoted(sql, i);
      if (nextPos === i) return false;
      i = skipSqlTrivia(sql, nextPos);
      if (sql[i] === "(") {
        i = skipSqlTrivia(sql, skipSqlParenGroup(sql, i));
      }
      const asTok = readSqlWord(sql, i);
      if (!asTok || asTok.word !== "AS") return false;
      i = skipSqlTrivia(sql, asTok.end);
      const mod1 = readSqlWord(sql, i);
      if (mod1?.word === "NOT") {
        i = skipSqlTrivia(sql, mod1.end);
        const mod2 = readSqlWord(sql, i);
        if (mod2?.word === "MATERIALIZED") {
          i = skipSqlTrivia(sql, mod2.end);
        }
      } else if (mod1?.word === "MATERIALIZED") {
        i = skipSqlTrivia(sql, mod1.end);
      }
      if (sql[i] !== "(") return false;
      i = skipSqlTrivia(sql, skipSqlParenGroup(sql, i));
      if (sql[i] === ",") {
        i = skipSqlTrivia(sql, i + 1);
        continue;
      }
      break;
    }
    tok = readSqlWord(sql, i);
    if (!tok) return false;
  }

  return (
    tok.word === "INSERT" ||
    tok.word === "REPLACE" ||
    tok.word === "UPDATE" ||
    tok.word === "DELETE"
  );
}

/**
 * Classifies whether a single SQL statement begins with `EXPLAIN [QUERY PLAN]`.
 * - `"explain_pragma"`: SQLite still executes PRAGMAs during prepare even under EXPLAIN.
 * - `"explain_dml"`: SQLite only compiles bytecode / query plan and never executes the underlying DML/DDL.
 * - `"none"`: Not an EXPLAIN statement.
 */
function classifyExplainStatement(sql: string): "none" | "explain_dml" | "explain_pragma" {
  let i = skipSqlTrivia(sql, 0, true);
  let tok = readSqlWord(sql, i);
  if (!tok || tok.word !== "EXPLAIN") return "none";

  i = skipSqlTrivia(sql, tok.end);
  tok = readSqlWord(sql, i);
  if (!tok) return "explain_dml";
  if (tok.word === "QUERY") {
    i = skipSqlTrivia(sql, tok.end);
    const planTok = readSqlWord(sql, i);
    if (planTok && planTok.word === "PLAN") {
      i = skipSqlTrivia(sql, planTok.end);
      tok = readSqlWord(sql, i);
      if (!tok) return "explain_dml";
    }
  }
  return tok.word === "PRAGMA" ? "explain_pragma" : "explain_dml";
}

/**
 * Scans a single compiled SQLite statement (skipping comments, quoted strings/identifiers,
 * and identifier tokens) to determine the required positional parameter count following
 * SQLite's exact `?` / `?NNN` numbering rules, and detects unsupported named parameters.
 */
function countRequiredSqlParameters(sql: string): {
  requiredCount: number;
  hasNamedParam: boolean;
} {
  const len = sql.length;
  let i = 0;
  let requiredCount = 0;
  let hasNamedParam = false;

  const isIdentStart = (code: number): boolean =>
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
  const isIdentCont = (code: number): boolean =>
    isIdentStart(code) || (code >= 48 && code <= 57) || code === 36; // $
  const isNamedParamStart = (code: number): boolean =>
    isIdentStart(code) || (code >= 48 && code <= 57) || code === 36; // $

  while (i < len) {
    const ch = sql[i]!;
    // Line comment `-- ...`
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // Block comment `/* ... */`
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    // Single/double/backtick quoted literal or identifier
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      while (i < len) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Bracketed identifier `[...]`
    if (ch === "[") {
      i++;
      while (i < len && sql[i] !== "]") i++;
      if (i < len) i++;
      continue;
    }
    // Unquoted identifier (including embedded `$` like `foo$bar`)
    const code = sql.charCodeAt(i);
    if (isIdentStart(code)) {
      i++;
      while (i < len && isIdentCont(sql.charCodeAt(i))) i++;
      continue;
    }
    // Numeric literal (decimal or hex `0x...`)
    if (code >= 48 && code <= 57) {
      i++;
      while (i < len && /[0-9A-Za-z_.]/.test(sql[i]!)) i++;
      continue;
    }
    // Positional placeholder `?` or `?NNN`
    if (ch === "?") {
      let j = i + 1;
      while (j < len && sql.charCodeAt(j) >= 48 && sql.charCodeAt(j) <= 57) j++;
      if (j > i + 1) {
        const num = Number(sql.slice(i + 1, j));
        if (Number.isSafeInteger(num) && num > 0) {
          requiredCount = Math.max(requiredCount, num);
        }
        i = j;
      } else {
        requiredCount += 1;
        i++;
      }
      continue;
    }
    // Named placeholder `:name`, `@name`, `$name`, `#name` (and `:$`, `@$`, `$$`, `#$`)
    if (ch === ":" || ch === "@" || ch === "$" || ch === "#") {
      const nextCode = i + 1 < len ? sql.charCodeAt(i + 1) : -1;
      if (
        nextCode >= 0 &&
        (isNamedParamStart(nextCode) || (ch === "$" && (sql[i + 1] === ":" || sql[i + 1] === "(")))
      ) {
        hasNamedParam = true;
      }
      i++;
      continue;
    }
    i++;
  }

  return { requiredCount, hasNamedParam };
}

function skipSqlPragmaValue(sql: string, start: number): number {
  const len = sql.length;
  let i = start;
  if (i >= len) return start;
  if (sql[i] === "+" || sql[i] === "-") {
    i = skipSqlTrivia(sql, i + 1);
  }
  if (i >= len) return start;
  const ch = sql[i]!;
  // Numeric literal (decimal or hex `0x...`)
  if (ch >= "0" && ch <= "9") {
    let j = i + 1;
    if (ch === "0" && (sql[j] === "x" || sql[j] === "X")) {
      j++;
      while (j < len && /[0-9a-fA-F]/.test(sql[j]!)) j++;
      return j;
    }
    while (j < len && ((sql[j]! >= "0" && sql[j]! <= "9") || sql[j] === ".")) j++;
    if (j < len && (sql[j] === "e" || sql[j] === "E")) {
      j++;
      if (j < len && (sql[j] === "+" || sql[j] === "-")) j++;
      while (j < len && sql[j]! >= "0" && sql[j]! <= "9") j++;
    }
    return j;
  }
  return skipSqlIdentifierOrQuoted(sql, i);
}

/**
 * SQLite applies some PRAGMAs during `sqlite3_prepare_v2()` (including when prefixed by
 * `EXPLAIN` or `EXPLAIN QUERY PLAN`) even when preparation later fails on a trailing syntax error
 * (e.g. `PRAGMA foreign_keys = OFF SELECT 1`) or trailing statement (`PRAGMA foreign_keys = OFF; SELECT 1`).
 * Validate the exact single-statement SQLite PRAGMA grammar before calling `db.prepare()` so a
 * rejected statement can never mutate connection settings.
 */
function isSafeReadOnlyPragmaStart(sql: string): boolean {
  let i = skipSqlTrivia(sql, 0, true);
  let tok = readSqlWord(sql, i);
  if (!tok) return false;
  if (tok.word === "EXPLAIN") {
    i = skipSqlTrivia(sql, tok.end);
    tok = readSqlWord(sql, i);
    if (!tok) return false;
    if (tok.word === "QUERY") {
      i = skipSqlTrivia(sql, tok.end);
      const planTok = readSqlWord(sql, i);
      if (!planTok || planTok.word !== "PLAN") return false;
      i = skipSqlTrivia(sql, planTok.end);
      tok = readSqlWord(sql, i);
      if (!tok) return false;
    }
  }
  if (tok.word !== "PRAGMA") return false;
  i = skipSqlTrivia(sql, tok.end);
  const nameEnd = skipSqlIdentifierOrQuoted(sql, i);
  if (nameEnd === i) return false;
  let rawName = sql.slice(i, nameEnd);
  i = skipSqlTrivia(sql, nameEnd);
  if (sql[i] === ".") {
    i = skipSqlTrivia(sql, i + 1);
    const qualEnd = skipSqlIdentifierOrQuoted(sql, i);
    if (qualEnd === i) return false;
    rawName = sql.slice(i, qualEnd);
    i = skipSqlTrivia(sql, qualEnd);
  }
  const unquoted = rawName.replace(/^["'`\[]|["'`\]]$/g, "").toLowerCase();
  if (DENIED_PRAGMAS.has(unquoted) || MUTATING_NOARG_PRAGMAS.has(unquoted)) return false;
  if (READ_ONLY_PRAGMAS.has(unquoted)) return true;
  // A bare PRAGMA read with no `=` or `(arg)` (e.g. `PRAGMA journal_mode;`) does not mutate state.
  return sql[i] !== "=" && sql[i] !== "(";
}

function assertNoTrailingSqlOnPragma(sql: string, paramCount = 0): void {
  const len = sql.length;
  let i = skipSqlTrivia(sql, 0, true);
  let tok = readSqlWord(sql, i);
  if (!tok) return;

  if (tok.word === "EXPLAIN") {
    i = skipSqlTrivia(sql, tok.end);
    tok = readSqlWord(sql, i);
    if (!tok) return;
    if (tok.word === "QUERY") {
      i = skipSqlTrivia(sql, tok.end);
      const planTok = readSqlWord(sql, i);
      if (!planTok || planTok.word !== "PLAN") return;
      i = skipSqlTrivia(sql, planTok.end);
      tok = readSqlWord(sql, i);
      if (!tok) return;
    }
  }
  if (tok.word !== "PRAGMA") return;

  if (paramCount > 0) {
    throw new Error("SQLite PRAGMA statements do not accept bound parameters");
  }

  const rejectPragma = (hasSemicolon: boolean): never => {
    throw new Error(
      hasSemicolon
        ? "Prepared statements must contain a single SQL statement; use env.db.exec() for multi-statement SQL or pass separate statements to env.db.batch()."
        : "Invalid PRAGMA statement syntax",
    );
  };

  i = skipSqlTrivia(sql, tok.end);
  const nameEnd = skipSqlIdentifierOrQuoted(sql, i);
  if (nameEnd === i) rejectPragma(false);
  i = skipSqlTrivia(sql, nameEnd);

  // Optional schema qualification: `schema.pragma_name`
  if (sql[i] === ".") {
    i = skipSqlTrivia(sql, i + 1);
    const qualifiedEnd = skipSqlIdentifierOrQuoted(sql, i);
    if (qualifiedEnd === i) rejectPragma(false);
    i = skipSqlTrivia(sql, qualifiedEnd);
  }

  // Optional `= value` or `(value)`
  if (sql[i] === "=") {
    i = skipSqlTrivia(sql, i + 1);
    const valEnd = skipSqlPragmaValue(sql, i);
    if (valEnd === i) rejectPragma(false);
    i = skipSqlTrivia(sql, valEnd);
  } else if (sql[i] === "(") {
    i = skipSqlTrivia(sql, i + 1);
    const valEnd = skipSqlPragmaValue(sql, i);
    if (valEnd === i) rejectPragma(false);
    i = skipSqlTrivia(sql, valEnd);
    if (sql[i] !== ")") rejectPragma(false);
    i = skipSqlTrivia(sql, i + 1);
  }

  // Only optional trailing semicolon(s) + whitespace/comments are permitted.
  if (i < len) {
    if (sql[i] === ";") {
      const tail = sql.slice(i + 1);
      if (!isSqlEmptyOrCommentsOnly(tail)) {
        rejectPragma(true);
      }
      return;
    }
    rejectPragma(false);
  }
}

export function assertNoEmbeddedNul(sql: unknown): string {
  if (typeof sql !== "string") {
    throw new TypeError("SQL query must be a string");
  }
  if (sql.includes("\0")) {
    throw new Error("SQL query cannot contain embedded NUL characters");
  }
  return sql;
}

export function assertNonEmptySql(sql: unknown): string {
  const checked = assertNoEmbeddedNul(sql);
  if (isSqlEmptyOrCommentsOnly(checked)) {
    throw new Error("SQL statement cannot be empty");
  }
  return checked;
}

function toSafeInteger(value: number | bigint): number | bigint {
  if (typeof value === "bigint") {
    return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value;
  }
  return value;
}

function toPlainRow(row: unknown): Record<string, unknown> {
  const src = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const value = src[key];
    Object.defineProperty(out, key, {
      value: typeof value === "bigint" ? toSafeInteger(value) : value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

export class WorkerDbConnection {
  private readonly db: DatabaseSync;
  private activeLockDb: DatabaseSync | null = null;
  private readonly filePath: string;
  private readonly inMemory: boolean;
  private inBatch = false;
  private denyWritePragmas = false;
  private inExplainNonPragma = false;
  private sawWrite = false;
  private sawNonDmlWrite = false;
  private sawTransaction = false;
  private sessionStateCustomized = false;
  private readonly onSessionStateCustomized?: () => void;
  private walHardened: boolean;

  constructor(filePath: string, onSessionStateCustomized?: () => void) {
    this.filePath = filePath;
    this.onSessionStateCustomized = onSessionStateCustomized;
    this.inMemory = isInMemoryDbPath(filePath);
    this.walHardened = this.inMemory;

    if (!this.inMemory) {
      assertRegularDbFilesIfPresent(filePath);
      const activeLockPath = `${filePath}.active-lock`;
      const lockStat = lstatSync(activeLockPath, { throwIfNoEntry: false });
      if (lockStat && (!lockStat.isFile() || lockStat.nlink > 1)) {
        throw new Error(`Worker database lock file is not a regular file: ${activeLockPath}`);
      }
      const lockDb = new DatabaseSync(activeLockPath, { timeout: 5000 });
      try {
        chmodStrict(activeLockPath, 0o600);
        lockDb.exec("PRAGMA busy_timeout = 5000");
        lockDb.exec("PRAGMA journal_mode = DELETE");
        const hasTable = lockDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_l'")
          .get();
        if (!hasTable) {
          lockDb.exec("CREATE TABLE IF NOT EXISTS _l (id INTEGER PRIMARY KEY)");
        }
        lockDb.exec("BEGIN DEFERRED");
        lockDb.prepare("SELECT id FROM _l LIMIT 1").get();
        this.activeLockDb = lockDb;
      } catch (err) {
        try {
          if (lockDb.isTransaction) lockDb.exec("ROLLBACK");
        } catch {}
        try {
          lockDb.close();
        } catch {}
        throw err;
      }
    }

    const db = new DatabaseSync(filePath, {
      allowExtension: false,
      defensive: true,
      enableForeignKeyConstraints: true,
      readBigInts: true,
      timeout: 5000,
    });

    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = NORMAL;
      `);
      db.limits.attach = 0;

      db.setAuthorizer((actionCode, arg1, arg2, arg3) => {
        if (
          actionCode === constants.SQLITE_ATTACH ||
          actionCode === constants.SQLITE_DETACH
        ) {
          return constants.SQLITE_DENY;
        }
        if (actionCode === constants.SQLITE_TRANSACTION) {
          this.sawTransaction = true;
          if (this.inBatch) {
            return constants.SQLITE_DENY;
          }
        }
        const pragmaName =
          actionCode === constants.SQLITE_PRAGMA && typeof arg1 === "string"
            ? arg1.toLowerCase()
            : null;
        if (pragmaName !== null && DENIED_PRAGMAS.has(pragmaName)) {
          return constants.SQLITE_DENY;
        }
        if (pragmaName !== null && arg2 !== null && DENIED_WRITE_PRAGMAS.has(pragmaName)) {
          return constants.SQLITE_DENY;
        }
        // Keep WAL journaling enforced for file-backed databases so SIGKILL cancellation
        // can never corrupt an in-memory or disabled rollback journal.
        if (
          !this.inMemory &&
          pragmaName === "journal_mode" &&
          arg2 !== null &&
          arg2.toLowerCase() !== "wal"
        ) {
          return constants.SQLITE_DENY;
        }
        const isWritePragma =
          pragmaName !== null &&
          ((arg2 !== null && !READ_ONLY_PRAGMAS.has(pragmaName)) ||
            MUTATING_NOARG_PRAGMAS.has(pragmaName));
        if (this.denyWritePragmas && isWritePragma) {
          return constants.SQLITE_DENY;
        }
        if (!this.inExplainNonPragma) {
          if (WRITE_AUTHORIZER_ACTIONS.has(actionCode) || isWritePragma) {
            this.sawWrite = true;
            if (!DML_AUTHORIZER_ACTIONS.has(actionCode) || isWritePragma) {
              this.sawNonDmlWrite = true;
            }
          }
          const isConnectionLocalPragma =
            isWritePragma &&
            !(
              pragmaName !== null &&
              (MUTATING_NOARG_PRAGMAS.has(pragmaName) ||
                PERSISTENT_METADATA_PRAGMAS.has(pragmaName))
            );
          const isTempSchemaWrite =
            arg3 === "temp" && WRITE_AUTHORIZER_ACTIONS.has(actionCode);
          if (
            isConnectionLocalPragma ||
            SESSION_STATE_ACTIONS.has(actionCode) ||
            isTempSchemaWrite
          ) {
            if (!this.sessionStateCustomized) {
              this.sessionStateCustomized = true;
              this.onSessionStateCustomized?.();
            }
          }
        }
        return constants.SQLITE_OK;
      });

      if (!this.inMemory) {
        hardenDatabaseFiles(filePath);
      }

      this.db = db;
    } catch (err) {
      if (db.isOpen) {
        db.close();
      }
      this.releaseActiveLock();
      throw err;
    }
  }

  get isOpen(): boolean {
    return this.db.isOpen;
  }

  get hasSessionState(): boolean {
    return this.sessionStateCustomized;
  }

  exec(sql: string, onReadOnlyConfirmed?: () => void): DbExecOutcome<void> {
    const checked = assertNoEmbeddedNul(sql);
    if (isSqlEmptyOrCommentsOnly(checked)) {
      onReadOnlyConfirmed?.();
      return { result: undefined, mutated: false };
    }
    const beforeChanges = this.getTotalChanges();
    this.sawWrite = false;
    this.sawNonDmlWrite = false;
    this.sawTransaction = false;
    let executing = false;
    try {
      // Pre-prepare non-PRAGMA statements while read-only so provably read-only exec()
      // calls confirm read-only status before stepping (preserving retries on timeout).
      const prePrepared: StatementSync[] = [];
      let allReadOnly = true;
      let probeRemaining = checked;
      while (probeRemaining.length > 0) {
        const start = skipSqlTrivia(probeRemaining, 0, true);
        if (start >= probeRemaining.length) break;
        if (start > 0) probeRemaining = probeRemaining.slice(start);
        const firstWord = readSqlWord(probeRemaining, 0)?.word;
        const explainKind = classifyExplainStatement(probeRemaining);
        if (
          (firstWord === "PRAGMA" || explainKind === "explain_pragma") &&
          !isSafeReadOnlyPragmaStart(probeRemaining)
        ) {
          allReadOnly = false;
          break;
        }
        this.inExplainNonPragma = explainKind === "explain_dml";
        let stmt: StatementSync;
        try {
          stmt = this.db.prepare(probeRemaining);
        } finally {
          this.inExplainNonPragma = false;
        }
        if (this.sawWrite || this.sawTransaction) {
          allReadOnly = false;
          break;
        }
        const consumed = stmt.sourceSQL.length;
        if (consumed === 0) break;
        prePrepared.push(stmt);
        probeRemaining = probeRemaining.slice(consumed);
      }

      if (allReadOnly && !this.sawWrite && !this.sawTransaction) {
        onReadOnlyConfirmed?.();
        executing = true;
        for (const stmt of prePrepared) {
          if (stmt.columns().length > 0) {
            for (const _ of stmt.iterate()) {}
          } else {
            stmt.run();
          }
        }
      } else {
        this.sawWrite = false;
        this.sawNonDmlWrite = false;
        this.sawTransaction = false;
        executing = true;
        if (/\bEXPLAIN\b/i.test(checked)) {
          let remaining = checked;
          while (remaining.length > 0) {
            const start = skipSqlTrivia(remaining, 0, true);
            if (start >= remaining.length) break;
            if (start > 0) remaining = remaining.slice(start);
            this.inExplainNonPragma = classifyExplainStatement(remaining) === "explain_dml";
            let stmt: StatementSync;
            try {
              stmt = this.db.prepare(remaining);
            } finally {
              this.inExplainNonPragma = false;
            }
            const consumed = stmt.sourceSQL.length;
            if (consumed === 0) break;
            if (stmt.columns().length > 0) {
              for (const _ of stmt.iterate()) {}
            } else {
              stmt.run();
            }
            remaining = remaining.slice(consumed);
          }
        } else {
          this.db.exec(checked);
        }
      }
      this.assertNoOpenTransaction("env.db.exec()");
      this.ensureWalHardened();
      return { result: undefined, mutated: this.sawWrite };
    } catch (err) {
      this.rollbackIfNeeded();
      if (this.sawWrite) {
        const failedDuringPrePrepare = !executing && !this.sawNonDmlWrite;
        const confirmedPreWriteLock =
          !this.sawNonDmlWrite &&
          isPreWriteLockError(err) &&
          this.getTotalChanges() === beforeChanges;
        if (!failedDuringPrePrepare && !confirmedPreWriteLock) {
          markDbMutatedError(err);
        }
      }
      throw err;
    }
  }

  all(
    sql: string,
    params: DbParam[],
    onReadOnlyConfirmed?: () => void,
  ): DbExecOutcome<Record<string, unknown>[]> {
    const query = assertNonEmptySql(sql);
    const bound = normalizeDbParams(params);
    const beforeChanges = this.getTotalChanges();
    this.sawWrite = false;
    this.sawNonDmlWrite = false;
    let executing = false;
    try {
      const stmt = this.prepareSingleStatement(query, bound.length);
      if (!this.sawWrite) onReadOnlyConfirmed?.();
      executing = true;
      const rows = stmt.all(...bound);
      this.assertNoOpenTransaction("env.db.prepare().all()");
      this.ensureWalHardened();
      return { result: rows.map(toPlainRow), mutated: this.sawWrite };
    } catch (err) {
      this.rollbackIfNeeded();
      if (this.shouldMarkSingleStmtMutated(executing, beforeChanges, err)) {
        markDbMutatedError(err);
      }
      throw err;
    }
  }

  first(
    sql: string,
    params: DbParam[],
    onReadOnlyConfirmed?: () => void,
  ): DbExecOutcome<Record<string, unknown> | null> {
    const query = assertNonEmptySql(sql);
    const bound = normalizeDbParams(params);
    const beforeChanges = this.getTotalChanges();
    this.sawWrite = false;
    this.sawNonDmlWrite = false;
    let executing = false;
    try {
      const stmt = this.prepareSingleStatement(query, bound.length);
      if (!this.sawWrite) onReadOnlyConfirmed?.();
      executing = true;
      const row = stmt.get(...bound);
      this.assertNoOpenTransaction("env.db.prepare().first()");
      this.ensureWalHardened();
      return { result: row === undefined ? null : toPlainRow(row), mutated: this.sawWrite };
    } catch (err) {
      this.rollbackIfNeeded();
      if (this.shouldMarkSingleStmtMutated(executing, beforeChanges, err)) {
        markDbMutatedError(err);
      }
      throw err;
    }
  }

  run(
    sql: string,
    params: DbParam[],
    onReadOnlyConfirmed?: () => void,
  ): DbExecOutcome<DbRunResult> {
    const query = assertNonEmptySql(sql);
    const bound = normalizeDbParams(params);
    const isDml = isTopLevelDmlStatement(query);
    const beforeChanges = this.getTotalChanges();
    this.sawWrite = false;
    this.sawNonDmlWrite = false;
    let executing = false;
    try {
      const stmt = this.prepareSingleStatement(query, bound.length);
      if (!this.sawWrite) onReadOnlyConfirmed?.();
      executing = true;
      const result = this.executeStatementToCompletion(stmt, bound, isDml);
      this.assertNoOpenTransaction("env.db.prepare().run()");
      this.ensureWalHardened();
      return {
        result,
        mutated: this.sawWrite,
      };
    } catch (err) {
      this.rollbackIfNeeded();
      if (this.shouldMarkSingleStmtMutated(executing, beforeChanges, err)) {
        markDbMutatedError(err);
      }
      throw err;
    }
  }

  batch(
    statements: DbBatchStatement[],
    onReadOnlyConfirmed?: () => void,
  ): DbExecOutcome<DbRunResult[]> {
    if (!Array.isArray(statements)) {
      throw new TypeError("env.db.batch() expects an array of prepared statements");
    }
    const validated = statements.map((stmt) => {
      if (!stmt || typeof stmt !== "object") {
        throw new TypeError("Invalid statement in env.db.batch()");
      }
      return {
        sql: assertNonEmptySql(stmt.sql),
        bound: normalizeDbParams(stmt.params),
      };
    });
    if (validated.length === 0) {
      onReadOnlyConfirmed?.();
      return { result: [], mutated: false };
    }

    this.sawWrite = false;
    this.sawNonDmlWrite = false;

    // Pre-prepare statements while no write action has been authorized so a strictly
    // read-only batch can confirm read-only status before executing (allowing safe retries
    // on handler timeout). Stop immediately as soon as any statement authorizes a write
    // (e.g. DDL followed by DML referencing the newly created table).
    const prePrepared: StatementSync[] = [];
    let allConfirmedReadOnly = true;
    this.inBatch = true;
    this.denyWritePragmas = true;
    try {
      for (let i = 0; i < validated.length; i++) {
        const { sql, bound } = validated[i]!;
        const stmt = this.prepareSingleStatement(sql, bound.length);
        if (this.sawWrite) {
          allConfirmedReadOnly = false;
          break;
        }
        prePrepared.push(stmt);
      }
    } finally {
      this.inBatch = false;
      this.denyWritePragmas = false;
    }

    if (allConfirmedReadOnly && !this.sawWrite) {
      onReadOnlyConfirmed?.();
    }

    this.sawWrite = false;
    this.sawNonDmlWrite = false;
    this.db.exec(allConfirmedReadOnly ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
    this.inBatch = true;
    this.denyWritePragmas = true;
    let attemptingCommit = false;
    let commitSucceeded = false;
    try {
      const results: DbRunResult[] = new Array(validated.length);
      for (let i = 0; i < validated.length; i++) {
        const { sql, bound } = validated[i]!;
        const isDml = isTopLevelDmlStatement(sql);
        const stmt =
          allConfirmedReadOnly && prePrepared[i]
            ? prePrepared[i]!
            : this.prepareSingleStatement(sql, bound.length);
        results[i] = this.executeStatementToCompletion(stmt, bound, isDml);
      }
      this.inBatch = false;
      this.denyWritePragmas = false;
      attemptingCommit = true;
      this.db.exec("COMMIT");
      commitSucceeded = true;
      this.ensureWalHardened();
      return { result: results, mutated: this.sawWrite };
    } catch (err) {
      this.inBatch = false;
      this.denyWritePragmas = false;
      const wasStillInTx = this.db.isTransaction;
      this.rollbackIfNeeded();
      const confirmedRolledBack = !commitSucceeded && wasStillInTx && !this.db.isTransaction;
      if (
        this.sawWrite &&
        (commitSucceeded || (attemptingCommit && !confirmedRolledBack && !isPreWriteLockError(err)))
      ) {
        markDbMutatedError(err);
      }
      throw err;
    }
  }

  private executeStatementToCompletion(
    stmt: StatementSync,
    bound: SQLInputValue[],
    isDml: boolean,
  ): DbRunResult {
    if (stmt.columns().length > 0) {
      for (const _ of stmt.iterate(...bound)) {
        // Drain every result row so errors on later rows fail and roll back enclosing batches.
      }
      if (!isDml) {
        return { changes: 0, lastInsertRowid: 0 };
      }
      const row = this.db
        .prepare("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid")
        .get() as { changes?: bigint | number; lastInsertRowid?: bigint | number } | undefined;
      return {
        changes: Number(row?.changes ?? 0),
        lastInsertRowid: toSafeInteger(row?.lastInsertRowid ?? 0),
      };
    }
    const res = stmt.run(...bound);
    return isDml
      ? {
          changes: Number(res.changes),
          lastInsertRowid: toSafeInteger(res.lastInsertRowid),
        }
      : { changes: 0, lastInsertRowid: 0 };
  }

  close(): void {
    try {
      if (this.db.isOpen) {
        this.rollbackIfNeeded();
        this.db.close();
      }
    } finally {
      this.releaseActiveLock();
    }
  }

  private releaseActiveLock(): void {
    const lockDb = this.activeLockDb;
    if (!lockDb) return;
    this.activeLockDb = null;
    try {
      if (lockDb.isOpen) {
        if (lockDb.isTransaction) {
          try {
            lockDb.exec("ROLLBACK");
          } catch {}
        }
        lockDb.close();
      }
    } catch {}
  }

  /**
   * Compiles a single statement using SQLite's own parser (`sqlite3_prepare_v2`) and inspects
   * `stmt.sourceSQL` to reject any non-comment trailing SQL before executing the statement.
   */
  private getTotalChanges(): bigint {
    if (!this.db.isOpen) return 0n;
    const row = this.db.prepare("SELECT total_changes() AS n").get() as { n?: bigint | number } | undefined;
    return typeof row?.n === "bigint" ? row.n : BigInt(row?.n ?? 0);
  }

  private shouldMarkSingleStmtMutated(
    executing: boolean,
    beforeChanges: bigint,
    err: unknown,
  ): boolean {
    if (!this.sawWrite) return false;
    if (!executing) return this.sawNonDmlWrite;
    // Confirmed pre-write lock failure (SQLITE_BUSY / SQLITE_LOCKED) with zero row changes:
    // SQLite failed before acquiring the write lock, so automatic retry is safe.
    if (isPreWriteLockError(err) && this.getTotalChanges() === beforeChanges) {
      return false;
    }
    return true;
  }

  private prepareSingleStatement(sql: string, paramCount = 0): StatementSync {
    assertNoTrailingSqlOnPragma(sql, paramCount);
    this.inExplainNonPragma = classifyExplainStatement(sql) === "explain_dml";
    let stmt: StatementSync;
    try {
      stmt = this.db.prepare(sql);
    } finally {
      this.inExplainNonPragma = false;
    }
    const compiled = stmt.sourceSQL;
    const tail = sql.slice(compiled.length);
    if (!isSqlEmptyOrCommentsOnly(tail)) {
      throw new Error(
        "Prepared statements must contain a single SQL statement; use env.db.exec() for multi-statement SQL or pass separate statements to env.db.batch().",
      );
    }
    const { requiredCount, hasNamedParam } = countRequiredSqlParameters(compiled);
    if (hasNamedParam) {
      throw new Error(
        "Named SQL parameters (:name, @name, $name) are not supported; use positional ? or ?NNN placeholders.",
      );
    }
    if (paramCount < requiredCount) {
      throw new Error(
        `Missing bound SQL parameter(s): expected ${requiredCount}, received ${paramCount}`,
      );
    }
    if (paramCount > requiredCount) {
      throw new Error(
        `Too many bound SQL parameters: expected ${requiredCount}, received ${paramCount}`,
      );
    }
    return stmt;
  }

  private assertNoOpenTransaction(methodLabel: string): void {
    if (!this.db.isTransaction) return;
    this.rollbackIfNeeded();
    throw new Error(
      `Uncommitted transaction left open in ${methodLabel}. Close BEGIN/COMMIT within a single exec() call or use env.db.batch().`,
    );
  }

  private rollbackIfNeeded(): void {
    if (!this.db.isOpen || !this.db.isTransaction) return;
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if SQLite already unwound the transaction.
    }
  }

  private ensureWalHardened(): void {
    if (this.walHardened || this.inMemory) return;
    if (existsSync(`${this.filePath}-wal`) || existsSync(`${this.filePath}-shm`)) {
      hardenDatabaseFiles(this.filePath);
      this.walHardened = true;
    }
  }
}
