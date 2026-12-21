import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { SlackWorkersContainer } from "../src/container.ts";
import { SlackPersonalClient } from "../src/slack/index.ts";
import { localSlack, until } from "./local-slack.ts";

function workspace() {
  const homeDir = mkdtempSync(join(tmpdir(), "swkr-live-"));
  const config = loadConfig({ homeDir, http: { port: 0 } });
  function add(name: string, source: string, options = {}) {
    const dir = join(config.workersDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.ts"), source);
    writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ name, ...options }));
  }
  return { config, add, cleanup: () => rmSync(homeDir, { recursive: true, force: true }) };
}

test("timer and cron handlers log explicit messages and failures only", async () => {
  const { config, add, cleanup } = workspace();
  add(
    "jobs",
    `export default {
    async timer(ev, env) {
      if (ev.key === "unsafe") await env.slack.apiCall("../bad", {});
      else env.log.info("timer ran");
    },
    scheduled(ev, env) {
      if (ev.cron === "@hourly") throw new Error("cron failed");
      env.log.info("cron ran");
    }
  }`,
    { triggers: { crons: ["* * * * *", "@hourly"] } },
  );
  const local = localSlack();
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  const { repo, timers, cron, loader } = container;
  try {
    await loader.loadDirectory(config.workersDir);
    repo.timers.upsert("jobs", "ok", 1, null);
    repo.timers.upsert("jobs", "unsafe", 2, null);
    expect(await timers.tick()).toBe(2);
    await timers.stop();
    await cron.tick(new Date(2026, 0, 1, 12, 0));
    expect(repo.timers.listStored()).toEqual([]);
    const logs = repo.logs.list();
    expect(logs).toHaveLength(4);
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "info", source: "worker", message: "timer ran" }),
        expect.objectContaining({ level: "info", source: "worker", message: "cron ran" }),
        expect.objectContaining({
          level: "error",
          source: "timer:unsafe",
          message: expect.stringContaining("Invalid Slack method"),
        }),
        expect.objectContaining({
          level: "error",
          source: "cron:@hourly",
          message: expect.stringContaining("cron failed"),
        }),
      ]),
    );
  } finally {
    await container.stop();
    await local.stop();
    cleanup();
  }
});

test("a failing dev listener cannot interrupt the same broadcast to other sessions", async () => {
  const { config, cleanup } = workspace();
  const local = localSlack();
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  const received: string[] = [];
  const unsubscribe = container.onEvent(() => {
    unsubscribe();
    throw new Error("dev stream closed");
  });
  container.onEvent(({ event }) => received.push(event.type));
  try {
    await container.start();
    local.send({ type: "first" });
    local.send({ type: "second" });
    await until(() => received.includes("second"));
    expect(received).toEqual(["first", "second"]);
  } finally {
    await container.stop();
    await local.stop();
    cleanup();
  }
});

test("native events and frozen context cross real Worker threads, presence watches request frames without filtering", async () => {
  const { config, add, cleanup } = workspace();
  const local = localSlack();
  const source = `export default {
    async init(env) {
      if (env.workerName === "watcher") await env.slack.watchPresence("U1");
    },
    async slack(ev, env, ctx) {
      if (ev.type === "clear_watches") {
        await env.kv.set("watches", await env.slack.listWatchedPresence());
        await env.slack.unwatchPresence("U1");
        await env.kv.set("after", await env.slack.listWatchedPresence());
        return;
      }
      await env.kv.set(ev.type, {
        ev, account: ctx.accountId, self: ctx.selfUserId,
        frozen: Object.isFrozen(ctx), aborted: ctx.signal.aborted
      });
      ctx.waitUntil(Bun.sleep(10).then(() => env.kv.set("background", ctx.accountId)));
    }
  }`;
  add("watcher", source);
  add("peer", source);
  add("timer-only", "export default { timer() {} }");
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  const { repo } = container;
  try {
    await container.start();
    await until(() => local.frames.length > 0);
    expect(local.frames).toEqual([{ type: "presence_sub", ids: ["U1"] }]);
    const events = [
      { type: "presence_change", users: ["U1", "U2"], presence: "active" },
      {
        type: "message",
        subtype: "message_changed",
        channel: "C",
        event_ts: "1.2",
        message: { user: "U", ts: "1.1", thread_ts: "1.0", text: "edited" },
      },
      { type: "custom_rtm", private_payload: [1, 2] },
    ];
    for (const ev of events) local.send(ev);
    for (const name of ["watcher", "peer"]) {
      await until(() => repo.kv.list(name).length === 4);
      for (const ev of events) {
        expect(repo.kv.get(name, ev.type)).toEqual({
          ev,
          account: "work",
          self: "U",
          frozen: true,
          aborted: false,
        });
      }
      expect(repo.kv.get(name, "background")).toBe("work");
    }
    expect(repo.logs.list()).toEqual([]);
    local.send({ type: "clear_watches" });
    await until(
      () =>
        local.frames.length === 2 &&
        ["watcher", "peer"].every((name) => repo.kv.get(name, "after") !== null),
    );
    expect(repo.kv.get("watcher", "watches")).toEqual([{ accountId: "work", user: "U1" }]);
    expect(repo.kv.get("peer", "watches")).toEqual([]);
    expect(repo.kv.get("watcher", "after")).toEqual([]);
    expect(local.frames[1]).toEqual({ type: "presence_sub", ids: [] });
  } finally {
    await container.stop();
    await local.stop();
    cleanup();
  }
});

