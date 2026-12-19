import { AsyncLocalStorage } from "node:async_hooks";
import type { AiResolvedRuntimeConfig } from "../ai/config-merge.ts";
import type { WorkerStdioBridge } from "../ai/mcp.ts";
import type { WorkerAiRuntime } from "../ai/runtime.ts";
import { aiSchemaBuilder } from "../ai/schema-builder.ts";
import type { SlackFrame } from "../slack/event.ts";
import {
  extractManifest,
  type AiBinding,
  type AiToolDefinition,
  type DbBinding,
  type DbParam,
  type DbPreparedStatement,
  type DbRunResult,
  type SlackAccountClient,
  type SlackBinding,
  type SlackExecutionContext,
  type SlackScheduledController,
  type SlackWorker,
  type SlackWorkerEnv,
} from "../sdk/index.ts";
import type {
  DbBatchStatement,
  EnvRpcMap,
  EnvRpcMethod,
  HostToWorkerMessage,
  WorkerToHostMessage,
} from "./worker-protocol.ts";

declare var self: Worker;

const callContext = new AsyncLocalStorage<string>();
const accountContext = new AsyncLocalStorage<string>();
const rpcSignalContext = new AsyncLocalStorage<AbortSignal>();

let loadedWorker: SlackWorker<SlackFrame> | null = null;
let envProxy: SlackWorkerEnv | null = null;
let currentVars: Readonly<Record<string, string | undefined>> = {};
let currentAiConfig: AiResolvedRuntimeConfig | null = null;
let currentDefaultAccount: string | undefined;
let rpcSeq = 1;
let mcpReqSeq = 1;
const pendingRpc = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const pendingMcpAcks = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
const mcpStdioSubscribers = new Map<
  string,
  {
    onMessage(line: string): void;
    onError(error: string): void;
    onClosed(reason?: string): void;
  }
>();
const backgroundTasks = new Set<Promise<unknown>>();
const activeAborts = new Map<string, AbortController>();

let aiRuntimePromise: Promise<WorkerAiRuntime> | null = null;
let aiRuntimeInstance: WorkerAiRuntime | null = null;
let workerShuttingDown = false;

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
  const subSignal = rpcSignalContext.getStore();
  if (subSignal?.aborted) {
    return Promise.reject(subSignal.reason ?? new Error("RPC aborted"));
  }
  const rpcId = `rpc-${rpcSeq++}`;
  return new Promise<EnvRpcMap[M]["result"]>((resolve, reject) => {
    const onSubAbort = () => {
      if (!pendingRpc.has(rpcId)) return;
      pendingRpc.delete(rpcId);
      postToHost({ type: "cancel_rpc", rpcId });
      reject(subSignal?.reason ?? new Error("RPC aborted"));
    };
    if (subSignal) {
      subSignal.addEventListener("abort", onSubAbort, { once: true });
    }
    pendingRpc.set(rpcId, {
      resolve: (v: unknown) => {
        subSignal?.removeEventListener("abort", onSubAbort);
        resolve(v as EnvRpcMap[M]["result"]);
      },
      reject: (e: Error) => {
        subSignal?.removeEventListener("abort", onSubAbort);
        reject(e);
      },
    });
    postToHost({ type: "env_call", callId, rpcId, method, args });
  });
}

function sendMcpBridgeRequest(
  build: (reqId: string) => WorkerToHostMessage,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("MCP request aborted"));
  }
  const reqId = `mcp-req-${mcpReqSeq++}`;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      pendingMcpAcks.delete(reqId);
      reject(signal?.reason ?? new Error("MCP request aborted"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pendingMcpAcks.set(reqId, {
      resolve: () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    });
    postToHost(build(reqId));
  });
}

