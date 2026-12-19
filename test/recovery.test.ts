import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractManifest } from "../src/sdk/index.ts";
import { installWorker, uninstallWorker, scaffoldWorker } from "../src/commands/worker.ts";
import { saveAccountCredentials } from "../src/config.ts";
import { CronScheduler } from "../src/runtime/cron.ts";
import { TimerScheduler } from "../src/runtime/timers.ts";
import { type WorkerInstance } from "../src/runtime/worker-host.ts";
import { BlockedExecutionError } from "../src/slack/errors.ts";
import { applyMigrations, MIGRATIONS, openDatabase } from "../src/storage/db.ts";
import { loadMigrationsFromDir } from "../src/storage/migrations-embed.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { loadWorkerConfig } from "../src/worker-config.ts";

const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "swkr-recovery-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("Worker paths stay inside the install directory and scaffolding preserves existing files", async () => {
  const root = temp();
  const workers = join(root, "workers");
  const sibling = join(workers, "safe");
  mkdirSync(sibling, { recursive: true });
  for (const dir of [root, workers, sibling]) writeFileSync(join(dir, "marker"), "safe");
  const src = join(root, "example.ts");
  writeFileSync(src, "export default {slack(){}}");
  symlinkSync(sibling, join(workers, "link"));
  for (const name of [".", "..", "../safe", "/", "a/b", "hidden/..", "node_modules"]) {
    expect(() => scaffoldWorker(join(root, "new"), { name })).toThrow();
    expect(() => uninstallWorker(name, workers)).toThrow();
    await expect(installWorker(src, workers, { nameOverride: name })).rejects.toThrow();
  }
  expect(() => uninstallWorker("link", workers)).toThrow();
  await expect(installWorker(src, workers, { nameOverride: "link" })).rejects.toThrow();
  for (const dir of [root, workers, sibling])
    expect(readFileSync(join(dir, "marker"), "utf8")).toBe("safe");

  for (const file of [
    "main.ts",
    "swkr.jsonc",
    "swkr.d.ts",
    "tsconfig.json",
    "package.json",
    ".gitignore",
  ]) {
    const dir = temp();
    writeFileSync(join(dir, file), "original");
    expect(() => scaffoldWorker(dir)).toThrow(file);
    expect(readdirSync(dir)).toEqual([file]);
    expect(readFileSync(join(dir, file), "utf8")).toBe("original");
  }
  const dir = temp();
  writeFileSync(join(dir, "main.ts"), "export default {}");
  for (const [field, value] of Object.entries({
    name: "..",
    dryRun: false,
    vars: { key: 5 },
    retry: { maxRetries: -1 },
    triggers: { crons: ["bad"] },
  })) {
    writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ [field]: value }));
    expect(() => loadWorkerConfig(dir)).toThrow(field);
    await expect(installWorker(dir, workers)).rejects.toThrow("swkr.jsonc");
  }
});

test("install and uninstall protect unmanaged files, mixed-case names and links", async () => {
  const root = temp();
  const workers = join(root, "workers");
  const dir = join(workers, "demo");
  const src = join(root, "demo.ts");
  writeFileSync(src, "export default {}");
  const install = () => installWorker(src, workers);
  const uninstall = () => uninstallWorker("demo", workers);
  const protectedFiles = async () => {
    await expect(install()).rejects.toThrow();
    expect(uninstall).toThrow();
  };
  mkdirSync(dir, { recursive: true });
  const bundle = join(dir, "main.js");
  const meta = join(dir, "meta.json");
  writeFileSync(bundle, "original");
  await protectedFiles();
  writeFileSync(meta, "{}");
  await protectedFiles();
  expect(readFileSync(bundle, "utf8")).toBe("original");
  rmSync(dir, { recursive: true });
  await install();
  await expect(installWorker(src, workers, { nameOverride: "Demo" })).rejects.toThrow("lowercase");
  expect(() => uninstallWorker("Demo", workers)).toThrow("lowercase");
  const note = join(dir, "notes.txt");
  writeFileSync(note, "keep me");
  await protectedFiles();
  expect(readFileSync(note, "utf8")).toBe("keep me");
  rmSync(note);
  await install();
  const saved = readFileSync(meta);
  const external = join(root, "external.json");
  writeFileSync(external, saved);
  rmSync(meta);
  symlinkSync(external, meta);
  await protectedFiles();
  expect(readFileSync(external)).toEqual(saved);
  rmSync(meta);
  writeFileSync(meta, saved);
  expect(uninstall()).toBe(true);
  expect(uninstall()).toBe(false);
});