test("presence is scoped by account and a restart only restores watches registered in init", async () => {
  const { config, add, cleanup } = workspace();
  const work = localSlack();
  const personal = localSlack();
  const clients = [
    work.client,
    new SlackPersonalClient({ ...personal.credentials, accountId: "personal" }),
  ];
  add(
    "presence",
    `export default {
    async init(env) {
      await env.slack.account("work").watchPresence("B");
      await env.slack.account("personal").watchPresence("A");
      await env.kv.set("initial", await env.slack.listWatchedPresence());
    },
    async slack(ev, env) {
      await env.slack.watchPresence("C");
      await env.kv.set("event", await env.slack.listWatchedPresence());
    }
  }`,
  );
  let container = new SlackWorkersContainer({ config, clients });
  try {
    await container.start();
    await until(() => work.frames.length > 0 && personal.frames.length > 0);
    expect(work.frames).toEqual([{ type: "presence_sub", ids: ["B"] }]);
    expect(personal.frames).toEqual([{ type: "presence_sub", ids: ["A"] }]);
    personal.send({ type: "message", channel: "C1" });
    await until(
      () => container.repo.kv.get("presence", "event") !== null && personal.frames.length === 2,
    );
    expect(container.repo.kv.get("presence", "event")).toEqual([
      { accountId: "personal", user: "A" },
      { accountId: "personal", user: "C" },
    ]);
    expect(personal.frames[1]).toEqual({ type: "presence_sub", ids: ["A", "C"] });
    expect(work.frames).toHaveLength(1);
    await container.stop();
    container = new SlackWorkersContainer({ config, clients });
    await container.start();
    await until(
      () =>
        JSON.stringify(personal.frames.at(-1)) ===
        JSON.stringify({ type: "presence_sub", ids: ["A"] }),
    );
    expect(container.repo.kv.get("presence", "initial")).toEqual([
      { accountId: "personal", user: "A" },
      { accountId: "work", user: "B" },
    ]);
  } finally {
    await container.stop();
    await work.stop();
    await personal.stop();
    cleanup();
  }
});