const workerStdioBridge: WorkerStdioBridge = {
  open(req) {
    return sendMcpBridgeRequest((reqId) => ({
      type: "mcp_stdio_open",
      reqId,
      connectionId: req.connectionId,
      serverName: req.serverName,
      command: req.command,
      args: req.args,
      env: req.env,
      cwd: req.cwd,
    }));
  },
  send(connectionId, line, signal) {
    return sendMcpBridgeRequest(
      (reqId) => ({
        type: "mcp_stdio_send",
        reqId,
        connectionId,
        line,
      }),
      signal,
    );
  },
  close(connectionId) {
    return sendMcpBridgeRequest((reqId) => ({
      type: "mcp_stdio_close",
      reqId,
      connectionId,
    }));
  },
  subscribe(connectionId, handlers) {
    mcpStdioSubscribers.set(connectionId, handlers);
    return () => {
      if (mcpStdioSubscribers.get(connectionId) === handlers) {
        mcpStdioSubscribers.delete(connectionId);
      }
    };
  },
};

function getOrLoadAiRuntime(slack: SlackBinding): Promise<WorkerAiRuntime> {
  if (workerShuttingDown) {
    return Promise.reject(new Error("Worker is shutting down"));
  }
  if (aiRuntimeInstance) return Promise.resolve(aiRuntimeInstance);
  if (!aiRuntimePromise) {
    aiRuntimePromise = (async () => {
      if (!currentAiConfig) {
        throw new Error("AI runtime configuration not initialized");
      }
      // True dynamic import: non-AI Workers never initialize AI SDK modules.
      const { WorkerAiRuntime } = await import("../ai/runtime.ts");
      const instance = new WorkerAiRuntime({
        runtimeConfig: currentAiConfig,
        defaultAccount: currentDefaultAccount,
        getVars: () => currentVars,
        getActiveCallContext: () => {
          const callId = callContext.getStore();
          if (!callId) return null;
          const controller = activeAborts.get(callId);
          if (!controller) return null;
          return {
            callId,
            signal: controller.signal,
            accountId: accountContext.getStore(),
          };
        },
        runWithRpcSignal: <T>(signal: AbortSignal, fn: () => Promise<T>) =>
          rpcSignalContext.run(signal, fn),
        markExternalEffect: () => callHost("runtime.markExternalEffect", []),
        slack,
        stdioBridge: workerStdioBridge,
        logWarn: (message) => {
          postToHost({ type: "log", level: "warn", message });
        },
      });
      if (workerShuttingDown) {
        await instance.close().catch(() => {});
        throw new Error("Worker shut down while initializing AI runtime");
      }
      aiRuntimeInstance = instance;
      return instance;
    })().catch((err) => {
      aiRuntimePromise = null;
      throw err;
    });
  }
  return aiRuntimePromise;
}

function createAiBinding(slack: SlackBinding): AiBinding {
  return {
    schema: aiSchemaBuilder,
    tool: ((def: AiToolDefinition<any, any>) => def) as AiBinding["tool"],
    async run(options) {
      const runtime = await getOrLoadAiRuntime(slack);
      return runtime.run(options);
    },
    async listSkills() {
      const runtime = await getOrLoadAiRuntime(slack);
      return runtime.listSkills();
    },
    async listMcpTools(serverNames) {
      const runtime = await getOrLoadAiRuntime(slack);
      return runtime.listMcpTools(serverNames);
    },
  };
}

function createExecutionContext(
  callId: string,
  meta: { accountId: string | null; selfUserId: string | null },
): { ctx: SlackExecutionContext; done: () => void } {
  const controller = new AbortController();
  activeAborts.set(callId, controller);
  let finished = false;
  let pending = 0;

  const ctx: SlackExecutionContext = Object.freeze({
    signal: controller.signal,
    accountId: meta.accountId,
    selfUserId: meta.selfUserId,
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
  });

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

const MIN_SQLITE_INT64 = -(1n << 63n);
const MAX_SQLITE_INT64 = (1n << 63n) - 1n;

function validateDbParams(params: readonly unknown[]): void {
  for (let i = 0; i < params.length; i++) {
    const value = params[i];
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      value instanceof Uint8Array
    ) {
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new TypeError(
          `Invalid DB parameter at index ${i}: non-finite number (${String(value)}) is not supported`,
        );
      }
      continue;
    }
    if (typeof value === "bigint") {
      if (value < MIN_SQLITE_INT64 || value > MAX_SQLITE_INT64) {
        throw new RangeError(
          `Invalid DB parameter at index ${i}: bigint ${value} exceeds signed 64-bit SQLite integer range`,
        );
      }
      continue;
    }
    throw new TypeError(
      `Invalid DB parameter at index ${i}: expected string, number, bigint, boolean, null, or Uint8Array`,
    );
  }
}

