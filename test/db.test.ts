import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { detectsWorkerDbBindingUsage } from "../src/commands/db-capability.ts";
import { prepareInstallPlan } from "../src/commands/worker.ts";
import { loadConfig } from "../src/config.ts";
import { SlackWorkersContainer } from "../src/container.ts";
import { DaemonIpcClient } from "../src/daemon/ipc-client.ts";
import { DaemonIpcServer } from "../src/daemon/ipc-server.ts";
import {
  hasWorkerDatabase,
  isDbMutatedError,
  purgeWorkerDatabase,
  purgeWorkerDatabaseAsync,
  workerDbDir,
  workerDbPath,
  workerDbRootDir,
  WorkerDbManager,
} from "../src/storage/worker-db.ts";
import { WorkerDbConnection } from "../src/storage/worker-db-core.ts";
import { localSlack, until } from "./local-slack.ts";

function makeWorkspace() {
  const homeDir = mkdtempSync(join(tmpdir(), "swkr-db-"));
  const config = loadConfig({ homeDir });
  function addWorker(name: string, source: string, options: Record<string, unknown> = {}) {
    const dir = join(config.workersDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.ts"), source);
    writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ name, ...options }));
    return dir;
  }
  return {
    homeDir,
    config,
    addWorker,
    cleanup: () => rmSync(homeDir, { recursive: true, force: true }),
  };
}