test("event account overrides configured default across awaits, explicit account wins, timer and cron use config", async () => {
  const { config, add, cleanup } = workspace();
  const work = localSlack();
  const personal = localSlack();
  const container = new SlackWorkersContainer({
    config,
    clients: [
      work.client,
      new SlackPersonalClient({ ...personal.credentials, accountId: "personal" }),
    ],
  });
  // Pick a different minute so the live scheduler will not fire this cron at startup.
  const scheduled = new Date(Date.now() + 10 * 60_000);
  scheduled.setSeconds(0, 0);
  const cron = `${scheduled.getMinutes()} * * * *`;
  add(
    "router",
    `export default {
    async slack(ev, env, ctx) {
      await Bun.sleep(10);
      await env.slack.chat.postMessage({ channel: "C", text: ctx.accountId });
      await env.slack.account("personal").users.info({ user: "U" });
      await env.timers.set(ctx.accountId, { delayMs: 0, payload: ev.type });
    },
    async timer(t, env) { await env.slack.reactions.add({ name: t.payload }); },
    async scheduled(controller, env) {
      await env.kv.set("cron", [controller, env.vars.VALUE, env.vars.REGION]);
      await env.slack.users.profile.set({ profile: { status_text: "scheduled" } });
    }
  }`,
    {
      defaultAccount: "work",
      vars: { VALUE: "public", REGION: "CN" },
      triggers: { crons: [cron] },
    },
  );
  container.repo.secrets.set("router", "VALUE", "secret");
  try {
    await container.start();
    work.send({ type: "message", channel: "C" });
    await until(() => work.requests.some((r) => r.method === "reactions.add"));
    personal.send({ type: "message", channel: "C" });
    await until(
      () =>
        work.requests.filter((r) => r.method === "reactions.add").length === 2 &&
        container.repo.timers.list("router").length === 0,
    );
    await container.cron.tick(scheduled);
    expect(container.repo.kv.get("router", "cron")).toEqual([
      { cron, scheduledTime: scheduled.getTime() },
      "secret",
      "CN",
    ]);
    expect(work.requests.map((r) => r.method)).toEqual([
      "rtm.connect",
      "chat.postMessage",
      "reactions.add",
      "reactions.add",
      "users.profile.set",
    ]);
    expect(work.requests[1]!.params.get("text")).toBe("work");
    expect(personal.requests.find((r) => r.method === "chat.postMessage")?.params.get("text")).toBe(
      "personal",
    );
    expect(personal.requests.some((r) => r.method === "users.info")).toBe(true);
    expect(container.repo.timers.list("router")).toHaveLength(0);
  } finally {
    await container.stop();
    await work.stop();
    await personal.stop();
    cleanup();
  }
});

test("HTTP 429 crosses RPC without spending business retry budget, blocked or ambiguous writes never retry", async () => {
  const { config, add, cleanup } = workspace();
  const reads: number[] = [];
  const local = localSlack(({ method }) => {
    if (method === "chat.update") return new Response(null, { status: 503 });
    if (method !== "users.info") return;
    reads.push(Date.now());
    if (reads.length === 1)
      return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
  });
  add(
    "retry",
    `let count = 0;
    export default { async slack(ev, env) {
      if (ev.text === "invalid") return env.slack.apiCall("../bad");
      if (ev.text === "write") return env.slack.chat.update({ channel: ev.channel });
      count++;
      await env.slack.users.info({ user: "U" });
      if (count === 2) throw new Error("transient");
      await env.kv.set("attempts", count);
    } }`,
    { retry: { maxRetries: 1, backoffMs: 10 } },
  );
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  try {
    await container.start();
    for (const text of ["read", "invalid", "write"])
      local.send({ type: "message", channel: "C", text });
    await until(() => container.repo.logs.list().length >= 2);
    expect(container.repo.logs.list()).toHaveLength(2);
    expect(container.repo.kv.get("retry", "attempts")).toBe(3);
    expect(reads[1]! - reads[0]!).toBeGreaterThanOrEqual(990);
    const errors = container.repo.logs.list().map((r) => r.message);
    expect(errors[0]).toContain("Invalid Slack method");
    expect(errors[1]).toContain("Check Slack write outcome");
    expect(local.requests.filter((r) => r.method === "chat.update")).toHaveLength(1);
    expect(local.requests.some((r) => r.method === "../bad")).toBe(false);
  } finally {
    await container.stop();
    await local.stop();
    cleanup();
  }
});

