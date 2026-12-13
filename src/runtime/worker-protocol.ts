import type { LiveEvent } from "../slack/event.ts";
import type {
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

export interface EnvRpcMap {
  "slack.listAccounts": { args: []; result: SlackAccountInfo[] };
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
  "timers.set": { args: [key: string, opts: SetTimerOptions]; result: void };
  "timers.cancel": { args: [key: string]; result: void };
  "timers.list": { args: [prefix?: string]; result: SlackTimerEvent[] };
}

export type EnvRpcMethod = keyof EnvRpcMap;

export type HostCallPayload =
  | { type: "init" }
  | ({ type: "dispatch_event" } & LiveEvent)
  | { type: "dispatch_timer"; timer: SlackTimerEvent }
  | { type: "dispatch_cron"; expression: string; scheduledTime: number }
  | { type: "shutdown"; reason?: WorkerShutdownReason };

type HostCallMessage = HostCallPayload & { callId: string };

export type HostToWorkerMessage =
  | { type: "load"; entryPath: string; config?: SlackWorkerConfig; fallbackName?: string }
  | { type: "set_vars"; vars: Record<string, string> }
  | {
      type: "env_result";
      rpcId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      errorCode?: string;
      retryAfterSec?: number;
    }
  | { type: "cancel"; callId: string }
  | { type: "abort_active" }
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
  | { type: "background"; callId: string; delta: 1 | -1 }
  | { type: "env_call"; callId: string; rpcId: string; method: EnvRpcMethod; args: unknown[] }
  | { type: "log"; callId?: string; level: WorkerLogLevel; message: string; data?: unknown };
