import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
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

interface ActiveCallAccount {
  accountId: string;
  isEvent: boolean;
}

const callContext = new AsyncLocalStorage<string>();
const executionAccountContext = new AsyncLocalStorage<ActiveCallAccount>();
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
interface ActiveFetchReqStream {
  controller: ReadableStreamDefaultController<Uint8Array>;
  resolvePull: (() => void) | null;
  closed: boolean;
}

const backgroundTasks = new Set<Promise<unknown>>();
const activeAborts = new Map<string, AbortController>();
const activeCallAccounts = new Map<string, ActiveCallAccount>();
const activeCallReleaseOnCancel = new Map<string, () => void>();
const activeFetchReqStreams = new Map<string, ActiveFetchReqStream>();
const activeFetchResPulls = new Map<string, () => void>();
const activeFetchResCancels = new Map<string, () => void>();
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const textEncoder = new TextEncoder();

// Preserve Bun's implicit Content-Type / byte length metadata and track auto-decompressed
// fetch() responses so stale Content-Encoding/Content-Length headers are never forwarded
// alongside decoded body bytes.
const NativeResponse = globalThis.Response;
const implicitResponseContentTypes = new WeakMap<Response, string>();
const implicitResponseByteLengths = new WeakMap<Response, number>();
const formDataResponses = new WeakSet<Response>();
const autoDecodedResponses = new WeakSet<Response>();
const autoDecodedBodies = new WeakSet<ReadableStream<Uint8Array>>();
const rawCompressedResponses = new WeakSet<Response>();

function isTrackedAutoDecoded(res: unknown): boolean {
  return res instanceof NativeResponse && !rawCompressedResponses.has(res) && autoDecodedResponses.has(res);
}

function isUntrackedPeekableEncoding(res: Response, contentEncoding: string | null): boolean {
  if (!contentEncoding || autoDecodedResponses.has(res) || rawCompressedResponses.has(res) || res.url === "") {
    return false;
  }
  const enc = contentEncoding.trim().toLowerCase();
  return enc === "gzip" || enc === "x-gzip" || enc === "zstd";
}

function looksStillEncoded(contentEncoding: string, firstBytes: Uint8Array): boolean {
  const enc = contentEncoding.trim().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") {
    return firstBytes.byteLength >= 2 && firstBytes[0] === 0x1f && firstBytes[1] === 0x8b;
  }
  if (enc === "zstd") {
    return (
      firstBytes.byteLength >= 4 &&
      firstBytes[0] === 0x28 &&
      firstBytes[1] === 0xb5 &&
      firstBytes[2] === 0x2f &&
      firstBytes[3] === 0xfd
    );
  }
  return true;
}

const nativeResponseClone = NativeResponse.prototype.clone;
NativeResponse.prototype.clone = function clone(this: Response): Response {
  const wasDecoded = isTrackedAutoDecoded(this);
  const cloned = nativeResponseClone.call(this);
  const implicit = implicitResponseContentTypes.get(this);
  if (implicit && !cloned.headers.has("content-type")) {
    implicitResponseContentTypes.set(cloned, implicit);
  }
  const implicitLen = implicitResponseByteLengths.get(this);
  if (implicitLen !== undefined) {
    implicitResponseByteLengths.set(cloned, implicitLen);
  }
  if (formDataResponses.has(this)) {
    formDataResponses.add(cloned);
  }
  if (rawCompressedResponses.has(this)) {
    rawCompressedResponses.add(cloned);
  } else if (wasDecoded) {
    autoDecodedResponses.add(cloned);
    // Cloning tees the stream, replacing both the clone's body and the original Response's body.
    if (cloned.body) {
      autoDecodedBodies.add(cloned.body);
    }
    if (this.body) {
      autoDecodedBodies.add(this.body);
    }
  }
  return cloned;
};