test("env.slack.client.counts calls client.counts and configured timeoutMs governs handlers and timer leases", async () => {
  const { config, add, cleanup } = workspace();
  const local = localSlack(({ method }) => {
    if (method === "client.counts") {
      return Response.json({
        ok: true,
        channels: [{ id: "C1", has_unreads: true, mention_count: 1, latest: "10.0" }],
        ims: [{ id: "D1", has_unreads: true, dm_count: 2 }],
      });
    }
  });
  add(
    "counts-and-timeout",
    `export default {
      async slack(ev, env, ctx) {
        if (ev.text === "counts") {
          const direct = await env.slack.client.counts({ thread_count_by_last_read: true });
          const scoped = await env.slack.account(ctx.accountId).client.counts();
          await env.slack.conversations.mark({ channel: "C1", ts: "10.0" });
          await env.kv.set("counts", {
            channel: direct.channels?.[0]?.id,
            dmCount: scoped.ims?.[0]?.dm_count,
          });
          return;
        }
        if (ev.text === "slow") {
          await Bun.sleep(500);
        }
      },
      async timer() {
        await Bun.sleep(500);
      },
      async scheduled() {
        await Bun.sleep(500);
      },
    }`,
    {
      timeoutMs: 80,
      retry: { maxRetries: 0 },
      triggers: { crons: ["* * * * *"] },
    },
  );
  add(
    "long-lease",
    `export default {
      async timer() {
        await Bun.sleep(150);
      },
    }`,
    { timeoutMs: 120_000 },
  );
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  try {
    await container.start();

    local.send({ type: "message", channel: "C", text: "counts" });
    await until(() => container.repo.kv.get("counts-and-timeout", "counts") !== null);
    expect(container.repo.kv.get("counts-and-timeout", "counts")).toEqual({
      channel: "C1",
      dmCount: 2,
    });
    const countReq = local.requests.find((r) => r.method === "client.counts");
    expect(countReq?.params.get("thread_count_by_last_read")).toBe("true");
    const markReq = local.requests.find((r) => r.method === "conversations.mark");
    expect(markReq?.params.get("channel")).toBe("C1");
    expect(markReq?.params.get("ts")).toBe("10.0");

    local.send({ type: "message", channel: "C", text: "slow" });
    await until(() =>
      container.repo.logs
        .list({ workerName: "counts-and-timeout" })
        .some((r) => r.source === "slack:message"),
    );

    container.repo.timers.upsert("counts-and-timeout", "slow-timer", 1, null);
    await container.timers.tick();
    await until(() =>
      container.repo.logs
        .list({ workerName: "counts-and-timeout" })
        .some((r) => r.source === "timer:slow-timer"),
    );

    await container.cron.tick(new Date(2026, 0, 1, 12, 0));

    const timeoutLogs = container.repo.logs.list({ workerName: "counts-and-timeout" });
    expect(timeoutLogs.map((r) => r.source).sort()).toEqual([
      "cron:* * * * *",
      "slack:message",
      "timer:slow-timer",
    ]);
    for (const log of timeoutLogs) {
      expect(log.message).toContain("timed out after 80ms");
    }

    // A Worker with timeoutMs > 60s gets a correspondingly extended SQLite timer lease.
    const beforeClaim = Date.now();
    container.repo.timers.upsert("long-lease", "batch", 1, null);
    const claimed = await container.timers.tick();
    expect(claimed).toBe(1);
    const leaseRow = container.db
      .query<{ lease_until: number }, []>(
        "SELECT lease_until FROM worker_timers WHERE worker_name = 'long-lease' AND key = 'batch'",
      )
      .get();
    expect(leaseRow).not.toBeNull();
    expect(leaseRow!.lease_until - beforeClaim).toBeGreaterThanOrEqual(145_000);
  } finally {
    await container.stop();
    await local.stop();
    cleanup();
  }
});