function createDbBinding(): DbBinding {
  const statementData = new WeakMap<DbPreparedStatement, DbBatchStatement>();

  const makeStatement = (sql: string, params: DbParam[]): DbPreparedStatement => {
    if (typeof sql !== "string") {
      throw new TypeError("SQL query must be a string");
    }
    const stmt: DbPreparedStatement = {
      bind(...values: DbParam[]): DbPreparedStatement {
        return makeStatement(sql, [...values]);
      },
      all<T = Record<string, unknown>>(): Promise<T[]> {
        try {
          validateDbParams(params);
        } catch (err) {
          return Promise.reject(err);
        }
        return callHost("db.all", [sql, params]) as Promise<T[]>;
      },
      first<T = Record<string, unknown>>(): Promise<T | null> {
        try {
          validateDbParams(params);
        } catch (err) {
          return Promise.reject(err);
        }
        return callHost("db.first", [sql, params]) as Promise<T | null>;
      },
      run(): Promise<DbRunResult> {
        try {
          validateDbParams(params);
        } catch (err) {
          return Promise.reject(err);
        }
        return callHost("db.run", [sql, params]);
      },
    };
    statementData.set(stmt, { sql, params });
    return stmt;
  };

  return {
    exec(sql: string): Promise<void> {
      if (typeof sql !== "string") {
        return Promise.reject(new TypeError("SQL query must be a string"));
      }
      return callHost("db.exec", [sql]);
    },
    prepare(sql: string): DbPreparedStatement {
      return makeStatement(sql, []);
    },
    batch(statements: DbPreparedStatement[]): Promise<DbRunResult[]> {
      if (!Array.isArray(statements)) {
        return Promise.reject(
          new TypeError("env.db.batch() expects an array of prepared statements"),
        );
      }
      const serialized: DbBatchStatement[] = [];
      try {
        for (let i = 0; i < statements.length; i++) {
          const entry = statementData.get(statements[i]!);
          if (!entry) {
            throw new TypeError(`Invalid prepared statement at batch index ${i}`);
          }
          validateDbParams(entry.params);
          serialized.push(entry);
        }
      } catch (err) {
        return Promise.reject(err);
      }
      return callHost("db.batch", [serialized]);
    },
  };
}

function createEnvProxy(workerName: string): SlackWorkerEnv {
  const slack = createSlackBinding();
  return {
    workerName,
    get vars() {
      return currentVars;
    },
    slack,
    ai: createAiBinding(slack),
    kv: {
      get: <T = unknown>(key: string) => callHost("kv.get", [key]) as Promise<T | null>,
      set: (key, value, opts) => callHost("kv.set", [key, value, opts]),
      delete: (key) => callHost("kv.delete", [key]),
      list: (prefix) => callHost("kv.list", [prefix]),
    },
    db: createDbBinding(),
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
  const ownsAbort = !activeAborts.has(callId);
  if (ownsAbort) {
    activeAborts.set(callId, new AbortController());
  }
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
      error: err instanceof Error && err.stack ? err.stack : String(err),
      errorCode,
      retryAfterSec,
    });
  } finally {
    if (ownsAbort) {
      activeAborts.delete(callId);
    }
  }
}

async function runHandlerCall(
  callId: string,
  meta: { accountId: string | null; selfUserId: string | null },
  fn: (
    worker: SlackWorker<SlackFrame>,
    env: SlackWorkerEnv,
    ctx: SlackExecutionContext,
  ) => Promise<void> | void,
): Promise<void> {
  const { ctx, done } = createExecutionContext(callId, meta);
  try {
    await runCall(callId, async () => {
      if (!loadedWorker || !envProxy) throw new Error("Worker not loaded");
      await fn(loadedWorker, envProxy, ctx);
    });
  } finally {
    done();
  }
}