describe("WorkerDbManager unit tests", () => {
  test("lazy opens per-worker SQLite with WAL, busy_timeout=5000, foreign_keys=ON, defensive mode, and private perms", async () => {
    const { config, cleanup } = makeWorkspace();
    const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
    try {
      const dbFile = workerDbPath(config.dbPath, "alpha");
      const dbDir = workerDbDir(config.dbPath, "alpha");

      // Nothing created before first access, including empty batch.
      expect(existsSync(dbDir)).toBe(false);
      expect(existsSync(dbFile)).toBe(false);
      expect(manager.isOpen("alpha")).toBe(false);
      expect((await manager.batch("alpha", [])).result).toEqual([]);
      expect(existsSync(dbFile)).toBe(false);
      expect(manager.isOpen("alpha")).toBe(false);

      // First query lazily creates the file and applies security PRAGMAs.
      await manager.exec("alpha", "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
      expect(manager.isOpen("alpha")).toBe(true);
      expect(existsSync(dbFile)).toBe(true);

      const journal = (await manager.first("alpha", "PRAGMA journal_mode", [])).result;
      expect(String(journal?.journal_mode).toLowerCase()).toBe("wal");

      const busy = (await manager.first("alpha", "PRAGMA busy_timeout", [])).result;
      expect(busy?.timeout).toBe(5000);

      const fk = (await manager.first("alpha", "PRAGMA foreign_keys", [])).result;
      expect(fk?.foreign_keys).toBe(1);

      // Defensive mode prevents enabling writable_schema.
      await manager.exec("alpha", "PRAGMA writable_schema = ON");
      const writable = (await manager.first("alpha", "PRAGMA writable_schema", [])).result;
      expect(writable?.writable_schema).toBe(0);

      if (process.platform !== "win32") {
        expect(statSync(dbDir).mode & 0o777).toBe(0o700);
        expect(statSync(dbFile).mode & 0o777).toBe(0o600);
      }

      // Pre-created permissive (0755) worker DB dir must be hardened to 0700 on open.
      if (process.platform !== "win32") {
        const preDir = workerDbDir(config.dbPath, "pre-existing");
        mkdirSync(preDir, { recursive: true, mode: 0o755 });
        chmodSync(preDir, 0o755);
        expect(statSync(preDir).mode & 0o777).toBe(0o755);
        await manager.exec("pre-existing", "CREATE TABLE t (x INT)");
        expect(statSync(preDir).mode & 0o777).toBe(0o700);
      }

      // Foreign keys are actively enforced.
      await manager.exec(
        "alpha",
        `CREATE TABLE parents (id INTEGER PRIMARY KEY);
         CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id));`,
      );
      await expect(
        manager.run("alpha", "INSERT INTO children (parent_id) VALUES (?)", [999]),
      ).rejects.toThrow(/FOREIGN KEY/i);
    } finally {
      await manager.closeAll();
      cleanup();
    }
  });

  test("supports CRUD, parameter binding types, lossless 64-bit row IDs, __proto__ columns, CTE/FTS5/JSON1, and validates bad inputs", async () => {
    const { config, cleanup } = makeWorkspace();
    const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
    try {
      await manager.exec(
        "crud",
        `CREATE TABLE records (
           id INTEGER PRIMARY KEY,
           label TEXT NOT NULL,
           score REAL,
           active INTEGER NOT NULL,
           note TEXT,
           payload BLOB
         );
         CREATE VIRTUAL TABLE docs USING fts5(title, body);`,
      );

      const blob = new Uint8Array([0, 42, 128, 255]);
      const inserted = (
        await manager.run(
          "crud",
          "INSERT INTO records (label, score, active, note, payload) VALUES (?, ?, ?, ?, ?)",
          ["first", 98.5, true, null, blob],
        )
      ).result;
      expect(inserted).toEqual({ changes: 1, lastInsertRowid: 1 });

      const inserted2 = (
        await manager.run(
          "crud",
          "INSERT INTO records (label, score, active, note, payload) VALUES (?, ?, ?, ?, ?)",
          ["second", -1.25, false, "hello", null],
        )
      ).result;
      expect(inserted2).toEqual({ changes: 1, lastInsertRowid: 2 });

      // 64-bit row ID beyond JS safe integer range must be preserved losslessly as bigint.
      const bigId = 9007199254740993n;
      const insertedBig = (
        await manager.run(
          "crud",
          "INSERT INTO records (id, label, score, active, note, payload) VALUES (?, ?, ?, ?, ?, ?)",
          [bigId, "big", 0, true, null, null],
        )
      ).result;
      expect(insertedBig).toEqual({ changes: 1, lastInsertRowid: bigId });
      const fetchedBig = (
        await manager.first("crud", "SELECT id, label FROM records WHERE id = ?", [bigId])
      ).result;
      expect(fetchedBig).toEqual({ id: bigId, label: "big" });

      const batchBigId = 9007199254740995n;
      const batchBigRes = (
        await manager.batch("crud", [
          {
            sql: "INSERT INTO records (id, label, active) VALUES (?, ?, ?)",
            params: [batchBigId, "big-batch", 1],
          },
        ])
      ).result;
      expect(batchBigRes).toEqual([{ changes: 1, lastInsertRowid: batchBigId }]);
      await manager.run("crud", "DELETE FROM records WHERE id IN (?, ?)", [bigId, batchBigId]);

      const row1 = (await manager.first("crud", "SELECT * FROM records WHERE id = ?", [1])).result;
      expect(row1).not.toBeNull();
      expect(Object.getPrototypeOf(row1)).toBe(Object.prototype);
      expect(row1?.label).toBe("first");
      expect(row1?.score).toBe(98.5);
      expect(row1?.active).toBe(1);
      expect(row1?.note).toBeNull();
      expect(row1?.payload).toBeInstanceOf(Uint8Array);
      expect(Array.from(row1?.payload as Uint8Array)).toEqual([0, 42, 128, 255]);

      expect((await manager.first("crud", "SELECT * FROM records WHERE id = ?", [999])).result).toBeNull();

      // __proto__ column must be preserved as an own data property without mutating prototype.
      const protoRow = (await manager.first("crud", "SELECT 7 AS __proto__, 'ok' AS val", []))
        .result;
      expect(protoRow).not.toBeNull();
      expect(Object.getPrototypeOf(protoRow)).toBe(Object.prototype);
      expect(Object.hasOwn(protoRow!, "__proto__")).toBe(true);
      expect(Object.getOwnPropertyDescriptor(protoRow!, "__proto__")?.value).toBe(7);
      expect(protoRow?.val).toBe("ok");

      const rows = (
        await manager.all("crud", "SELECT id, label, active FROM records ORDER BY id ASC", [])
      ).result;
      expect(rows).toEqual([
        { id: 1, label: "first", active: 1 },
        { id: 2, label: "second", active: 0 },
      ]);

      const updated = (
        await manager.run("crud", "UPDATE records SET note = ? WHERE active = ?", ["updated", false])
      ).result;
      expect(updated.changes).toBe(1);

      const deleted = (await manager.run("crud", "DELETE FROM records WHERE id = ?", [2])).result;
      expect(deleted.changes).toBe(1);

      // CTE + JSON1 + FTS5 work natively without SQL rewriting.
      await manager.run("crud", "INSERT INTO docs (title, body) VALUES (?, ?)", [
        "Slack triage",
        "Check urgent channel messages",
      ]);
      const ftsRows = (
        await manager.all("crud", "SELECT title FROM docs WHERE docs MATCH ?", ["urgent"])
      ).result;
      expect(ftsRows).toEqual([{ title: "Slack triage" }]);

      const jsonRow = (
        await manager.first(
          "crud",
          `WITH src AS (SELECT ? AS raw) SELECT json_extract(raw, '$.nested.n') AS val FROM src`,
          [JSON.stringify({ nested: { n: 7 } })],
        )
      ).result;
      expect(jsonRow).toEqual({ val: 7 });

      // Parameter and SQL validation (including trailing SQL rejection via SQLite's parser).
      await expect(manager.run("crud", "   ", [])).rejects.toThrow(/empty/i);
      await expect(manager.run("crud", "   -- comment only", [])).rejects.toThrow(/empty/i);
      await expect(manager.run("crud", "SELECT 1; SELECT 2", [])).rejects.toThrow(
        /single SQL statement/i,
      );
      await expect(manager.run("crud", "SELECT 1 AS foo$case; SELECT 2", [])).rejects.toThrow(
        /single SQL statement/i,
      );
      await expect(manager.all("crud", "SELECT 1; SELECT 2", [])).rejects.toThrow(
        /single SQL statement/i,
      );
      await expect(manager.first("crud", "SELECT 1; SELECT 2", [])).rejects.toThrow(
        /single SQL statement/i,
      );
      // Trailing semicolon + comment, semicolon inside string, and trigger with `end` column identifier are allowed.
      expect((await manager.first("crud", "SELECT 'a;b' AS s; -- ok", [])).result).toEqual({
        s: "a;b",
      });
      await manager.exec("crud", "CREATE TABLE spans (id INTEGER PRIMARY KEY, start INT, end INT)");
      await manager.run(
        "crud",
        "CREATE TRIGGER tr_spans AFTER INSERT ON spans BEGIN UPDATE spans SET end = NEW.start WHERE id = NEW.id; END;",
        [],
      );
      await expect(
        manager.run(
          "crud",
          "CREATE TRIGGER tr_spans2 AFTER INSERT ON spans BEGIN UPDATE spans SET end = NEW.start WHERE id = NEW.id; END; SELECT 2;",
          [],
        ),
      ).rejects.toThrow(/single SQL statement/i);

      // Read-only introspection PRAGMAs and EXPLAIN DML queries must report mutated: false.
      const ti1 = await manager.all("crud", "PRAGMA table_info(records)", []);
      expect(ti1.mutated).toBe(false);
      expect(ti1.result.length).toBeGreaterThan(0);
      const ti2 = await manager.all("crud", "SELECT * FROM pragma_table_info('records')", []);
      expect(ti2.mutated).toBe(false);
      const eqp = await manager.all("crud", "EXPLAIN QUERY PLAN DELETE FROM records WHERE id = 1", []);
      expect(eqp.mutated).toBe(false);
      expect(eqp.result.length).toBeGreaterThan(0);
      // exec() must also classify EXPLAIN DML anywhere in multi-statement SQL as non-mutating while still marking subsequent DML as mutated.
      const eqpExec = await manager.exec("crud", "EXPLAIN QUERY PLAN DELETE FROM records WHERE id = 1");
      expect(eqpExec.mutated).toBe(false);
      const eqpExecAfterSelect = await manager.exec(
        "crud",
        "SELECT 1; EXPLAIN QUERY PLAN DELETE FROM records WHERE id = 1",
      );
      expect(eqpExecAfterSelect.mutated).toBe(false);
      const eqpThenWrite = await manager.exec(
        "crud",
        "EXPLAIN QUERY PLAN DELETE FROM records WHERE id = 1; DELETE FROM records WHERE id = 999999;",
      );
      expect(eqpThenWrite.mutated).toBe(true);
      // Empty semicolon statements even when `'explain'` appears in a string literal must succeed cleanly!
      await manager.exec("crud", "CREATE TABLE explain_str (msg TEXT);;");
      const emptySemiExec = await manager.exec(
        "crud",
        "INSERT INTO explain_str (msg) VALUES ('explain');;",
      );
      expect(emptySemiExec.mutated).toBe(true);
      expect((await manager.all("crud", "SELECT msg FROM explain_str", [])).result).toEqual([
        { msg: "explain" },
      ]);

      // Process-global SQLite heap-limit PRAGMAs must reject writes while allowing reads, and
      // no-arg mutating PRAGMAs (incremental_vacuum) must report mutated: true.
      await expect(manager.exec("crud", "PRAGMA soft_heap_limit = 1048576")).rejects.toThrow(
        /not authorized|authorization denied/i,
      );
      await expect(manager.exec("crud", "PRAGMA hard_heap_limit = 1048576")).rejects.toThrow(
        /not authorized|authorization denied/i,
      );
      const readSoftHeap = await manager.first("crud", "PRAGMA soft_heap_limit", []);
      expect(readSoftHeap.mutated).toBe(false);
      const incVac = await manager.run("crud", "PRAGMA incremental_vacuum", []);
      expect(incVac.mutated).toBe(true);
      expect(incVac.result).toEqual({ changes: 0, lastInsertRowid: 0 });

      // Non-DML statements (SELECT / CREATE TABLE / DROP TABLE / CREATE VIRTUAL TABLE fts5)
      // must report 0 changes rather than stale counts from prior DML, while WITH ... INSERT reports real changes!
      await manager.exec("crud", "CREATE TABLE dml_check (v TEXT)");
      const twoInsert = await manager.run(
        "crud",
        "INSERT INTO dml_check (v) VALUES (?), (?)",
        ["a", "b"],
      );
      expect(twoInsert.result.changes).toBe(2);
      const selectRun = await manager.run("crud", "SELECT * FROM dml_check", []);
      expect(selectRun.result).toEqual({ changes: 0, lastInsertRowid: 0 });
      const ddlRun = await manager.run("crud", "CREATE TABLE IF NOT EXISTS ddl_zero (x INT)", []);
      expect(ddlRun.result).toEqual({ changes: 0, lastInsertRowid: 0 });
      const dropRun = await manager.run("crud", "DROP TABLE ddl_zero", []);
      expect(dropRun.result).toEqual({ changes: 0, lastInsertRowid: 0 });
      const ftsCreateRun = await manager.run(
        "crud",
        "CREATE VIRTUAL TABLE fts_zero USING fts5(body)",
        [],
      );
      expect(ftsCreateRun.result).toEqual({ changes: 0, lastInsertRowid: 0 });
      const cteInsert = await manager.run(
        "crud",
        "WITH src(v) AS (VALUES ('cte1'), ('cte2')) INSERT INTO dml_check (v) SELECT v FROM src RETURNING v",
        [],
      );
      expect(cteInsert.result.changes).toBe(2);
      // Unicode CTE identifiers must also classify as top-level DML!
      const unicodeCteInsert = await manager.run(
        "crud",
        "WITH 数据(v) AS (VALUES ('uni1')) INSERT INTO dml_check (v) SELECT v FROM 数据",
        [],
      );
      expect(unicodeCteInsert.result.changes).toBe(1);
      const batchMixed = await manager.batch("crud", [
        { sql: "INSERT INTO dml_check (v) VALUES (?), (?)", params: ["c", "d"] },
        { sql: "SELECT * FROM dml_check", params: [] },
        { sql: "CREATE TABLE IF NOT EXISTS ddl_zero_batch (x INT)", params: [] },
        { sql: "DROP TABLE ddl_zero_batch", params: [] },
      ]);
      expect(batchMixed.result).toEqual([
        { changes: 2, lastInsertRowid: 7 },
        { changes: 0, lastInsertRowid: 0 },
        { changes: 0, lastInsertRowid: 0 },
        { changes: 0, lastInsertRowid: 0 },
      ]);

      // Row-producing statements inside run() and batch() must drain EVERY row so errors on later rows fail and roll back!
      await expect(
        manager.run("crud", "SELECT 1 UNION ALL SELECT json('bad json')", []),
      ).rejects.toThrow(/malformed JSON/i);
      const beforeFailBatch = (await manager.first("crud", "SELECT COUNT(*) AS c FROM dml_check", []))
        .result;
      await expect(
        manager.batch("crud", [
          { sql: "INSERT INTO dml_check (v) VALUES (?)", params: ["should-rollback"] },
          { sql: "SELECT 1 UNION ALL SELECT json('bad json')", params: [] },
        ]),
      ).rejects.toThrow(/malformed JSON/i);
      expect((await manager.first("crud", "SELECT COUNT(*) AS c FROM dml_check", [])).result).toEqual(
        beforeFailBatch,
      );

      // Deferred FK failure at COMMIT rolls back cleanly and must NOT mark dbMutated (keeps retries enabled)!
      await manager.exec(
        "crud",
        `CREATE TABLE def_p (id INTEGER PRIMARY KEY);
         CREATE TABLE def_c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES def_p(id) DEFERRABLE INITIALLY DEFERRED);`,
      );
      let deferredCommitErr: unknown;
      try {
        await manager.batch("crud", [
          { sql: "INSERT INTO def_c (id, pid) VALUES (?, ?)", params: [1, 999] },
        ]);
      } catch (err) {
        deferredCommitErr = err;
      }
      expect(deferredCommitErr).toBeInstanceOf(Error);
      expect((deferredCommitErr as Error).message).toMatch(/FOREIGN KEY/i);
      expect(isDbMutatedError(deferredCommitErr)).toBe(false);
      expect((await manager.all("crud", "SELECT * FROM def_c", [])).result).toEqual([]);

      // After DDL via exec(), a prepare-time failure on a subsequent run() must NOT inherit stale sawNonDmlWrite!
      await manager.exec("crud", "CREATE TABLE stale_flag_check (a INT)");
      let badColErr: unknown;
      try {
        await manager.run("crud", "INSERT INTO stale_flag_check (no_such_col) VALUES (?)", [1]);
      } catch (err) {
        badColErr = err;
      }
      expect(badColErr).toBeInstanceOf(Error);
      expect(isDbMutatedError(badColErr)).toBe(false);

      // Partial commit via INSERT OR FAIL must set dbMutated on error!
      await manager.exec("crud", "CREATE TABLE checked (n INTEGER CHECK(n < 3))");
      let failErr: unknown;
      try {
        await manager.run("crud", "INSERT OR FAIL INTO checked (n) VALUES (1), (3)", []);
      } catch (err) {
        failErr = err;
      }
      expect(failErr).toBeInstanceOf(Error);
      expect(isDbMutatedError(failErr)).toBe(true);
      expect((await manager.all("crud", "SELECT n FROM checked", [])).result).toEqual([{ n: 1 }]);

      // Rejected trailing SQL on PRAGMA (including leading `;`, UTF-8 BOM, and EXPLAIN [QUERY PLAN]) must NOT apply the PRAGMA before failing!
      await expect(
        manager.run("crud", "PRAGMA foreign_keys = OFF; SELECT 1", []),
      ).rejects.toThrow(/single SQL statement/i);
      await expect(
        manager.run("crud", "; PRAGMA foreign_keys = OFF; SELECT 1", []),
      ).rejects.toThrow(/single SQL statement/i);
      await expect(
        manager.run("crud", "\uFEFFPRAGMA foreign_keys = OFF; SELECT 1", []),
      ).rejects.toThrow(/single SQL statement/i);
      await expect(
        manager.run("crud", "EXPLAIN PRAGMA foreign_keys = OFF; SELECT 1", []),
      ).rejects.toThrow(/single SQL statement/i);
      await expect(
        manager.run("crud", "EXPLAIN QUERY PLAN PRAGMA foreign_keys = OFF; SELECT 1", []),
      ).rejects.toThrow(/single SQL statement/i);
      // Malformed PRAGMA without a semicolon (`PRAGMA foreign_keys = OFF SELECT 1`) must ALSO be rejected
      // before SQLite prepares/applies it so foreign_keys remains ON!
      await expect(
        manager.run("crud", "PRAGMA foreign_keys = OFF SELECT 1", []),
      ).rejects.toThrow(/PRAGMA|syntax/i);
      await expect(
        manager.run("crud", "EXPLAIN PRAGMA foreign_keys = OFF SELECT 1", []),
      ).rejects.toThrow(/PRAGMA|syntax/i);
      expect((await manager.first("crud", "PRAGMA foreign_keys", [])).result).toEqual({
        foreign_keys: 1,
      });

      // Embedded NUL bytes must be rejected before reaching SQLite so statements cannot be silently truncated!
      await expect(
        manager.exec("crud", "CREATE TABLE nul_should_not_exist (x INT);\0 SELECT 1;"),
      ).rejects.toThrow(/NUL/i);
      await expect(
        manager.run("crud", "SELECT 1\0; DROP TABLE records;", []),
      ).rejects.toThrow(/NUL/i);
      expect(
        (
          await manager.first(
            "crud",
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nul_should_not_exist'",
            [],
          )
        ).result,
      ).toBeNull();

      // Mutating connection-level PRAGMAs inside batch() must be denied so batch failures cannot leak PRAGMA changes!
      await expect(
        manager.batch("crud", [
          { sql: "PRAGMA ignore_check_constraints = ON", params: [] },
          { sql: "INSERT INTO checked (n) VALUES (99)", params: [] },
        ]),
      ).rejects.toThrow(/not authorized|authorization denied/i);
      expect((await manager.first("crud", "PRAGMA ignore_check_constraints", [])).result).toEqual({
        ignore_check_constraints: 0,
      });

      await expect(
        manager.run("crud", "SELECT ?", [undefined as unknown as string]),
      ).rejects.toThrow(TypeError);
      await expect(manager.run("crud", "SELECT ?", [Number.NaN])).rejects.toThrow(TypeError);
      await expect(manager.run("crud", "SELECT ?", [Number.POSITIVE_INFINITY])).rejects.toThrow(
        TypeError,
      );
      await expect(manager.run("crud", "SELECT ?", [1n << 80n])).rejects.toThrow(RangeError);
      await expect(
        manager.run("crud", "SELECT ?", [{ bad: true } as unknown as string]),
      ).rejects.toThrow(TypeError);
    } finally {
      await manager.closeAll();
      cleanup();
    }
  });

  test("batch executes atomically, rejects trailing SQL, rolls back on error, blocks manual tx statements, and guards uncommitted exec", async () => {
    const { config, cleanup } = makeWorkspace();
    const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
    try {
      await manager.exec(
        "tx",
        "CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, balance INTEGER NOT NULL)",
      );

      const okResults = (
        await manager.batch("tx", [
          { sql: "INSERT INTO accounts (name, balance) VALUES (?, ?)", params: ["alice", 100] },
          { sql: "INSERT INTO accounts (name, balance) VALUES (?, ?)", params: ["bob", 50] },
          { sql: "UPDATE accounts SET balance = balance - ? WHERE name = ?", params: [25, "alice"] },
          { sql: "UPDATE accounts SET balance = balance + ? WHERE name = ?", params: [25, "bob"] },
        ])
      ).result;
      expect(okResults).toEqual([
        { changes: 1, lastInsertRowid: 1 },
        { changes: 1, lastInsertRowid: 2 },
        { changes: 1, lastInsertRowid: 2 },
        { changes: 1, lastInsertRowid: 2 },
      ]);

      // Trailing SQL inside a single batch entry must be rejected (never silently dropped).
      await expect(
        manager.batch("tx", [
          {
            sql: "INSERT INTO accounts (name, balance) VALUES ('dup', 1); INSERT INTO accounts (name, balance) VALUES ('dup', 2)",
            params: [],
          },
        ]),
      ).rejects.toThrow(/single SQL statement/i);
      expect(
        (await manager.first("tx", "SELECT * FROM accounts WHERE name = ?", ["dup"])).result,
      ).toBeNull();

      // Second statement violates UNIQUE; first statement must be rolled back.
      await expect(
        manager.batch("tx", [
          { sql: "UPDATE accounts SET balance = balance + 1000 WHERE name = ?", params: ["alice"] },
          { sql: "INSERT INTO accounts (name, balance) VALUES (?, ?)", params: ["alice", 1] },
        ]),
      ).rejects.toThrow(/UNIQUE/i);

      expect(
        (await manager.all("tx", "SELECT name, balance FROM accounts ORDER BY name", [])).result,
      ).toEqual([
        { name: "alice", balance: 75 },
        { name: "bob", balance: 75 },
      ]);

      // Manual COMMIT inside batch is denied so atomicity cannot be broken.
      await expect(
        manager.batch("tx", [
          { sql: "UPDATE accounts SET balance = 999 WHERE name = ?", params: ["alice"] },
          { sql: "COMMIT", params: [] },
        ]),
      ).rejects.toThrow(/not authorized|authorization denied/i);
      expect(
        (await manager.first("tx", "SELECT balance FROM accounts WHERE name = ?", ["alice"]))
          .result,
      ).toEqual({ balance: 75 });

      // Complete BEGIN ... COMMIT inside a single exec() is allowed.
      await manager.exec(
        "tx",
        "BEGIN; UPDATE accounts SET balance = balance + 5 WHERE name = 'alice'; COMMIT;",
      );
      expect(
        (await manager.first("tx", "SELECT balance FROM accounts WHERE name = ?", ["alice"]))
          .result,
      ).toEqual({ balance: 80 });

      // Uncommitted BEGIN left open by exec() is rolled back and rejected without poisoning connection.
      await expect(
        manager.exec("tx", "BEGIN; UPDATE accounts SET balance = 0 WHERE name = 'alice';"),
      ).rejects.toThrow(/Uncommitted transaction/i);
      expect(
        (await manager.first("tx", "SELECT balance FROM accounts WHERE name = ?", ["alice"]))
          .result,
      ).toEqual({ balance: 80 });

      // Subsequent batch still works cleanly.
      await manager.batch("tx", [
        { sql: "UPDATE accounts SET balance = balance + 10 WHERE name = ?", params: ["bob"] },
      ]);
      expect(
        (await manager.first("tx", "SELECT balance FROM accounts WHERE name = ?", ["bob"])).result,
      ).toEqual({ balance: 85 });

      // Post-commit hardening error after COMMIT must keep dbMutated=true so retries never duplicate the batch!
      await manager.close("tx");
      const txDbPath = workerDbPath(config.dbPath, "tx");
      const directConn = new WorkerDbConnection(txDbPath);
      let postCommitErr: unknown;
      try {
        // Inject a non-regular directory at -journal right before the first batch on the reopened connection.
        mkdirSync(`${txDbPath}-journal`);
        directConn.batch([
          { sql: "UPDATE accounts SET balance = balance + 1 WHERE name = ?", params: ["bob"] },
        ]);
      } catch (err) {
        postCommitErr = err;
      } finally {
        rmSync(`${txDbPath}-journal`, { recursive: true, force: true });
        directConn.close();
      }
      expect(postCommitErr).toBeInstanceOf(Error);
      expect(isDbMutatedError(postCommitErr)).toBe(true);
      expect(
        (await manager.first("tx", "SELECT balance FROM accounts WHERE name = ?", ["bob"])).result,
      ).toEqual({ balance: 86 });
    } finally {
      await manager.closeAll();
      cleanup();
    }
  });

  test("blocks ATTACH DATABASE, DETACH, VACUUM INTO, legacy directory PRAGMAs, symlinked roots, and invalid worker names", async () => {
    const { config, homeDir, cleanup } = makeWorkspace();
    const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
    try {
      await manager.exec(
        "victim",
        "CREATE TABLE secret (val TEXT); INSERT INTO secret VALUES ('top-secret');",
      );
      const victimPath = workerDbPath(config.dbPath, "victim");
      const escapedVictim = victimPath.replace(/'/g, "''");
      const escapedSystem = config.dbPath.replace(/'/g, "''");
      const dumpPath = join(homeDir, "leaked.sqlite").replace(/'/g, "''");

      await manager.exec("attacker", "CREATE TABLE own (id INTEGER PRIMARY KEY)");

      await expect(
        manager.exec("attacker", `ATTACH DATABASE '${escapedVictim}' AS v`),
      ).rejects.toThrow(/not authorized|authorization denied/i);
      await expect(
        manager.run("attacker", "ATTACH DATABASE ? AS sys", [config.dbPath]),
      ).rejects.toThrow(/not authorized|authorization denied/i);
      await expect(
        manager.batch("attacker", [{ sql: "ATTACH DATABASE ? AS mem", params: [":memory:"] }]),
      ).rejects.toThrow(/not authorized|authorization denied/i);
      await expect(
        manager.exec("attacker", `SELECT 1; ATTACH DATABASE '${escapedSystem}' AS s;`),
      ).rejects.toThrow(/not authorized|authorization denied/i);

      // VACUUM INTO uses SQLITE_ATTACH internally and must also be blocked.
      await expect(manager.exec("attacker", `VACUUM INTO '${dumpPath}'`)).rejects.toThrow(
        /not authorized|authorization denied/i,
      );
      expect(existsSync(join(homeDir, "leaked.sqlite"))).toBe(false);

      // Legacy store directory PRAGMAs are denied.
      await expect(
        manager.exec("attacker", `PRAGMA temp_store_directory = '${homeDir.replace(/'/g, "''")}'`),
      ).rejects.toThrow(/not authorized|authorization denied/i);

      // Path traversal / invalid worker names are rejected.
      for (const badName of ["../escape", "BadCase", "node_modules", "a/b", ""]) {
        expect(() => workerDbPath(config.dbPath, badName)).toThrow(/Invalid Worker name/i);
        await expect(manager.exec(badName, "SELECT 1")).rejects.toThrow(/Invalid Worker name/i);
        expect(() => purgeWorkerDatabase(config.dbPath, badName)).toThrow(/Invalid Worker name/i);
      }

      // Symlinked worker-dbs root must be rejected by both discovery and purge.
      const symHome = mkdtempSync(join(tmpdir(), "swkr-sym-root-"));
      const outsideTarget = mkdtempSync(join(tmpdir(), "swkr-outside-"));
      try {
        const outsideWorkerDir = join(outsideTarget, "target-worker");
        mkdirSync(outsideWorkerDir, { recursive: true });
        writeFileSync(join(outsideWorkerDir, "db.sqlite"), "do-not-delete");
        const symConfig = loadConfig({ homeDir: symHome });
        const symDataDir = join(symHome, "data");
        mkdirSync(symDataDir, { recursive: true });
        symlinkSync(outsideTarget, workerDbRootDir(symConfig.dbPath));
        expect(() => hasWorkerDatabase(symConfig.dbPath, "target-worker")).toThrow(
          /non-directory Worker database root/i,
        );
        expect(() => purgeWorkerDatabase(symConfig.dbPath, "target-worker")).toThrow(
          /non-directory Worker database root/i,
        );
        expect(existsSync(join(outsideWorkerDir, "db.sqlite"))).toBe(true);

        // Pre-existing symlinked sidecar (-shm) must be rejected before opening or chmodding target!
        const victimFile = join(outsideTarget, "victim.txt");
        writeFileSync(victimFile, "secret", { mode: 0o644 });
        if (process.platform !== "win32") chmodSync(victimFile, 0o644);
        const sidecarDir = workerDbDir(config.dbPath, "sidecar-symlink");
        mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
        symlinkSync(victimFile, `${workerDbPath(config.dbPath, "sidecar-symlink")}-shm`);
        await expect(manager.exec("sidecar-symlink", "CREATE TABLE t(x INT)")).rejects.toThrow(
          /not a regular file/i,
        );
        if (process.platform !== "win32") {
          expect(statSync(victimFile).mode & 0o777).toBe(0o644);
        }

        // Hard-linked database files across two Workers must be rejected before opening or reading!
        await manager.exec("hardlink-src", "CREATE TABLE secret (v TEXT); INSERT INTO secret VALUES ('private');");
        await manager.close("hardlink-src");
        const dstDir = workerDbDir(config.dbPath, "hardlink-dst");
        mkdirSync(dstDir, { recursive: true, mode: 0o700 });
        linkSync(
          workerDbPath(config.dbPath, "hardlink-src"),
          workerDbPath(config.dbPath, "hardlink-dst"),
        );
        await expect(manager.all("hardlink-dst", "SELECT * FROM secret", [])).rejects.toThrow(
          /hard-linked/i,
        );

        // Purging when a sidecar (-wal) is a symlink must fail BEFORE deleting the main db.sqlite file!
        const partialMain = workerDbPath(config.dbPath, "partial-purge");
        mkdirSync(workerDbDir(config.dbPath, "partial-purge"), { recursive: true, mode: 0o700 });
        writeFileSync(partialMain, "keep-main-db");
        symlinkSync(victimFile, `${partialMain}-wal`);
        expect(() => purgeWorkerDatabase(config.dbPath, "partial-purge")).toThrow(
          /non-regular Worker database file/i,
        );
        expect(existsSync(partialMain)).toBe(true);
      } finally {
        rmSync(symHome, { recursive: true, force: true });
        rmSync(outsideTarget, { recursive: true, force: true });
      }
    } finally {
      await manager.closeAll();
      cleanup();
    }
  });

  test("executes SQL off the host event loop without stalling host timers and supports abort cancellation", async () => {
    const { config, cleanup } = makeWorkspace();
    const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
    try {
      await manager.exec("busy-worker", "CREATE TABLE data (v TEXT); PRAGMA busy_timeout = 350;");
      const external = new DatabaseSync(workerDbPath(config.dbPath, "busy-worker"));
      try {
        external.exec("BEGIN IMMEDIATE");
        const start = Date.now();
        let timerElapsed = -1;
        const timerPromise = Bun.sleep(20).then(() => {
          timerElapsed = Date.now() - start;
        });

        const writePromise = manager
          .run("busy-worker", "INSERT INTO data (v) VALUES (?)", ["blocked"])
          .then(
            () => ({ msg: "ok", mutated: false }),
            (err: Error) => ({ msg: err.message, mutated: isDbMutatedError(err) }),
          );

        await timerPromise;
        // Host 20ms timer must fire well before the 350ms SQLite busy_timeout completes!
        expect(timerElapsed).toBeLessThan(180);

        // Pre-write SQLITE_BUSY failure in BOTH run() and exec() must NOT set dbMutated (retries stay allowed!).
        const result = await writePromise;
        expect(result.msg).toMatch(/locked/i);
        expect(result.mutated).toBe(false);

        const execBusy = await manager
          .exec("busy-worker", "INSERT INTO data (v) VALUES ('blocked-exec')")
          .then(
            () => ({ msg: "ok", mutated: false }),
            (err: Error) => ({ msg: err.message, mutated: isDbMutatedError(err) }),
          );
        expect(execBusy.msg).toMatch(/locked/i);
        expect(execBusy.mutated).toBe(false);

        // Also verify aborting an in-flight lock wait rejects promptly AND SIGKILL interrupts native SQLite on ensureClosed!
        external.exec("ROLLBACK");
        await manager.exec("busy-worker", "PRAGMA busy_timeout = 1500;");
        external.exec("BEGIN IMMEDIATE");
        const controller = new AbortController();
        setTimeout(() => controller.abort("caller_timeout"), 40);
        const abortStart = Date.now();
        await expect(
          manager.run("busy-worker", "INSERT INTO data (v) VALUES (?)", ["aborted"], {
            signal: controller.signal,
          }),
        ).rejects.toThrow(/aborted|caller_timeout/i);
        expect(Date.now() - abortStart).toBeLessThan(200);

        // Even while the external lock is still held, SIGKILL terminates the isolated DB child process promptly!
        await manager.ensureClosed("busy-worker", 1_000);
        expect(manager.isOpen("busy-worker")).toBe(false);
        external.exec("ROLLBACK");

        // An unbounded infinite recursive CTE must be genuinely interrupted (SIGKILLed) after the abort grace period
        // so the Worker DB can immediately reopen and run new queries!
        const infCtrl = new AbortController();
        await expect(
          manager.first(
            "busy-worker",
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) AS n FROM cnt",
            [],
            {
              signal: infCtrl.signal,
              onStart: () => setTimeout(() => infCtrl.abort("infinite_cte_timeout"), 20),
            },
          ),
        ).rejects.toThrow(/infinite_cte_timeout|aborted/i);
        await until(() => !manager.isOpen("busy-worker"), 1_500);
        expect(manager.isOpen("busy-worker")).toBe(false);
        expect((await manager.first("busy-worker", "SELECT 77 AS recovered", [])).result).toEqual({
          recovered: 77,
        });
        await manager.ensureClosed("busy-worker", 1_000);

        // Concurrent cold-open requests must preserve exact FIFO order (CREATE TABLE before INSERT)!
        const [fifoCreate, fifoInsert] = await Promise.all([
          manager.exec("fifo-cold", "CREATE TABLE fifo_t (a INT)"),
          manager.run("fifo-cold", "INSERT INTO fifo_t (a) VALUES (?)", [42]),
        ]);
        expect(fifoCreate.mutated).toBe(true);
        expect(fifoInsert.result.changes).toBe(1);
        expect((await manager.all("fifo-cold", "SELECT a FROM fifo_t", [])).result).toEqual([
          { a: 42 },
        ]);
        await manager.ensureClosed("fifo-cold", 1_000);

        // Concurrent reopens while a previous process is terminating must share one registration (no orphaned process),
        // and aborting one caller waiting on the shared pending open must NOT cancel other non-aborted callers!
        await manager.first("busy-worker", "SELECT 1", []);
        const closeSlow = manager.close("busy-worker", 500);
        const abortWaiter = new AbortController();
        const reopenAborted = manager.first("busy-worker", "SELECT 0 AS aborted", [], {
          signal: abortWaiter.signal,
        });
        abortWaiter.abort("waiter_cancelled");
        await expect(reopenAborted).rejects.toThrow(/waiter_cancelled|aborted/i);
        await closeSlow;
        const [r1, r2] = await Promise.all([
          manager.first("busy-worker", "SELECT 1 AS a", []),
          manager.first("busy-worker", "SELECT 2 AS b", []),
        ]);
        expect(r1.result).toEqual({ a: 1 });
        expect(r2.result).toEqual({ b: 2 });
        await manager.ensureClosed("busy-worker", 2_000);
        expect(manager.isOpen("busy-worker")).toBe(false);

        // Persistent metadata PRAGMAs (like PRAGMA user_version = 1) survive reopening and must NOT
        // invalidate the session after a timeout!
        const uvRes = await manager.exec("busy-worker", "PRAGMA user_version = 7;", {
          ownerId: "meta-owner",
        });
        expect(uvRes.mutated).toBe(true);
        const uvCtrl = new AbortController();
        await expect(
          manager.first(
            "busy-worker",
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt",
            [],
            {
              ownerId: "meta-owner",
              signal: uvCtrl.signal,
              onStart: () => setTimeout(() => uvCtrl.abort("uv_timeout"), 20),
            },
          ),
        ).rejects.toThrow(/uv_timeout|aborted/i);
        await until(() => !manager.isOpen("busy-worker", "meta-owner"), 1_500);
        expect(
          (await manager.first("busy-worker", "PRAGMA user_version", [], { ownerId: "meta-owner" }))
            .result,
        ).toEqual({ user_version: 7 });
        await manager.ensureClosed("busy-worker", 1_000);

        // In-memory mode: killing the shared child process after a timeout must invalidate ALL active
        // owners sharing that in-memory DB rather than letting another owner silently reopen an empty DB!
        const memMgr = WorkerDbManager.forSystemDbPath(":memory:");
        try {
          await memMgr.exec("mem-kill", "CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('ok');", {
            ownerId: "owner-1",
          });
          const memCtrl = new AbortController();
          await expect(
            memMgr.first(
              "mem-kill",
              "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt",
              [],
              {
                ownerId: "owner-2",
                signal: memCtrl.signal,
                onStart: () => setTimeout(() => memCtrl.abort("mem_timeout"), 20),
              },
            ),
          ).rejects.toThrow(/mem_timeout|aborted/i);
          await until(() => !memMgr.isOpen("mem-kill"), 1_500);
          await expect(
            memMgr.all("mem-kill", "SELECT * FROM items", [], { ownerId: "owner-1" }),
          ).rejects.toThrow(/reload the Worker/i);
        } finally {
          await memMgr.closeAll();
        }

        // Schema-qualified temp table `CREATE TABLE temp.items(x)` must also be tracked as connection-local
        // session state so a timeout kill fails closed instead of silently reading `main.items`!
        await manager.exec(
          "busy-worker",
          "CREATE TABLE IF NOT EXISTS items (v TEXT); INSERT INTO items VALUES ('main-val'); CREATE TABLE temp.items (v TEXT); INSERT INTO temp.items VALUES ('temp-val');",
          { ownerId: "temp-schema-owner" },
        );
        const tempCtrl = new AbortController();
        await expect(
          manager.first(
            "busy-worker",
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt",
            [],
            {
              ownerId: "temp-schema-owner",
              signal: tempCtrl.signal,
              onStart: () => setTimeout(() => tempCtrl.abort("temp_timeout"), 20),
            },
          ),
        ).rejects.toThrow(/temp_timeout|aborted/i);
        await until(() => !manager.isOpen("busy-worker", "temp-schema-owner"), 1_500);
        await expect(
          manager.all("busy-worker", "SELECT v FROM items", [], { ownerId: "temp-schema-owner" }),
        ).rejects.toThrow(/connection-local settings|reload the Worker/i);
        await manager.release("busy-worker", "temp-schema-owner");

        // Parent-death watchdog: if the parent daemon is SIGKILLed while a DB child is blocked
        // in an infinite SQLite CTE, the child's independent watchdog thread must exit it promptly!
        const parentScript = `
          import { WorkerDbManager } from ${JSON.stringify(join(import.meta.dir, "..", "src", "storage", "worker-db.ts"))};
          const m = WorkerDbManager.forSystemDbPath(":memory:");
          const origSpawn = Bun.spawn;
          let childPid = 0;
          Bun.spawn = ((...args: any[]) => {
            const p = (origSpawn as any)(...args);
            childPid = p.pid;
            return p;
          }) as typeof Bun.spawn;
          const p = m.first("orphan", "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt", []);
          p.catch(() => {});
          setTimeout(() => console.log("CHILD_PID=" + childPid), 80);
          setTimeout(() => {}, 60000);
        `;
        const parentProc = Bun.spawn([process.execPath, "-e", parentScript], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const reader = parentProc.stdout.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        const childPidMatch = /CHILD_PID=(\d+)/.exec(new TextDecoder().decode(value ?? new Uint8Array()));
        const orphanChildPid = Number(childPidMatch?.[1] ?? 0);
        expect(orphanChildPid).toBeGreaterThan(0);
        parentProc.kill("SIGKILL");
        await parentProc.exited;
        await until(() => {
          try {
            process.kill(orphanChildPid, 0);
            return false;
          } catch {
            return true;
          }
        }, 2_000);

        // SIGINT sent to the DB child (simulating Ctrl+C to foreground process group in `swkr dev`)
        // must NOT prematurely kill the DB child before parent graceful shutdown finishes!
        const sigintScript = `
          import { WorkerDbManager } from ${JSON.stringify(join(import.meta.dir, "..", "src", "storage", "worker-db.ts"))};
          const m = WorkerDbManager.forSystemDbPath(":memory:");
          const origSpawn = Bun.spawn;
          let childPid = 0;
          Bun.spawn = ((...args: any[]) => {
            const p = (origSpawn as any)(...args);
            childPid = p.pid;
            return p;
          }) as typeof Bun.spawn;
          try {
            await m.exec("sigint-w", "CREATE TABLE keep (v TEXT); INSERT INTO keep VALUES ('alive');");
            process.kill(childPid, "SIGINT");
            await Bun.sleep(100);
            const row = (await m.first("sigint-w", "SELECT v FROM keep", [])).result;
            console.log(JSON.stringify(row));
          } finally {
            await m.closeAll();
          }
        `;
        const sigintProc = Bun.spawn([process.execPath, "-e", sigintScript], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [sigintOut, sigintCode] = await Promise.all([
          new Response(sigintProc.stdout).text(),
          sigintProc.exited,
        ]);
        expect(sigintCode).toBe(0);
        expect(JSON.parse(sigintOut.trim())).toEqual({ v: "alive" });

        // Customized session state (PRAGMA or TEMP TABLE) must NOT silently reopen fresh defaults after timeout termination!
        await manager.exec("busy-worker", "CREATE TEMP TABLE session_scratch (v TEXT); PRAGMA busy_timeout = 1500;", {
          ownerId: "custom-owner",
        });
        external.exec("BEGIN IMMEDIATE");
        const ctrlCustom = new AbortController();
        setTimeout(() => ctrlCustom.abort("custom_timeout"), 30);
        await expect(
          manager.run("busy-worker", "INSERT INTO data (v) VALUES (?)", ["c-custom"], {
            ownerId: "custom-owner",
            signal: ctrlCustom.signal,
          }),
        ).rejects.toThrow(/aborted|custom_timeout/i);
        await Bun.sleep(360);
        external.exec("ROLLBACK");
        await expect(
          manager.first("busy-worker", "SELECT 1", [], { ownerId: "custom-owner" }),
        ).rejects.toThrow(/connection-local settings|reload the Worker/i);
        // Releasing the invalidated owner (simulating Worker reload) allows a fresh activation to open cleanly.
        await manager.release("busy-worker", "custom-owner");
        expect(
          (await manager.first("busy-worker", "SELECT 9 AS ok", [], { ownerId: "custom-owner-v2" }))
            .result,
        ).toEqual({ ok: 9 });
        await manager.ensureClosed("busy-worker", 2_000);

        // Pending open for a retired owner must NOT register a new DB process after release() completes!
        await manager.first("busy-worker", "SELECT 1", [], { ownerId: "old-owner" });
        external.exec("BEGIN IMMEDIATE");
        const blockOld = manager
          .run("busy-worker", "INSERT INTO data (v) VALUES (?)", ["c2"], { ownerId: "old-owner" })
          .catch(() => {});
        await Bun.sleep(30);
        const closeOld = manager.close("busy-worker", 500);
        const retiredOpen = manager.first("busy-worker", "SELECT 1", [], {
          ownerId: "retired-owner",
        });
        const releaseRetired = manager.release("busy-worker", "retired-owner");
        external.exec("ROLLBACK");
        await Promise.allSettled([blockOld, closeOld, releaseRetired, retiredOpen]);
        expect(manager.isOpen("busy-worker", "retired-owner")).toBe(false);
        await manager.ensureClosed("busy-worker", 2_000);
      } finally {
        if (external.isTransaction) external.exec("ROLLBACK");
        external.close();
      }
    } finally {
      await manager.closeAll();
      cleanup();
    }
  }, 15_000);

  test("isolates multiple workers, isolates PRAGMAs across overlapping activations, avoids workersDir overlap, and purges safely", async () => {
    const { config, homeDir, cleanup } = makeWorkspace();
    const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
    try {
      // dbPath: "swkr.db" inside homeDir must NOT overlap default workersDir ("$SWKR_HOME/workers")!
      const flatConfig = loadConfig({ homeDir, dbPath: join(homeDir, "swkr.db") });
      expect(workerDbRootDir(flatConfig.dbPath)).not.toBe(flatConfig.workersDir);

      // Distinct system database filenames in the same directory get distinct worker DB roots!
      const prodDb = join(homeDir, "data", "prod.db");
      const testDb = join(homeDir, "data", "test.db");
      expect(workerDbRootDir(prodDb)).not.toBe(workerDbRootDir(testDb));
      expect(workerDbRootDir(prodDb)).not.toBe(workerDbRootDir(config.dbPath));

      // Symlinked system DB path (`alias.db -> data/swkr.db`) must derive the SAME canonical worker DB root!
      mkdirSync(join(homeDir, "data"), { recursive: true });
      writeFileSync(config.dbPath, "");
      const aliasDb = join(homeDir, "alias.db");
      symlinkSync(config.dbPath, aliasDb);
      expect(workerDbRootDir(aliasDb)).toBe(workerDbRootDir(config.dbPath));

      // Nested workersDir overlapping workerDbRootDir must be rejected by SlackWorkersContainer!
      const nestedConfig = loadConfig({
        homeDir,
        dbPath: join(homeDir, "nested-check", "swkr.db"),
        workersDir: join(homeDir, "nested-check"),
      });
      expect(() => new SlackWorkersContainer({ config: nestedConfig, clients: [] })).toThrow(
        /overlaps workersDir/i,
      );

      // Even a worker named "swkr.db" cannot collide with the daemon system database.
      await manager.exec("swkr.db", "CREATE TABLE items (v TEXT)", { ownerId: "owner-sys-name" });
      await manager.run("swkr.db", "INSERT INTO items (v) VALUES (?)", ["from-swkr-db-worker"], {
        ownerId: "owner-sys-name",
      });
      expect(workerDbPath(config.dbPath, "swkr.db")).not.toBe(config.dbPath);

      await manager.exec("worker-a", "CREATE TABLE items (v TEXT)", { ownerId: "owner-a1" });
      await manager.exec("worker-b", "CREATE TABLE items (v TEXT)", { ownerId: "owner-b1" });
      await manager.run("worker-a", "INSERT INTO items (v) VALUES (?)", ["only-a"], {
        ownerId: "owner-a1",
      });
      await manager.run("worker-b", "INSERT INTO items (v) VALUES (?)", ["only-b"], {
        ownerId: "owner-b1",
      });

      expect(
        (await manager.all("worker-a", "SELECT v FROM items", [], { ownerId: "owner-a1" })).result,
      ).toEqual([{ v: "only-a" }]);
      expect(
        (await manager.all("worker-b", "SELECT v FROM items", [], { ownerId: "owner-b1" })).result,
      ).toEqual([{ v: "only-b" }]);

      // Overlapping activations get isolated SQLite connections: candidate disabling foreign_keys
      // must NOT leak into the active owner-a1 connection!
      await manager.exec("worker-a", "PRAGMA foreign_keys = OFF", { ownerId: "owner-a2" });
      expect(
        (await manager.first("worker-a", "PRAGMA foreign_keys", [], { ownerId: "owner-a1" }))
          .result,
      ).toEqual({ foreign_keys: 1 });
      await manager.release("worker-a", "owner-a2");
      expect(manager.isOpen("worker-a", "owner-a2")).toBe(false);
      expect(manager.isOpen("worker-a", "owner-a1")).toBe(true);
      await manager.release("worker-a", "owner-a1");
      expect(manager.isOpen("worker-a")).toBe(false);

      // Reopening reads persisted data with authorizer intact.
      expect(
        (await manager.all("worker-a", "SELECT v FROM items", [], { ownerId: "owner-a3" })).result,
      ).toEqual([{ v: "only-a" }]);
      await expect(
        manager.exec("worker-a", "ATTACH DATABASE ':memory:' AS x", { ownerId: "owner-a3" }),
      ).rejects.toThrow(/not authorized|authorization denied/i);
      await manager.release("worker-a", "owner-a3");
      expect(manager.isOpen("worker-a")).toBe(false);

      // Simulate leftover -wal and -shm files and verify purge removes them and empty dir.
      const aPath = workerDbPath(config.dbPath, "worker-a");
      const aDir = workerDbDir(config.dbPath, "worker-a");
      writeFileSync(`${aPath}-wal`, "wal-bytes");
      writeFileSync(`${aPath}-shm`, "shm-bytes");
      expect(hasWorkerDatabase(config.dbPath, "worker-a")).toBe(true);

      expect(purgeWorkerDatabase(config.dbPath, "worker-a")).toBe(true);
      expect(existsSync(aPath)).toBe(false);
      expect(existsSync(`${aPath}-wal`)).toBe(false);
      expect(existsSync(`${aPath}-shm`)).toBe(false);
      expect(existsSync(aDir)).toBe(false);
      expect(hasWorkerDatabase(config.dbPath, "worker-a")).toBe(false);
      expect(purgeWorkerDatabase(config.dbPath, "worker-a")).toBe(false);

      // Unrelated files in worker DB dir are never deleted during purge.
      await manager.release("worker-b", "owner-b1");
      const bDir = workerDbDir(config.dbPath, "worker-b");
      const unrelated = join(bDir, "user-note.txt");
      writeFileSync(unrelated, "keep me");
      expect(purgeWorkerDatabase(config.dbPath, "worker-b")).toBe(true);
      expect(existsSync(workerDbPath(config.dbPath, "worker-b"))).toBe(false);
      expect(existsSync(unrelated)).toBe(true);
    } finally {
      await manager.closeAll();
      cleanup();
    }
  });

  test("detectsWorkerDbBindingUsage handles regex literals, aliases, helpers, and ignores unrelated .db properties", () => {
    // True positives: direct access, optional chaining, bracket, destructuring, regex with quote, template, alias, helper
    expect(
      detectsWorkerDbBindingUsage({
        async slack(_ev, env) {
          await env.db.exec("SELECT 1");
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          if (/["]/g.test(ev.text)) await env.db.prepare("SELECT 42").first();
        },
      }),
    ).toBe(true);
    const saveOpts = (_opts: unknown) => Promise.resolve();
    expect(
      detectsWorkerDbBindingUsage({
        async slack(_ev, env) {
          await env["db"].exec("SELECT 1");
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(_ev, env) {
          await env?.["db"].exec("SELECT 1");
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            const opts = { ctx: env };
            await saveOpts(opts);
          },
        },
        "function saveOpts(opts) { return opts?.['ctx']?.['db'].exec('SELECT 1'); }",
      ),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage({
        async init({ db }) {
          await db.exec("SELECT 1");
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(_ev, env) {
          const e = env;
          await e?.db.exec("SELECT 1");
        },
      }),
    ).toBe(true);
    const __helper = (_x: unknown) => Promise.resolve();
    const store = { save: (_x: unknown) => Promise.resolve() };
    const logHelper = (_x: unknown) => {};
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            await __helper(env);
          },
        },
        "function __helper(ctxEnv) { return ctxEnv.db.prepare('SELECT 1').first(); }",
      ),
    ).toBe(true);

    // Template literal interpolation before env.db must NOT prematurely end handler parsing!
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          const key = `msg:${ev.channel}:${ev.ts}`;
          void key;
          await env.db.prepare("SELECT 1").first();
        },
      }),
    ).toBe(true);
    // Object method forwarding `store.save(env)` must be detected!
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            await store.save(env);
          },
        },
        "var store = { save(ctxEnv) { return ctxEnv.db.exec('SELECT 1'); } };",
      ),
    ).toBe(true);
    // Structured option forwarding `saveOpts({ env })` and `saveOpts({ ctx: env })` must be detected!
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            await saveOpts({ env });
          },
        },
        "function saveOpts({ env }) { return env.db.exec('SELECT 1'); }",
      ),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            await saveOpts({ ctx: env });
          },
        },
        "function saveOpts(opts) { return opts.ctx.db.prepare('SELECT 1').first(); }",
      ),
    ).toBe(true);
    // Locally wrapped environment objects `const opts = { env }; saveOpts(opts);`, spread `{ ...env }`, and Object.assign must be detected!
    expect(
      detectsWorkerDbBindingUsage({
        async slack(_ev, env) {
          const services = { ...env };
          await services.db.exec("SELECT 1");
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            await saveOpts({ ...env });
          },
        },
        "function saveOpts(ctx) { return ctx.db.prepare('SELECT 1').first(); }",
      ),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(_ev, env) {
          const cloned = Object.assign({}, env);
          await cloned.db.exec("SELECT 1");
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            const opts = { env };
            await saveOpts(opts);
          },
        },
        "function saveOpts(opts) { return opts.env.db.exec('SELECT 1'); }",
      ),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            const opts = { ctx: env };
            const copy = opts;
            await saveOpts(copy);
          },
        },
        "function saveOpts({ ctx }) { return ctx.db.prepare('SELECT 1').first(); }",
      ),
    ).toBe(true);
    // Nested callback accessing outer env.db (not shadowed) must be detected!
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          await Promise.all(ev.items.map((item: any) => env.db.prepare("SELECT ?").bind(item).first()));
        },
      }),
    ).toBe(true);

    // Reassigning string literals to the same variable must converge immediately without hanging!
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          let label = "one";
          if (ev.text) label = "two";
          env.log.info(label);
        },
      }),
    ).toBe(false);
    // Nested object shorthand method shadowing `env` must NOT produce false positives!
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          void env;
          const service = {
            log(env: any) {
              console.log(env.db);
            },
          };
          service.log(ev);
        },
      }),
    ).toBe(false);
    // Explicit `db` override after spreading `env` (`{ ...env, db: ev.db }`) must NOT require db-v1,
    // while spreading `env` AFTER `db:` (`{ db: ev.db, ...env }`) DOES require db-v1!
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          const options = { ...env, db: ev.db };
          env.log.info(options.db);
        },
      }),
    ).toBe(false);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          const options = { db: ev.db, ...env };
          await options.db.exec("SELECT 1");
        },
      }),
    ).toBe(true);

    // True negatives: unrelated ev.db, shadowed callback/loop/catch/block params, third-party obj.db, expression-bodied arrow helper
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          await env.kv.set("dbs", ev.items.map((env: any) => env.db));
        },
      }),
    ).toBe(false);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          void env;
          for (const env of ev.items) console.log(env.db);
        },
      }),
    ).toBe(false);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          void env;
          for (let env = 0; env < ev.items.length; env++) {
            console.log((env as any).db);
          }
          try {
            throw new Error("x");
          } catch (env: any) {
            console.log(env.db);
          }
          {
            const env = ev.meta;
            console.log(env.db);
          }
        },
      }),
    ).toBe(false);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env: any) {
          const outer = env;
          for (const env of ev.items) {
            void env;
            await outer.db.exec("SELECT 1");
          }
        },
      }),
    ).toBe(true);
    expect(
      detectsWorkerDbBindingUsage({
        async slack(ev: any, env) {
          // env.db comment
          await env.kv.set("k", ev.db ?? "env.db");
        },
      }),
    ).toBe(false);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(e: any, env: any) {
            logHelper(env);
            env.log.info(e.db);
          },
        },
        `var logHelper = (e) => e.log.info("hi");
var main_default = { slack(e, env) { logHelper(env); env.log.info(e.db); } };`,
      ),
    ).toBe(false);
    expect(
      detectsWorkerDbBindingUsage(
        {
          async slack(_ev, env) {
            await env.kv.set("ok", true);
          },
        },
        "function externalLib(client) { return client.db.query(); }",
      ),
    ).toBe(false);
  });
});

