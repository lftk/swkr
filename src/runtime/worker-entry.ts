import type { SlackFrame } from "../slack/event.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  extractManifest,
  type SlackAccountClient,
  type SlackBinding,
  type SlackExecutionContext,
  type SlackScheduledController,
  type SlackWorker,
  type SlackWorkerEnv,
} from "../sdk/index.ts";
import type {
  EnvRpcMap,
  EnvRpcMethod,
  HostToWorkerMessage,
  WorkerToHostMessage,
} from "./worker-protocol.ts";

declare var self: Worker;

const callContext = new AsyncLocalStorage<string>();
const accountContext = new AsyncLocalStorage<string>();

let loadedWorker: SlackWorker<SlackFrame> | null = null;
let envProxy: SlackWorkerEnv | null = null;
let currentVars: Readonly<Record<string, string | undefined>> = {};
let rpcSeq = 1;
const pendingRpc = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const backgroundTasks = new Set<Promise<unknown>>();
const activeAborts = new Map<string, AbortController>();

const rawConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

function safeLogData(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return Bun.inspect(value);
  }
}

function formatConsoleArgs(args: unknown[]): { message: string; data?: unknown } {
  if (args.length === 0) return { message: "" };
  if (args.length === 1) {
    const first = args[0];
    return typeof first === "string" ? { message: first } : { message: Bun.inspect(first) };
  }
  const [first, ...rest] = args;
  if (typeof first === "string" && rest.length === 1) {
    return { message: first, data: safeLogData(rest[0]) };
  }
  return {
    message: args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" "),
  };
}

function installConsoleBridge(): void {
  const forward =
    (level: "info" | "warn" | "error", fallback: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      if (envProxy && callContext.getStore()) {
        try {
          const { message, data } = formatConsoleArgs(args);
          postToHost({ type: "log", level, message, data });
          return;
        } catch {
          // Never turn a console log into a handler failure.
        }
      }
      fallback(...args);
    };
  console.log = forward("info", rawConsole.log);
  console.info = forward("info", rawConsole.info);
  console.warn = forward("warn", rawConsole.warn);
  console.error = forward("error", rawConsole.error);
}

installConsoleBridge();

function postToHost(message: WorkerToHostMessage): void {
  if (message.type === "log") message.callId = callContext.getStore();
  self.postMessage(message);
}

