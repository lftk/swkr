import { expect, test } from "bun:test";
import { until } from "./local-slack.ts";
import { extractManifest, type SlackWorker } from "../src/sdk/index.ts";
import { EventDispatcher } from "../src/runtime/dispatcher.ts";
import type { WorkerInstance } from "../src/runtime/worker-host.ts";
import { BlockedExecutionError, SlackRateLimitError } from "../src/slack/errors.ts";
import type { LiveEvent } from "../src/slack/event.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";

function worker(
  name: string,
  dispatchEvent: WorkerInstance["dispatchEvent"],
  hasSlack = true,
): WorkerInstance {
  return {
    entryPath: name,
    manifest: extractManifest(hasSlack ? { slack() {} } : { timer() {} }, {
      name,
      retry: { maxRetries: 1, backoffMs: 10 },
    }),
    dispatchEvent,
    async dispatchTimer() {},
    async dispatchCron() {},
    async dispatchFetch() {
      return new Response("ok");
    },
    async shutdown() {},
  };
}

function message(text: string, channel = "C", accountId = "work"): LiveEvent {
  return { accountId, selfUserId: "U", event: { type: "message", channel, text } };
}

test("manifest validates Worker methods and requires scheduled and cron triggers together", () => {
  const config = {
    name: "demo",
    defaultAccount: "work",
    triggers: { crons: ["@daily", "@daily"] },
  };
  const manifest = extractManifest(
    { slack() {}, init() {}, scheduled() {}, timer() {}, fetch() { return new Response("ok"); }, shutdown() {} },
    config,
  );
  expect(manifest).toEqual({
    name: "demo",
    defaultAccount: "work",
    scheduledCrons: ["@daily"],
    retry: { maxRetries: 2, backoffMs: 500 },
    timeoutMs: 60_000,
    hasInit: true,
    hasSlack: true,
    hasTimer: true,
    hasFetch: true,
  });
  expect(extractManifest({}, { name: "slow", timeoutMs: 180_000 }).timeoutMs).toBe(180_000);
  expect(extractManifest({}, undefined, { fallbackName: "single" }).name).toBe("single");
  expect(() => extractManifest({}, config)).toThrow("scheduled");
  expect(() => extractManifest({ scheduled() {} }, { name: "x" })).toThrow("triggers.crons");
  for (const invalid of [
    { name: "x" },
    { retry: {} },
    { defaultAccount: "work" },
    { subscribe: {} },
    { message() {} },
    { event() {} },
    { onInit() {} },
    { slack: true },
    { scheduled: { "@daily"() {} } },
  ]) {
    expect(() => extractManifest(invalid as SlackWorker, { name: "x" })).toThrow(
      "Invalid Worker method",
    );
  }
});

test("dispatch broadcasts duplicate frames only to active slack handlers and never replays paused events", async () => {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const dispatcher = new EventDispatcher(repo);
  const calls: string[] = [];
  repo.setPaused("paused", true);
  for (const name of ["one", "two", "timer", "paused", "loading"]) {
    dispatcher.registerWorker(
      worker(
        name,
        async ({ event }) => {
          calls.push(name + event.text);
        },
        name !== "timer",
      ),
      { deferStart: name === "loading" },
    );
  }
  dispatcher.dispatch(message("1"));
  dispatcher.dispatch(message("1"));
  await until(() => calls.length >= 4);
  expect(calls.sort()).toEqual(["one1", "one1", "two1", "two1"]);
  calls.length = 0;
  repo.setPaused("paused", false);
  dispatcher.startWorker("paused");
  dispatcher.startWorker("loading");
  await dispatcher.unregisterWorker("two");
  dispatcher.dispatch(message("2"));
  await until(() => calls.length >= 3);
  expect(calls.sort()).toEqual(["loading2", "one2", "paused2"]);
  repo.db.close();
});

test("retries keep a conversation ordered while unrelated channels, threads and accounts run", async () => {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const dispatcher = new EventDispatcher(repo);
  const gate = Promise.withResolvers<void>();
  const other = Promise.withResolvers<void>();
  const calls: string[] = [];
  dispatcher.registerWorker(
    worker("w", async ({ event }) => {
      calls.push(String(event.text));
      if (calls.length === 4) other.resolve();
      if (calls.length === 1) {
        await gate.promise;
        throw new Error("transient");
      }
    }),
  );
  // A successful retry and the queue itself need no open database.
  repo.db.close();
  dispatcher.dispatch(message("first"));
  dispatcher.dispatch(message("second"));
  dispatcher.dispatch(message("other", "D"));
  dispatcher.dispatch(message("account", "C", "personal"));
  const thread = message("thread");
  thread.event.thread_ts = "123.45";
  dispatcher.dispatch(thread);
  await other.promise;
  expect(calls).toEqual(["first", "other", "account", "thread"]);
  gate.resolve();
  await until(() => calls.length >= 6);
  expect(calls.slice(4)).toEqual(["first", "second"]);
});

test("final errors go to logs once, blocked calls stop immediately and the queue advances", async () => {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const dispatcher = new EventDispatcher(repo);
  const calls: unknown[] = [];
  dispatcher.registerWorker(
    worker("w", async ({ event }) => {
      calls.push(event.text);
      if (event.text === "bad") throw new Error("business");
      if (event.text === "blocked") throw new BlockedExecutionError("unsafe");
      if (event.text === "long") throw new SlackRateLimitError(301);
    }),
  );
  for (const text of ["bad", "blocked", "long", "next"]) dispatcher.dispatch(message(text));
  await until(() => calls.includes("next"));
  expect(calls).toEqual(["bad", "bad", "blocked", "long", "next"]);
  const logs = repo.logs.list({ workerName: "w" });
  expect(logs).toHaveLength(3);
  expect(logs.map((row) => JSON.parse(row.dataJson!).attempts)).toEqual([2, 1, 1]);
  expect(logs.every((row) => row.level === "error" && row.source === "slack:message")).toBe(true);
  repo.db.close();
});

test("unloading cancels long retry sleeps and queued calls", async () => {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const dispatcher = new EventDispatcher(repo);
  let calls = 0;
  dispatcher.registerWorker(
    worker("w", async () => {
      calls++;
      throw new SlackRateLimitError(120);
    }),
  );
  dispatcher.dispatch(message("one"));
  dispatcher.dispatch(message("two"));
  await Bun.sleep(20);
  await dispatcher.unregisterWorker("w");
  expect(calls).toBe(1);
  repo.db.close();
});