function fake(overrides: Partial<WorkerInstance> = {}): WorkerInstance {
  return {
    entryPath: "test",
    manifest: extractManifest({ timer() {} }, { name: "w" }),
    async dispatchEvent() {},
    async dispatchCron() {},
    async dispatchTimer() {},
    async dispatchFetch() {
      return new Response("ok");
    },
    async shutdown() {},
    ...overrides,
  };
}

test("timer leases survive crashes and stale acknowledgements cannot delete replacements", async () => {
  const path = join(temp(), "db");
  const seed = new SlackWorkersRepository(openDatabase(path));
  seed.timers.upsert("w", "task", 1, { seeded: true });
  seed.db.close();
  const child = Bun.spawnSync(
    [
      "bun",
      "-e",
      `
    import {openDatabase} from "../src/storage/db.ts";
    import {SlackWorkersRepository} from "../src/storage/repository.ts";
    const repo = new SlackWorkersRepository(openDatabase(process.env.TEST_DB));
    console.log(JSON.stringify(repo.timers.claimDue(1, ["w"], 100)[0]));
    process.exit(0);
  `,
    ],
    { cwd: import.meta.dir, env: { ...process.env, TEST_DB: path } },
  );
  expect(child.exitCode).toBe(0);
  const first = JSON.parse(child.stdout.toString());
  expect(first.timer.payload).toEqual({ seeded: true });
  expect(first.version).toBeTruthy();
  const repo = new SlackWorkersRepository(openDatabase(path));
  expect(repo.timers.claimDue(100, ["w"])).toEqual([]);
  const second = repo.timers.claimDue(101, ["w"])[0]!;
  expect(repo.timers.acknowledge(first)).toBe(false);
  repo.timers.cancel("w", "task");
  expect(repo.timers.acknowledge(second)).toBe(false);
  const scheduler = new TimerScheduler(repo);
  scheduler.registerWorker(
    fake({
      async dispatchTimer() {
        throw new Error("fault");
      },
    }),
  );
  repo.timers.upsert("w", "task", 1, null);
  expect(await scheduler.tick()).toBe(1);
  await scheduler.stop();
  expect(repo.timers.list("w")).toHaveLength(1);
  expect(await scheduler.tick()).toBe(0);
  repo.db.exec("UPDATE worker_timers SET lease_until=0");
  scheduler.registerWorker(
    fake({
      async dispatchTimer() {
        scheduler.setTimer("w", "task", { delayMs: 10000, payload: "new" });
      },
    }),
  );
  expect(await scheduler.tick()).toBe(1);
  await scheduler.stop();
  expect(repo.timers.list("w")).toMatchObject([{ payload: "new" }]);
  repo.db.close();
});

test("blocked timer failures log once and acknowledge only the original lease", async () => {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const scheduler = new TimerScheduler(repo);
  scheduler.registerWorker(
    fake({
      async dispatchTimer(timer) {
        if (timer.key === "replace") repo.timers.upsert("w", timer.key, Date.now() + 60000, "new");
        throw new BlockedExecutionError("unsafe write");
      },
    }),
  );
  repo.timers.upsert("w", "drop", 1, null);
  repo.timers.upsert("w", "replace", 2, null);
  expect(await scheduler.tick()).toBe(2);
  await scheduler.stop();
  expect(repo.timers.listStored().map((t) => t.key)).toEqual(["replace"]);
  expect(repo.timers.list("w")[0]?.payload).toBe("new");
  expect(await scheduler.tick()).toBe(0);
  expect(repo.logs.list().map(({ level, source, message }) => [level, source, message])).toEqual([
    ["error", "timer:drop", "[BLOCKED] unsafe write"],
    ["error", "timer:replace", "[BLOCKED] unsafe write"],
  ]);
  repo.db.close();
});

test("a logging failure cannot release an unsafe timer for retry", async () => {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const scheduler = new TimerScheduler(repo);
  scheduler.registerWorker(
    fake({
      async dispatchTimer() {
        throw new BlockedExecutionError("uncertain write");
      },
    }),
  );
  repo.db.exec(`CREATE TRIGGER reject_log BEFORE INSERT ON worker_logs
    BEGIN SELECT RAISE(ABORT, 'cannot log'); END;`);
  repo.timers.upsert("w", "unsafe", 1, null);
  expect(await scheduler.tick()).toBe(1);
  await scheduler.stop();
  expect(repo.timers.listStored()).toEqual([]);
  repo.db.close();
});