function callHost<M extends EnvRpcMethod>(
  method: M,
  args: EnvRpcMap[M]["args"],
): Promise<EnvRpcMap[M]["result"]> {
  const callId = callContext.getStore();
  if (!callId) return Promise.reject(new Error("RPC outside a Worker call"));
  const rpcId = `rpc-${rpcSeq++}`;
  return new Promise<EnvRpcMap[M]["result"]>((resolve, reject) => {
    pendingRpc.set(rpcId, {
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    postToHost({ type: "env_call", callId, rpcId, method, args });
  });
}

function createExecutionContext(callId: string): { ctx: SlackExecutionContext; done: () => void } {
  const controller = new AbortController();
  activeAborts.set(callId, controller);
  let finished = false;
  let pending = 0;

  const ctx: SlackExecutionContext = {
    signal: controller.signal,
    waitUntil(promise: Promise<unknown>) {
      pending++;
      postToHost({ type: "background", callId, delta: 1 });
      const wrapped = Promise.resolve(promise)
        .catch((err) => {
          postToHost({
            type: "log",
            level: "error",
            message: `waitUntil background task failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        })
        .finally(() => {
          backgroundTasks.delete(wrapped);
          postToHost({ type: "background", callId, delta: -1 });
          if (--pending === 0 && finished) activeAborts.delete(callId);
        });
      backgroundTasks.add(wrapped);
    },
  };

  return {
    ctx,
    done: () => {
      finished = true;
      if (!pending) activeAborts.delete(callId);
    },
  };
}

function createSlackAccountProxy(explicitAccountId?: string): SlackAccountClient {
  const resolveAccountId = () => explicitAccountId ?? accountContext.getStore();

  const buildProxy = (path: string[]): unknown => {
    const callable = (params?: Record<string, unknown>) =>
      callHost("slack.apiCall", [resolveAccountId(), path.join("."), params ?? {}]);

    return new Proxy(callable, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "then" || prop === "toJSON") return undefined;

        if (path.length === 0) {
          if (prop === "apiCall") {
            return (method: string, params?: Record<string, unknown>) =>
              callHost("slack.apiCall", [resolveAccountId(), method, params ?? {}]);
          }
          if (prop === "watchPresence") {
            return (userId: string) =>
              callHost("slack.watchPresence", [resolveAccountId(), userId]);
          }
          if (prop === "unwatchPresence") {
            return (userId: string) =>
              callHost("slack.unwatchPresence", [resolveAccountId(), userId]);
          }
          if (prop === "listWatchedPresence") {
            return () => callHost("slack.listWatchedPresence", [resolveAccountId()]);
          }
        }

        return buildProxy([...path, prop]);
      },
    });
  };

  return buildProxy([]) as SlackAccountClient;
}

function createSlackBinding(): SlackBinding {
  const defaultClient = createSlackAccountProxy(undefined);

  return new Proxy(defaultClient as unknown as Record<string, unknown>, {
    get(target, prop, receiver) {
      if (typeof prop !== "string") return undefined;
      if (prop === "then" || prop === "toJSON") return undefined;
      if (prop === "account") {
        return (accountId: string) => createSlackAccountProxy(accountId);
      }
      if (prop === "listAccounts") {
        return () => callHost("slack.listAccounts", []);
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as SlackBinding;
}

function createEnvProxy(workerName: string): SlackWorkerEnv {
  return {
    workerName,
    get vars() {
      return currentVars;
    },
    slack: createSlackBinding(),
    kv: {
      get: <T = unknown>(key: string) => callHost("kv.get", [key]) as Promise<T | null>,
      set: (key, value, opts) => callHost("kv.set", [key, value, opts]),
      delete: (key) => callHost("kv.delete", [key]),
      list: (prefix) => callHost("kv.list", [prefix]),
    },
    timers: {
      set: (key, opts) => callHost("timers.set", [key, opts]),
      cancel: (key) => callHost("timers.cancel", [key]),
      list: (prefix) => callHost("timers.list", [prefix]),
    },
    log: {
      info: (message, data) => postToHost({ type: "log", level: "info", message, data }),
      warn: (message, data) => postToHost({ type: "log", level: "warn", message, data }),
      error: (message, data) => postToHost({ type: "log", level: "error", message, data }),
    },
  };
}

async function runCall(callId: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await callContext.run(callId, fn);
    postToHost({ type: "call_done", callId, ok: true });
  } catch (err) {
    const errorCode =
      err instanceof Error && typeof (err as Error & { code?: unknown }).code === "string"
        ? (err as Error & { code: string }).code
        : undefined;
    const retryAfterSec =
      err instanceof Error &&
      typeof (err as Error & { retryAfterSec?: unknown }).retryAfterSec === "number"
        ? (err as Error & { retryAfterSec: number }).retryAfterSec
        : undefined;
    postToHost({
      type: "call_done",
      callId,
      ok: false,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      errorCode,
      retryAfterSec,
    });
  }
}

async function runHandlerCall(
  callId: string,
  fn: (
    worker: SlackWorker<SlackFrame>,
    env: SlackWorkerEnv,
    ctx: SlackExecutionContext,
  ) => Promise<void> | void,
): Promise<void> {
  const { ctx, done } = createExecutionContext(callId);
  try {
    await runCall(callId, async () => {
      if (!loadedWorker || !envProxy) throw new Error("Worker not loaded");
      await fn(loadedWorker, envProxy, ctx);
    });
  } finally {
    done();
  }
}

self.onmessage = async (ev: { data: HostToWorkerMessage }) => {
  const msg = ev.data;

  switch (msg.type) {
    case "env_result": {
      const pending = pendingRpc.get(msg.rpcId);
      if (!pending) return;
      pendingRpc.delete(msg.rpcId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err = new Error(msg.error ?? "Host RPC failed") as Error & {
          code?: string;
          retryAfterSec?: number;
        };
        if (msg.errorCode) err.code = msg.errorCode;
        if (typeof msg.retryAfterSec === "number") err.retryAfterSec = msg.retryAfterSec;
        pending.reject(err);
      }
      return;
    }

    case "cancel":
      activeAborts.get(msg.callId)?.abort("timeout");
      return;
    case "abort_active":
      for (const controller of activeAborts.values()) {
        controller.abort("shutdown");
      }
      return;
    case "set_vars": {
      currentVars = Object.freeze({ ...msg.vars });
      return;
    }

    case "load": {
      try {
        const mod = await import(msg.entryPath);
        const worker = mod.default as SlackWorker<SlackFrame> | undefined;
        if (!worker || typeof worker !== "object") {
          throw new Error(`Worker "${msg.entryPath}" must default-export a SlackWorker object`);
        }
        loadedWorker = worker;
        const manifest = extractManifest(worker, msg.config, { fallbackName: msg.fallbackName });
        envProxy = createEnvProxy(manifest.name);
        postToHost({ type: "loaded", ok: true, manifest });
      } catch (err) {
        postToHost({
          type: "loaded",
          ok: false,
          error: err instanceof Error ? (err.stack ?? err.message) : String(err),
        });
      }
      return;
    }

    case "init": {
      await runCall(msg.callId, async () => {
        if (loadedWorker?.init && envProxy) {
          await loadedWorker.init(envProxy);
        }
      });
      return;
    }

    case "dispatch_event": {
      const { event, accountId, selfUserId } = msg;
      await accountContext.run(accountId, () =>
        runHandlerCall(msg.callId, (worker, env, ctx) =>
          worker.slack?.(event, env, Object.freeze({ ...ctx, accountId, selfUserId })),
        ),
      );
      return;
    }

    case "dispatch_timer": {
      await runHandlerCall(msg.callId, async (worker, env, ctx) => {
        if (!worker.timer) {
          const err = new Error(
            `Worker has no timer() handler for timer "${msg.timer.key}"`,
          ) as Error & {
            code?: string;
          };
          err.code = "BLOCKED";
          throw err;
        }
        await worker.timer(msg.timer, env, ctx);
      });
      return;
    }

    case "dispatch_cron": {
      await runHandlerCall(msg.callId, async (worker, env, ctx) => {
        if (typeof worker.scheduled === "function") {
          const controller: SlackScheduledController = {
            cron: msg.expression,
            scheduledTime: msg.scheduledTime,
          };
          await worker.scheduled(controller, env, ctx);
        } else {
          throw new Error(`Worker has no scheduled handler for "${msg.expression}"`);
        }
      });
      return;
    }

    case "shutdown": {
      await runCall(msg.callId, async () => {
        for (const controller of activeAborts.values()) {
          controller.abort("shutdown");
        }
        if (backgroundTasks.size > 0) {
          await Promise.allSettled([...backgroundTasks]);
        }
        if (loadedWorker?.shutdown && envProxy) {
          await loadedWorker.shutdown(envProxy, { reason: msg.reason ?? "shutdown" });
        }
      });
      return;
    }
  }
};
