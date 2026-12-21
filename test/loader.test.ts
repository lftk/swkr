import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installWorker } from "../src/commands/worker.ts";
import { loadConfig } from "../src/config.ts";
import { SlackWorkersContainer } from "../src/container.ts";
import { DaemonIpcServer } from "../src/daemon/ipc-server.ts";
import { TimerScheduler } from "../src/runtime/timers.ts";
import { BunWorkerHost } from "../src/runtime/worker-host.ts";
import { WorkerLoader } from "../src/runtime/worker-loader.ts";
import { SlackHub } from "../src/slack/hub.ts";
import { SlackPersonalClient } from "../src/slack/client.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import {
  canonicalizeFsPath,
  findWorkerProject,
  resolveWorkerEntry,
  suggestWorkerName,
} from "../src/worker-config.ts";
import { localSlack, until } from "./local-slack.ts";

function makeTempDir(prefix = "swkr-ux-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Worker loading, configuration and hot reload", () => {
  test("nested and symlinked entries resolve the same config and name in dev and install", async () => {
    const root = makeTempDir();
    try {
      const proj = join(root, "my-bot");
      const sub = join(proj, "src");
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(proj, "swkr.jsonc"),
        JSON.stringify({ main: "src/main.ts", defaultAccount: "cfg-acc" }),
      );
      writeFileSync(join(sub, "main.ts"), "export default { async slack() {} };");
      // Unrelated metadata must not shadow the parent project.
      writeFileSync(join(sub, "meta.json"), JSON.stringify({ business: true }));

      const foundFile = findWorkerProject(join(sub, "main.ts"));
      expect(foundFile.projectDir).toBe(resolve(proj));
      expect(foundFile.config?.defaultAccount).toBe("cfg-acc");

      const foundSubdir = findWorkerProject(sub);
      expect(foundSubdir.projectDir).toBe(resolve(proj));

      const linkPath = join(root, "linked-main.ts");
      symlinkSync(join(sub, "main.ts"), linkPath);
      const foundLink = findWorkerProject(linkPath);
      expect(canonicalizeFsPath(foundLink.projectDir)).toBe(canonicalizeFsPath(proj));

      const noMainProj = join(root, "no-main-proj");
      mkdirSync(noMainProj);
      writeFileSync(join(noMainProj, "swkr.jsonc"), JSON.stringify({ name: "no-main-safe" }));
      writeFileSync(join(noMainProj, "main.ts"), "export default { async slack() {} };");
      writeFileSync(join(noMainProj, "debug.ts"), "export default { async slack() {} };");
      const linkNoMain = join(root, "linked-no-main.ts");
      symlinkSync(join(noMainProj, "main.ts"), linkNoMain);
      const foundNoMain = findWorkerProject(linkNoMain);
      expect(canonicalizeFsPath(foundNoMain.projectDir)).toBe(canonicalizeFsPath(noMainProj));
      expect(foundNoMain.config?.name).toBe("no-main-safe");
      const linkSibling = join(root, "linked-debug.ts");
      symlinkSync(join(noMainProj, "debug.ts"), linkSibling);
      const foundSibling = findWorkerProject(linkSibling);
      expect(canonicalizeFsPath(foundSibling.projectDir)).toBe(canonicalizeFsPath(noMainProj));

      const typoDir = join(root, "typo-proj");
      mkdirSync(typoDir);
      writeFileSync(join(typoDir, "swkr.jsonc"), JSON.stringify({ main: "src/mian.ts" }));
      writeFileSync(join(typoDir, "main.ts"), "export default { async slack() {} };");
      expect(() => resolveWorkerEntry(typoDir)).toThrow(/does not exist/);

      const dual = join(root, "dual-entry");
      mkdirSync(dual);
      writeFileSync(join(dual, "main.ts"), "export default { async slack() {} };");
      writeFileSync(join(dual, "main.js"), "export default { async slack() {} };");
      expect(resolveWorkerEntry(dual, { preferBundle: true })).toBe(resolve(join(dual, "main.ts")));
      expect(resolveWorkerEntry(dual, { preferBundle: false })).toBe(
        resolve(join(dual, "main.ts")),
      );

      const customMainDir = join(root, "custom-main");
      mkdirSync(customMainDir);
      writeFileSync(join(customMainDir, "swkr.jsonc"), JSON.stringify({ main: "bot.ts" }));
      writeFileSync(join(customMainDir, "bot.ts"), "export default { async slack() {} };");
      const installedCustom = await installWorker(customMainDir, join(root, "workers"));
      expect(installedCustom.workerName).toBe("custom-main");
      expect(suggestWorkerName(join(customMainDir, "bot.ts"), customMainDir, true)).toBe(
        "custom-main",
      );
      const memRepo = new SlackWorkersRepository(openDatabase(":memory:"));
      const memHub = new SlackHub(memRepo);
      memHub.registerAccount(
        new SlackPersonalClient({
          accountId: "work",
          token: "mock",
          cookieD: "mock",
          teamId: "T1",
          userId: "U1",
        }),
      );
      const deps = {
        repo: memRepo,
        hub: memHub,
        timers: new TimerScheduler(memRepo),
      };
      const devHost = await BunWorkerHost.spawn(join(customMainDir, "bot.ts"), deps);
      expect(devHost.manifest.name).toBe("custom-main");
      await devHost.shutdown();

      const unnamedDir = join(root, "cool-bot");
      mkdirSync(unnamedDir);
      const unnamedEntry = join(unnamedDir, "main.ts");
      writeFileSync(unnamedEntry, "export default { async slack() {} };");
      const installed = await installWorker(unnamedEntry, join(root, "workers"));
      expect(installed.workerName).toBe("cool-bot");
      const unnamedHost = await BunWorkerHost.spawn(unnamedEntry, deps);
      expect(unnamedHost.manifest.name).toBe(installed.workerName);
      await unnamedHost.shutdown();
      memRepo.db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("relative paths use the configured home and mismatched daemon paths prevent writes", async () => {
    const root = makeTempDir();
    const workersA = join(root, "workers-a");
    const workersB = join(root, "workers-b");
    const dbA = join(root, "data", "a.db");
    const dbB = join(root, "other-data", "b.db");
    const socketPath = join(root, "run", "swkr.sock");
    mkdirSync(workersA, { recursive: true });
    mkdirSync(workersB, { recursive: true });
    const mock = localSlack(() => undefined);

    writeFileSync(
      join(root, "config.json"),
      JSON.stringify({
        dbPath: "./data/a.db",
        workersDir: "./workers-a",
        socketPath: "./run/swkr.sock",
      }),
    );
    const loadedRel = loadConfig({ homeDir: root, http: { port: 0 } });
    expect(loadedRel.dbPath).toBe(resolve(dbA));
    expect(loadedRel.workersDir).toBe(resolve(workersA));
    expect(loadedRel.socketPath).toBe(resolve(socketPath));

    const container = new SlackWorkersContainer({ config: loadedRel, clients: [mock.client] });
    const server = new DaemonIpcServer({ socketPath, container });
    const cliEntry = join(import.meta.dir, "../src/cli.ts");
    const otherCwd = makeTempDir("swkr-cwd-");
    try {
      await container.start();
      await server.start();
      const src = join(root, "w");
      mkdirSync(src);
      writeFileSync(join(src, "main.ts"), "export default { async slack() {} };");
      await installWorker(src, workersA);
      await installWorker(src, workersB);

      // A mismatched path must fail before the CLI creates a database.
      writeFileSync(
        join(root, "config.json"),
        JSON.stringify({ dbPath: "./other-data/b.db", workersDir: "./workers-a", socketPath }),
      );
      for (const args of [
        ["disable", "w"],
        ["enable", "w"],
        ["reload", "w"],
        ["uninstall", "w"],
        ["install", src],
        ["status"],
        ["secret", "put", "K", "--worker", "w"],
      ]) {
        const proc = Bun.spawn(["bun", cliEntry, ...args], {
          cwd: otherCwd,
          env: { ...process.env, SWKR_HOME: root },
          stdin: new Blob(["val\n"]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
        expect(code).toBe(1);
        expect(stderr).toContain("differs from local dbPath");
      }
      expect(existsSync(dbB)).toBe(false);
      expect(container.repo.isPaused("w")).toBe(false);

      writeFileSync(
        join(root, "config.json"),
        JSON.stringify({ dbPath: "./data/a.db", workersDir: "./workers-b", socketPath }),
      );
      const mismatchWorkers = Bun.spawn(["bun", cliEntry, "disable", "w"], {
        cwd: otherCwd,
        env: { ...process.env, SWKR_HOME: root },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [wCode, wErr] = await Promise.all([
        mismatchWorkers.exited,
        new Response(mismatchWorkers.stderr).text(),
      ]);
      expect(wCode).toBe(1);
      expect(wErr).toContain("differs from local workersDir");
    } finally {
      server.stop();
      await container.stop();
      await mock.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(otherCwd, { recursive: true, force: true });
    }
  });

  test("init receives the resolved account context before Slack connects", async () => {
    const root = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    try {
      const deps = { repo, hub: new SlackHub(repo), timers: new TimerScheduler(repo) };
      deps.hub.registerAccount(
        new SlackPersonalClient({
          accountId: "work",
          token: "mock",
          cookieD: "mock",
          teamId: "T1",
          userId: "U1",
        }),
      );
      const entry = join(root, "init-ctx", "main.ts");
      mkdirSync(join(root, "init-ctx"));
      writeFileSync(
        entry,
        `export default {
          async init(env, ctx) {
            await env.kv.set("ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId, signal: ctx.signal instanceof AbortSignal });
          },
        };`,
      );
      const host = await BunWorkerHost.spawn(entry, deps);
      expect(repo.kv.get("init-ctx", "ctx")).toEqual({
        accountId: "work",
        selfUserId: "U1",
        signal: true,
      });
      await host.shutdown();
    } finally {
      repo.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("worker activation fails before init when no valid account is available, and defaults to first account when multiple exist", async () => {
    const root = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    try {
      const entry = join(root, "require-account", "main.ts");
      mkdirSync(join(root, "require-account"));
      writeFileSync(
        entry,
        `export default {
          async init(env, ctx) {
            await env.kv.set("init_ran", { accountId: ctx.accountId, selfUserId: ctx.selfUserId });
          },
        };`,
      );

      // 1. 0 accounts -> fails before entering init()
      const emptyDeps = { repo, hub: new SlackHub(repo), timers: new TimerScheduler(repo) };
      await expect(BunWorkerHost.spawn(entry, emptyDeps)).rejects.toThrow(/No Slack accounts/);
      expect(repo.kv.get("require-account", "init_ran")).toBeNull();

      // 2. Account without selfUserId -> fails before entering init()
      const unverifiedHub = new SlackHub(repo);
      unverifiedHub.registerAccount(
        new SlackPersonalClient({
          accountId: "unverified",
          token: "mock",
          cookieD: "mock",
        }),
      );
      await expect(
        BunWorkerHost.spawn(entry, { repo, hub: unverifiedHub, timers: new TimerScheduler(repo) }),
      ).rejects.toThrow(/verified selfUserId/);
      expect(repo.kv.get("require-account", "init_ran")).toBeNull();

      // 3. Invalid defaultAccount -> fails before entering init()
      const multiHub = new SlackHub(repo);
      multiHub.registerAccount(
        new SlackPersonalClient({
          accountId: "alpha",
          token: "mock",
          cookieD: "mock",
          teamId: "T_A",
          userId: "U_A",
        }),
      );
      multiHub.registerAccount(
        new SlackPersonalClient({
          accountId: "beta",
          token: "mock",
          cookieD: "mock",
          teamId: "T_B",
          userId: "U_B",
        }),
      );
      const missingDefaultDir = join(root, "missing-default");
      mkdirSync(missingDefaultDir);
      writeFileSync(
        join(missingDefaultDir, "swkr.jsonc"),
        JSON.stringify({ name: "missing-default", main: "main.ts", defaultAccount: "ghost" }),
      );
      writeFileSync(
        join(missingDefaultDir, "main.ts"),
        `export default {
          async init(env) {
            await env.kv.set("init_ran", true);
          },
        };`,
      );
      await expect(
        BunWorkerHost.spawn(join(missingDefaultDir, "main.ts"), {
          repo,
          hub: multiHub,
          timers: new TimerScheduler(repo),
        }),
      ).rejects.toThrow(/Slack account "ghost" is not registered/);
      expect(repo.kv.get("missing-default", "init_ran")).toBeNull();

      // 4. Multiple accounts without defaultAccount -> defaults to the first registered account
      const host = await BunWorkerHost.spawn(entry, {
        repo,
        hub: multiHub,
        timers: new TimerScheduler(repo),
      });
      try {
        expect(repo.kv.get("require-account", "init_ran")).toEqual({
          accountId: "alpha",
          selfUserId: "U_A",
        });
      } finally {
        await host.shutdown();
      }
    } finally {
      repo.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("timer handover isolates candidate changes and protects new timers during shutdown", async () => {
    const root = makeTempDir();
    try {
      const repo = new SlackWorkersRepository(openDatabase(":memory:"));
      const hub = new SlackHub(repo);
      const mock = localSlack(() => undefined);
      hub.registerAccount(mock.client);
      const timers = new TimerScheduler(repo);
      timers.start();

      const proj = join(root, "handover-worker");
      mkdirSync(proj);
      const entry = join(proj, "main.ts");
      writeFileSync(
        entry,
        `export default {
          async init(env) {
            await env.timers.set("tick", { delayMs: 60_000, payload: "v1" });
          },
          async slack(ev, env) {
            await env.kv.set("last_msg", "v1:" + ev.text);
          },
          async timer(t, env) {
            const runs = (await env.kv.get("runs")) ?? [];
            runs.push({ ver: "v1", payload: t.payload });
            await env.kv.set("runs", runs);
          },
          async shutdown(env, ctx) {
            await env.kv.set("last_reason", ctx?.reason ?? "missing");
            // Keep shutdown open while the replacement handles a live event.
            if (ctx?.reason === "reload") await Bun.sleep(100);
            await env.timers.set("tick", { delayMs: 60_000, payload: "v1-overwrite" });
            await env.timers.cancel("tick");
            await env.timers.cancel("immediate");
            await env.timers.cancel("during-shutdown");
          },
        };`,
      );

      let activeCandidate: import("../src/runtime/worker-host.ts").WorkerInstance | undefined;
      const loader = new WorkerLoader(
        { hub, repo, timers },
        {
          onWorkerLoaded: (w) => {
            activeCandidate = w;
            timers.registerWorker(w);
          },
          onWorkerUnloading: (name) => timers.unregisterWorker(name),
        },
      );
      await loader.loadDirectory(proj);
      expect(repo.timers.list("handover-worker")).toHaveLength(1);

      // Failed init discards staged sets and cancellations without dropping live updates from the active Worker.
      writeFileSync(
        entry,
        `export default {
          async init(env) {
            await env.timers.set("cand-leak", { delayMs: 0, payload: "must-not-run" });
            await env.timers.cancel("tick");
            await Bun.sleep(80);
            throw new Error("candidate-init-boom");
          },
          async timer() {},
        };`,
      );
      const reloadAttempt = loader.reloadEntry(entry);
      await Bun.sleep(30);
      timers.setTimer("handover-worker", "tick", { delayMs: 60_000, payload: "v1-live-update" }, "active");
      await expect(reloadAttempt).rejects.toThrow(/candidate-init-boom/);
      await Bun.sleep(60);
      expect(repo.kv.get("handover-worker", "runs")).toBeNull();
      expect(repo.timers.list("handover-worker").map((t) => [t.key, t.payload])).toEqual([
        ["tick", "v1-live-update"],
      ]);

      // A failed timer commit restores the running Worker.
      writeFileSync(
        entry,
        `export default {
          async init(env) {
            await env.timers.set("commit-fail-key", { delayMs: 60_000, payload: "v-fail" });
            const listed = await env.timers.list("commit-fail");
            if (listed.length !== 1) throw new Error("staged timer missing from list");
          },
          async timer() {},
        };`,
      );
      repo.db.exec(`
        CREATE TRIGGER fail_timer_commit BEFORE INSERT ON worker_timers
        WHEN NEW.key = 'commit-fail-key'
        BEGIN
          SELECT RAISE(ABORT, 'injected-sqlite-commit-error');
        END;
      `);
      try {
        await expect(loader.reloadEntry(entry)).rejects.toThrow(/injected-sqlite-commit-error/);
      } finally {
        repo.db.exec(`DROP TRIGGER IF EXISTS fail_timer_commit;`);
      }
      expect(loader.listWorkers()).toHaveLength(1);
      await loader.listWorkers()[0]!.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", text: "still-alive" },
      });
      expect(repo.kv.get("handover-worker", "last_msg")).toBe("v1:still-alive");
      expect(repo.timers.list("handover-worker").map((t) => [t.key, t.payload])).toEqual([
        ["tick", "v1-live-update"],
      ]);

      // The immediate timer must wait for activation.
      writeFileSync(
        entry,
        `export default {
          async init(env) {
            await env.timers.set("immediate", { delayMs: 0, payload: "v2-now" });
            await env.timers.set("tick", { delayMs: 60_000, payload: "v2" });
            await Bun.sleep(80);
          },
          async slack(ev, env) {
            await env.timers.set("during-shutdown", { delayMs: 60_000, payload: ev.text });
          },
          async timer(t, env) {
            const runs = (await env.kv.get("runs")) ?? [];
            runs.push({ ver: "v2", payload: t.payload });
            await env.kv.set("runs", runs);
          },
          async shutdown(env, ctx) {
            await env.kv.set("last_reason", ctx?.reason ?? "missing");
            await env.timers.cancel("tick");
            await env.timers.cancel("during-shutdown");
          },
        };`,
      );
      const prevWorker = activeCandidate;
      const reloadPromise = loader.reloadEntry(entry);
      // Create a timer while the outgoing Worker is shutting down.
      await until(() => activeCandidate !== undefined && activeCandidate !== prevWorker);
      await Bun.sleep(20);
      await activeCandidate!.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", text: "mid-shutdown-timer" },
      });
      await reloadPromise;

      await until(() => Array.isArray(repo.kv.get("handover-worker", "runs")));
      expect(repo.kv.get("handover-worker", "runs")).toEqual([{ ver: "v2", payload: "v2-now" }]);
      expect(repo.kv.get("handover-worker", "last_reason")).toBe("reload");
      expect(repo.timers.list("handover-worker").map((t) => [t.key, t.payload])).toEqual([
        ["tick", "v2"],
        ["during-shutdown", "mid-shutdown-timer"],
      ]);

      await timers.stop();
      await loader.stopAll();
      expect(repo.kv.get("handover-worker", "last_reason")).toBe("shutdown");
      expect(repo.timers.list("handover-worker")).toHaveLength(0);
      await mock.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("standalone scripts coexist and only project entries follow changes to main", async () => {
    const root = makeTempDir();
    try {
      const repo = new SlackWorkersRepository(openDatabase(":memory:"));
      const hub = new SlackHub(repo);
      const mock = localSlack(() => undefined);
      hub.registerAccount(mock.client);
      const timers = new TimerScheduler(repo);

      const multiDir = join(root, "standalone-multi");
      mkdirSync(multiDir);
      writeFileSync(join(multiDir, "a.ts"), "export default { slack() {} };");
      writeFileSync(join(multiDir, "b.ts"), "export default { slack() {} };");
      const multiLoader = new WorkerLoader(
        { hub, repo, timers },
        { onWorkerLoaded() {}, onWorkerUnloading() {} },
      );
      await multiLoader.loadDirectory(multiDir);
      expect(
        multiLoader
          .listWorkers()
          .map((w) => w.manifest.name)
          .sort(),
      ).toEqual(["a", "b"]);
      await multiLoader.stopAll();

      // Changing main replaces the project entry. Duplicate names fail before init.
      const proj = join(root, "switch-main");
      mkdirSync(proj);
      writeFileSync(join(proj, "swkr.jsonc"), JSON.stringify({ name: "switcher", main: "a.ts" }));
      writeFileSync(
        join(proj, "a.ts"),
        'export default { async init(env) { await env.kv.set("ver", "a"); }, slack() {} };',
      );
      writeFileSync(
        join(proj, "b.ts"),
        'export default { async init(env) { await env.kv.set("ver", "b"); }, slack() {} };',
      );
      const loader = new WorkerLoader(
        { hub, repo, timers },
        { onWorkerLoaded() {}, onWorkerUnloading() {} },
      );
      await loader.loadDirectory(proj);
      expect(repo.kv.get("switcher", "ver")).toBe("a");

      writeFileSync(join(proj, "swkr.jsonc"), JSON.stringify({ name: "switcher", main: "b.ts" }));
      await loader.reloadEntry(join(proj, "b.ts"));
      expect(repo.kv.get("switcher", "ver")).toBe("b");
      expect(loader.listWorkers()).toHaveLength(1);

      const dupDir = join(root, "switcher");
      mkdirSync(dupDir);
      const dupEntry = join(dupDir, "main.ts");
      writeFileSync(
        dupEntry,
        'export default { async init(env) { await env.kv.set("dup_ran", true); }, slack() {} };',
      );
      await expect(loader.reloadEntry(dupEntry)).rejects.toThrow(/Duplicate Worker name/);
      expect(repo.kv.get("switcher", "dup_ran")).toBeNull();
      await loader.stopAll();

      // Explicit entry files stay pinned across config edits.
      const pinDir = join(root, "pin-single");
      mkdirSync(pinDir);
      writeFileSync(join(pinDir, "swkr.jsonc"), JSON.stringify({ main: "main.ts" }));
      writeFileSync(
        join(pinDir, "main.ts"),
        'export default { async init(env) { await env.kv.set("which", "main"); }, slack() {} };',
      );
      const debugFile = join(pinDir, "debug.ts");
      writeFileSync(
        debugFile,
        'export default { async init(env) { await env.kv.set("rev", 1); }, slack() {} };',
      );
      const pinLoader = new WorkerLoader(
        { hub, repo, timers },
        { onWorkerLoaded() {}, onWorkerUnloading() {} },
      );
      await pinLoader.loadDirectory(debugFile, { watch: true });
      expect(repo.kv.get("pin-single", "rev")).toBe(1);
      await Bun.sleep(200);
      writeFileSync(
        debugFile,
        'export default { async init(env) { await env.kv.set("rev", 2); }, slack() {} };',
      );
      await until(() => repo.kv.get("pin-single", "rev") === 2, 4_000);
      expect(repo.kv.get("pin-single", "which")).toBeNull();
      await pinLoader.stopAll();
      await mock.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