NativeResponse.json = function json(data: unknown, init?: ResponseInit): Response {
  const serialized = JSON.stringify(data);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON serializable");
  }
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json;charset=utf-8");
  }
  const res = new NativeResponse(serialized, { ...init, headers });
  implicitResponseByteLengths.set(res, Buffer.byteLength(serialized, "utf8"));
  return res;
};

const WrappedResponse = new Proxy(NativeResponse, {
  construct(target, args, newTarget) {
    const res = Reflect.construct(
      target,
      args,
      newTarget === WrappedResponse ? target : newTarget,
    ) as Response;
    const body = args[0];
    const init = args[1];
    if (
      (body instanceof ReadableStream && autoDecodedBodies.has(body)) ||
      isTrackedAutoDecoded(init)
    ) {
      autoDecodedResponses.add(res);
    }
    if (typeof body === "string") {
      if (!res.headers.has("content-type")) {
        implicitResponseContentTypes.set(res, "text/plain;charset=utf-8");
      }
      implicitResponseByteLengths.set(res, Buffer.byteLength(body, "utf8"));
    } else if (body instanceof Blob) {
      if (!res.headers.has("content-type")) {
        implicitResponseContentTypes.set(res, body.type || "application/octet-stream");
      }
      implicitResponseByteLengths.set(res, body.size);
    } else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      if (!res.headers.has("content-type")) {
        implicitResponseContentTypes.set(res, "application/octet-stream");
      }
      implicitResponseByteLengths.set(res, body.byteLength);
    } else if (body instanceof URLSearchParams) {
      implicitResponseByteLengths.set(res, Buffer.byteLength(body.toString(), "utf8"));
    } else if (body instanceof FormData) {
      formDataResponses.add(res);
    }
    return res;
  },
});
globalThis.Response = WrappedResponse;

const nativeFetch = globalThis.fetch;
if (typeof nativeFetch === "function") {
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>): Promise<Response> => {
      const res = await nativeFetch(...args);
      const init = args[1] as (RequestInit & { decompress?: boolean }) | undefined;
      if (init?.decompress === false) {
        rawCompressedResponses.add(res);
      } else if (res.headers.has("content-encoding")) {
        autoDecodedResponses.add(res);
        if (res.body) {
          autoDecodedBodies.add(res.body);
        }
      }
      return res;
    },
    nativeFetch,
  ) as typeof fetch;
}

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === "string") return textEncoder.encode(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError("Unsupported response stream chunk type");
}

function closeFetchReqStream(callId: string): void {
  const entry = activeFetchReqStreams.get(callId);
  if (!entry || entry.closed) return;
  entry.closed = true;
  activeFetchReqStreams.delete(callId);
  const resolvePull = entry.resolvePull;
  entry.resolvePull = null;
  try {
    entry.controller.close();
  } catch {
    // already closed or cancelled
  }
  resolvePull?.();
}

function errorFetchReqStream(callId: string, err: Error): void {
  const entry = activeFetchReqStreams.get(callId);
  if (!entry || entry.closed) return;
  entry.closed = true;
  activeFetchReqStreams.delete(callId);
  const resolvePull = entry.resolvePull;
  entry.resolvePull = null;
  try {
    entry.controller.error(err);
  } catch {
    // already errored or closed
  }
  resolvePull?.();
}

function isValidSerializedStatus(res: Response): boolean {
  return (
    res.type !== "error" &&
    Number.isInteger(res.status) &&
    (res.status === 101 || (res.status >= 200 && res.status <= 599))
  );
}

