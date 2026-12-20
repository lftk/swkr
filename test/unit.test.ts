import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { parseCommand } from "../src/commands/args.ts";
import { renderAmbientDts } from "../src/commands/types.ts";
import { matchesParsedCron, parseCronExpression } from "../src/runtime/cron.ts";
import { classifySlackMethod, getBlockedMethodReason, parseSlackCurl } from "../src/slack/index.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { loadWorkerConfig } from "../src/worker-config.ts";

describe("swkr unit tests", () => {
  test("parseSlackCurl extracts xoxc token, xoxd cookie, and workspace host", () => {
    const sample = `curl 'https://myteam.slack.com/api/client.counts' -H 'cookie: b=123; d=xoxd-abc%2Fdef%3D%3D; other=1' --data-raw 'token=xoxc-111-222-333'`;
    const parsed = parseSlackCurl(sample);
    expect(parsed.token).toBe("xoxc-111-222-333");
    expect(parsed.cookieD).toBe("xoxd-abc%2Fdef%3D%3D");
    expect(parsed.apiBaseUrl).toBe("https://myteam.slack.com/api");
  });

  test("method policy classifies invalid, read-only, and write Slack methods", () => {
    expect(classifySlackMethod("../bad")).toBe("blocked");
    expect(classifySlackMethod("bad..method")).toBe("blocked");
    expect(getBlockedMethodReason("../bad")).toContain("Invalid Slack method");

    expect(classifySlackMethod("users.info")).toBe("read");
    expect(classifySlackMethod("client.counts")).toBe("read");
    expect(classifySlackMethod("conversations.history")).toBe("read");
    expect(classifySlackMethod("search.messages")).toBe("read");
    expect(classifySlackMethod("auth.test")).toBe("read");

    expect(classifySlackMethod("conversations.mark")).toBe("write");
    expect(classifySlackMethod("im.mark")).toBe("write");
    expect(classifySlackMethod("chat.postMessage")).toBe("write");
    expect(classifySlackMethod("users.profile.set")).toBe("write");
    expect(classifySlackMethod("reactions.add")).toBe("write");
  });

  test("cron parsing handles wildcards, steps, ranges, lists, and rejects malformed expressions", () => {
    const monMorning = new Date(2026, 11, 7, 8, 15);
    expect(matchesParsedCron(parseCronExpression("*/15 8 * * 1-5"), monMorning)).toBe(true);
    expect(matchesParsedCron(parseCronExpression("0 8 * * 1-5"), monMorning)).toBe(false);
    expect(matchesParsedCron(parseCronExpression("15 8,18 * * 1"), monMorning)).toBe(true);

    expect(() => parseCronExpression("5-2 * * * *")).toThrow();
    expect(() => parseCronExpression("*/5/2 * * * *")).toThrow();
    expect(() => parseCronExpression("1,,2 * * * *")).toThrow();
  });

  test("CLI accepts both flag value forms and keeps options separate from positionals", () => {
    expect(parseCommand(["install", "--name", "my-worker", "./dir"])).toEqual(
      parseCommand(["install", "./dir", "--name=my-worker"]),
    );
    expect(parseCommand(["logs", "-f", "w", "--limit=50"])).toEqual(
      parseCommand(["logs", "--follow", "--limit", "50", "w"]),
    );
    expect(parseCommand(["install", "main.ts", "--name", "bot", "--start"])).toEqual({
      name: "install",
      args: ["main.ts"],
      flags: new Map([
        ["--name", "bot"],
        ["--start", ""],
      ]),
    });
    expect(parseCommand(["uninstall", "bot", "--purge"])).toEqual({
      name: "uninstall",
      args: ["bot"],
      flags: new Map([["--purge", ""]]),
    });
    expect(parseCommand(["auth", "remove", "work"])).toMatchObject({
      name: "auth remove",
      args: ["work"],
    });
    expect(parseCommand(["secret", "delete", "TOKEN"])).toMatchObject({
      name: "secret delete",
      args: ["TOKEN"],
    });
    expect(parseCommand(["reload"])).toMatchObject({ name: "reload", args: [] });
    expect(parseCommand(["reload", "test"])).toMatchObject({ name: "reload", args: ["test"] });
    expect(parseCommand(["dev"])).toEqual({ name: "dev", args: [], flags: new Map() });
    expect(parseCommand(["dev", "./main.ts"])).toEqual({
      name: "dev",
      args: ["./main.ts"],
      flags: new Map(),
    });
    expect(parseCommand(["dev", "./main.ts", "--port", "8788"])).toEqual({
      name: "dev",
      args: ["./main.ts"],
      flags: new Map([["--port", "8788"]]),
    });
    expect(parseCommand(["dev", "--port=0"])).toEqual({
      name: "dev",
      args: [],
      flags: new Map([["--port", "0"]]),
    });
    for (const args of [
      ["deploy"],
      ["remove"],
      ["uninstall", "../outside"],
      ["uninstall", "Demo"],
      ["install", "--name", "Demo"],
      ["secret", "list", "--worker", "Demo"],
      ["uninstall", "--start"],
      ["install", "--purge"],
      ["install", "--name", "--dry-run"],
      ["install", "--name="],
      ["logs", "--limit", "abc"],
      ["logs", "--limit=0"],
      ["logs", "-f", "--follow"],
      ["status", "--verbose=false"],
      ["dev", "--offline"],
      ["dev", "--offline", "-"],
      ["dev", "./worker", "--offline=events.json"],
      ["dev", "--port", "-1"],
      ["dev", "--port", "70000"],
      ["dev", "--port=abc"],
      ["results", "w"],
      ["rollback", "w"],
      ["timers", "list", "--blocked"],
      ["timers", "cancel", "w", "k", "--version", "id"],
      ["enable", "w", "--skip"],
      ["dev", "--dry-run"],
      ["storage", "stats"],
      ["replay", "w", "1"],
      ["enable", "../outside"],
      ["secret", "put", "--worker", "w"],
      ["storage", "clean"],
      ["auth", "status", "extra"],
      ["stop", "--dry-run"],
      ["new", "a", "b"],
    ])
      expect(() => parseCommand(args)).toThrow();
  });

  test("renderAmbientDts emits pure global types with typed SlackWorkerVars and @slack/web-api surface", () => {
    const dts = renderAmbientDts({
      name: "demo",
      vars: { API_URL: "https://example.com", "invalid-key": "ignored" },
    });
    expect(dts).not.toMatch(/^export\s/m);
    expect(dts).not.toMatch(/^import\s/m);
    expect(dts).toContain("API_URL: string;");
    expect(dts).not.toContain("invalid-key");
    expect(dts).not.toContain("WorkerManifest");
    expect(dts).toContain("interface SlackWorker");
    expect(dts).toContain("fetch?(");
    expect(dts).toContain('declare module "*.html"');
    expect(dts).toContain("ttlMs?: number");
    expect(dts).toContain("timeoutMs?: number");
    expect(dts).toContain("interface SlackClientCountsResponse");
    expect(dts).toContain("type DbParam =");
    expect(dts).toContain("interface DbRunResult");
    expect(dts).toContain("interface DbPreparedStatement");
    expect(dts).toContain("interface DbBinding");
    expect(dts).toContain("db: DbBinding;");
    expect(dts).not.toContain("expirationTtl");
    expect(dts).toContain('import("@slack/types").SlackEvent');
    expect(dts).toContain('import("@slack/web-api").Methods');
  });

  test("generated ambient swkr.d.ts supports AiJsonSchema, local $ref, explicit generics, and rejects contradictory shapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "swkr-ambient-dts-"));
    try {
      const dtsPath = join(dir, "swkr.d.ts");
      const workerPath = join(dir, "main.ts");
      writeFileSync(dtsPath, renderAmbientDts({ name: "ambient-type-check" }));
      writeFileSync(
        workerPath,
        `export default {
  async scheduled(_controller, env) {
    const typedSchema: AiJsonSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    };
    const getSchema = (): AiJsonSchema => typedSchema;
    const localRef = {
      $ref: "#/definitions/item",
      definitions: { item: typedSchema },
    };
    const t1: AiToolDefinition<{ id: string }, string> = env.ai.tool({
      description: "typed AiJsonSchema",
      input: typedSchema,
      execute: (x: { id: string }) => x.id.toUpperCase(),
    });
    const t2: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
      description: "typed AiJsonSchema 1-arg generic",
      input: typedSchema,
      execute: (x) => x.id.toUpperCase(),
    });
    const t3: AiToolDefinition<{ id: string }, string> = env.ai.tool<{ id: string }, string>({
      description: "typed AiJsonSchema 2-arg generic",
      input: typedSchema,
      execute: (x) => x.id.toUpperCase(),
    });
    const t4: AiToolDefinition<{ id: string }, string> = env.ai.tool({
      description: "fn returning AiJsonSchema",
      input: getSchema(),
      execute: (x: { id: string }) => x.id.toUpperCase(),
    });
    const t5: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
      description: "fn returning AiJsonSchema 1-arg generic",
      input: getSchema(),
      execute: (x) => x.id.toUpperCase(),
    });
    const t6: AiToolDefinition<{ id: string }, string> = env.ai.tool<{ id: string }, string>({
      description: "fn returning AiJsonSchema 2-arg generic",
      input: getSchema(),
      execute: (x) => x.id.toUpperCase(),
    });
    const t7: AiToolDefinition<{ id: string }, string> = env.ai.tool({
      description: "local $ref schema",
      input: localRef,
      execute: (x: { id: string }) => x.id.toUpperCase(),
    });
    const t8: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
      description: "local $ref 1-arg generic",
      input: localRef,
      execute: (x) => x.id.toUpperCase(),
    });
    const t9: AiToolDefinition<{ id: string }, string> = env.ai.tool<{ id: string }, string>({
      description: "local $ref 2-arg generic",
      input: localRef,
      execute: (x) => x.id.toUpperCase(),
    });
    void [t1, t2, t3, t4, t5, t6, t7, t8, t9];

    // @ts-expect-error contradictory direct shape (input-first) must be rejected
    void env.ai.tool({ description: "bad1", input: { k: env.ai.schema.string() }, execute: (x: { k: number }) => x.k });
    // @ts-expect-error contradictory direct shape (execute-first) must be rejected
    void env.ai.tool({ description: "bad2", execute: (x: { k: number }) => x.k, input: { k: env.ai.schema.string() } });
    // @ts-expect-error contradictory s.object must be rejected
    void env.ai.tool({ description: "bad3", input: env.ai.schema.object({ k: env.ai.schema.string() }), execute: (x: { k: number }) => x.k });
    // @ts-expect-error explicit generic with contradictory direct shape must be rejected
    void env.ai.tool<{ k: number }>({ description: "bad4", input: { k: env.ai.schema.string() }, execute: (x) => x.k });
    // @ts-expect-error wrong output generic with AiJsonSchema must be rejected
    void env.ai.tool<{ id: string }, number>({ description: "bad5", input: typedSchema, execute: (x) => x.id.toUpperCase() });

    await env.db.exec("CREATE TABLE IF NOT EXISTS demo (id INTEGER PRIMARY KEY, label TEXT)");
    const stmt: DbPreparedStatement = env.db.prepare("INSERT INTO demo (label) VALUES (?)").bind("ok");
    const runRes: DbRunResult = await stmt.run();
    const batchRes: DbRunResult[] = await env.db.batch([stmt]);
    const rows = await env.db.prepare("SELECT id, label FROM demo").all<{ id: number; label: string }>();
    const row = await env.db.prepare("SELECT id, label FROM demo WHERE id = ?").bind(1).first<{ id: number; label: string }>();
    void [runRes.changes, runRes.lastInsertRowid, batchRes, rows, row?.label];
    // @ts-expect-error invalid DbParam must be rejected
    env.db.prepare("SELECT ?").bind({ invalid: true });
  },
} satisfies SlackWorker;
`,
      );
      const program = ts.createProgram([dtsPath, workerPath], {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        paths: { "*": ["node_modules/*"] },
      });
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === workerPath || d.file?.fileName === dtsPath);
      const formatted = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      expect(formatted).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("KV uses milliseconds, expires nonpositive TTLs and clears expiry on replacement", () => {
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const { kv, db } = repo;
    kv.set("w", "temp", true, { ttlMs: 12345 });
    expect(db.query("SELECT expires_at - updated_at AS ttl FROM worker_kv").get()).toEqual({
      ttl: 12345,
    });
    kv.set("w", "temp", false, {});
    expect(db.query("SELECT expires_at FROM worker_kv").get()).toEqual({ expires_at: null });
    for (const ttlMs of [0, -1]) {
      kv.set("w", "gone", 1, { ttlMs });
      expect(kv.list("w")).toEqual([{ key: "temp", value: false }]);
      expect(kv.get("w", "gone")).toBeNull();
    }
    for (const ttlMs of [NaN, Infinity])
      expect(() => kv.set("w", "invalid", 1, { ttlMs })).toThrow("ttlMs");
    db.close();
  });

  test("logs retain the latest 10,000 rows globally despite gaps from a purge", () => {
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const append = (workerName: string) =>
      repo.logs.append({ workerName, source: "worker", level: "info", message: "record" });
    append("oldest");
    append("purged");
    const firstKept = append("keep");
    repo.clearWorkerState("purged", true);
    for (let i = 0; i < 9998; i++) append("peer");
    expect(repo.logs.list({ workerName: "oldest" })).toHaveLength(1);
    const newest = append("peer");
    expect(
      repo.db
        .query("SELECT count(*) AS n, min(id) AS first, max(id) AS last FROM worker_logs")
        .get(),
    ).toEqual({ n: 10000, first: firstKept, last: newest });
    expect(repo.logs.listAfterId(newest - 1).map((row) => row.id)).toEqual([newest]);
    repo.db.close();
  });

  test("storage LIKE prefix queries escape _ and % wildcards and timer wakeup scopes to active workers", () => {
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);

    repo.kv.set("w1", "user_1", "a");
    repo.kv.set("w1", "userX1", "b");
    repo.kv.set("w1", "100%_done", "c");
    repo.kv.set("w1", "100X_done", "d");

    expect(repo.kv.list("w1", "user_").map((e) => e.key)).toEqual(["user_1"]);
    expect(repo.kv.list("w1", "100%").map((e) => e.key)).toEqual(["100%_done"]);

    repo.timers.upsert("unloaded-worker", "old", 1000, null);
    repo.timers.upsert("active-worker", "future", 9999, null);

    expect(repo.timers.getNextFireAt(["active-worker"])).toBe(9999);
    expect(repo.timers.getNextFireAt([])).toBeNull();

    db.close();
  });

  test("swkr.jsonc validates positive safe integer timeoutMs within timer bounds", () => {
    const dir = mkdtempSync(join(tmpdir(), "swkr-cfg-"));
    try {
      writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ name: "ok", timeoutMs: 180_000 }));
      expect(loadWorkerConfig(dir)?.timeoutMs).toBe(180_000);

      for (const bad of [0, -1, 1.5, 2_147_483_648, "60000"]) {
        writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ name: "bad", timeoutMs: bad }));
        expect(() => loadWorkerConfig(dir)).toThrow("timeoutMs");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