describe("env.db Worker thread integration", () => {
  test("real Worker threads share no SQLite files, support CRUD/bind/batch/waitUntil/shutdown, and reject ATTACH", async () => {
    const { config, addWorker, cleanup } = makeWorkspace();
    const local = localSlack();

    addWorker(
      "alpha",
      `export default {
        async init(env) {
          await env.db.exec(\`
            CREATE TABLE IF NOT EXISTS notes (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              key TEXT UNIQUE NOT NULL,
              flag INTEGER NOT NULL,
              raw BLOB
            )
          \`);
          await env.db.prepare("INSERT OR IGNORE INTO notes (key, flag, raw) VALUES (?, ?, ?)")
            .bind("boot", true, new Uint8Array([9, 8, 7]))
            .run();
        },
        async slack(ev, env, ctx) {
          if (ev.type === "crud") {
            const insert = env.db.prepare("INSERT INTO notes (key, flag, raw) VALUES (?, ?, ?)");
            // Immutable bind() reuse inside batch()
            const res = await env.db.batch([
              insert.bind("k1", true, new Uint8Array([1, 2])),
              insert.bind("k2", false, null),
            ]);
            // Failing batch rolls back atomically
            let rolledBack = false;
            try {
              await env.db.batch([
                insert.bind("k3", true, null),
                insert.bind("k1", true, null), // duplicate UNIQUE key
              ]);
            } catch {
              rolledBack = true;
            }
            const rows = await env.db.prepare("SELECT key, flag, raw FROM notes ORDER BY id ASC").all();
            const missing = await env.db.prepare("SELECT * FROM notes WHERE key = ?").bind("nope").first();

            // ATTACH must fail inside Worker thread
            let attachBlocked = false;
            try {
              await env.db.exec("ATTACH DATABASE ':memory:' AS evil");
            } catch {
              attachBlocked = true;
            }

            // Foreign statement object passed to batch must reject cleanly without wedging RPC
            let badBatchRejected = false;
            try {
              await env.db.batch([{} as any]);
            } catch {
              badBatchRejected = true;
            }

            // Invalid parameter passed to bind must reject cleanly without wedging RPC
            let badParamRejected = false;
            try {
              await env.db.prepare("SELECT ?").bind((() => {}) as any).first();
            } catch {
              badParamRejected = true;
            }

            ctx.waitUntil(
              env.db.prepare("INSERT INTO notes (key, flag, raw) VALUES (?, ?, ?)")
                .bind("bg", true, null)
                .run()
                .then(() => env.kv.set("bg_done", true)),
            );

            await env.kv.set("summary", {
              batchChanges: res.map((r) => r.changes),
              rolledBack,
              keys: rows.map((r: any) => r.key),
              bootFlag: (rows[0] as any).flag,
              bootRaw: Array.from((rows[0] as any).raw as Uint8Array),
              missing,
              attachBlocked,
              badBatchRejected,
              badParamRejected,
            });
          }
          if (ev.type === "delayed_bg") {
            await env.slack.chat.postMessage({ channel: "C_STOP", text: "now" });
            ctx.waitUntil(
              env.slack.chat.postMessage({ channel: "C_STOP", text: "late_slack_should_cancel" }).catch(() => {}),
            );
            ctx.waitUntil(
              Bun.sleep(150).then(() =>
                env.db
                  .prepare("INSERT INTO notes (key, flag, raw) VALUES (?, ?, ?)")
                  .bind("bg_shutdown", true, null)
                  .run(),
              ),
            );
            await env.kv.set("delayed_scheduled", true);
          }
        },
        async shutdown(env) {
          await env.db.prepare("INSERT OR REPLACE INTO notes (key, flag, raw) VALUES (?, ?, ?)")
            .bind("shutdown_marker", true, null)
            .run();
        },
      };`,
    );

    addWorker(
      "beta",
      `export default {
        async init(env) {
          await env.db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, key TEXT)");
          await env.db.prepare("INSERT INTO notes (key) VALUES (?)").bind("beta-only").run();
        },
        async slack(ev, env) {
          if (ev.type === "crud") {
            const rows = await env.db.prepare("SELECT key FROM notes").all();
            await env.kv.set("beta_keys", rows.map((r: any) => r.key));
          }
        },
      };`,
    );

    addWorker(
      "unused-db",
      `export default {
        async slack(ev, env) {
          if (ev.type === "crud") await env.kv.set("seen", true);
        },
      };`,
    );

    const container = new SlackWorkersContainer({ config, clients: [local.client] });
    try {
      await container.start();

      expect(existsSync(workerDbPath(config.dbPath, "unused-db"))).toBe(false);
      expect(container.workerDbs.isOpen("unused-db")).toBe(false);
      expect(container.workerDbs.isOpen("alpha")).toBe(true);
      expect(container.workerDbs.isOpen("beta")).toBe(true);

      local.send({ type: "crud" });
      await until(
        () =>
          container.repo.kv.get("alpha", "bg_done") === true &&
          container.repo.kv.get("beta", "beta_keys") !== null &&
          container.repo.kv.get("unused-db", "seen") === true,
      );

      expect(container.repo.kv.get("alpha", "summary")).toEqual({
        batchChanges: [1, 1],
        rolledBack: true,
        keys: ["boot", "k1", "k2"],
        bootFlag: 1,
        bootRaw: [9, 8, 7],
        missing: null,
        attachBlocked: true,
        badBatchRejected: true,
        badParamRejected: true,
      });
      expect(container.repo.kv.get("beta", "beta_keys")).toEqual(["beta-only"]);
      expect(existsSync(workerDbPath(config.dbPath, "unused-db"))).toBe(false);

      // Schedule BOTH a queued Slack waitUntil write AND a delayed env.db waitUntil write, then
      // immediately stop the container: graceful shutdown must cancel the queued Slack write
      // while letting the completed handler's waitUntil DB write finish before closing DB!
      local.send({ type: "delayed_bg" });
      await until(() => container.repo.kv.get("alpha", "delayed_scheduled") === true);
      await container.stop();

      const postedTexts = local.requests
        .filter((r) => r.method === "chat.postMessage")
        .map((r) => r.params.get("text"));
      expect(postedTexts).toContain("now");
      expect(postedTexts).not.toContain("late_slack_should_cancel");

      expect(container.workerDbs.isOpen("alpha")).toBe(false);
      expect(container.workerDbs.isOpen("beta")).toBe(false);

      const inspector = WorkerDbManager.forSystemDbPath(config.dbPath);
      try {
        const rows = (await inspector.all("alpha", "SELECT key FROM notes ORDER BY id ASC", []))
          .result;
        expect(rows.map((r) => r.key)).toEqual([
          "boot",
          "k1",
          "k2",
          "bg",
          "bg_shutdown",
          "shutdown_marker",
        ]);
      } finally {
        await inspector.closeAll();
      }
    } finally {
      await container.stop();
      await local.stop();
      cleanup();
    }
  });

  test("prevents automatic handler retries after committed database writes while preserving retries for read-only queries", async () => {
    const { config, addWorker, cleanup } = makeWorkspace();
    const local = localSlack();

    addWorker(
      "retry-guard",
      `let readAttempts = 0;
      export default {
        async init(env) {
          await env.db.exec("CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL)");
          await env.db.prepare("INSERT OR IGNORE INTO counters (name, n) VALUES ('run', 0), ('ret', 0), ('exec', 0)").run();
        },
        async slack(ev, env, ctx) {
          if (ev.type === "write_run") {
            await env.db.prepare("UPDATE counters SET n = n + 1 WHERE name = 'run'").run();
            throw new Error("boom after run");
          }
          if (ev.type === "write_returning") {
            await env.db.prepare("UPDATE counters SET n = n + 1 WHERE name = 'ret' RETURNING n").first();
            throw new Error("boom after returning");
          }
          if (ev.type === "write_exec") {
            await env.db.exec("UPDATE counters SET n = n + 1 WHERE name = 'exec'");
            throw new Error("boom after exec");
          }
          if (ev.type === "write_or_fail") {
            await env.db.exec("CREATE TABLE IF NOT EXISTS checked (n INTEGER CHECK(n < 3))");
            await env.db.prepare("INSERT OR FAIL INTO checked (n) VALUES (1), (3)").run();
          }
          if (ev.type === "write_timeout") {
            await env.db.prepare("UPDATE counters SET n = n + 1 WHERE name = 'timeout'").run();
          }
          if (ev.type === "read_only") {
            await env.db.prepare("SELECT n FROM counters WHERE name = 'run'").first();
            await env.db.prepare("PRAGMA table_info(counters)").all();
            await env.db.prepare("EXPLAIN QUERY PLAN DELETE FROM counters").all();
            readAttempts++;
            if (readAttempts < 3) throw new Error("transient read error");
            await env.kv.set("read_attempts", readAttempts);
          }
          if (ev.type === "slow_read_timeout") {
            const attempt = ((await env.kv.get("slow_read_attempts")) ?? 0) + 1;
            await env.kv.set("slow_read_attempts", attempt);
            if (attempt === 1) {
              // Expensive strictly read-only SELECT (~180ms) that exceeds the 120ms handler timeout while executing on the DB thread.
              await env.db
                .prepare(
                  "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 2200000) SELECT SUM(x) AS total FROM cnt",
                )
                .first();
            } else {
              const row = await env.db.prepare("SELECT 42 AS ok").first();
              await env.kv.set("slow_read_ok", row?.ok ?? null);
            }
          }
          if (ev.type === "wait_until_infinite") {
            ctx.waitUntil(
              env.db
                .prepare(
                  "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt",
                )
                .first()
                .catch(() => {}),
            );
          }
          if (ev.type === "after_wait_until") {
            const row = await env.db.prepare("SELECT 99 AS ok").first();
            await env.kv.set("after_wait_until_ok", row?.ok ?? null);
          }
        },
      };`,
      { retry: { maxRetries: 2, backoffMs: 10 }, timeoutMs: 120 },
    );

    const container = new SlackWorkersContainer({ config, clients: [local.client] });
    try {
      await container.start();
      await container.workerDbs.run(
        "retry-guard",
        "INSERT OR IGNORE INTO counters (name, n) VALUES ('timeout', 0)",
        [],
        { ownerId: "setup" },
      );
      await container.workerDbs.release("retry-guard", "setup");

      local.send({ type: "write_run" });
      local.send({ type: "write_returning" });
      local.send({ type: "write_exec" });
      local.send({ type: "write_or_fail" });
      local.send({ type: "read_only" });

      await until(
        () =>
          container.repo.kv.get("retry-guard", "read_attempts") === 3 &&
          container.repo.logs.list({ workerName: "retry-guard" }).length >= 4,
      );

      // Hold an external write lock beyond the 120ms handler timeout so write_timeout times out in-flight,
      // then release the lock: the original write may commit, and the dispatcher MUST NOT retry it!
      const lockDb = new DatabaseSync(workerDbPath(config.dbPath, "retry-guard"));
      try {
        lockDb.exec("BEGIN IMMEDIATE");
        local.send({ type: "write_timeout" });
        await until(() =>
          container.repo.logs
            .list({ workerName: "retry-guard" })
            .some((l) => l.source === "slack:write_timeout"),
        );
      } finally {
        if (lockDb.isTransaction) lockDb.exec("ROLLBACK");
        lockDb.close();
      }
      await Bun.sleep(150);

      // Each mutating handler must have executed ONCE (never retried after committing!).
      const rows = (
        await container.workerDbs.all(
          "retry-guard",
          "SELECT name, n FROM counters ORDER BY name ASC",
          [],
          { ownerId: "inspector" },
        )
      ).result;
      expect(rows).toEqual([
        { name: "exec", n: 1 },
        { name: "ret", n: 1 },
        { name: "run", n: 1 },
        { name: "timeout", n: expect.any(Number) },
      ]);
      const timeoutRow = rows.find((r) => r.name === "timeout");
      expect(Number(timeoutRow?.n)).toBeLessThanOrEqual(1);
      // Partial commit from INSERT OR FAIL must only have 1 row (never duplicated by retry).
      const checkedRows = (
        await container.workerDbs.all("retry-guard", "SELECT n FROM checked", [], {
          ownerId: "inspector",
        })
      ).result;
      expect(checkedRows).toEqual([{ n: 1 }]);
      // Read-only handler (including PRAGMA table_info) retried twice and succeeded on the 3rd attempt.
      expect(container.repo.kv.get("retry-guard", "read_attempts")).toBe(3);

      // Queued read-only SELECT canceled before starting (waiting behind another handler's locked write)
      // must NOT be treated as a blocked external effect and must retry once unlocked!
      const lockDb2 = new DatabaseSync(workerDbPath(config.dbPath, "retry-guard"));
      try {
        lockDb2.exec("BEGIN IMMEDIATE");
        // Channel C1 occupies the DB thread with a locked write; channel C2 queues read_only behind it and times out before starting.
        local.send({ type: "write_timeout", channel: "C_LOCK" });
        await Bun.sleep(20);
        local.send({ type: "read_only", channel: "C_QUEUED" });
        await Bun.sleep(160);
      } finally {
        if (lockDb2.isTransaction) lockDb2.exec("ROLLBACK");
        lockDb2.close();
      }
      await until(() => Number(container.repo.kv.get("retry-guard", "read_attempts")) >= 4, 3_000);
      expect(Number(container.repo.kv.get("retry-guard", "read_attempts"))).toBeGreaterThanOrEqual(4);

      // Slow in-flight read-only SELECT timing out after authorizer confirms read-only must NOT block retries!
      local.send({ type: "slow_read_timeout", channel: "C_SLOW_READ" });
      await until(() => container.repo.kv.get("retry-guard", "slow_read_ok") === 42, 4_000);
      expect(Number(container.repo.kv.get("retry-guard", "slow_read_attempts"))).toBeGreaterThanOrEqual(2);
      expect(container.repo.kv.get("retry-guard", "slow_read_ok")).toBe(42);

      // Unbounded query launched inside ctx.waitUntil() must still be bounded by timeoutMs and killed
      // so subsequent handlers are NOT permanently blocked!
      local.send({ type: "wait_until_infinite", channel: "C_WU_1" });
      await Bun.sleep(500);
      local.send({ type: "after_wait_until", channel: "C_WU_2" });
      await until(() => container.repo.kv.get("retry-guard", "after_wait_until_ok") === 99, 4_000);
      expect(container.repo.kv.get("retry-guard", "after_wait_until_ok")).toBe(99);
    } finally {
      await container.stop();
      await local.stop();
      cleanup();
    }
  });

  test("timeout terminating a customized DB session (PRAGMA query_only=ON) fails closed instead of silently resetting settings", async () => {
    const { config, addWorker, cleanup } = makeWorkspace();
    const local = localSlack();

    const dir = addWorker(
      "readonly-init",
      `export default {
        async init(env) {
          await env.db.exec("CREATE TABLE IF NOT EXISTS rows_ro (v TEXT); PRAGMA query_only = ON;");
        },
        async slack(ev, env) {
          if (ev.type === "slow_kill") {
            // Long read-only CTE exceeding 60ms handler timeout + 300ms abort termination grace window.
            await env.db
              .prepare(
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 10000000) SELECT SUM(x) FROM cnt",
              )
              .first();
          }
          if (ev.type === "try_insert") {
            try {
              await env.db.prepare("INSERT INTO rows_ro (v) VALUES ('should-not-write')").run();
              await env.kv.set("insert_outcome", "UNEXPECTED_OK");
            } catch (err) {
              await env.kv.set("insert_outcome", err instanceof Error ? err.message : String(err));
            }
          }
          if (ev.type === "check_query_only") {
            const row = await env.db.prepare("PRAGMA query_only").first();
            await env.kv.set("query_only_after_reload", row?.query_only ?? null);
          }
        },
      };`,
      { timeoutMs: 60 },
    );

    const container = new SlackWorkersContainer({ config, clients: [local.client] });
    try {
      await container.start();

      // Trigger slow SELECT that times out and forces DB thread termination past the 300ms grace period.
      local.send({ type: "slow_kill", channel: "C_RO_1" });
      await until(() =>
        container.repo.logs.list({ workerName: "readonly-init" }).some((l) => l.source === "slack:slow_kill"),
      );
      await Bun.sleep(450);

      // Subsequent INSERT on the same activation MUST fail closed rather than reopening with query_only=0!
      local.send({ type: "try_insert", channel: "C_RO_2" });
      await until(() => container.repo.kv.get("readonly-init", "insert_outcome") !== null);
      expect(String(container.repo.kv.get("readonly-init", "insert_outcome"))).toMatch(
        /connection-local settings|reload the Worker/i,
      );

      // Verify zero rows were written to rows_ro!
      const inspectRows = (
        await container.workerDbs.all("readonly-init", "SELECT * FROM rows_ro", [], {
          ownerId: "inspector",
        })
      ).result;
      expect(inspectRows).toEqual([]);
      await container.workerDbs.release("readonly-init", "inspector");

      // Reloading the Worker creates a new activation, reruns init(), and restores PRAGMA query_only = ON!
      await container.loader.reloadEntry(join(dir, "main.ts"));
      local.send({ type: "check_query_only", channel: "C_RO_3" });
      await until(() => container.repo.kv.get("readonly-init", "query_only_after_reload") !== null);
      expect(container.repo.kv.get("readonly-init", "query_only_after_reload")).toBe(1);
    } finally {
      await container.stop();
      await local.stop();
      cleanup();
    }
  });

  test("hot reload closes unused connection cleanly and failed candidate PRAGMA changes cannot leak to active worker", async () => {
    const { config, addWorker, cleanup } = makeWorkspace();
    const local = localSlack();

    const dir = addWorker(
      "reloader",
      `export default {
        async init(env) {
          await env.db.exec(\`
            CREATE TABLE IF NOT EXISTS parents (id INTEGER PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id));
            CREATE TABLE IF NOT EXISTS kv_log (val TEXT);
          \`);
          await env.db.prepare("INSERT INTO kv_log (val) VALUES (?)").bind("v1").run();
        },
        async slack(ev, env) {
          if (ev.type === "check_fk") {
            let fkEnforced = false;
            try {
              await env.db.prepare("INSERT INTO children (parent_id) VALUES (?)").bind(999).run();
            } catch {
              fkEnforced = true;
            }
            await env.kv.set("fk_enforced", fkEnforced);
          }
          if (ev.type === "check") {
            const rows = await env.db.prepare("SELECT val FROM kv_log ORDER BY rowid ASC").all();
            await env.kv.set("vals", rows.map((r: any) => r.val));
          }
        },
      };`,
    );

    const container = new SlackWorkersContainer({ config, clients: [local.client] });
    try {
      await container.start();
      expect(container.workerDbs.isOpen("reloader")).toBe(true);

      // Failed candidate disables foreign_keys then throws in init -> active v1 must retain foreign_keys = ON!
      writeFileSync(
        join(dir, "main.ts"),
        `export default {
          async init(env) {
            await env.db.exec("PRAGMA foreign_keys = OFF");
            throw new Error("bad candidate");
          },
          async slack() {},
        };`,
      );
      await expect(container.loader.reloadEntry(join(dir, "main.ts"))).rejects.toThrow(
        /bad candidate/,
      );
      expect(container.workerDbs.isOpen("reloader")).toBe(true);

      local.send({ type: "check_fk" });
      await until(() => container.repo.kv.get("reloader", "fk_enforced") !== null);
      expect(container.repo.kv.get("reloader", "fk_enforced")).toBe(true);

      // Reload with v2 that does NOT touch env.db during init -> v1 closes its connection on exit.
      writeFileSync(
        join(dir, "main.ts"),
        `export default {
          async slack(ev, env) {
            if (ev.type === "check") {
              await env.db.prepare("INSERT INTO kv_log (val) VALUES (?)").bind("v2").run();
              const rows = await env.db.prepare("SELECT val FROM kv_log ORDER BY rowid ASC").all();
              await env.kv.set("vals", rows.map((r: any) => r.val));
            }
          },
        };`,
      );
      await container.loader.reloadEntry(join(dir, "main.ts"));
      expect(container.workerDbs.isOpen("reloader")).toBe(false);

      // On next event, v2 lazily reopens the same SQLite file and sees v1's persisted data.
      local.send({ type: "check" });
      await until(() => container.repo.kv.get("reloader", "vals") !== null);
      expect(container.repo.kv.get("reloader", "vals")).toEqual(["v1", "v2"]);
      expect(container.workerDbs.isOpen("reloader")).toBe(true);
    } finally {
      await container.stop();
      await local.stop();
      cleanup();
    }
  });

  test("in-memory mode (swkr dev) isolates per-worker databases without touching disk and survives hot reload until stop", async () => {
    const { config, addWorker, cleanup } = makeWorkspace();
    const local = localSlack();
    const memConfig = { ...config, dbPath: ":memory:" };

    const dir = addWorker(
      "dev-worker",
      `export default {
        async init(env) {
          await env.db.exec("CREATE TABLE IF NOT EXISTS events (label TEXT)");
          await env.db.prepare("INSERT INTO events (label) VALUES (?)").bind("v1").run();
        },
        async slack(ev, env) {
          if (ev.type === "read") {
            const rows = await env.db.prepare("SELECT label FROM events ORDER BY rowid ASC").all();
            await env.kv.set("labels", rows.map((r: any) => r.label));
          }
        },
      };`,
    );

    const container = new SlackWorkersContainer({ config: memConfig, clients: [local.client] });
    try {
      await container.start();
      expect(container.workerDbs.isOpen("dev-worker")).toBe(true);
      expect(existsSync(workerDbPath(config.dbPath, "dev-worker"))).toBe(false);

      // Failed candidate setting PRAGMA query_only=ON in dev mode must NOT break active worker!
      writeFileSync(
        join(dir, "main.ts"),
        `export default {
          async init(env) {
            await env.db.exec("PRAGMA query_only = ON");
            throw new Error("dev candidate failed");
          },
          async slack() {},
        };`,
      );
      await expect(container.loader.reloadEntry(join(dir, "main.ts"))).rejects.toThrow(
        /dev candidate failed/,
      );

      // Hot reload to v2 with custom busy_timeout in init() must preserve v2's PRAGMA after v1 shuts down!
      writeFileSync(
        join(dir, "main.ts"),
        `export default {
          async init(env) {
            await env.db.exec("PRAGMA busy_timeout = 1234");
          },
          async slack(ev, env) {
            if (ev.type === "read") {
              await env.db.prepare("INSERT INTO events (label) VALUES (?)").bind("v2").run();
              const rows = await env.db.prepare("SELECT label FROM events ORDER BY rowid ASC").all();
              const busy = await env.db.prepare("PRAGMA busy_timeout").first();
              await env.kv.set("labels", { labels: rows.map((r: any) => r.label), busy: busy?.timeout });
            }
          },
        };`,
      );
      await container.loader.reloadEntry(join(dir, "main.ts"));
      local.send({ type: "read" });
      await until(() => container.repo.kv.get("dev-worker", "labels") !== null);
      expect(container.repo.kv.get("dev-worker", "labels")).toEqual({
        labels: ["v1", "v2"],
        busy: 1234,
      });
      expect(existsSync(workerDbPath(config.dbPath, "dev-worker"))).toBe(false);

      await container.stop();
      expect(container.workerDbs.isOpen("dev-worker")).toBe(false);
    } finally {
      await container.stop();
      await local.stop();
      cleanup();
    }
  });

  test("uninstall retains db.sqlite, coordinated purge refuses active workers, --purge removes db/-wal/-shm, and install checks db-v1", async () => {
    const { homeDir, config, cleanup } = makeWorkspace();
    const local = localSlack();
    const cliEntry = join(import.meta.dir, "..", "src", "cli.ts");

    const runCli = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
        env: { ...process.env, SWKR_HOME: homeDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { out, err, code };
    };

    const projectDir = join(homeDir, "src-db-only");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "swkr.jsonc"), JSON.stringify({ name: "db-only" }));
    writeFileSync(
      join(projectDir, "main.ts"),
      `export default {
        async init(env) {
          await env.db.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
          await env.db.prepare("INSERT INTO hits (n) VALUES (?)").bind(1).run();
        },
        async slack(ev, env) {
          if (ev.type === "count") {
            const row = await env.db.prepare("SELECT COUNT(*) AS c FROM hits").first();
            await env.kv.set("count", row?.c ?? 0);
          }
        },
      };`,
    );

    const container = new SlackWorkersContainer({ config, clients: [local.client] });
    const ipc = new DaemonIpcServer({ socketPath: config.socketPath, container });
    try {
      await ipc.start();
      await container.start();

      // Install and activate db-only worker.
      const installed = await runCli("install", projectDir);
      expect(installed.code).toBe(0);
      const dbFile = workerDbPath(config.dbPath, "db-only");
      expect(existsSync(dbFile)).toBe(true);
      expect(container.workerDbs.isOpen("db-only")).toBe(true);
      expect(container.repo.hasWorkerState("db-only")).toBe(false);

      // Coordinated purge endpoint must refuse while worker is still installed/active!
      const ipcClient = new DaemonIpcClient(config.socketPath);
      await expect(ipcClient.purgeWorkerDb("db-only")).rejects.toThrow(/still installed or active/i);
      expect(existsSync(dbFile)).toBe(true);

      // Default uninstall retains db.sqlite and closes the live DB connection.
      const uninstalled = await runCli("uninstall", "db-only");
      expect(uninstalled.code).toBe(0);
      expect(uninstalled.out).toContain("Retained KV, database, secrets and logs");
      expect(container.workerDbs.isOpen("db-only")).toBe(false);
      expect(existsSync(dbFile)).toBe(true);

      // Reinstalling reuses the retained db.sqlite (now 2 rows after second init!).
      const reinstalled = await runCli("install", projectDir);
      expect(reinstalled.code).toBe(0);
      local.send({ type: "count" });
      await until(() => container.repo.kv.get("db-only", "count") === 2);

      // Uninstall without --purge again, then test two-step --purge when only db.sqlite remains.
      expect((await runCli("uninstall", "db-only")).code).toBe(0);
      container.repo.clearWorkerState("db-only", true);
      expect(container.repo.hasWorkerState("db-only")).toBe(false);
      writeFileSync(`${dbFile}-wal`, "leftover-wal");
      writeFileSync(`${dbFile}-shm`, "leftover-shm");

      const purgedAfter = await runCli("uninstall", "db-only", "--purge");
      expect(purgedAfter.code).toBe(0);
      expect(purgedAfter.out).toContain('Purged retained data for uninstalled Worker "db-only"');
      expect(existsSync(dbFile)).toBe(false);
      expect(existsSync(`${dbFile}-wal`)).toBe(false);
      expect(existsSync(`${dbFile}-shm`)).toBe(false);
      expect(existsSync(workerDbDir(config.dbPath, "db-only"))).toBe(false);

      // Verify coordinated IPC purge rejects mismatched daemon PID / dbPath / workersDir before deleting anything!
      container.repo.kv.set("db-only", "retained-kv", "must-clear");
      expect(container.repo.hasWorkerState("db-only")).toBe(true);
      await container.workerDbs.exec("db-only", "CREATE TABLE t_ipc (x INT)");
      await container.workerDbs.close("db-only");
      await expect(
        ipcClient.purgeWorkerDb("db-only", { expectedPid: process.pid + 123456 }),
      ).rejects.toThrow(/PID mismatch/i);
      await expect(
        ipcClient.purgeWorkerDb("db-only", { expectedDbPath: join(homeDir, "other.db") }),
      ).rejects.toThrow(/dbPath mismatch/i);
      await expect(
        ipcClient.purgeWorkerDb("db-only", { expectedWorkersDir: join(homeDir, "other-workers") }),
      ).rejects.toThrow(/workersDir mismatch/i);
      expect(existsSync(dbFile)).toBe(true);
      expect(container.repo.hasWorkerState("db-only")).toBe(true);

      // With verified identity & paths, coordinated IPC purge atomically clears BOTH db.sqlite and retained KV/repo state!
      const ipcPurged = await ipcClient.purgeWorkerDb("db-only", {
        expectedPid: process.pid,
        expectedDbPath: config.dbPath,
        expectedWorkersDir: config.workersDir,
      });
      expect(ipcPurged?.purged).toBe(true);
      expect(existsSync(dbFile)).toBe(false);
      expect(container.repo.hasWorkerState("db-only")).toBe(false);

      // Single-step `uninstall --purge` while worker is actively running.
      expect((await runCli("install", projectDir)).code).toBe(0);
      expect(existsSync(dbFile)).toBe(true);
      expect(container.workerDbs.isOpen("db-only")).toBe(true);

      const purgedDirect = await runCli("uninstall", "db-only", "--purge");
      expect(purgedDirect.code).toBe(0);
      expect(purgedDirect.out).toContain("Purged Worker data.");
      expect(container.workerDbs.isOpen("db-only")).toBe(false);
      expect(existsSync(dbFile)).toBe(false);
      expect(existsSync(`${dbFile}-wal`)).toBe(false);
      expect(existsSync(`${dbFile}-shm`)).toBe(false);
      expect(existsSync(workerDbDir(config.dbPath, "db-only"))).toBe(false);

      // Standalone Worker `workers/standalone.ts` must NEVER be unloaded or purged by `uninstall --purge`!
      const standalonePath = join(config.workersDir, "standalone.ts");
      writeFileSync(
        standalonePath,
        `export default {
          async init(env) {
            await env.db.exec("CREATE TABLE IF NOT EXISTS keep (x INT); INSERT INTO keep VALUES (1);");
          },
          slack() {},
        };`,
      );
      await container.loader.reloadEntry(standalonePath);
      const standaloneDb = workerDbPath(config.dbPath, "standalone");
      expect(existsSync(standaloneDb)).toBe(true);
      const standalonePurge = await runCli("uninstall", "standalone", "--purge");
      expect(standalonePurge.code).toBe(1);
      expect(standalonePurge.err).toMatch(/active or standalone/i);
      expect(existsSync(standaloneDb)).toBe(true);
      expect(container.loader.listWorkers().some((w) => w.manifest.name === "standalone")).toBe(true);
      rmSync(standalonePath, { force: true });
      await container.loader.reloadEntry(standalonePath);
      await container.loader.purgeWorkerDatabase("standalone", config.dbPath);

      // Concurrent install publishing files while purgeWorkerDatabase waits on ensureClosed must abort purge!
      const raceFile = workerDbPath(config.dbPath, "race-w");
      await container.workerDbs.exec("race-w", "CREATE TABLE t(x INT); PRAGMA busy_timeout = 1500;");
      const extLock = new DatabaseSync(raceFile);
      try {
        extLock.exec("BEGIN IMMEDIATE");
        const pendingWrite = container.workerDbs
          .run("race-w", "INSERT INTO t VALUES (1)", [])
          .catch(() => {});
        await Bun.sleep(30);
        const purgeRace = container.loader.purgeWorkerDatabase("race-w", config.dbPath);
        await Bun.sleep(30);
        // Publish a new installation while purgeWorkerDatabase is waiting for graceful close.
        const raceInstallDir = join(config.workersDir, "race-w");
        mkdirSync(raceInstallDir, { recursive: true });
        writeFileSync(join(raceInstallDir, "main.js"), "export default { slack() {} };");
        writeFileSync(
          join(raceInstallDir, "meta.json"),
          JSON.stringify({
            name: "race-w",
            sourceDir: projectDir,
            entryFile: join(projectDir, "main.ts"),
            installedAt: new Date().toISOString(),
            scheduledCrons: [],
            sizeBytes: 30,
            config: { name: "race-w", main: "main.js" },
          }),
        );
        extLock.exec("ROLLBACK");
        await pendingWrite;
        await expect(purgeRace).rejects.toThrow(/still installed or active/i);
        expect(existsSync(raceFile)).toBe(true);
        rmSync(raceInstallDir, { recursive: true, force: true });
      } finally {
        if (extLock.isTransaction) extLock.exec("ROLLBACK");
        extLock.close();
      }
      await container.loader.purgeWorkerDatabase("race-w", config.dbPath);

      // Verify offline `uninstall <effective-name> --purge` protects:
      // 1) standalone `workers/index.ts` (effective name: "workers"),
      // 2) standalone `workers/shadow.ts` even when an installed `workers/shadow/` bundle is removed,
      // 3) root `workers/swkr.jsonc` direct entry (`{"name":"root-direct","main":"entry.mjs"}`).
      ipc.stop();
      await container.stop();

      const indexStandalone = join(config.workersDir, "index.ts");
      writeFileSync(indexStandalone, "export default { slack() {} };");
      const indexDbFile = workerDbPath(config.dbPath, "workers");
      mkdirSync(workerDbDir(config.dbPath, "workers"), { recursive: true });
      writeFileSync(indexDbFile, "standalone-index-db");
      const offlineStandalonePurge = await runCli("uninstall", "workers", "--purge");
      expect(offlineStandalonePurge.code).toBe(1);
      expect(offlineStandalonePurge.err).toMatch(/active or standalone/i);
      expect(existsSync(indexDbFile)).toBe(true);

      // Meanwhile, an installed bundle genuinely named "index" CAN still be uninstalled & purged
      // alongside standalone `workers/index.ts` (whose effective runtime name is "workers", not "index")!
      const installedIndexDir = join(config.workersDir, "index");
      mkdirSync(installedIndexDir, { recursive: true });
      writeFileSync(join(installedIndexDir, "main.js"), "export default { slack() {} };");
      writeFileSync(
        join(installedIndexDir, "meta.json"),
        JSON.stringify({
          name: "index",
          sourceDir: projectDir,
          entryFile: join(projectDir, "main.ts"),
          installedAt: new Date().toISOString(),
          scheduledCrons: [],
          sizeBytes: 30,
          config: { name: "index", main: "main.js" },
        }),
      );
      const installedIndexDb = workerDbPath(config.dbPath, "index");
      mkdirSync(workerDbDir(config.dbPath, "index"), { recursive: true });
      writeFileSync(installedIndexDb, "installed-index-db");
      const purgeInstalledIndex = await runCli("uninstall", "index", "--purge");
      expect(purgeInstalledIndex.code).toBe(0);
      expect(existsSync(installedIndexDir)).toBe(false);
      expect(existsSync(installedIndexDb)).toBe(false);
      expect(existsSync(indexDbFile)).toBe(true);
      rmSync(indexStandalone, { force: true });
      purgeWorkerDatabase(config.dbPath, "workers");

      // Verify prepareInstallPlan detects optional bracket access `env?.["db"]` and spread `{ ...env }` for db-v1 preflight!
      const optBracketProject = join(homeDir, "src-opt-bracket");
      mkdirSync(optBracketProject, { recursive: true });
      writeFileSync(join(optBracketProject, "swkr.jsonc"), JSON.stringify({ name: "opt-bracket" }));
      writeFileSync(
        join(optBracketProject, "main.ts"),
        `export default {
          async slack(_ev, env) {
            await env?.["db"].exec("SELECT 1");
          },
        };`,
      );
      const optPlan = await prepareInstallPlan(optBracketProject);
      expect(optPlan.requiresDbCapability).toBe(true);

      const spreadProject = join(homeDir, "src-spread-env");
      mkdirSync(spreadProject, { recursive: true });
      writeFileSync(join(spreadProject, "swkr.jsonc"), JSON.stringify({ name: "spread-env" }));
      writeFileSync(
        join(spreadProject, "main.ts"),
        `export default {
          async slack(_ev, env) {
            const services = { ...env };
            await services.db.exec("SELECT 1");
          },
        };`,
      );
      const spreadPlan = await prepareInstallPlan(spreadProject);
      expect(spreadPlan.requiresDbCapability).toBe(true);

      // Class constructor `new Store(env)` and constant computed key `env[key]` must be detected by prepareInstallPlan!
      const ctorProject = join(homeDir, "src-ctor-env");
      mkdirSync(ctorProject, { recursive: true });
      writeFileSync(join(ctorProject, "swkr.jsonc"), JSON.stringify({ name: "ctor-env" }));
      writeFileSync(
        join(ctorProject, "main.ts"),
        `class Store {
          db: any;
          constructor(env: any) {
            this.db = env.db;
          }
        }
        export default {
          async slack(_ev, env) {
            const s = new Store(env);
            await s.db.exec("SELECT 1");
          },
        };`,
      );
      const ctorPlan = await prepareInstallPlan(ctorProject);
      expect(ctorPlan.requiresDbCapability).toBe(true);

      const constKeyProject = join(homeDir, "src-const-key");
      mkdirSync(constKeyProject, { recursive: true });
      writeFileSync(join(constKeyProject, "swkr.jsonc"), JSON.stringify({ name: "const-key" }));
      writeFileSync(
        join(constKeyProject, "main.ts"),
        `export default {
          async slack(_ev, env) {
            const key = "db";
            await (env as any)[key].exec("SELECT 1");
          },
        };`,
      );
      const constKeyPlan = await prepareInstallPlan(constKeyProject);
      expect(constKeyPlan.requiresDbCapability).toBe(true);

      // Reassigned string variables in a non-DB worker must converge cleanly (no hang) and return false.
      const reassignProject = join(homeDir, "src-reassign-str");
      mkdirSync(reassignProject, { recursive: true });
      writeFileSync(join(reassignProject, "swkr.jsonc"), JSON.stringify({ name: "reassign-str" }));
      writeFileSync(
        join(reassignProject, "main.ts"),
        `export default {
          async slack(ev: any, env: any) {
            let label = "one";
            if (ev.text) label = "two";
            env.log.info(label);
          },
        };`,
      );
      const reassignPlan = await prepareInstallPlan(reassignProject);
      expect(reassignPlan.requiresDbCapability).toBe(false);

      // Cross-handler retained env (`let current; init(env) { current = env } slack() { current.db... }`) must be detected!
      const crossHandlerProject = join(homeDir, "src-cross-handler");
      mkdirSync(crossHandlerProject, { recursive: true });
      writeFileSync(join(crossHandlerProject, "swkr.jsonc"), JSON.stringify({ name: "cross-handler" }));
      writeFileSync(
        join(crossHandlerProject, "main.ts"),
        `let current: any;
        export default {
          async init(env: any) {
            current = env;
          },
          async slack() {
            await current.db.exec("SELECT 1");
          },
        };`,
      );
      const crossHandlerPlan = await prepareInstallPlan(crossHandlerProject);
      expect(crossHandlerPlan.requiresDbCapability).toBe(true);

      // Class instance field retained in constructor (`constructor(private env)`) and used in method (`new Store(env).create()`)!
      const classFieldProject = join(homeDir, "src-class-field");
      mkdirSync(classFieldProject, { recursive: true });
      writeFileSync(join(classFieldProject, "swkr.jsonc"), JSON.stringify({ name: "class-field" }));
      writeFileSync(
        join(classFieldProject, "main.ts"),
        `class Store {
          constructor(private env: any) {}
          create() {
            return this.env.db.exec("SELECT 1");
          }
        }
        export default {
          async slack(_ev, env) {
            await new Store(env).create();
          },
        };`,
      );
      const classFieldPlan = await prepareInstallPlan(classFieldProject);
      expect(classFieldPlan.requiresDbCapability).toBe(true);

      // Unicode identifier parameter (bundled with escapes by Bun): `async init(环境) { await 环境.db.exec(...) }`!
      const unicodeIdentProject = join(homeDir, "src-unicode-ident");
      mkdirSync(unicodeIdentProject, { recursive: true });
      writeFileSync(join(unicodeIdentProject, "swkr.jsonc"), JSON.stringify({ name: "unicode-ident" }));
      writeFileSync(
        join(unicodeIdentProject, "main.ts"),
        `export default {
          async init(环境: any) {
            await 环境.db.exec("SELECT 1");
          },
          slack() {},
        };`,
      );
      const unicodeIdentPlan = await prepareInstallPlan(unicodeIdentProject);
      expect(unicodeIdentPlan.requiresDbCapability).toBe(true);

      // Static template literal key: `env[`db`].exec("SELECT 1")`!
      const tplKeyProject = join(homeDir, "src-tpl-key");
      mkdirSync(tplKeyProject, { recursive: true });
      writeFileSync(join(tplKeyProject, "swkr.jsonc"), JSON.stringify({ name: "tpl-key" }));
      writeFileSync(
        join(tplKeyProject, "main.ts"),
        "export default { async slack(_ev: any, env: any) { await env[`db`].exec('SELECT 1'); } };",
      );
      const tplKeyPlan = await prepareInstallPlan(tplKeyProject);
      expect(tplKeyPlan.requiresDbCapability).toBe(true);

      // Zero-arg helper capturing retained module-level `env` set during `init()`!
      const capturedHelperProject = join(homeDir, "src-captured-helper");
      mkdirSync(capturedHelperProject, { recursive: true });
      writeFileSync(
        join(capturedHelperProject, "swkr.jsonc"),
        JSON.stringify({ name: "captured-helper" }),
      );
      writeFileSync(
        join(capturedHelperProject, "main.ts"),
        `let current: any;
        function save() {
          return current.db.exec("SELECT 1");
        }
        export default {
          async init(env: any) {
            current = env;
          },
          async slack() {
            return save();
          },
        };`,
      );
      const capturedHelperPlan = await prepareInstallPlan(capturedHelperProject);
      expect(capturedHelperPlan.requiresDbCapability).toBe(true);

      // Bound handler (`handle.bind(null)`) and higher-order wrapper (`withLogging(handle)` / inline) must be detected!
      const boundHandlerProject = join(homeDir, "src-bound-handler");
      mkdirSync(boundHandlerProject, { recursive: true });
      writeFileSync(
        join(boundHandlerProject, "swkr.jsonc"),
        JSON.stringify({ name: "bound-handler" }),
      );
      writeFileSync(
        join(boundHandlerProject, "main.ts"),
        `async function handle(_ev: any, env: any) {
          await env.db.exec("SELECT 1");
        }
        export default {
          slack: handle.bind(null),
        };`,
      );
      expect((await prepareInstallPlan(boundHandlerProject)).requiresDbCapability).toBe(true);

      const wrappedHandlerProject = join(homeDir, "src-wrapped-handler");
      mkdirSync(wrappedHandlerProject, { recursive: true });
      writeFileSync(
        join(wrappedHandlerProject, "swkr.jsonc"),
        JSON.stringify({ name: "wrapped-handler" }),
      );
      writeFileSync(
        join(wrappedHandlerProject, "main.ts"),
        `function withLogging(fn: any) {
          return async (...args: any[]) => fn(...args);
        }
        async function inner(_ev: any, env: any) {
          await env.db.exec("SELECT 1");
        }
        export default {
          slack: withLogging(inner),
        };`,
      );
      expect((await prepareInstallPlan(wrappedHandlerProject)).requiresDbCapability).toBe(true);

      const wrappedNonDbProject = join(homeDir, "src-wrapped-nondb");
      mkdirSync(wrappedNonDbProject, { recursive: true });
      writeFileSync(
        join(wrappedNonDbProject, "swkr.jsonc"),
        JSON.stringify({ name: "wrapped-nondb" }),
      );
      writeFileSync(
        join(wrappedNonDbProject, "main.ts"),
        `function withLogging(fn: any) {
          return async (...args: any[]) => fn(...args);
        }
        export default {
          slack: withLogging(async (ev: any, env: any) => {
            await env.kv.set("k", ev.db);
          }),
        };`,
      );
      expect((await prepareInstallPlan(wrappedNonDbProject)).requiresDbCapability).toBe(false);

      // Rest-parameter handlers (`async slack(...args) { await args[1].db.exec(...) }`) must be detected,
      // while `args[0].db` (the Slack event) must remain false!
      const restParamDbProject = join(homeDir, "src-rest-param-db");
      mkdirSync(restParamDbProject, { recursive: true });
      writeFileSync(
        join(restParamDbProject, "swkr.jsonc"),
        JSON.stringify({ name: "rest-param-db" }),
      );
      writeFileSync(
        join(restParamDbProject, "main.ts"),
        `export default {
          async slack(...args: any[]) {
            await args[1].db.exec("SELECT 1");
          },
        };`,
      );
      expect((await prepareInstallPlan(restParamDbProject)).requiresDbCapability).toBe(true);

      const restParamNonDbProject = join(homeDir, "src-rest-param-nondb");
      mkdirSync(restParamNonDbProject, { recursive: true });
      writeFileSync(
        join(restParamNonDbProject, "swkr.jsonc"),
        JSON.stringify({ name: "rest-param-nondb" }),
      );
      writeFileSync(
        join(restParamNonDbProject, "main.ts"),
        `export default {
          async slack(...args: any[]) {
            console.log(args[0].db);
          },
        };`,
      );
      expect((await prepareInstallPlan(restParamNonDbProject)).requiresDbCapability).toBe(false);

      // Destructuring from wrapped environment (`const opts = { env }; const { db } = opts.env;`) must be detected!
      const wrappedDestructProject = join(homeDir, "src-wrapped-destruct");
      mkdirSync(wrappedDestructProject, { recursive: true });
      writeFileSync(
        join(wrappedDestructProject, "swkr.jsonc"),
        JSON.stringify({ name: "wrapped-destruct" }),
      );
      writeFileSync(
        join(wrappedDestructProject, "main.ts"),
        `export default {
          async slack(_ev: any, env: any) {
            const opts = { env };
            const { db } = opts.env;
            await db.exec("SELECT 1");
          },
        };`,
      );
      expect((await prepareInstallPlan(wrappedDestructProject)).requiresDbCapability).toBe(true);

      // Unrelated object `{ init: connect }` where `connect(opts)` reads `opts.db` must NOT falsely require db-v1!
      const unrelatedObjProject = join(homeDir, "src-unrelated-obj");
      mkdirSync(unrelatedObjProject, { recursive: true });
      writeFileSync(
        join(unrelatedObjProject, "swkr.jsonc"),
        JSON.stringify({ name: "unrelated-obj" }),
      );
      writeFileSync(
        join(unrelatedObjProject, "main.ts"),
        `function connect(opts: any) {
          return opts.db;
        }
        const client = { init: connect };
        export default {
          async init() {
            client.init({ db: "local" });
          },
          slack() {},
        };`,
      );
      expect((await prepareInstallPlan(unrelatedObjProject)).requiresDbCapability).toBe(false);

      // Computed Worker handler name `async ["slack"](_ev, env)` must be detected!
      const computedHandlerProject = join(homeDir, "src-computed-handler");
      mkdirSync(computedHandlerProject, { recursive: true });
      writeFileSync(
        join(computedHandlerProject, "swkr.jsonc"),
        JSON.stringify({ name: "computed-handler" }),
      );
      writeFileSync(
        join(computedHandlerProject, "main.ts"),
        `export default {
          async ["slack"](_ev: any, env: any) {
            await env.db.exec("SELECT 1");
          },
        };`,
      );
      expect((await prepareInstallPlan(computedHandlerProject)).requiresDbCapability).toBe(true);

      // If a live daemon disappears before acknowledging `/workers/purge-db`, uninstall --purge must fail closed!
      let disappearingDaemon: ReturnType<typeof Bun.serve> | null = null;
      disappearingDaemon = Bun.serve({
        unix: config.socketPath,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/health") {
            return Response.json({
              ok: true,
              pid: process.pid,
              state: "ready",
              protocolVersion: 1,
              version: "0.1.0-alpha.3",
              buildId: "source",
              capabilities: ["ai-v1", "db-v1"],
            });
          }
          if (path === "/status") {
            return Response.json({
              homeDir,
              dbPath: config.dbPath,
              workersDir: config.workersDir,
              accounts: [],
              workers: [],
              state: "ready",
              pid: process.pid,
              startedAt: Date.now(),
              uptimeMs: 1,
              protocolVersion: 1,
              version: "0.1.0-alpha.3",
              buildId: "source",
            });
          }
          if (path === "/workers/reload") {
            rmSync(config.socketPath, { force: true });
            setTimeout(() => {
              void disappearingDaemon?.stop(true);
            }, 0);
            return Response.json({ ok: true, reloaded: [] });
          }
          return new Response("gone", { status: 503 });
        },
      });
      try {
        const ghostDb = workerDbPath(config.dbPath, "ghost-worker");
        mkdirSync(workerDbDir(config.dbPath, "ghost-worker"), { recursive: true });
        writeFileSync(ghostDb, "keep-until-confirmed");
        const unacked = await runCli("uninstall", "ghost-worker", "--purge");
        expect(unacked.code).toBe(1);
        expect(unacked.err).toMatch(/unreachable|acknowledging|unconfirmed/i);
        expect(existsSync(ghostDb)).toBe(true);
        purgeWorkerDatabase(config.dbPath, "ghost-worker");
      } finally {
        await disappearingDaemon?.stop(true);
      }

      // Both installed bundle `workers/shadow/` and standalone `workers/shadow.ts` exist offline:
      const shadowBundleDir = join(config.workersDir, "shadow");
      const shadowStandalone = join(config.workersDir, "shadow.ts");
      mkdirSync(shadowBundleDir, { recursive: true });
      writeFileSync(join(shadowBundleDir, "main.js"), "export default { slack() {} };");
      writeFileSync(
        join(shadowBundleDir, "meta.json"),
        JSON.stringify({
          name: "shadow",
          sourceDir: projectDir,
          entryFile: join(projectDir, "main.ts"),
          installedAt: new Date().toISOString(),
          scheduledCrons: [],
          sizeBytes: 30,
          config: { name: "shadow", main: "main.js" },
        }),
      );
      writeFileSync(shadowStandalone, "export default { slack() {} };");
      const shadowDbFile = workerDbPath(config.dbPath, "shadow");
      mkdirSync(workerDbDir(config.dbPath, "shadow"), { recursive: true });
      writeFileSync(shadowDbFile, "shadow-standalone-db");
      const shadowPurge = await runCli("uninstall", "shadow", "--purge");
      expect(shadowPurge.code).toBe(1);
      expect(shadowPurge.err).toMatch(/still discoverable|aborting data cleanup/i);
      expect(existsSync(shadowDbFile)).toBe(true);
      rmSync(shadowStandalone, { force: true });
      purgeWorkerDatabase(config.dbPath, "shadow");

      // Root `workers/swkr.jsonc` direct entry (`{"name":"root-direct","main":"entry.mjs"}`):
      const rootDirectConfig = join(config.workersDir, "swkr.jsonc");
      const rootDirectEntry = join(config.workersDir, "entry.mjs");
      writeFileSync(rootDirectConfig, JSON.stringify({ name: "root-direct", main: "entry.mjs" }));
      writeFileSync(rootDirectEntry, "export default { slack() {} };");
      const rootDirectDbFile = workerDbPath(config.dbPath, "root-direct");
      mkdirSync(workerDbDir(config.dbPath, "root-direct"), { recursive: true });
      writeFileSync(rootDirectDbFile, "root-direct-db");
      const rootDirectPurge = await runCli("uninstall", "root-direct", "--purge");
      expect(rootDirectPurge.code).toBe(1);
      expect(rootDirectPurge.err).toMatch(/active or standalone/i);
      expect(existsSync(rootDirectDbFile)).toBe(true);
      rmSync(rootDirectConfig, { force: true });
      rmSync(rootDirectEntry, { force: true });
      purgeWorkerDatabase(config.dbPath, "root-direct");

      // Verify older daemon missing db-v1 rejects installing DB-using Worker before mutating disk!

      const oldDaemon = Bun.serve({
        unix: config.socketPath,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/health") {
            return Response.json({
              ok: true,
              pid: process.pid,
              state: "ready",
              protocolVersion: 1,
              version: "0.1.0-alpha.3",
              buildId: "source",
              capabilities: ["ai-v1"],
            });
          }
          return Response.json({
            homeDir,
            dbPath: config.dbPath,
            workersDir: config.workersDir,
            accounts: [],
            workers: [],
            state: "ready",
            pid: process.pid,
            startedAt: Date.now(),
            uptimeMs: 1,
            protocolVersion: 1,
            version: "0.1.0-alpha.3",
            buildId: "source",
          });
        },
      });
      try {
        const rejected = await runCli("install", projectDir);
        expect(rejected.code).toBe(1);
        expect(rejected.err).toContain("db-v1");
        expect(rejected.err).toContain("swkr restart");
        expect(existsSync(join(config.workersDir, "db-only"))).toBe(false);

        // Also verify `uninstall --purge` against older daemon fails BEFORE deleting installed files!
        const installDir = join(config.workersDir, "db-only");
        mkdirSync(installDir, { recursive: true });
        writeFileSync(join(installDir, "main.js"), "export default { slack() {} };");
        writeFileSync(
          join(installDir, "meta.json"),
          JSON.stringify({
            name: "db-only",
            sourceDir: projectDir,
            entryFile: join(projectDir, "main.ts"),
            installedAt: new Date().toISOString(),
            scheduledCrons: [],
            sizeBytes: 30,
            config: { name: "db-only", main: "main.js" },
          }),
        );
        mkdirSync(workerDbDir(config.dbPath, "db-only"), { recursive: true });
        writeFileSync(dbFile, "retained-db");
        const rejectedPurge = await runCli("uninstall", "db-only", "--purge");
        expect(rejectedPurge.code).toBe(1);
        expect(rejectedPurge.err).toContain("db-v1");
        // Installed files and retained DB must remain untouched!
        expect(existsSync(join(installDir, "main.js"))).toBe(true);
        expect(existsSync(dbFile)).toBe(true);
      } finally {
        await oldDaemon.stop(true);
      }
    } finally {
      ipc.stop();
      await container.stop();
      await local.stop();
      cleanup();
    }
  }, 15_000);

  test("hardens offline overlap purge, bound PRAGMAs, AI preflight, and db-capability edge cases", async () => {
    const { homeDir, config, cleanup } = makeWorkspace();
    try {
      // 1. Bound PRAGMA arguments must reject BEFORE sqlite3_prepare_v2 executes the PRAGMA.
      const manager = WorkerDbManager.forSystemDbPath(config.dbPath);
      try {
        await expect(
          manager.run("pragma-bind", "PRAGMA foreign_keys = OFF", [1]),
        ).rejects.toThrow(/do not accept bound parameters/i);
        await expect(
          manager.all("pragma-bind", "EXPLAIN PRAGMA foreign_keys = OFF", [1]),
        ).rejects.toThrow(/do not accept bound parameters/i);
        await expect(
          manager.batch("pragma-bind", [{ sql: "PRAGMA foreign_keys = OFF", params: [1] }]),
        ).rejects.toThrow(/do not accept bound parameters/i);
        const fk = await manager.first("pragma-bind", "PRAGMA foreign_keys", []);
        expect(fk.result).toEqual({ foreign_keys: 1 });

        // 1b. Missing bound SQL parameters (including numbered ?3/?2 and inside batch) must reject
        //     before stepping instead of silently storing NULL!
        await manager.exec("pragma-bind", "CREATE TABLE items (a INTEGER, b INTEGER)");
        // Prepare-time DML failure in exec() must NOT mark the error as mutated (preserves retries).
        let execBadColErr: unknown;
        try {
          await manager.exec("pragma-bind", "INSERT INTO items (no_such_col) VALUES (1)");
        } catch (err) {
          execBadColErr = err;
        }
        expect(execBadColErr).toBeInstanceOf(Error);
        expect(isDbMutatedError(execBadColErr)).toBe(false);
        let execMultiBadColErr: unknown;
        try {
          await manager.exec(
            "pragma-bind",
            "SELECT 1; INSERT INTO items (no_such_col) VALUES (1)",
          );
        } catch (err) {
          execMultiBadColErr = err;
        }
        expect(execMultiBadColErr).toBeInstanceOf(Error);
        expect(isDbMutatedError(execMultiBadColErr)).toBe(false);
        await expect(
          manager.run("pragma-bind", "INSERT INTO items (a, b) VALUES (?, ?)", [1]),
        ).rejects.toThrow(/Missing bound SQL parameter/i);
        await expect(
          manager.first("pragma-bind", "SELECT ?3 AS c, ?1 AS a", [10, 20]),
        ).rejects.toThrow(/Missing bound SQL parameter/i);
        await expect(
          manager.first("pragma-bind", "SELECT ?2 AS b, ? AS c", [10, 20]),
        ).rejects.toThrow(/Missing bound SQL parameter/i);
        await expect(
          manager.first("pragma-bind", "SELECT :a AS a", []),
        ).rejects.toThrow(/Named SQL parameters/i);
        await expect(
          manager.run("pragma-bind", "INSERT INTO items (a, b) VALUES (#value, 1)", []),
        ).rejects.toThrow(/Named SQL parameters/i);
        await expect(
          manager.run("pragma-bind", "INSERT INTO items (a, b) VALUES (:$, 1)", []),
        ).rejects.toThrow(/Named SQL parameters/i);
        // File-backed DB must reject disabling WAL journaling (while allowing read-only inspection & WAL no-op).
        await expect(
          manager.exec("pragma-bind", "PRAGMA journal_mode = MEMORY"),
        ).rejects.toThrow(/not authorized/i);
        await expect(
          manager.exec("pragma-bind", "PRAGMA journal_mode = OFF"),
        ).rejects.toThrow(/not authorized/i);
        expect((await manager.first("pragma-bind", "PRAGMA journal_mode", [])).result).toEqual({
          journal_mode: "wal",
        });
        // Read-only PRAGMAs executed via exec() (e.g. PRAGMA integrity_check) must confirm read-only before stepping.
        let integrityReadOnlyConfirmed = false;
        const integrityRes = await manager.exec("pragma-bind", "PRAGMA integrity_check", {
          onReadOnly: () => {
            integrityReadOnlyConfirmed = true;
          },
        });
        expect(integrityRes.mutated).toBe(false);
        expect(integrityReadOnlyConfirmed).toBe(true);
        await expect(
          manager.batch("pragma-bind", [
            { sql: "INSERT INTO items (a, b) VALUES (?, ?)", params: [1, 2] },
            { sql: "INSERT INTO items (a, b) VALUES (?, ?)", params: [3] },
          ]),
        ).rejects.toThrow(/Missing bound SQL parameter/i);
        expect((await manager.all("pragma-bind", "SELECT * FROM items", [])).result).toEqual([]);
        // Valid numbered / repeated / literal-question-mark queries must continue to succeed.
        expect(
          (await manager.first("pragma-bind", "SELECT ?3 AS c, ?1 AS a", [10, 20, 30])).result,
        ).toEqual({ c: 30, a: 10 });
        expect(
          (await manager.first("pragma-bind", "SELECT ?2 AS b, ? AS c", [10, 20, 30])).result,
        ).toEqual({ b: 20, c: 30 });
        expect(
          (await manager.first("pragma-bind", "SELECT ?1 AS x, ?1 AS y, '?' AS lit -- ?", [7]))
            .result,
        ).toEqual({ x: 7, y: 7, lit: "?" });

        // 1c. Confirmed read-only batch must use BEGIN DEFERRED so it works under PRAGMA query_only = ON.
        await manager.exec("pragma-bind", "PRAGMA query_only = ON");
        const roBatchRes = await manager.batch("pragma-bind", [
          { sql: "SELECT 1 AS ok", params: [] },
          { sql: "SELECT count(*) AS n FROM items", params: [] },
        ]);
        expect(roBatchRes.mutated).toBe(false);
        expect(roBatchRes.result).toEqual([
          { changes: 0, lastInsertRowid: 0 },
          { changes: 0, lastInsertRowid: 0 },
        ]);
      } finally {
        await manager.closeAll();
      }

      // 2. db-capability detection covers ordinary object retention, nested param defaults,
      //    and wrapped member arguments passed to helpers without false positives.
      const cases: Array<{ name: string; code: string; expected: boolean }> = [
        {
          name: "ordinary-obj-retention",
          code: `
            const state: Record<string, any> = {};
            export default {
              init(env: any) { state.env = env; },
              async slack() { await state.env.db.exec("SELECT 1"); },
            };
          `,
          expected: true,
        },
        {
          name: "nested-default-param-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const save = (db = env.db) => db.exec("SELECT 1");
                await save();
              },
            };
          `,
          expected: true,
        },
        {
          name: "nested-default-param-alias",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const save = (e = env) => e.db.exec("SELECT 1");
                await save();
              },
            };
          `,
          expected: true,
        },
        {
          name: "nested-destructured-default-param",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const save = ({ db = env.db }: any = {}) => db.exec("SELECT 1");
                await save();
              },
            };
          `,
          expected: true,
        },
        {
          name: "wrapped-member-arg-to-helper",
          code: `
            function save(e: any) { return e.db.exec("SELECT 1"); }
            export default {
              async slack(_ev: any, env: any) {
                const opts = { env };
                await save(opts.env);
              },
            };
          `,
          expected: true,
        },
        {
          name: "iife-arrow-env",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                return ((e: any) => e.db.exec("SELECT 1"))(env);
              },
            };
          `,
          expected: true,
        },
        {
          name: "iife-async-fn-env",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                return (async function(e: any) { return e.db.exec("SELECT 1"); })(env);
              },
            };
          `,
          expected: true,
        },
        {
          name: "iife-call-env",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                return ((e: any) => e.db.exec("SELECT 1")).call(null, env);
              },
            };
          `,
          expected: true,
        },
        {
          name: "iife-non-env-negative",
          code: `
            const other = { db: { exec() {} } };
            export default {
              async slack(_ev: any, env: any) {
                ((e: any) => e.db.exec())(other);
                return env.kv.get("k");
              },
            };
          `,
          expected: false,
        },
        {
          name: "nested-wrapper-env-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const ctx = { worker: { env } };
                return ctx.worker.env.db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "nested-wrapper-helper-forward",
          code: `
            function run({ worker: { env } }: any) { return env.db.exec("SELECT 1"); }
            export default {
              async slack(_ev: any, env: any) {
                const ctx = { worker: { env } };
                return run(ctx);
              },
            };
          `,
          expected: true,
        },
        {
          name: "reassigned-alias-negative",
          code: `
            export default {
              async slack(ev: any, env: any) {
                let target: any = env;
                console.log(target.vars);
                target = ev;
                return target.db;
              },
            };
          `,
          expected: false,
        },
        {
          name: "conditional-reassign-still-positive",
          code: `
            export default {
              async slack(ev: any, env: any) {
                let target: any = env;
                if (ev.type === "other") {
                  target = ev;
                }
                return target.db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "array-destructure-env",
          code: `
            export default {
              async init(env: any) {
                const [e] = [env];
                await e.db.exec("SELECT 1");
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "array-literal-index-env",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const arr = [env];
                await arr[0].db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "array-helper-destructure-env",
          code: `
            function run([e]: any) { return e.db.exec("SELECT 1"); }
            export default {
              async slack(_ev: any, env: any) {
                return run([env]);
              },
            };
          `,
          expected: true,
        },
        {
          name: "aliased-helper-fn",
          code: `
            function migrate(e: any) { return e.db.exec("CREATE TABLE notes(id INTEGER)"); }
            const setup = migrate;
            export default {
              async init(env: any) {
                await setup(env);
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "aliased-obj-helper-fn",
          code: `
            function migrate(e: any) { return e.db.exec("CREATE TABLE notes(id INTEGER)"); }
            const helpers = { setup: migrate };
            export default {
              async slack(_ev: any, env: any) {
                await helpers.setup(env);
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-returning-env-arrow",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const getEnv = () => env;
                return getEnv().db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-returning-env-fn-decl",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                function getEnv() { return env; }
                const e = getEnv();
                return e.db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-returning-wrapped-env",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const getCtx = () => ({ env });
                return getCtx().env.db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-identity-returning-env",
          code: `
            function id<T>(x: T): T { return x; }
            export default {
              async slack(_ev: any, env: any) {
                return id(env).db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-returning-non-env-negative",
          code: `
            export default {
              async slack(ev: any, env: any) {
                const getEv = () => ev;
                void env.kv.get("k");
                return getEv().db;
              },
            };
          `,
          expected: false,
        },
        {
          name: "reflect-get-env-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                return (Reflect.get(env, "db") as any).exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-dynamic-key-arg-db",
          code: `
            const get = (obj: any, key: string) => obj[key];
            export default {
              async slack(_ev: any, env: any) {
                return get(env, "db").exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "reflect-get-env-kv-negative",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                return (Reflect.get(env, "kv") as any).get("k");
              },
            };
          `,
          expected: false,
        },
        {
          name: "paren-spread-arrow-env-db",
          code: `
            export default {
              init: (env: any) => ({ ...env }).db.exec("SELECT 1"),
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "object-freeze-env-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const frozen = Object.freeze(env);
                return frozen.db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "conditional-ternary-env-alias",
          code: `
            export default {
              async init(env: any) {
                const ctx = env.vars.TEST ? env : null;
                return ctx?.db.exec("SELECT 1");
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "conditional-logical-and-env-alias",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const ctx = env.vars.TEST && env;
                return ctx?.db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "conditional-ternary-non-env-negative",
          code: `
            export default {
              async slack(ev: any, env: any) {
                const ctx = ev.type ? ev : null;
                void env.kv.get("k");
                return ctx?.db;
              },
            };
          `,
          expected: false,
        },
        {
          name: "helper-function-call-env",
          code: `
            function save(e: any) { return e.db.exec("SELECT 1"); }
            export default {
              async slack(_ev: any, env: any) {
                return save.call(null, env);
              },
            };
          `,
          expected: true,
        },
        {
          name: "helper-function-apply-env",
          code: `
            function save(e: any) { return e.db.exec("SELECT 1"); }
            export default {
              async slack(_ev: any, env: any) {
                return save.apply(null, [env]);
              },
            };
          `,
          expected: true,
        },
        {
          name: "computed-concat-db-key",
          code: `
            export default {
              async init(env: any) {
                return env["d" + "b"].exec("SELECT 1");
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "forwarded-callback-env-db",
          code: `
            function use(ctx: any, fn: (e: any) => any) { return fn(ctx); }
            export default {
              async init(env: any) {
                return use(env, (e) => e.db.exec("SELECT 1"));
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "forwarded-callback-non-env-negative",
          code: `
            const other = { db: { exec() {} } };
            function ignore(_ctx: any, fn: (e: any) => any) { return fn(other); }
            export default {
              async init(env: any) {
                void env.kv.get("k");
                return ignore(env, (e) => e.db.exec());
              },
              slack() {},
            };
          `,
          expected: false,
        },
        {
          name: "promise-resolve-then-env-db",
          code: `
            export default {
              async init(env: any) {
                await Promise.resolve(env).then((e) => e.db.exec("SELECT 1"));
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "promise-resolve-await-destructure-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const { db } = await Promise.resolve(env);
                return db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "promise-resolve-var-then-env-db",
          code: `
            export default {
              async init(env: any) {
                const p = Promise.resolve(env);
                await p.then((e) => e.db.exec("SELECT 1"));
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "closure-computed-key-env-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const getter = (key: string) => env[key];
                await getter("db").exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "closure-computed-key-env-kv-negative",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const getter = (key: string) => env[key];
                await getter("kv").get("k");
              },
            };
          `,
          expected: false,
        },
        {
          name: "for-of-env-alias",
          code: `
            export default {
              async init(env: any) {
                for (const e of [env]) await e.db.exec("CREATE TABLE t(x INTEGER)");
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "for-of-non-env-negative",
          code: `
            export default {
              async slack(ev: any, env: any) {
                void env.kv.get("k");
                for (const e of [ev]) return e.db;
              },
            };
          `,
          expected: false,
        },
        {
          name: "recursive-growing-string-non-db",
          code: `
            function recurse(env: any, prefix: string) {
              if (prefix.length < 5) recurse(env, prefix + "x");
              else env.log.info(prefix);
            }
            export default {
              async init(env: any) { recurse(env, "a"); },
              slack() {},
            };
          `,
          expected: false,
        },
        {
          name: "recursive-growing-wrap-non-db",
          code: `
            function recurse(box: any, prefix: string) {
              if (prefix.length < 5) recurse({ box }, prefix + "x");
            }
            export default {
              async init(env: any) { recurse(env, "a"); },
              slack() {},
            };
          `,
          expected: false,
        },
        {
          name: "implicit-arguments-init-db",
          code: `
            export default {
              async init() {
                await arguments[0].db.exec("CREATE TABLE x(id INTEGER)");
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "implicit-arguments-slack-db",
          code: `
            export default {
              async slack() {
                await arguments[1].db.exec("SELECT 1");
              },
            };
          `,
          expected: true,
        },
        {
          name: "implicit-arguments-slack-ev-negative",
          code: `
            export default {
              async slack() {
                return arguments[0].db;
              },
            };
          `,
          expected: false,
        },
        {
          name: "inline-array-index-env-db",
          code: `
            export default {
              async init(env: any) {
                await [env][0].db.exec("SELECT 1");
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "inline-array-map-env-db",
          code: `
            export default {
              async init(env: any) {
                await Promise.all([env].map((e) => e.db.exec("SELECT 1")));
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "var-array-foreach-env-db",
          code: `
            export default {
              async slack(_ev: any, env: any) {
                const list = [env];
                list.forEach((e) => e.db.exec("SELECT 1"));
              },
            };
          `,
          expected: true,
        },
        {
          name: "inline-array-index-ev-negative",
          code: `
            export default {
              async slack(ev: any, env: any) {
                void env.kv.get("k");
                return [ev][0].db;
              },
            };
          `,
          expected: false,
        },
        {
          name: "helper-default-param-from-env",
          code: `
            function migrate(env: any, db = env.db) {
              return db.exec("SELECT 1");
            }
            export default {
              async init(env: any) {
                return migrate(env);
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "class-private-field-env-db",
          code: `
            class Repository {
              #env: any;
              constructor(env: any) {
                this.#env = env;
              }
              load() {
                return this.#env.db.exec("SELECT 1");
              }
            }
            export default {
              async init(env: any) {
                return new Repository(env).load();
              },
              slack() {},
            };
          `,
          expected: true,
        },
        {
          name: "nested-default-shadowed-negative",
          code: `
            const other = { db: { exec() {} } };
            export default {
              async slack(_ev: any, env: any) {
                const save = (env = other) => env.db.exec();
                save();
                return env.kv.get("k");
              },
            };
          `,
          expected: false,
        },
      ];
      for (const c of cases) {
        const dir = join(homeDir, "cap-cases", c.name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ name: c.name, main: "main.ts" }));
        writeFileSync(join(dir, "main.ts"), c.code);
        const plan = await prepareInstallPlan(dir);
        expect(plan.requiresDbCapability).toBe(c.expected);
      }

      // 3. Offline `swkr uninstall demo --purge` must reject overlapping workersDir before touching files.
      const overlapHome = join(homeDir, "overlap-home");
      const overlapDbPath = join(overlapHome, "data", "swkr.db");
      const overlapWorkersDir = join(overlapHome, "data", "worker-dbs", "demo");
      mkdirSync(overlapWorkersDir, { recursive: true });
      writeFileSync(
        join(overlapHome, "config.json"),
        JSON.stringify({ dbPath: overlapDbPath, workersDir: overlapWorkersDir }),
      );
      const unrelatedDbFile = join(overlapWorkersDir, "db.sqlite");
      writeFileSync(unrelatedDbFile, "unrelated-user-file");
      const overlapProc = Bun.spawn(
        [process.execPath, join(process.cwd(), "src/cli.ts"), "uninstall", "demo", "--purge"],
        {
          env: {
            ...process.env,
            SWKR_HOME: overlapHome,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [overlapErr, overlapCode] = await Promise.all([
        new Response(overlapProc.stderr).text(),
        overlapProc.exited,
      ]);
      expect(overlapCode).toBe(1);
      expect(overlapErr).toMatch(/overlaps workersDir/i);
      expect(existsSync(unrelatedDbFile)).toBe(true);

      // 3b. Descendant directories whose names start with `..` (e.g. `..data`) must also be detected as overlapping!
      const dotDotWorkersDir = join(homeDir, "dotdot-workers");
      const dotDotDbPath = join(dotDotWorkersDir, "..data", "swkr.db");
      mkdirSync(join(dotDotWorkersDir, "..data", "worker-dbs", "demo"), { recursive: true });
      const dotDotConfig = loadConfig({
        homeDir: join(homeDir, "dotdot-home"),
        dbPath: dotDotDbPath,
        workersDir: dotDotWorkersDir,
      });
      expect(() => new SlackWorkersContainer({ config: dotDotConfig, clients: [] })).toThrow(
        /overlaps workersDir/i,
      );

      // 4. `swkr install` against an older daemon lacking `ai-v1` must fail BEFORE evaluating Worker code,
      //    and an IIFE DB-using Worker must be rejected by a daemon lacking `db-v1` before publishing files.
      const aiProjDir = join(homeDir, "ai-preflight-proj");
      const sentinelFile = join(homeDir, "ai-side-effect-ran.txt");
      mkdirSync(aiProjDir, { recursive: true });
      writeFileSync(
        join(aiProjDir, "swkr.jsonc"),
        JSON.stringify({ name: "ai-preflight", main: "main.ts", ai: {} }),
      );
      writeFileSync(
        join(aiProjDir, "main.ts"),
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelFile)}, "evaluated");
export default { async slack() {} };
`,
      );
      mkdirSync(join(homeDir, "run"), { recursive: true });
      const legacyDaemon = Bun.serve({
        unix: config.socketPath,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/health") {
            return Response.json({
              ok: true,
              pid: process.pid,
              state: "ready",
              protocolVersion: 1,
              version: "0.1.0-alpha.3",
              buildId: "source",
              capabilities: [],
            });
          }
          return Response.json({
            homeDir,
            dbPath: config.dbPath,
            workersDir: config.workersDir,
            accounts: [],
            workers: [],
            state: "ready",
            pid: process.pid,
            startedAt: Date.now(),
            uptimeMs: 1,
            protocolVersion: 1,
            version: "0.1.0-alpha.3",
            buildId: "source",
          });
        },
      });
      try {
        const aiProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", aiProjDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [aiErr, aiCode] = await Promise.all([
          new Response(aiProc.stderr).text(),
          aiProc.exited,
        ]);
        expect(aiCode).toBe(1);
        expect(aiErr).toContain("ai-v1");
        expect(existsSync(sentinelFile)).toBe(false);

        const iifeInstallDir = join(homeDir, "cap-cases", "iife-arrow-env");
        const iifeProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", iifeInstallDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [iifeErr, iifeCode] = await Promise.all([
          new Response(iifeProc.stderr).text(),
          iifeProc.exited,
        ]);
        expect(iifeCode).toBe(1);
        expect(iifeErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "iife-arrow-env"))).toBe(false);

        const nestedWrapDir = join(homeDir, "cap-cases", "nested-wrapper-env-db");
        const nestedWrapProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", nestedWrapDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [nestedWrapErr, nestedWrapCode] = await Promise.all([
          new Response(nestedWrapProc.stderr).text(),
          nestedWrapProc.exited,
        ]);
        expect(nestedWrapCode).toBe(1);
        expect(nestedWrapErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "nested-wrapper-env-db"))).toBe(false);

        const arrayDestrDir = join(homeDir, "cap-cases", "array-destructure-env");
        const arrayDestrProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", arrayDestrDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [arrayDestrErr, arrayDestrCode] = await Promise.all([
          new Response(arrayDestrProc.stderr).text(),
          arrayDestrProc.exited,
        ]);
        expect(arrayDestrCode).toBe(1);
        expect(arrayDestrErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "array-destructure-env"))).toBe(false);

        const aliasedHelperDir = join(homeDir, "cap-cases", "aliased-helper-fn");
        const aliasedHelperProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", aliasedHelperDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [aliasedHelperErr, aliasedHelperCode] = await Promise.all([
          new Response(aliasedHelperProc.stderr).text(),
          aliasedHelperProc.exited,
        ]);
        expect(aliasedHelperCode).toBe(1);
        expect(aliasedHelperErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "aliased-helper-fn"))).toBe(false);

        const returnEnvDir = join(homeDir, "cap-cases", "helper-returning-env-arrow");
        const returnEnvProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", returnEnvDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [returnEnvErr, returnEnvCode] = await Promise.all([
          new Response(returnEnvProc.stderr).text(),
          returnEnvProc.exited,
        ]);
        expect(returnEnvCode).toBe(1);
        expect(returnEnvErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "helper-returning-env-arrow"))).toBe(false);

        const parenSpreadDir = join(homeDir, "cap-cases", "paren-spread-arrow-env-db");
        const parenSpreadProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", parenSpreadDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [parenSpreadErr, parenSpreadCode] = await Promise.all([
          new Response(parenSpreadProc.stderr).text(),
          parenSpreadProc.exited,
        ]);
        expect(parenSpreadCode).toBe(1);
        expect(parenSpreadErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "paren-spread-arrow-env-db"))).toBe(false);

        const condAliasDir = join(homeDir, "cap-cases", "conditional-ternary-env-alias");
        const condAliasProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", condAliasDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [condAliasErr, condAliasCode] = await Promise.all([
          new Response(condAliasProc.stderr).text(),
          condAliasProc.exited,
        ]);
        expect(condAliasCode).toBe(1);
        expect(condAliasErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "conditional-ternary-env-alias"))).toBe(false);

        const fnCallDir = join(homeDir, "cap-cases", "helper-function-call-env");
        const fnCallProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", fnCallDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [fnCallErr, fnCallCode] = await Promise.all([
          new Response(fnCallProc.stderr).text(),
          fnCallProc.exited,
        ]);
        expect(fnCallCode).toBe(1);
        expect(fnCallErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "helper-function-call-env"))).toBe(false);

        const cbFwdDir = join(homeDir, "cap-cases", "forwarded-callback-env-db");
        const cbFwdProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", cbFwdDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [cbFwdErr, cbFwdCode] = await Promise.all([
          new Response(cbFwdProc.stderr).text(),
          cbFwdProc.exited,
        ]);
        expect(cbFwdCode).toBe(1);
        expect(cbFwdErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "forwarded-callback-env-db"))).toBe(false);

        const promThenDir = join(homeDir, "cap-cases", "promise-resolve-then-env-db");
        const promThenProc = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "install", promThenDir],
          {
            env: { ...process.env, SWKR_HOME: homeDir },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [promThenErr, promThenCode] = await Promise.all([
          new Response(promThenProc.stderr).text(),
          promThenProc.exited,
        ]);
        expect(promThenCode).toBe(1);
        expect(promThenErr).toContain("db-v1");
        expect(existsSync(join(config.workersDir, "promise-resolve-then-env-db"))).toBe(false);
      } finally {
        await legacyDaemon.stop(true);
      }

      // 5. Offline purge must be refused while another daemon owns config.dbPath even on a DIFFERENT socketPath,
      //    and acquiring the owner lock must preserve existing parent directory permissions!
      const sharedParent = join(homeDir, "shared-parent");
      mkdirSync(sharedParent, { recursive: true });
      if (process.platform !== "win32") {
        chmodSync(sharedParent, 0o755);
      }
      const ownerHome = join(homeDir, "owner-lock-home");
      const ownerConfig = loadConfig({
        homeDir: ownerHome,
        dbPath: join(sharedParent, "custom.db"),
        socketPath: join(ownerHome, "run", "daemon-a.sock"),
      });
      const ownerContainer = new SlackWorkersContainer({ config: ownerConfig, clients: [] });
      try {
        if (process.platform !== "win32") {
          expect(statSync(sharedParent).mode & 0o777).toBe(0o755);
          expect(statSync(`${ownerConfig.dbPath}.owner-lock`).mode & 0o777).toBe(0o600);
        }
        const ownedDbFile = workerDbPath(ownerConfig.dbPath, "owned-w");
        mkdirSync(workerDbDir(ownerConfig.dbPath, "owned-w"), { recursive: true });
        writeFileSync(ownedDbFile, "owned-db-data");

        // Point CLI at a DIFFERENT socketPath while keeping the same dbPath and workersDir.
        const cliAltHome = join(homeDir, "owner-lock-cli");
        mkdirSync(cliAltHome, { recursive: true });
        writeFileSync(
          join(cliAltHome, "config.json"),
          JSON.stringify({
            dbPath: ownerConfig.dbPath,
            workersDir: ownerConfig.workersDir,
            socketPath: join(cliAltHome, "run", "daemon-b.sock"),
          }),
        );
        const blockedPurge = Bun.spawn(
          [process.execPath, join(process.cwd(), "src/cli.ts"), "uninstall", "owned-w", "--purge"],
          {
            env: { ...process.env, SWKR_HOME: cliAltHome },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [blockedErr, blockedCode] = await Promise.all([
          new Response(blockedPurge.stderr).text(),
          blockedPurge.exited,
        ]);
        expect(blockedCode).toBe(1);
        expect(blockedErr).toMatch(/owned by another active swkr process/i);
        expect(existsSync(ownedDbFile)).toBe(true);
      } finally {
        await ownerContainer.stop();
      }

      // 5b. Even when no daemon holds the system owner lock (e.g. daemon crashed/SIGKILLed),
      //     an active orphaned SQLite child process holding db.sqlite.active-lock must block offline purge!
      const orphanHome = join(homeDir, "orphan-child-home");
      const orphanConfig = loadConfig({ homeDir: orphanHome });
      const orphanDbDir = workerDbDir(orphanConfig.dbPath, "orphan-w");
      const orphanDbFile = workerDbPath(orphanConfig.dbPath, "orphan-w");
      mkdirSync(orphanDbDir, { recursive: true });
      const orphanChild = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { WorkerDbConnection } from ${JSON.stringify(join(process.cwd(), "src/storage/worker-db-core.ts"))};
const c = new WorkerDbConnection(${JSON.stringify(orphanDbFile)});
c.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)");
console.log("OPEN");
await Bun.sleep(10000);`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = orphanChild.stdout.getReader();
        await reader.read();
        reader.releaseLock();

        const syncPurgeStart = performance.now();
        expect(() => purgeWorkerDatabase(orphanConfig.dbPath, "orphan-w")).toThrow(
          /still in use by an active SQLite process/i,
        );
        // Non-blocking sync check must fail immediately without stalling the event loop.
        expect(performance.now() - syncPurgeStart).toBeLessThan(200);
        expect(existsSync(orphanDbFile)).toBe(true);

        // Asynchronous retry loop must re-run `beforeEachAttempt` before every retry so a concurrent
        // reinstall aborts purge even if the orphaned child releases its lock shortly after.
        let retryChecks = 0;
        await expect(
          purgeWorkerDatabaseAsync(orphanConfig.dbPath, "orphan-w", {
            graceWaitMs: 300,
            beforeEachAttempt: () => {
              retryChecks++;
              if (retryChecks >= 2) {
                throw new Error("reinstalled concurrently during retry");
              }
            },
          }),
        ).rejects.toThrow(/reinstalled concurrently during retry/i);
        expect(retryChecks).toBe(2);
        expect(existsSync(orphanDbFile)).toBe(true);
      } finally {
        orphanChild.kill("SIGKILL");
        await orphanChild.exited;
      }
      expect(purgeWorkerDatabase(orphanConfig.dbPath, "orphan-w")).toBe(true);
      expect(existsSync(orphanDbFile)).toBe(false);
      expect(existsSync(orphanDbDir)).toBe(false);

      // 5c. Retargeting a symlinked dbPath while a daemon runs must cause /workers/purge-db to
      //     reject against the startup-pinned resolvedDbPath instead of deleting the new target's DB!
      const symBase = join(homeDir, "sym-pin-test");
      const dirA = join(symBase, "target-a");
      const dirB = join(symBase, "target-b");
      const symData = join(symBase, "data-link");
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      symlinkSync(dirA, symData);
      const symConfig = loadConfig({
        homeDir: symBase,
        dbPath: join(symData, "swkr.db"),
        workersDir: join(symBase, "workers"),
        socketPath: join(symBase, "run", "sym.sock"),
      });
      const symContainer = new SlackWorkersContainer({ config: symConfig, clients: [] });
      const symIpc = new DaemonIpcServer({
        socketPath: symConfig.socketPath,
        container: symContainer,
        getState: () => "ready",
        onShutdownRequested: () => {},
      });
      try {
        await symContainer.start();
        await symIpc.start();
        const dbB = workerDbPath(join(dirB, "swkr.db"), "victim");
        mkdirSync(workerDbDir(join(dirB, "swkr.db"), "victim"), { recursive: true });
        writeFileSync(dbB, "target-b-must-survive");

        // Retarget symlink from dirA -> dirB while daemon is running.
        rmSync(symData);
        symlinkSync(dirB, symData);

        const symClient = new DaemonIpcClient(symConfig.socketPath);
        await expect(
          symClient.purgeWorkerDb("victim", {
            expectedPid: process.pid,
            expectedDbPath: symConfig.dbPath,
            expectedWorkersDir: symConfig.workersDir,
          }),
        ).rejects.toThrow(/dbPath mismatch/i);
        expect(existsSync(dbB)).toBe(true);
      } finally {
        symIpc.stop();
        await symContainer.stop();
      }

      // 6. Read-only env.db.batch() that times out must NOT trigger BlockedExecutionError and must retry!
      const batchHome = join(homeDir, "readonly-batch-home");
      const batchConfig = loadConfig({ homeDir: batchHome });
      const batchWorkerDir = join(batchConfig.workersDir, "ro-batch");
      mkdirSync(batchWorkerDir, { recursive: true });
      writeFileSync(
        join(batchWorkerDir, "swkr.jsonc"),
        JSON.stringify({
          name: "ro-batch",
          timeoutMs: 120,
          retry: { maxRetries: 3, backoffMs: 150 },
        }),
      );
      writeFileSync(
        join(batchWorkerDir, "main.ts"),
        `let batchAttempts = 0;
let execAttempts = 0;
export default {
  async slack(ev: any, env: any) {
    if (ev.text === "ro-exec") {
      execAttempts++;
      await env.kv.set("exec_attempts", execAttempts);
      if (execAttempts === 1) {
        await env.db.exec(
          "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt"
        );
        return;
      }
      await env.db.exec("SELECT 1");
      await env.kv.set("exec_done", 1);
      return;
    }
    batchAttempts++;
    await env.kv.set("attempts", batchAttempts);
    if (batchAttempts === 1) {
      await env.db.batch([
        env.db.prepare(
          "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt"
        ),
      ]);
      return;
    }
    const res = await env.db.batch([env.db.prepare("SELECT 1 AS ok")]);
    await env.kv.set("done", res.length);
  },
};
`,
      );
      const batchSlack = localSlack();
      const batchContainer = new SlackWorkersContainer({
        config: batchConfig,
        clients: [batchSlack.client],
      });
      try {
        await batchContainer.start();
        batchSlack.send({ type: "message", channel: "C1", text: "go" });
        await until(() => batchContainer.repo.kv.get("ro-batch", "done") === 1, 5_000);
        expect(Number(batchContainer.repo.kv.get("ro-batch", "attempts"))).toBeGreaterThanOrEqual(2);

        batchSlack.send({ type: "message", channel: "C2", text: "ro-exec" });
        await until(() => batchContainer.repo.kv.get("ro-batch", "exec_done") === 1, 5_000);
        expect(
          Number(batchContainer.repo.kv.get("ro-batch", "exec_attempts")),
        ).toBeGreaterThanOrEqual(2);
      } finally {
        await batchContainer.stop();
        await batchSlack.stop();
      }

      // 7. WorkerDbManager.closeAll() must cancel shutdown timers so natural process exit does not stall for 1.5s.
      const exitTimerHome = join(homeDir, "exit-timer-home");
      mkdirSync(exitTimerHome, { recursive: true });
      const exitStart = performance.now();
      const exitProc = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { WorkerDbManager } from ${JSON.stringify(join(process.cwd(), "src/storage/worker-db.ts"))};
const m = WorkerDbManager.forSystemDbPath(${JSON.stringify(join(exitTimerHome, "swkr.db"))});
await m.first("fast-exit", "SELECT 1 AS ok", []);
await m.closeAll();`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await exitProc.exited;
      const exitElapsedMs = performance.now() - exitStart;
      expect(exitCode).toBe(0);
      expect(exitElapsedMs).toBeLessThan(1_000);
    } finally {
      cleanup();
    }
  }, 15_000);
});