if (typeof Bun !== "undefined" && typeof Bun.plugin === "function") {
  Bun.plugin({
    name: "swkr-html-text",
    setup(build) {
      build.onLoad({ filter: /\.html$/i }, (args) => ({
        exports: { default: readFileSync(args.path, "utf8") },
        loader: "object",
      }));
    },
  });
}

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
            accountId:
              executionAccountContext.getStore()?.accountId ??
              activeCallAccounts.get(callId)?.accountId,
          };
        },
        runWithRpcSignal: <T>(signal: AbortSignal, fn: () => Promise<T>) =>
          rpcSignalContext.run(signal, fn),
        markExternalEffect: () => callHost("runtime.markExternalEffect", []),
        resolveSlackAccount: (requested?: string) => callHost("slack.resolveAccount", [requested]),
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
  meta: { accountId: string; selfUserId: string; isEvent?: boolean },
  onAllSettled?: () => void,
): { ctx: SlackExecutionContext; done: () => void; releaseAbortIfIdle: () => void } {
  const controller = new AbortController();
  const callAccount: ActiveCallAccount = {
    accountId: meta.accountId,
    isEvent: Boolean(meta.isEvent),
  };
  activeAborts.set(callId, controller);
  activeCallAccounts.set(callId, callAccount);
  let finished = false;
  let releaseRequested = false;
  let settled = false;
  let pending = 0;

  const cleanupCallState = () => {
    activeAborts.delete(callId);
    activeCallAccounts.delete(callId);
    activeCallReleaseOnCancel.delete(callId);
  };

  const finalizeIfDone = () => {
    if ((finished || releaseRequested) && pending === 0) {
      cleanupCallState();
      if (finished && !settled) {
        settled = true;
        onAllSettled?.();
      }
    }
  };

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
          pending--;
          finalizeIfDone();
        });
      backgroundTasks.add(wrapped);
    },
  });

  return {
    ctx,
    done: () => {
      finished = true;
      finalizeIfDone();
    },
    releaseAbortIfIdle: () => {
      releaseRequested = true;
      if (pending === 0) {
        cleanupCallState();
      }
    },
  };
}