test("cron restart, hot replacement and overlap and account identity boundaries", async () => {
  const path = join(temp(), "db");
  const repo = new SlackWorkersRepository(openDatabase(path));
  const scheduler = new CronScheduler(repo.db);
  const gate = Promise.withResolvers<void>();
  let count = 0;
  const register = (s: CronScheduler) =>
    s.register("w", "* * * * *", async () => {
      count++;
      await gate.promise;
    });
  register(scheduler);
  const run = scheduler.tick(new Date(0));
  scheduler.unregisterWorker("w");
  register(scheduler);
  await scheduler.tick(new Date(0));
  await scheduler.tick(new Date(60000));
  gate.resolve();
  await run;
  expect(count).toBe(1);
  repo.bindIdentity("work", "team", "user");
  repo.db.close();
  const reopened = new SlackWorkersRepository(openDatabase(path));
  const next = new CronScheduler(reopened.db);
  register(next);
  await next.tick(new Date(60000));
  expect(count).toBe(1);
  await next.tick(new Date(120000));
  expect(count).toBe(2);
  expect(() => reopened.bindIdentity("work", "team2", "user")).toThrow("identity");
  const creds = {
    accountId: "work",
    teamId: "team",
    userId: "user",
    token: "test",
    cookieD: "test",
  };
  saveAccountCredentials(path + ".json", creds);
  expect(() => saveAccountCredentials(path + ".json", { ...creds, userId: "other" })).toThrow(
    "identity",
  );
  reopened.db.close();
});

test("schema v1 has seven tables and preserves Worker state across reopens", () => {
  const path = join(temp(), "db");
  const repo = new SlackWorkersRepository(openDatabase(path));
  const { db } = repo;
  repo.bindIdentity("work", "T", "U");
  repo.setPaused("w", true);
  repo.timers.upsert("w", "alarm", 42, { test: 1 });
  repo.secrets.set("w", "KEY", "secret");
  repo.kv.set("w", "key", true);
  repo.logs.append({ workerName: "w", source: "worker", level: "info", message: "saved" });
  db.exec("INSERT INTO worker_crons VALUES ('w', '@daily', 100, 6000000)");
  expect(
    db
      .query<{ name: string }, []>("PRAGMA table_xinfo(worker_timers)")
      .all()
      .map((row) => row.name),
  ).toEqual([
    "worker_name",
    "key",
    "fire_at",
    "payload_json",
    "version",
    "lease_until",
    "lease_id",
    "available_at",
    "created_at",
    "updated_at",
  ]);
  expect(
    db.query("SELECT name FROM pragma_index_list('worker_timers') WHERE partial").all(),
  ).toEqual([]);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
  db.close();

  const reopened = new SlackWorkersRepository(openDatabase(path));
  const tables = reopened.db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all();
  expect(tables.map((t) => t.name)).toEqual([
    "accounts",
    "worker_crons",
    "worker_kv",
    "worker_logs",
    "worker_secrets",
    "worker_state",
    "worker_timers",
  ]);
  expect(reopened.isPaused("w")).toBe(true);
  expect(() => reopened.bindIdentity("work", "T", "someone-else")).toThrow("identity");
  expect(reopened.kv.get("w", "key")).toBe(true);
  expect(reopened.secrets.getMap("w").KEY).toBe("secret");
  expect(reopened.timers.list("w")[0]!.payload).toEqual({ test: 1 });
  expect(reopened.logs.list()[0]!.message).toBe("saved");
  expect(reopened.db.query("SELECT minute FROM worker_crons").get()).toEqual({ minute: 100 });
  reopened.db.close();
});

test("opening a database with an unexpected table rejects it without modifying data", () => {
  const path = join(temp(), "db");
  const db = openDatabase(path);
  db.exec("CREATE TABLE extra(id INTEGER); INSERT INTO extra VALUES(42)");
  db.close();
  expect(() => openDatabase(path)).toThrow("does not match schema");
  const raw = new Database(path, { readonly: true });
  expect(raw.query("SELECT id FROM extra").get()).toEqual({ id: 42 });
  raw.close();
});