test("Echo replies once on the configured account and channel, even with two listeners", async () => {
  const { config, add, cleanup } = workspace();
  const source = await Bun.file(join(import.meta.dir, "../examples/echo/main.ts")).text();
  add("echo", source, { vars: { ACCOUNT: "work", CHANNEL: "C" } });
  add("unconfigured", source);
  let workPort = 0;
  const work = localSlack((req) =>
    req.method === "rtm.connect"
      ? Response.json({
          ok: true,
          self: { id: "A" },
          team: { id: "T_WORK" },
          url: `ws://127.0.0.1:${workPort}/ws`,
        })
      : undefined,
  );
  workPort = Number(new URL(work.credentials.apiBaseUrl).port);
  let otherPort = 0;
  const other = localSlack((req) =>
    req.method === "rtm.connect"
      ? Response.json({
          ok: true,
          self: { id: "B" },
          team: { id: "T_OTHER" },
          url: `ws://127.0.0.1:${otherPort}/ws`,
        })
      : undefined,
  );
  otherPort = Number(new URL(other.credentials.apiBaseUrl).port);
  const container = new SlackWorkersContainer({
    config,
    clients: [
      new SlackPersonalClient({ ...work.credentials, teamId: "T_WORK", userId: "A" }),
      new SlackPersonalClient({
        ...other.credentials,
        accountId: "other",
        teamId: "T_OTHER",
        userId: "B",
      }),
    ],
  });
  try {
    await container.start();
    const event = { type: "message", channel: "C", user: "B", text: "Hi", thread_ts: "1" };
    for (const worker of container.loader.listWorkers()) {
      await worker.dispatchEvent({
        accountId: "work",
        selfUserId: "A",
        event: { ...event, channel: "D" },
      });
      await worker.dispatchEvent({ accountId: "work", selfUserId: "A", event });
      const reply = { ...event, user: "A", text: "🔊 Hi" };
      await worker.dispatchEvent({ accountId: "work", selfUserId: "A", event: reply });
      await worker.dispatchEvent({ accountId: "other", selfUserId: "B", event: reply });
    }
    const posts = work.requests.filter((r) => r.method === "chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.params.get("text")).toBe("🔊 Hi");
    expect(posts[0]!.params.get("thread_ts")).toBe("1");
    expect(other.requests.some((r) => r.method.startsWith("chat."))).toBe(false);
  } finally {
    await container.stop();
    await work.stop();
    await other.stop();
    cleanup();
  }
});

test("shutdown aborts in-flight slack and timer ctx.signal without waiting for timeoutMs", async () => {
  const { config, add, cleanup } = workspace();
  const local = localSlack();
  add(
    "abortable",
    `export default {
      async slack(_ev, env, ctx) {
        await env.kv.set("slack_started", true);
        await new Promise((resolve) => {
          if (ctx.signal.aborted) return resolve(undefined);
          ctx.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        });
        await env.kv.set("slack_aborted", ctx.signal.aborted);
      },
      async timer(_t, env, ctx) {
        await env.kv.set("timer_started", true);
        await new Promise((resolve) => {
          if (ctx.signal.aborted) return resolve(undefined);
          ctx.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        });
        await env.kv.set("timer_aborted", ctx.signal.aborted);
      }
    }`,
    { timeoutMs: 30_000 },
  );
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  try {
    await container.start();
    container.repo.timers.upsert("abortable", "hold", Date.now() - 10, null);
    await container.timers.tick();
    local.send({ type: "message", channel: "C1", text: "hold" });
    await until(
      () =>
        container.repo.kv.get("abortable", "slack_started") === true &&
        container.repo.kv.get("abortable", "timer_started") === true,
    );
    const stopStart = Date.now();
    await container.stop();
    expect(Date.now() - stopStart).toBeLessThan(3_000);
  } finally {
    await container.stop().catch(() => {});
    await local.stop();
    cleanup();
  }
});

test("unexpected Worker thread exit rejects pending calls and clears presence watches", async () => {
  const { config, add, cleanup } = workspace();
  const local = localSlack();
  add(
    "crasher",
    `export default {
      async init(env) {
        await env.slack.watchPresence("U_CRASH");
      },
      async slack() {
        setTimeout(() => close(), 10);
        await new Promise(() => {});
      }
    }`,
    { timeoutMs: 30_000 },
  );
  const container = new SlackWorkersContainer({ config, clients: [local.client] });
  try {
    await container.start();
    await until(() => local.frames.length > 0);
    expect(local.frames[0]).toEqual({ type: "presence_sub", ids: ["U_CRASH"] });
    const worker = container.loader.listWorkers()[0]!;
    const start = Date.now();
    await expect(
      worker.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", text: "boom" },
      }),
    ).rejects.toThrow(/exited unexpectedly/);
    expect(Date.now() - start).toBeLessThan(3_000);
    await expect(
      worker.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", text: "after" },
      }),
    ).rejects.toThrow(/closed/);
    await until(() => local.frames.length >= 2);
    expect(local.frames.at(-1)).toEqual({ type: "presence_sub", ids: [] });
  } finally {
    await container.stop();
    await local.stop();
    cleanup();
  }
});
