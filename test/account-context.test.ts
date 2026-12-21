import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonIpcClient } from "../src/daemon/ipc-client.ts";
import { DaemonIpcServer } from "../src/daemon/ipc-server.ts";
import { loadConfig } from "../src/config.ts";
import { SlackWorkersContainer } from "../src/container.ts";
import { TimerScheduler } from "../src/runtime/timers.ts";
import { BunWorkerHost } from "../src/runtime/worker-host.ts";
import {
  selectExecutionAccount,
  type ResolvedAccountContext,
  type SelectableSlackAccount,
} from "../src/slack/account-selection.ts";
import { SlackPersonalClient } from "../src/slack/client.ts";
import { SlackAuthError } from "../src/slack/errors.ts";
import { SlackHub, type AccountRuntimeStatus, type SlackHubSurface } from "../src/slack/hub.ts";
import { PresenceSubscriptions } from "../src/slack/presence.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { localSlack } from "./local-slack.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "swkr-acct-ctx-"): string {
  const dir = mkdtempSync(join("/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("account selection, identity validation, and single-call pinning", () => {
  test("skips unverified or invalid first account and selects the first valid account; explicit invalid/empty targets reject", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    // 1. Account A has partial legacy credentials (userId only, no teamId) -> must NOT bypass verification!
    const hub = new SlackHub(repo);
    hub.registerAccount(
      new SlackPersonalClient({
        accountId: "legacy-partial",
        userId: "U_PARTIAL",
        token: "mock-a",
        cookieD: "mock",
      }),
    );
    // 2. Account B has valid identity
    const slackB = localSlack();
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackB.credentials,
        accountId: "beta",
        teamId: "T_B",
        userId: "U_B",
      }),
    );

    const entry = join(dir, "main.ts");
    writeFileSync(
      entry,
      `export default {
        async init(env, ctx) {
          await env.kv.set("init_ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId });
        },
        async timer(_t, env, ctx) {
          let emptyErr = "";
          try {
            await env.slack.account("").chat.postMessage({ channel: "C", text: "nope" });
          } catch (e) {
            emptyErr = e instanceof Error ? e.message : String(e);
          }
          let spaceErr = "";
          try {
            await env.slack.account("   ").chat.postMessage({ channel: "C", text: "nope" });
          } catch (e) {
            spaceErr = e instanceof Error ? e.message : String(e);
          }
          await env.kv.set("empty_errs", [emptyErr, spaceErr]);
          await env.slack.chat.postMessage({ channel: "C", text: "from-" + ctx.accountId });
        },
      };`,
    );

    try {
      // Unverified partial legacy account is skipped; beta is selected cleanly!
      const host = await BunWorkerHost.spawn(entry, { hub, repo, timers, homeDir: dir });
      try {
        expect(repo.kv.get(host.manifest.name, "init_ctx")).toEqual({
          accountId: "beta",
          selfUserId: "U_B",
        });
        await host.dispatchTimer({
          key: "t1",
          fireAt: Date.now(),
          createdAt: Date.now(),
          payload: null,
        });
        const errs = repo.kv.get(host.manifest.name, "empty_errs") as string[];
        expect(errs[0]).toContain("Invalid Slack account ID");
        expect(errs[1]).toContain("Invalid Slack account ID");
        expect(
          slackB.requests
            .filter((r) => r.method === "chat.postMessage")
            .map((r) => r.params.get("text")),
        ).toEqual(["from-beta"]);
      } finally {
        await host.shutdown();
      }

      // Explicitly targeting legacy-partial via defaultAccount must fail before init!
      const explicitDir = makeTempDir();
      writeFileSync(
        join(explicitDir, "swkr.jsonc"),
        JSON.stringify({ name: "explicit-partial", main: "main.ts", defaultAccount: "legacy-partial" }),
      );
      writeFileSync(
        join(explicitDir, "main.ts"),
        `export default { async init(env) { await env.kv.set("ran", true); } };`,
      );
      await expect(
        BunWorkerHost.spawn(join(explicitDir, "main.ts"), { hub, repo, timers, homeDir: explicitDir }),
      ).rejects.toThrow(/no verified selfUserId/);
      expect(repo.kv.get("explicit-partial", "ran")).toBeNull();
    } finally {
      await slackB.stop();
      repo.db.close();
    }
  });

  test("auth-invalid first account is skipped in favor of second valid account, and explicit invalid defaultAccount fails before init", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    // Pre-bind "alpha" to (T_OLD, U_OLD), then connect RTM returning a different identity -> marks alpha auth="invalid"
    repo.bindIdentity("alpha", "T_OLD", "U_OLD");
    let alphaPort = 0;
    const slackA = localSlack((req) =>
      req.method === "rtm.connect"
        ? Response.json({
            ok: true,
            self: { id: "U_OTHER" },
            team: { id: "T_OTHER" },
            url: `ws://127.0.0.1:${alphaPort}/ws`,
          })
        : undefined,
    );
    alphaPort = Number(new URL(slackA.credentials.apiBaseUrl).port);

    const slackB = localSlack();
    const hub = new SlackHub(repo);
    // Register alpha with legacy credentials (no identity at register time) so RTM triggers bindIdentity conflict
    hub.registerAccount(
      new SlackPersonalClient({
        accountId: "alpha",
        token: "mock-a",
        cookieD: "mock",
        apiBaseUrl: slackA.credentials.apiBaseUrl,
      }),
    );
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackB.credentials,
        accountId: "beta",
        teamId: "T",
        userId: "U",
      }),
    );
    await hub.startAll();

    try {
      const accounts = hub.listAccounts();
      const alphaStatus = accounts.find((a) => a.accountId === "alpha");
      expect(alphaStatus?.auth).toBe("invalid");
      expect(alphaStatus?.selfUserId).toBeNull();

      // Default resolution skips invalid alpha and picks beta
      const autoDir = join(dir, "auto");
      mkdirSync(autoDir);
      writeFileSync(
        join(autoDir, "main.ts"),
        `export default { async init(env, ctx) { await env.kv.set("ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId }); } };`,
      );
      const host = await BunWorkerHost.spawn(join(autoDir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: dir,
      });
      try {
        expect(repo.kv.get("auto", "ctx")).toEqual({ accountId: "beta", selfUserId: "U" });
      } finally {
        await host.shutdown();
      }

      // Explicit defaultAccount="alpha" fails before init
      const pinDir = join(dir, "pin-alpha");
      mkdirSync(pinDir);
      writeFileSync(
        join(pinDir, "swkr.jsonc"),
        JSON.stringify({ name: "pin-alpha", main: "main.ts", defaultAccount: "alpha" }),
      );
      writeFileSync(
        join(pinDir, "main.ts"),
        `export default { async init(env) { await env.kv.set("ran", true); } };`,
      );
      await expect(
        BunWorkerHost.spawn(join(pinDir, "main.ts"), { hub, repo, timers, homeDir: dir }),
      ).rejects.toThrow(/invalid_auth/);
      expect(repo.kv.get("pin-alpha", "ran")).toBeNull();
    } finally {
      await hub.stopAll();
      await slackA.stop();
      await slackB.stop();
      repo.db.close();
    }
  });

  test("rejects non-string RTM self.id, blocks token override in apiCall, and rejects empty accountId credentials", async () => {
    expect(
      () =>
        new SlackPersonalClient({
          accountId: "   ",
          token: "xoxc-test",
          cookieD: "xoxd-test",
        }),
    ).toThrow(/accountId/);

    let port = 0;
    const badRtm = localSlack((req) =>
      req.method === "rtm.connect"
        ? Response.json({
            ok: true,
            self: { id: 99 },
            team: { id: "T" },
            url: `ws://127.0.0.1:${port}/ws`,
          })
        : undefined,
    );
    port = Number(new URL(badRtm.credentials.apiBaseUrl).port);

    try {
      const client = new SlackPersonalClient({
        accountId: "bad",
        token: "xoxc-real",
        cookieD: "xoxd-real",
        apiBaseUrl: badRtm.credentials.apiBaseUrl,
      });
      await expect(
        client.start({
          onEvent() {},
          onConnected() {},
          onDisconnected() {},
          onAuthInvalid() {},
        }),
      ).rejects.toThrow(/valid self\.id/);

      await expect(
        client.apiCall("users.info", { user: "U1", token: "xoxc-override" }),
      ).rejects.toThrow(/token.*cannot be overridden/);
    } finally {
      await badRtm.stop();
    }
  });

  test("pins single call account across dynamic account refresh (ctx, Slack API, presence, and AI slackTools stay consistent)", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    // Mock OpenAI server that calls slack_get_unread_counts once
    const mockLlm = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { messages?: Array<{ role: string }> };
        const hasToolResult = (body.messages ?? []).some((m) => m.role === "tool");
        if (!hasToolResult) {
          return Response.json({
            id: "cmpl-1",
            object: "chat.completion",
            created: 1,
            model: "mock",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "slack_get_unread_counts", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          });
        }
        return Response.json({
          id: "cmpl-2",
          object: "chat.completion",
          created: 2,
          model: "mock",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "done" },
              finish_reason: "stop",
            },
          ],
        });
      },
    });

    // Dynamic hub simulating dev account refresh: initially A has no selfUserId so B is selected;
    // mid-call, A recovers! Everything in the running timer must stay pinned to B.
    let accounts: AccountRuntimeStatus[] = [
      { accountId: "A", connected: false, auth: "unknown", selfUserId: null },
      { accountId: "B", connected: true, auth: "valid", selfUserId: "UB" },
    ];
    const apiCalls: Array<{ accountId: string; method: string }> = [];
    const presence = new PresenceSubscriptions();

    const dynamicHub: SlackHubSurface = {
      presence,
      listAccounts: () => [...accounts],
      resolveExecutionAccount: (requested?: string, fallback?: string): ResolvedAccountContext =>
        selectExecutionAccount(accounts, { requested, fallback }),
      resolveAccountId: (requested?: string, fallback?: string): string =>
        selectExecutionAccount(accounts, { requested, fallback }).accountId,
      assertEventIdentity: (accountId: string, selfUserId: string) => {
        const resolved = selectExecutionAccount(accounts, { requested: accountId });
        if (resolved.selfUserId !== selfUserId) {
          throw new Error(`mismatch ${accountId}`);
        }
      },
      callApi: async (accountId, method) => {
        apiCalls.push({ accountId, method });
        if (method === "client.counts") {
          return { ok: true, channels: [], mpims: [], ims: [] };
        }
        return { ok: true };
      },
    };

    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "pinned-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: {
              provider: "openai-compatible",
              baseUrl: `http://127.0.0.1:${mockLlm.port}/v1`,
              apiKey: "test",
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async timer(_t, env, ctx) {
          await env.kv.set("ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId });
          // Pause briefly so test can flip account A to valid mid-execution
          await Bun.sleep(60);
          await env.slack.chat.postMessage({ channel: "C1", text: "mid" });
          await env.slack.watchPresence("U_WATCH");
          await env.kv.set("watches", await env.slack.listWatchedPresence());
          await env.ai.run({ prompt: "check unread", slackTools: true, signal: ctx.signal });
          let emptyAiErr = "";
          try {
            await env.ai.run({ prompt: "bad", slackTools: { accountId: "" }, signal: ctx.signal });
          } catch (e) {
            emptyAiErr = e instanceof Error ? e.message : String(e);
          }
          await env.kv.set("empty_ai_err", emptyAiErr);
        },
      };`,
    );

    try {
      const host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub: dynamicHub,
        repo,
        timers,
        homeDir: dir,
      });
      try {
        const timerPromise = host.dispatchTimer({
          key: "t1",
          fireAt: Date.now(),
          createdAt: Date.now(),
          payload: null,
        });
        await Bun.sleep(20);
        // Account A recovers mid-call!
        accounts = [
          { accountId: "A", connected: true, auth: "valid", selfUserId: "UA" },
          { accountId: "B", connected: true, auth: "valid", selfUserId: "UB" },
        ];
        await timerPromise;

        expect(repo.kv.get("pinned-worker", "ctx")).toEqual({
          accountId: "B",
          selfUserId: "UB",
        });
        expect(apiCalls).toEqual([
          { accountId: "B", method: "chat.postMessage" },
          { accountId: "B", method: "client.counts" },
        ]);
        expect(repo.kv.get("pinned-worker", "watches")).toEqual([
          { accountId: "B", user: "U_WATCH" },
        ]);
        expect(repo.kv.get("pinned-worker", "empty_ai_err")).toContain("Invalid slackTools.accountId");
      } finally {
        await host.shutdown();
      }
    } finally {
      await mockLlm.stop(true);
      repo.db.close();
    }
  });

  test("abort listener inside slack() preserves the event account instead of falling back to first account", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    const apiCalls: Array<{ accountId: string; method: string }> = [];
    const accounts: SelectableSlackAccount[] = [
      { accountId: "A", selfUserId: "UA", auth: "valid" },
      { accountId: "B", selfUserId: "UB", auth: "valid" },
    ];
    const hub: SlackHubSurface = {
      presence: new PresenceSubscriptions(),
      listAccounts: () =>
        accounts.map((a) => ({ accountId: a.accountId, connected: true, selfUserId: a.selfUserId })),
      resolveExecutionAccount: (requested, fallback) =>
        selectExecutionAccount(accounts, { requested, fallback }),
      resolveAccountId: (requested, fallback) =>
        selectExecutionAccount(accounts, { requested, fallback }).accountId,
      assertEventIdentity: (accountId, selfUserId) => {
        const resolved = selectExecutionAccount(accounts, { requested: accountId });
        if (resolved.selfUserId !== selfUserId) throw new Error(`mismatch ${accountId}`);
      },
      callApi: async (accountId, method) => {
        apiCalls.push({ accountId, method });
        return { ok: true };
      },
    };

    const entry = join(dir, "main.ts");
    writeFileSync(
      entry,
      `export default {
        async slack(_ev, env, ctx) {
          let abortDone;
          const aborted = new Promise((resolve) => { abortDone = resolve; });
          ctx.signal.addEventListener("abort", () => {
            void env.slack.users.info({ user: "U_ABORT" })
              .then(() => env.slack.watchPresence("U_ABORT"))
              .catch(() => {})
              .finally(() => abortDone());
          });
          await env.kv.set("entered", true);
          await aborted;
        },
      };`,
    );

    const host = await BunWorkerHost.spawn(entry, { hub, repo, timers, homeDir: dir });
    try {
      const pending = host.dispatchEvent({
        accountId: "B",
        selfUserId: "UB",
        event: { type: "message", channel: "C1", text: "hi" },
      });
      while (!repo.kv.get(host.manifest.name, "entered")) {
        await Bun.sleep(10);
      }
      host.abortActiveCalls();
      await pending;

      expect(apiCalls).toEqual([{ accountId: "B", method: "users.info" }]);
      expect(await host.activatePresence().then(() => true)).toBe(true);
    } finally {
      await host.shutdown();
      repo.db.close();
    }
  });

  test("mid-call auth invalidation fails closed instead of silently switching to another account", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    let accounts: AccountRuntimeStatus[] = [
      { accountId: "A", connected: true, auth: "valid", selfUserId: "UA" },
      { accountId: "B", connected: true, auth: "valid", selfUserId: "UB" },
    ];
    const apiCalls: Array<{ accountId: string; method: string }> = [];
    const hub: SlackHubSurface = {
      presence: new PresenceSubscriptions(),
      listAccounts: () => [...accounts],
      resolveExecutionAccount: (requested, fallback) =>
        selectExecutionAccount(accounts, { requested, fallback }),
      resolveAccountId: (requested, fallback) =>
        selectExecutionAccount(accounts, { requested, fallback }).accountId,
      assertEventIdentity: (accountId, selfUserId) => {
        const resolved = selectExecutionAccount(accounts, { requested: accountId });
        if (resolved.selfUserId !== selfUserId) throw new Error(`mismatch ${accountId}`);
      },
      callApi: async (accountId, method) => {
        apiCalls.push({ accountId, method });
        return { ok: true };
      },
    };

    const entry = join(dir, "main.ts");
    writeFileSync(
      entry,
      `export default {
        async timer(_t, env, ctx) {
          await env.kv.set("started", ctx.accountId);
          await Bun.sleep(60);
          await env.slack.chat.postMessage({ channel: "C1", text: "must-fail" });
        },
      };`,
    );

    const host = await BunWorkerHost.spawn(entry, { hub, repo, timers, homeDir: dir });
    try {
      const pending = host.dispatchTimer({
        key: "t-invalidate",
        fireAt: Date.now(),
        createdAt: Date.now(),
        payload: null,
      });
      while (!repo.kv.get(host.manifest.name, "started")) {
        await Bun.sleep(10);
      }
      // Account A becomes invalid mid-call; must NOT silently switch to B!
      accounts = [
        { accountId: "A", connected: false, auth: "invalid", selfUserId: null },
        { accountId: "B", connected: true, auth: "valid", selfUserId: "UB" },
      ];
      await expect(pending).rejects.toThrow(/invalid_auth/);
      expect(apiCalls).toEqual([]);
    } finally {
      await host.shutdown();
      repo.db.close();
    }
  });

  test("DaemonIpcClient drops invalid LiveEvent with null selfUserId and dispatchEvent rejects it at runtime", async () => {
    const dir = makeTempDir();
    const sock = join(dir, "old-daemon.sock");
    const fakeDaemon = Bun.serve({
      unix: sock,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/dev/events") {
          const payload = [
            JSON.stringify({
              accountId: "work",
              selfUserId: null,
              event: { type: "message", channel: "C1", user: "U1", text: "self" },
            }),
            JSON.stringify({
              accountId: "work",
              selfUserId: "U1",
              event: { type: "message", channel: "C1", user: "U2", text: "valid" },
            }),
          ].join("\n") + "\n";
          return new Response(payload, { headers: { "content-type": "application/x-ndjson" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);
    const slack = localSlack();
    const hub = new SlackHub(repo);
    hub.registerAccount(slack.client);
    const entry = join(dir, "main.ts");
    writeFileSync(entry, `export default { async slack() {} };`);

    try {
      const ipc = new DaemonIpcClient(sock);
      const received: Array<{ accountId: string; selfUserId: string; text: unknown }> = [];
      const ok = await ipc.streamDevEvents({ sessionId: "s1" }, (ev) => {
        received.push({ accountId: ev.accountId, selfUserId: ev.selfUserId, text: ev.event.text });
      });
      expect(ok).toBe(true);
      expect(received).toEqual([{ accountId: "work", selfUserId: "U1", text: "valid" }]);

      const host = await BunWorkerHost.spawn(entry, { hub, repo, timers, homeDir: dir });
      try {
        await expect(
          host.dispatchEvent({
            accountId: "work",
            selfUserId: null as unknown as string,
            event: { type: "message" },
          }),
        ).rejects.toThrow(/Invalid Slack event/);
      } finally {
        await host.shutdown();
      }
    } finally {
      await fakeDaemon.stop(true);
      await slack.stop();
      repo.db.close();
    }
  });

  test("startup invalid_auth before hub.startAll marks account invalid so next worker skips it, and late RTM hello cannot resurrect it", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    let alphaPort = 0;
    const slackA = localSlack(
      (req) => {
        if (req.method === "rtm.connect") {
          return Response.json({
            ok: true,
            self: { id: "UA" },
            team: { id: "TA" },
            url: `ws://127.0.0.1:${alphaPort}/ws`,
          });
        }
        if (req.method === "users.info") {
          return Response.json({ ok: false, error: "token_revoked" });
        }
        return undefined;
      },
      { autoHello: false },
    );
    alphaPort = Number(new URL(slackA.credentials.apiBaseUrl).port);

    const slackB = localSlack();
    const hub = new SlackHub(repo);
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackA.credentials,
        accountId: "alpha",
        teamId: "TA",
        userId: "UA",
      }),
    );
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackB.credentials,
        accountId: "beta",
        teamId: "T",
        userId: "U",
      }),
    );

    const w1Dir = join(dir, "w1");
    const w2Dir = join(dir, "w2");
    mkdirSync(w1Dir);
    mkdirSync(w2Dir);
    writeFileSync(
      join(w1Dir, "main.ts"),
      `export default { async init(env) { await env.slack.users.info({ user: "U1" }); } };`,
    );
    writeFileSync(
      join(w2Dir, "main.ts"),
      `export default { async init(env, ctx) { await env.kv.set("ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId }); } };`,
    );

    try {
      // 1. Before hub.startAll(), w1 init hits token_revoked on alpha -> Hub marks alpha invalid immediately!
      await expect(
        BunWorkerHost.spawn(join(w1Dir, "main.ts"), { hub, repo, timers, homeDir: dir }),
      ).rejects.toThrow(/token_revoked/);
      // Subsequent hub.startAll() must skip invalid alpha and preserve original `token_revoked` reason!
      await hub.startAll();
      const alphaAfterInit = hub.listAccounts().find((a) => a.accountId === "alpha");
      expect(alphaAfterInit?.auth).toBe("invalid");
      expect(alphaAfterInit?.selfUserId).toBeNull();
      expect(alphaAfterInit?.lastError).toContain("token_revoked");

      // 2. w2 skips invalid alpha and activates cleanly on beta
      const host2 = await BunWorkerHost.spawn(join(w2Dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: dir,
      });
      try {
        expect(repo.kv.get("w2", "ctx")).toEqual({ accountId: "beta", selfUserId: "U" });
      } finally {
        await host2.shutdown();
      }

      // 3. Separate hub: late WebSocket `hello` after mid-connect invalid_auth must NOT resurrect account!
      const repo2 = new SlackWorkersRepository(openDatabase(":memory:"));
      const hub2 = new SlackHub(repo2);
      hub2.registerAccount(
        new SlackPersonalClient({
          ...slackA.credentials,
          accountId: "alpha",
          teamId: "TA",
          userId: "UA",
        }),
      );
      const startPromise = hub2.startAll();
      // Wait for WS open (autoHello=false so hello hasn't been sent yet)
      while (slackA.sockets.size === 0) await Bun.sleep(10);
      await expect(hub2.callApi("alpha", "users.info", { user: "U1" })).rejects.toThrow(
        /token_revoked/,
      );
      // Now send late `hello` frame
      slackA.send({ type: "hello" });
      await startPromise;
      const alphaStatus2 = hub2.listAccounts().find((a) => a.accountId === "alpha");
      expect(alphaStatus2?.auth).toBe("invalid");
      expect(alphaStatus2?.selfUserId).toBeNull();
      // Handshake close must preserve original auth failure reason and not schedule reconnect retries.
      expect(alphaStatus2?.lastError).toContain("token_revoked");
      expect(alphaStatus2?.lastError).not.toContain("ws closed");
      expect((hub2 as unknown as { retries: Map<string, unknown> }).retries.size).toBe(0);
      await hub2.stopAll();
      repo2.db.close();
    } finally {
      await hub.stopAll();
      await slackA.stop();
      await slackB.stop();
      repo.db.close();
    }
  });

  test("queued writes and HTTP 429 retries abort before sending after auth invalidation, and token override blocks before onSend", async () => {
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    let postAttempts = 0;
    const slack = localSlack((req) => {
      if (req.method === "chat.postMessage") {
        postAttempts++;
        if (postAttempts === 1) {
          return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
        }
        return Response.json({ ok: true, ts: "1.0" });
      }
      if (req.method === "users.info") {
        return Response.json({ ok: false, error: "invalid_auth" });
      }
      return undefined;
    });

    const hub = new SlackHub(repo, { writeMinIntervalMs: 0 });
    hub.registerAccount(slack.client);

    try {
      // 1. Token override (both string and null) rejects BEFORE onSend (never marks write outcome unknown!)
      let onSendCalled = 0;
      await expect(
        hub.callApi(
          "work",
          "chat.postMessage",
          { channel: "C1", text: "hi", token: "xoxc-other" },
          {
            onSend: () => {
              onSendCalled++;
              return () => {};
            },
          },
        ),
      ).rejects.toThrow(/token.*cannot be overridden/);
      await expect(
        hub.callApi(
          "work",
          "chat.postMessage",
          { channel: "C1", text: "hi", token: null },
          {
            onSend: () => {
              onSendCalled++;
              return () => {};
            },
          },
        ),
      ).rejects.toThrow(/token.*cannot be overridden/);
      expect(onSendCalled).toBe(0);
      expect(postAttempts).toBe(0);

      // 2. Write hits 429 and waits; meanwhile read invalidates auth -> 429 retry must NOT send a 2nd HTTP request!
      const writeSendStatuses: string[] = [];
      const writePromise = hub.callApi(
        "work",
        "chat.postMessage",
        { channel: "C1", text: "retry-me" },
        {
          onSend: () => (s) => writeSendStatuses.push(s),
        },
      );
      while (postAttempts < 1) await Bun.sleep(10);
      await expect(hub.callApi("work", "users.info", { user: "U1" })).rejects.toThrow(
        /invalid_auth/,
      );
      await expect(writePromise).rejects.toThrow(/invalid_auth/);
      expect(postAttempts).toBe(1);
      expect(writeSendStatuses).toEqual(["rejected"]);

      // 3. setDevPresenceUsers rejects adding watches on an invalid account, while allowing clear (empty array)
      hub.openDevPresenceSession("dev-1");
      await expect(hub.setDevPresenceUsers("dev-1", "work", ["U1"])).rejects.toThrow(/invalid_auth/);
      await expect(hub.setDevPresenceUsers("dev-1", "work", [])).resolves.toBeUndefined();
    } finally {
      await hub.stopAll();
      await slack.stop();
      repo.db.close();
    }
  });

  test("dispatchEvent extracts prototype getters explicitly and spawn re-checks account after getExtraSecrets", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);

    let accounts: AccountRuntimeStatus[] = [
      { accountId: "A", connected: true, auth: "valid", selfUserId: "UA" },
      { accountId: "B", connected: true, auth: "valid", selfUserId: "UB" },
    ];
    const hub: SlackHubSurface = {
      presence: new PresenceSubscriptions(),
      listAccounts: () => [...accounts],
      resolveExecutionAccount: (requested, fallback) =>
        selectExecutionAccount(accounts, { requested, fallback }),
      resolveAccountId: (requested, fallback) =>
        selectExecutionAccount(accounts, { requested, fallback }).accountId,
      assertEventIdentity: (accountId, selfUserId) => {
        const resolved = selectExecutionAccount(accounts, { requested: accountId });
        if (resolved.selfUserId !== selfUserId) throw new Error(`mismatch ${accountId}`);
      },
      callApi: async () => ({ ok: true }),
    };

    const entry = join(dir, "main.ts");
    writeFileSync(
      entry,
      `export default {
        async init(env, ctx) {
          await env.kv.set("init_ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId });
        },
        async slack(ev, env, ctx) {
          await env.kv.set("slack_ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId, type: ev.type });
        },
      };`,
    );

    try {
      // 1. Account A invalidates while waiting for getExtraSecrets() -> spawn must see latest snapshot (select B)!
      const host = await BunWorkerHost.spawn(entry, {
        hub,
        repo,
        timers,
        homeDir: dir,
        getExtraSecrets: async () => {
          accounts = [
            { accountId: "A", connected: false, auth: "invalid", selfUserId: null },
            { accountId: "B", connected: true, auth: "valid", selfUserId: "UB" },
          ];
          return {};
        },
      });
      try {
        expect(repo.kv.get(host.manifest.name, "init_ctx")).toEqual({
          accountId: "B",
          selfUserId: "UB",
        });

        // 2. Prototype getter envelope + extra top-level `type` must NOT lose accountId/selfUserId or clobber message type!
        class EventEnvelope {
          type = "hijack";
          get accountId() {
            return "B";
          }
          get selfUserId() {
            return "UB";
          }
          event = { type: "message", channel: "C1", user: "U2", text: "hi" };
        }
        await host.dispatchEvent(new EventEnvelope() as unknown as import("../src/slack/event.ts").LiveEvent);
        expect(repo.kv.get(host.manifest.name, "slack_ctx")).toEqual({
          accountId: "B",
          selfUserId: "UB",
          type: "message",
        });
      } finally {
        await host.shutdown();
      }
    } finally {
      repo.db.close();
    }
  });

  test("CLI rejects enable and reload against an older daemon missing account-ctx-v1 without unpausing the worker", async () => {
    const home = makeTempDir("swkr-cap-cli-");
    const workersDir = join(home, "workers");
    const dbPath = join(home, "data", "swkr.db");
    const sock = join(home, "run", "swkr.sock");
    mkdirSync(join(workersDir, "sample"), { recursive: true });
    mkdirSync(join(home, "run"), { recursive: true });
    writeFileSync(join(workersDir, "sample", "main.js"), "export default { slack() {} };");
    writeFileSync(
      join(workersDir, "sample", "meta.json"),
      JSON.stringify({ name: "sample", bundleSha256: "0".repeat(64) }),
    );
    const repo = new SlackWorkersRepository(openDatabase(dbPath));
    repo.setPaused("sample", true);
    repo.db.close();

    const oldDaemon = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/health") {
          return Response.json({
            ok: true,
            pid: process.pid,
            state: "ready",
            protocolVersion: 1,
            version: "0.1.0-alpha.4",
            buildId: "source",
            capabilities: ["ai-v1", "db-v1", "fetch-v1"],
          });
        }
        return Response.json({
          homeDir: home,
          dbPath,
          workersDir,
          accounts: [],
          workers: [],
          state: "ready",
          pid: process.pid,
          startedAt: Date.now(),
          uptimeMs: 1,
          protocolVersion: 1,
          version: "0.1.0-alpha.4",
          buildId: "source",
        });
      },
    });

    const runCli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
        env: { ...process.env, HOME: home, SWKR_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, out, err };
    };

    try {
      const enableRes = await runCli("enable", "sample");
      expect(enableRes.code).toBe(1);
      expect(enableRes.err).toContain("account-ctx-v1");
      // Worker must remain paused after rejected enable!
      const verifyRepo = new SlackWorkersRepository(openDatabase(dbPath));
      try {
        expect(verifyRepo.isPaused("sample")).toBe(true);
      } finally {
        verifyRepo.db.close();
      }

      const reloadRes = await runCli("reload", "sample");
      expect(reloadRes.code).toBe(1);
      expect(reloadRes.err).toContain("account-ctx-v1");
    } finally {
      await oldDaemon.stop(true);
    }
  });

  test("unverified legacy account cannot callApi or add dev presence, dispatchEvent rejects mismatched identity, and failed presence sync rolls back", async () => {
    const dir = makeTempDir();
    const repo = new SlackWorkersRepository(openDatabase(":memory:"));
    const timers = new TimerScheduler(repo);
    const slackLegacy = localSlack();
    const slackValid = localSlack();
    const hub = new SlackHub(repo);

    hub.registerAccount(
      new SlackPersonalClient({
        accountId: "legacy",
        token: "mock-legacy",
        cookieD: "mock",
        apiBaseUrl: slackLegacy.credentials.apiBaseUrl,
      }),
    );
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackValid.credentials,
        accountId: "valid",
        teamId: "T_V",
        userId: "U_V",
      }),
    );

    const entry = join(dir, "main.ts");
    writeFileSync(entry, `export default { async slack() {} };`);

    try {
      // 1. Direct Hub callApi & setDevPresenceUsers reject unverified legacy account before any HTTP call
      await expect(
        hub.callApi("legacy", "chat.postMessage", { channel: "C1", text: "nope" }),
      ).rejects.toThrow(/verified selfUserId/);
      expect(slackLegacy.requests).toHaveLength(0);

      hub.openDevPresenceSession("dev-legacy");
      await expect(hub.setDevPresenceUsers("dev-legacy", "legacy", ["U1"])).rejects.toThrow(
        /verified selfUserId/,
      );
      // Clearing presence still succeeds cleanly
      await expect(hub.setDevPresenceUsers("dev-legacy", "legacy", [])).resolves.toBeUndefined();

      // 2. dispatchEvent rejects mismatched (accountId, selfUserId)
      const host = await BunWorkerHost.spawn(entry, { hub, repo, timers, homeDir: dir });
      try {
        await expect(
          host.dispatchEvent({
            accountId: "valid",
            selfUserId: "U_WRONG",
            event: { type: "message", channel: "C1", user: "U_V", text: "self" },
          }),
        ).rejects.toThrow(/does not match account/);
      } finally {
        await host.shutdown();
      }

      // 3. Concurrent presence updates serialize cleanly: failed first U1 fails second U1 too and never leaks U1 into U2 sync
      const sentSnapshots: string[][] = [];
      let failAttempts = 2;
      const presence = new PresenceSubscriptions(async (_accountId, users) => {
        await Bun.sleep(10);
        if (failAttempts > 0) {
          failAttempts--;
          throw new SlackAuthError("invalid_auth");
        }
        sentSnapshots.push(users);
      });
      const watches = new Map<string, Set<string>>();
      await presence.replace(undefined, watches);
      const settled = await Promise.allSettled([
        presence.update(watches, "valid", "U1", true),
        presence.update(watches, "valid", "U1", true),
        presence.update(watches, "valid", "U2", true),
      ]);
      expect(settled.map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
      expect(sentSnapshots).toEqual([["U2"]]);
      expect(presence.list(watches)).toEqual([{ accountId: "valid", user: "U2" }]);

      // 4. Real DaemonIpcServer /dev/presence/sync + DaemonIpcClient reconstructs SlackAuthError with code
      const ipcHome = makeTempDir("swkr-ipc-auth-");
      const config = loadConfig({
        homeDir: ipcHome,
        dbPath: ":memory:",
        http: false,
      });
      const authFailSlack = localSlack((req) =>
        req.method === "users.info"
          ? Response.json({ ok: false, error: "invalid_auth" })
          : undefined,
      );
      const container = new SlackWorkersContainer({
        config,
        clients: [authFailSlack.client],
      });
      const ipcServer = new DaemonIpcServer({
        socketPath: config.socketPath,
        container,
        getState: () => "ready",
      });
      await ipcServer.start();
      try {
        await expect(container.hub.callApi("work", "users.info", { user: "U1" })).rejects.toThrow(
          /invalid_auth/,
        );
        container.hub.openDevPresenceSession("s1");
        const ipc = new DaemonIpcClient(config.socketPath);
        let caught: unknown;
        try {
          await ipc.syncDevPresence("s1", "work", ["U_W"]);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(SlackAuthError);
        expect((caught as SlackAuthError).code).toBe("invalid_auth");
      } finally {
        ipcServer.stop();
        await container.stop();
        await authFailSlack.stop();
      }
    } finally {
      await slackLegacy.stop();
      await slackValid.stop();
      repo.db.close();
    }
  });
});