test("unsupported schema versions are rejected without changing existing data", () => {
  const path = join(temp(), "db");
  const db = new Database(path);
  db.exec(
    "CREATE TABLE example(id INTEGER); INSERT INTO example VALUES(42); PRAGMA user_version = 99",
  );
  db.close();
  expect(() => openDatabase(path)).toThrow("Unsupported database schema version 99");
  const raw = new Database(path);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 99 });
  expect(raw.query("SELECT id FROM example").get()).toEqual({ id: 42 });
  raw.close();
});

test("sequential SQL migrations upgrade existing databases and roll back atomically on failure", () => {
  const path = join(temp(), "db");
  const db = openDatabase(path);
  const repo = new SlackWorkersRepository(db);
  repo.kv.set("w", "keep", { ok: true });

  const v1 = MIGRATIONS[0]!;
  const v2 = {
    version: 2,
    name: "0002_add_notes.sql",
    sql: "CREATE TABLE worker_notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT; INSERT INTO worker_notes VALUES (1, 'v2');",
  };
  const v3 = {
    version: 3,
    name: "0003_add_note_tag.sql",
    sql: "ALTER TABLE worker_notes ADD COLUMN tag TEXT NOT NULL DEFAULT 'default';",
  };

  expect(applyMigrations(db, [v1, v2, v3], path)).toBe(3);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
  expect(repo.kv.get("w", "keep")).toEqual({ ok: true });
  expect(db.query("SELECT id, body, tag FROM worker_notes").all()).toEqual([
    { id: 1, body: "v2", tag: "default" },
  ]);

  // Re-applying is a no-op when already at the latest version.
  expect(applyMigrations(db, [v1, v2, v3], path)).toBe(3);

  // A failing migration rolls back all earlier steps in the same upgrade attempt.
  const v4 = {
    version: 4,
    name: "0004_partial.sql",
    sql: "INSERT INTO worker_notes VALUES (2, 'should-rollback', 'tmp');",
  };
  const v5Bad = {
    version: 5,
    name: "0005_broken.sql",
    sql: "CREATE TABLE broken (id INTEGER); SELECT * FROM nonexistent_table;",
  };
  expect(() => applyMigrations(db, [v1, v2, v3, v4, v5Bad], path)).toThrow("0005_broken.sql");
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
  expect(db.query("SELECT count(*) AS n FROM worker_notes").get()).toEqual({ n: 1 });
  expect(
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='broken'").get(),
  ).toBeNull();
  db.close();
});

test("migration directory loader enforces naming, contiguity and non-empty SQL", () => {
  const emptyDir = temp();
  expect(() => loadMigrationsFromDir(emptyDir)).toThrow("No SQL migration files");

  const validDir = temp();
  writeFileSync(join(validDir, "0002_second.sql"), "CREATE TABLE t2(id INTEGER);");
  writeFileSync(join(validDir, "0001_first.sql"), "CREATE TABLE t1(id INTEGER);");
  expect(loadMigrationsFromDir(validDir).map((m) => [m.version, m.name])).toEqual([
    [1, "0001_first.sql"],
    [2, "0002_second.sql"],
  ]);

  const badNameDir = temp();
  writeFileSync(join(badNameDir, "v1.sql"), "CREATE TABLE t1(id INTEGER);");
  expect(() => loadMigrationsFromDir(badNameDir)).toThrow("Invalid migration filename");

  const gapDir = temp();
  writeFileSync(join(gapDir, "0001_first.sql"), "CREATE TABLE t1(id INTEGER);");
  writeFileSync(join(gapDir, "0003_third.sql"), "CREATE TABLE t3(id INTEGER);");
  expect(() => loadMigrationsFromDir(gapDir)).toThrow("contiguous");

  const dupDir = temp();
  writeFileSync(join(dupDir, "0001_a.sql"), "CREATE TABLE t1(id INTEGER);");
  writeFileSync(join(dupDir, "0001_b.sql"), "CREATE TABLE t2(id INTEGER);");
  expect(() => loadMigrationsFromDir(dupDir)).toThrow("contiguous");

  const blankSqlDir = temp();
  writeFileSync(join(blankSqlDir, "0001_blank.sql"), "   \n  ");
  expect(() => loadMigrationsFromDir(blankSqlDir)).toThrow("empty");
});
