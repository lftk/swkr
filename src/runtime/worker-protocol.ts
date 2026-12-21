import type { AiResolvedRuntimeConfig } from "../ai/config-merge.ts";
import type { LiveEvent } from "../slack/event.ts";
import type {
  DbParam,
  DbRunResult,
  KvEntry,
  KvSetOptions,
  PresenceWatch,
  SetTimerOptions,
  SlackAccountInfo,
  SlackTimerEvent,
  SlackWorkerConfig,
  WorkerManifest,
  WorkerShutdownReason,
} from "../sdk/index.ts";
import type { WorkerLogLevel } from "../storage/repository.ts";

export interface DbBatchStatement {
  sql: string;
  params: DbParam[];
}

export interface EnvRpcMap {
  "slack.listAccounts": { args: []; result: SlackAccountInfo[] };
  "slack.resolveAccount": { args: [requested?: string]; result: string };
  "slack.apiCall": {
    args: [accountId: string | undefined, method: string, params?: Record<string, unknown>];
    result: unknown;
  };
  "slack.watchPresence": { args: [accountId: string | undefined, userId: string]; result: void };
  "slack.unwatchPresence": { args: [accountId: string | undefined, userId: string]; result: void };
  "slack.listWatchedPresence": {
    args: [accountId: string | undefined];
    result: PresenceWatch[];
  };
  "kv.get": { args: [key: string]; result: unknown };
  "kv.set": { args: [key: string, value: unknown, opts?: KvSetOptions]; result: void };
  "kv.delete": { args: [key: string]; result: void };
  "kv.list": { args: [prefix?: string]; result: KvEntry[] };
  "db.exec": { args: [sql: string]; result: void };
  "db.all": { args: [sql: string, params: DbParam[]]; result: Record<string, unknown>[] };
  "db.first": { args: [sql: string, params: DbParam[]]; result: Record<string, unknown> | null };
  "db.run": { args: [sql: string, params: DbParam[]]; result: DbRunResult };
  "db.batch": { args: [statements: DbBatchStatement[]]; result: DbRunResult[] };
  "timers.set": { args: [key: string, opts: SetTimerOptions]; result: void };
  "timers.cancel": { args: [key: string]; result: void };
  "timers.list": { args: [prefix?: string]; result: SlackTimerEvent[] };
  "runtime.markExternalEffect": { args: []; result: void };
}

export type EnvRpcMethod = keyof EnvRpcMap;

export interface SerializedFetchRequest {
  url: string;
  method: string;
  headers: [string, string][];
  hasBody: boolean;
}

export type HostCallPayload =
  | { type: "init"; accountId: string; selfUserId: string }
  | ({ type: "dispatch_event" } & LiveEvent)
  | {
      type: "dispatch_timer";
      timer: SlackTimerEvent;
      accountId: string;
      selfUserId: string;
    }
  | {
      type: "dispatch_cron";
      expression: string;
      scheduledTime: number;
      accountId: string;
      selfUserId: string;
    }
  | {
      type: "dispatch_fetch";
      request: SerializedFetchRequest;
      accountId: string;
      selfUserId: string;
    }
  | { type: "shutdown"; reason?: WorkerShutdownReason; timeoutMs?: number };

type HostCallMessage = HostCallPayload & { callId: string };

export type HostToWorkerMessage =
  | { type: "load"; entryPath: string; config?: SlackWorkerConfig; fallbackName?: string }
  | { type: "set_vars"; vars: Record<string, string> }
  | { type: "set_ai_config"; config: AiResolvedRuntimeConfig; defaultAccount?: string }
  | {
      type: "env_result";
      rpcId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      errorCode?: string;
      retryAfterSec?: number;
    }
  | { type: "mcp_stdio_ack"; reqId: string; ok: true }
  | { type: "mcp_stdio_ack"; reqId: string; ok: false; error: string }
  | { type: "mcp_stdio_message"; connectionId: string; line: string }
  | { type: "mcp_stdio_error"; connectionId: string; error: string }
  | { type: "mcp_stdio_closed"; connectionId: string; reason?: string }
  | { type: "cancel"; callId: string; reason?: string }
  | { type: "abort_active" }
  | { type: "fetch_req_chunk"; callId: string; chunk: Uint8Array }
  | { type: "fetch_req_end"; callId: string }
  | { type: "fetch_req_error"; callId: string; error: string }
  | { type: "fetch_res_pull"; callId: string }
  | { type: "fetch_res_cancel"; callId: string }
  | HostCallMessage;

export type WorkerToHostMessage =
  | { type: "loaded"; ok: true; manifest: WorkerManifest }
  | { type: "loaded"; ok: false; error: string }
  | {
      type: "call_done";
      callId: string;
      ok: boolean;
      error?: string;
      errorCode?: string;
      retryAfterSec?: number;
    }
  | { type: "fetch_req_pull"; callId: string }
  | { type: "fetch_req_cancel"; callId: string }
  | {
      type: "fetch_res_head";
      callId: string;
      status: number;
      statusText: string;
      headers: [string, string][];
      hasBody: boolean;
      reqBodyActive?: boolean;
    }
  | { type: "fetch_res_chunk"; callId: string; chunk: Uint8Array }
  | { type: "fetch_res_end"; callId: string; reqBodyActive?: boolean }
  | { type: "fetch_res_error"; callId: string; error: string }
  | { type: "background"; callId: string; delta: 1 | -1 }
  | { type: "env_call"; callId: string; rpcId: string; method: EnvRpcMethod; args: unknown[] }
  | { type: "cancel_rpc"; rpcId: string }
  | {
      type: "mcp_stdio_open";
      reqId: string;
      connectionId: string;
      serverName: string;
      command: string;
      args: string[];
      env?: Record<string, string>;
      cwd?: string;
    }
  | { type: "mcp_stdio_send"; reqId: string; connectionId: string; line: string }
  | { type: "mcp_stdio_close"; reqId: string; connectionId: string }
  | { type: "log"; callId?: string; level: WorkerLogLevel; message: string; data?: unknown };