function createSlackAccountProxy(explicitAccountId?: string): SlackAccountClient {
  const resolveTargetAccountId = () =>
    explicitAccountId !== undefined
      ? explicitAccountId
      : executionAccountContext.getStore()?.accountId;
  const resolveListPresenceAccountId = () => {
    if (explicitAccountId !== undefined) return explicitAccountId;
    const current = executionAccountContext.getStore();
    return current?.isEvent ? current.accountId : undefined;
  };

  const buildProxy = (path: string[]): unknown => {
    const callable = (params?: Record<string, unknown>) =>
      callHost("slack.apiCall", [resolveTargetAccountId(), path.join("."), params ?? {}]);

    return new Proxy(callable, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "then" || prop === "toJSON") return undefined;

        if (path.length === 0) {
          if (prop === "apiCall") {
            return (method: string, params?: Record<string, unknown>) =>
              callHost("slack.apiCall", [resolveTargetAccountId(), method, params ?? {}]);
          }
          if (prop === "watchPresence") {
            return (userId: string) =>
              callHost("slack.watchPresence", [resolveTargetAccountId(), userId]);
          }
          if (prop === "unwatchPresence") {
            return (userId: string) =>
              callHost("slack.unwatchPresence", [resolveTargetAccountId(), userId]);
          }
          if (prop === "listWatchedPresence") {
            return () => callHost("slack.listWatchedPresence", [resolveListPresenceAccountId()]);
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
        return (accountId: string) => {
          if (typeof accountId !== "string" || accountId.trim().length === 0) {
            throw new Error("Invalid Slack account ID: expected a non-empty string.");
          }
          return createSlackAccountProxy(accountId);
        };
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

function runWithCallContext<T>(callId: string, fn: () => T): T {
  const account = activeCallAccounts.get(callId);
  return callContext.run(callId, () =>
    account ? executionAccountContext.run(account, fn) : fn(),
  );
}

async function runHandlerCall(
  callId: string,
  meta: { accountId: string; selfUserId: string; isEvent?: boolean },
  fn: (
    worker: SlackWorker<SlackFrame>,
    env: SlackWorkerEnv,
    ctx: SlackExecutionContext,
  ) => Promise<void> | void,
): Promise<void> {
  const { ctx, done, releaseAbortIfIdle } = createExecutionContext(callId, meta);
  activeCallReleaseOnCancel.set(callId, releaseAbortIfIdle);
  const callAccount: ActiveCallAccount = {
    accountId: meta.accountId,
    isEvent: Boolean(meta.isEvent),
  };
  try {
    await executionAccountContext.run(callAccount, () =>
      runCall(callId, async () => {
        if (!loadedWorker || !envProxy) throw new Error("Worker not loaded");
        await fn(loadedWorker, envProxy, ctx);
      }),
    );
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

    case "cancel": {
      const controller = activeAborts.get(msg.callId);
      const release = activeCallReleaseOnCancel.get(msg.callId);
      if (controller) {
        runWithCallContext(msg.callId, () => controller.abort(msg.reason ?? "timeout"));
      }
      release?.();
      return;
    }
    case "abort_active":
      for (const [id, controller] of [...activeAborts.entries()]) {
        const release = activeCallReleaseOnCancel.get(id);
        runWithCallContext(id, () => controller.abort("shutdown"));
        release?.();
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

    case "fetch_req_chunk": {
      const entry = activeFetchReqStreams.get(msg.callId);
      if (!entry || entry.closed) return;
      const resolvePull = entry.resolvePull;
      entry.resolvePull = null;
      callContext.run(msg.callId, () => {
        try {
          entry.controller.enqueue(msg.chunk);
        } catch {
          entry.closed = true;
          activeFetchReqStreams.delete(msg.callId);
        }
        resolvePull?.();
      });
      return;
    }

    case "fetch_req_end": {
      callContext.run(msg.callId, () => closeFetchReqStream(msg.callId));
      return;
    }

    case "fetch_req_error": {
      callContext.run(msg.callId, () => errorFetchReqStream(msg.callId, new Error(msg.error)));
      return;
    }

    case "fetch_res_pull": {
      activeFetchResPulls.get(msg.callId)?.();
      return;
    }

    case "fetch_res_cancel": {
      const cancel = activeFetchResCancels.get(msg.callId);
      if (cancel) {
        activeFetchResCancels.delete(msg.callId);
        callContext.run(msg.callId, cancel);
      }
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
      await runHandlerCall(msg.callId, { accountId, selfUserId, isEvent: true }, (worker, env, ctx) =>
        worker.slack?.(event, env, Object.freeze({ ...ctx, accountId, selfUserId })),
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

    case "dispatch_fetch": {
      const { callId, request: reqSpec, accountId, selfUserId } = msg;
      const requestAbort = new AbortController();
      let headSent = false;
      let releaseAbortIfIdle: () => void = () => {};
      const onCtxAbort = () => {
        const reason = ctx.signal.reason;
        requestAbort.abort(reason);
        errorFetchReqStream(
          callId,
          new Error(`Fetch request aborted: ${String(reason ?? "aborted")}`),
        );
        if (!headSent) {
          // Release per-call maps and abort controller immediately so an unresponsive handler
          // that ignores ctx.signal cannot retain closures or controllers across timeouts.
          activeFetchResPulls.delete(callId);
          activeFetchResCancels.delete(callId);
          releaseAbortIfIdle();
        }
      };

      const exec = createExecutionContext(
        callId,
        { accountId, selfUserId },
        () => {
          ctx.signal.removeEventListener("abort", onCtxAbort);
          errorFetchReqStream(callId, new Error("Fetch call completed"));
        },
      );
      const { ctx, done } = exec;
      releaseAbortIfIdle = exec.releaseAbortIfIdle;

      if (ctx.signal.aborted) {
        onCtxAbort();
      } else {
        ctx.signal.addEventListener("abort", onCtxAbort, { once: true });
      }

      let bodyStream: ReadableStream<Uint8Array> | undefined;
      if (reqSpec.hasBody) {
        bodyStream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              activeFetchReqStreams.set(callId, {
                controller,
                resolvePull: null,
                closed: false,
              });
            },
            pull() {
              const entry = activeFetchReqStreams.get(callId);
              if (!entry || entry.closed) return;
              return new Promise<void>((resolve) => {
                entry.resolvePull = resolve;
                postToHost({ type: "fetch_req_pull", callId });
              });
            },
            cancel() {
              const entry = activeFetchReqStreams.get(callId);
              if (entry) {
                entry.closed = true;
                const resolvePull = entry.resolvePull;
                entry.resolvePull = null;
                activeFetchReqStreams.delete(callId);
                resolvePull?.();
              }
              postToHost({ type: "fetch_req_cancel", callId });
            },
          },
          { highWaterMark: 0 },
        );
      }

      let activeReader: ReadableStreamDefaultReader<unknown> | null = null;
      let resCancelled = false;
      let pullRequested = false;
      let wakePull: (() => void) | null = null;
      let resolveReadAbort: (() => void) | null = null;

      const triggerResPull = () => {
        pullRequested = true;
        const wake = wakePull;
        wakePull = null;
        wake?.();
      };
      activeFetchResPulls.set(callId, triggerResPull);

      const cancelResponseStream = () => {
        if (resCancelled) return;
        resCancelled = true;
        requestAbort.abort("client_disconnect");
        const wake = wakePull;
        wakePull = null;
        wake?.();
        resolveReadAbort?.();
        if (activeReader) {
          void activeReader.cancel("client_disconnect").catch(() => {});
        }
      };
      activeFetchResCancels.set(callId, cancelResponseStream);

      const waitForResPull = (): Promise<boolean> => {
        if (resCancelled || ctx.signal.aborted) return Promise.resolve(false);
        if (pullRequested) {
          pullRequested = false;
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          wakePull = () => {
            if (resCancelled || ctx.signal.aborted) {
              resolve(false);
            } else {
              pullRequested = false;
              resolve(true);
            }
          };
        });
      };

      try {
        await executionAccountContext.run({ accountId, isEvent: false }, () =>
          runCall(callId, async () => {
          if (!loadedWorker || !envProxy) throw new Error("Worker not loaded");
          if (typeof loadedWorker.fetch !== "function") {
            const err = new Error("Worker has no fetch() handler") as Error & { code?: string };
            err.code = "NO_FETCH";
            throw err;
          }

          const reqInit: RequestInit = {
            method: reqSpec.method,
            headers: new Headers(reqSpec.headers),
            signal: requestAbort.signal,
          };
          if (bodyStream) {
            reqInit.body = bodyStream;
          }
          const webRequest = new Request(reqSpec.url, reqInit);

          const res = await loadedWorker.fetch(webRequest, envProxy, ctx);
          if (!(res instanceof NativeResponse)) {
            throw new Error("Worker fetch() must return a Response");
          }

          if (!isValidSerializedStatus(res)) {
            void res.body?.cancel().catch(() => {});
            throw new Error(
              `Worker fetch() returned invalid Response (type=${res.type}, status=${res.status})`,
            );
          }

          if (ctx.signal.aborted) {
            void res.body?.cancel().catch(() => {});
            throw new Error(`Fetch aborted: ${String(ctx.signal.reason ?? "aborted")}`);
          }

          const isHeadRequest = reqSpec.method.toUpperCase() === "HEAD";
          // Capture headers BEFORE accessing res.body so Bun materializes lazy headers
          // (e.g., FormData multipart boundary and URLSearchParams Content-Type).
          const rawHeaderEntries = Array.from(res.headers.entries());
          const hadContentType = res.headers.has("content-type");
          const hadContentLength = res.headers.has("content-length");
          const contentEncodingHeader = res.headers.get("content-encoding");

          const hasBody =
            !isHeadRequest && res.body !== null && !NULL_BODY_STATUSES.has(res.status);

          // Validate body availability and acquire the reader BEFORE publishing fetch_res_head
          // so consumed/locked Responses cleanly fail with HTTP 500 instead of resetting mid-response.
          let reader: ReadableStreamDefaultReader<unknown> | null = null;
          if (hasBody && res.body) {
            if (res.bodyUsed) {
              throw new Error("Worker fetch() returned a Response whose body was already consumed");
            }
            reader = res.body.getReader() as ReadableStreamDefaultReader<unknown>;
          }

          let stripDecodedEncoding = isTrackedAutoDecoded(res);
          let prefetchedChunk: Uint8Array | null = null;
          let prefetchedDone = false;

          const makeReadNextOrAbort = (r: ReadableStreamDefaultReader<unknown>) => (): Promise<
            Awaited<ReturnType<typeof r.read>> | { aborted: true }
          > =>
            new Promise((resolve, reject) => {
              if (resCancelled || ctx.signal.aborted) {
                resolve({ aborted: true });
                return;
              }
              const onAbort = () => {
                resolveReadAbort = null;
                resolve({ aborted: true });
              };
              resolveReadAbort = onAbort;
              r.read().then(
                (result) => {
                  if (resolveReadAbort === onAbort) resolveReadAbort = null;
                  resolve(result);
                },
                (err) => {
                  if (resolveReadAbort === onAbort) resolveReadAbort = null;
                  reject(err);
                },
              );
            });

          // For untracked Bun.fetch() gzip/zstd responses, abortably peek the first non-empty
          // chunk to distinguish decompressed bytes from raw `{ decompress: false }`.
          if (
            !stripDecodedEncoding &&
            isUntrackedPeekableEncoding(res, contentEncodingHeader) &&
            reader &&
            contentEncodingHeader
          ) {
            activeReader = reader;
            const onPeekAbort = () => {
              resolveReadAbort?.();
              void reader.cancel(ctx.signal.reason).catch(() => {});
            };
            ctx.signal.addEventListener("abort", onPeekAbort, { once: true });
            const peekNext = makeReadNextOrAbort(reader);
            try {
              while (true) {
                const first = await peekNext();
                if (resCancelled || ctx.signal.aborted || "aborted" in first) {
                  void reader.cancel(ctx.signal.reason ?? "aborted").catch(() => {});
                  throw new Error(`Fetch aborted: ${String(ctx.signal.reason ?? "aborted")}`);
                }
                if (first.done) {
                  prefetchedDone = true;
                  stripDecodedEncoding = true;
                  break;
                }
                if (first.value === undefined || first.value === null) continue;
                const bytes = toUint8Array(first.value);
                if (bytes.byteLength > 0) {
                  prefetchedChunk = bytes;
                  stripDecodedEncoding = !looksStillEncoded(contentEncodingHeader, bytes);
                  break;
                }
              }
            } finally {
              ctx.signal.removeEventListener("abort", onPeekAbort);
              activeReader = null;
            }
          }

          const headers = rawHeaderEntries.filter(([key]) => {
            if (!stripDecodedEncoding) return true;
            const lower = key.toLowerCase();
            return lower !== "content-encoding" && lower !== "content-length";
          });
          if (!hadContentType) {
            const implicitCt = implicitResponseContentTypes.get(res);
            if (implicitCt) {
              headers.push(["content-type", implicitCt]);
            }
          }
          if (isHeadRequest && !hadContentLength && !stripDecodedEncoding && !NULL_BODY_STATUSES.has(res.status)) {
            let implicitLen = implicitResponseByteLengths.get(res);
            if (implicitLen === undefined && formDataResponses.has(res) && !res.bodyUsed) {
              implicitLen = (await res.arrayBuffer()).byteLength;
            }
            if (implicitLen !== undefined) {
              headers.push(["content-length", String(implicitLen)]);
            } else if (res.body !== null) {
              // Avoid synthesizing a misleading Content-Length: 0 for unknown-length HEAD bodies.
              headers.push(["transfer-encoding", "chunked"]);
            }
          }

          const isReqBodyActive = () => Boolean(bodyStream && bodyStream.locked);

          headSent = true;
          postToHost({
            type: "fetch_res_head",
            callId,
            status: res.status,
            statusText: res.statusText,
            headers,
            hasBody,
            reqBodyActive: isReqBodyActive(),
          });

          if (!hasBody || !reader) {
            if (res.body && !res.bodyUsed && !res.body.locked) {
              void res.body.cancel().catch(() => {});
            }
            return;
          }

          activeReader = reader;
          const readNextOrAbort = makeReadNextOrAbort(reader);
          const onShutdownAbort = () => {
            const wake = wakePull;
            wakePull = null;
            wake?.();
            resolveReadAbort?.();
            void reader.cancel(ctx.signal.reason).catch(() => {});
          };
          if (resCancelled) {
            void reader.cancel("client_disconnect").catch(() => {});
            return;
          }
          if (ctx.signal.aborted) {
            void reader.cancel(ctx.signal.reason).catch(() => {});
            const abortMsg = `Response stream interrupted: ${String(ctx.signal.reason ?? "aborted")}`;
            postToHost({ type: "fetch_res_error", callId, error: abortMsg });
            throw new Error(abortMsg);
          }
          ctx.signal.addEventListener("abort", onShutdownAbort, { once: true });
          try {
            while (await waitForResPull()) {
              if (prefetchedChunk) {
                const chunk = prefetchedChunk;
                prefetchedChunk = null;
                postToHost({ type: "fetch_res_chunk", callId, chunk });
                continue;
              }
              if (prefetchedDone) {
                postToHost({
                  type: "fetch_res_end",
                  callId,
                  reqBodyActive: isReqBodyActive(),
                });
                return;
              }
              let sentChunk = false;
              while (!sentChunk) {
                const readResult = await readNextOrAbort();
                if (resCancelled) {
                  void reader.cancel("client_disconnect").catch(() => {});
                  return;
                }
                if (ctx.signal.aborted || "aborted" in readResult) {
                  void reader.cancel(ctx.signal.reason).catch(() => {});
                  const abortMsg = `Response stream interrupted: ${String(ctx.signal.reason ?? "aborted")}`;
                  postToHost({ type: "fetch_res_error", callId, error: abortMsg });
                  throw new Error(abortMsg);
                }
                const { done: streamDone, value } = readResult;
                if (streamDone) {
                  postToHost({
                    type: "fetch_res_end",
                    callId,
                    reqBodyActive: isReqBodyActive(),
                  });
                  return;
                }
                if (value === undefined || value === null) continue;
                const bytes = toUint8Array(value);
                if (bytes.byteLength > 0) {
                  postToHost({ type: "fetch_res_chunk", callId, chunk: bytes });
                  sentChunk = true;
                }
              }
            }
            if (ctx.signal.aborted && !resCancelled) {
              void reader.cancel(ctx.signal.reason).catch(() => {});
              const abortMsg = `Response stream interrupted: ${String(ctx.signal.reason ?? "aborted")}`;
              postToHost({ type: "fetch_res_error", callId, error: abortMsg });
              throw new Error(abortMsg);
            }
            if (!resCancelled) {
              postToHost({
                type: "fetch_res_end",
                callId,
                reqBodyActive: isReqBodyActive(),
              });
            }
          } catch (streamErr) {
            if (!resCancelled && !ctx.signal.aborted) {
              postToHost({
                type: "fetch_res_error",
                callId,
                error: streamErr instanceof Error ? streamErr.message : String(streamErr),
              });
            }
            throw streamErr;
          } finally {
            ctx.signal.removeEventListener("abort", onShutdownAbort);
            activeReader = null;
          }
        }),
        );
      } finally {
        activeFetchResPulls.delete(callId);
        activeFetchResCancels.delete(callId);
        done();
      }
      return;
    }

    case "shutdown": {
      // Immediately reject any new AI runtime / MCP opens as soon as shutdown starts.
      workerShuttingDown = true;
      await runCall(msg.callId, async () => {
        for (const [id, controller] of activeAborts.entries()) {
          if (id !== msg.callId) {
            runWithCallContext(id, () => controller.abort("shutdown"));
          }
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