async function closeAiRuntimeBounded(budgetMs = 1_200): Promise<void> {
  workerShuttingDown = true;
  if (!aiRuntimeInstance && !aiRuntimePromise) return;
  const cleanupTask = (async () => {
    const runtime =
      aiRuntimeInstance ??
      (aiRuntimePromise ? await aiRuntimePromise.catch(() => null) : null);
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  })();
  await Promise.race([cleanupTask, Bun.sleep(Math.max(50, budgetMs))]);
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

    case "mcp_stdio_ack": {
      const pending = pendingMcpAcks.get(msg.reqId);
      if (!pending) return;
      pendingMcpAcks.delete(msg.reqId);
      if (msg.ok) pending.resolve();
      else pending.reject(new Error(msg.error));
      return;
    }

    case "mcp_stdio_message": {
      mcpStdioSubscribers.get(msg.connectionId)?.onMessage(msg.line);
      return;
    }

    case "mcp_stdio_error": {
      mcpStdioSubscribers.get(msg.connectionId)?.onError(msg.error);
      return;
    }

    case "mcp_stdio_closed": {
      mcpStdioSubscribers.get(msg.connectionId)?.onClosed(msg.reason);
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
    case "set_ai_config": {
      currentAiConfig = msg.config;
      currentDefaultAccount = msg.defaultAccount;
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
          error: err instanceof Error && err.stack ? err.stack : String(err),
        });
      }
      return;
    }

    case "init": {
      await runHandlerCall(
        msg.callId,
        { accountId: msg.accountId, selfUserId: msg.selfUserId },
        (worker, env, ctx) => worker.init?.(env, ctx),
      );
      return;
    }

    case "dispatch_event": {
      const { event, accountId, selfUserId } = msg;
      await accountContext.run(accountId, () =>
        runHandlerCall(msg.callId, { accountId, selfUserId }, (worker, env, ctx) =>
          worker.slack?.(event, env, Object.freeze({ ...ctx, accountId, selfUserId })),
        ),
      );
      return;
    }

    case "dispatch_timer": {
      await runHandlerCall(
        msg.callId,
        { accountId: msg.accountId, selfUserId: msg.selfUserId },
        async (worker, env, ctx) => {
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
        },
      );
      return;
    }

    case "dispatch_cron": {
      await runHandlerCall(
        msg.callId,
        { accountId: msg.accountId, selfUserId: msg.selfUserId },
        async (worker, env, ctx) => {
          if (typeof worker.scheduled === "function") {
            const controller: SlackScheduledController = {
              cron: msg.expression,
              scheduledTime: msg.scheduledTime,
            };
            await worker.scheduled(controller, env, ctx);
          } else {
            throw new Error(`Worker has no scheduled handler for "${msg.expression}"`);
          }
        },
      );
      return;
    }

    case "shutdown": {
      // Immediately reject any new AI runtime / MCP opens as soon as shutdown starts.
      workerShuttingDown = true;
      await runCall(msg.callId, async () => {
        for (const [id, controller] of activeAborts.entries()) {
          if (id !== msg.callId) controller.abort("shutdown");
        }
        const hasAiWork = aiRuntimeInstance !== null || aiRuntimePromise !== null;
        const totalBudget = msg.timeoutMs ?? 5_000;
        const aiReserveMs = hasAiWork ? Math.min(1_200, Math.floor(totalBudget / 3)) : 0;
        const hookDeadline = Date.now() + Math.max(200, totalBudget - aiReserveMs - 100);
        try {
          if (backgroundTasks.size > 0) {
            if (hasAiWork) {
              const remaining = Math.max(0, hookDeadline - Date.now());
              await Promise.race([Promise.allSettled([...backgroundTasks]), Bun.sleep(remaining)]);
            } else {
              await Promise.allSettled([...backgroundTasks]);
            }
          }
          if (loadedWorker?.shutdown && envProxy) {
            if (hasAiWork) {
              const remaining = Math.max(0, hookDeadline - Date.now());
              await Promise.race([
                loadedWorker.shutdown(envProxy, { reason: msg.reason ?? "shutdown" }),
                Bun.sleep(remaining),
              ]);
            } else {
              await loadedWorker.shutdown(envProxy, { reason: msg.reason ?? "shutdown" });
            }
          }
        } finally {
          if (hasAiWork) {
            await closeAiRuntimeBounded(aiReserveMs);
          }
        }
      });
      return;
    }
  }
};
