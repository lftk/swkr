import * as v from "valibot";
import type { DaemonVersion } from "./version.ts";
import type { RuntimeStatusSnapshot } from "../container.ts";

export type DaemonState = "starting" | "ready" | "stopping";

export interface DaemonHealthResponse extends DaemonVersion {
  state: DaemonState;
  ok: true;
  pid: number;
  startedAt: number;
  uptimeMs: number;
  capabilities?: string[];
}

export interface DaemonStatusResponse extends RuntimeStatusSnapshot, DaemonVersion {
  state: DaemonState;
  pid: number;
  startedAt: number;
  uptimeMs: number;
}

export interface DaemonReloadResponse {
  ok: true;
  reloaded: string[];
}

export interface DaemonPurgeDbResponse {
  ok: true;
  purged: boolean;
}

export type WriteOutcome = "not_sent" | "unknown" | "confirmed" | "rejected";

export type DevSlackCallResponse =
  | {
      ok: true;
      result: unknown;
      writeOutcome: WriteOutcome;
    }
  | {
      ok: false;
      error: string;
      errorCode?: "BLOCKED" | "RATE_LIMITED";
      retryAfterSec?: number;
      writeOutcome: WriteOutcome;
    };

export const ReloadWorkerSchema = v.object({
  name: v.optional(v.string()),
  force: v.optional(v.boolean()),
});

export const PurgeWorkerDbSchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty()),
  expectedPid: v.optional(v.number()),
  expectedDbPath: v.optional(v.string()),
  expectedWorkersDir: v.optional(v.string()),
});

export const DevSlackCallSchema = v.object({
  accountId: v.pipe(v.string(), v.nonEmpty()),
  method: v.pipe(v.string(), v.nonEmpty()),
  params: v.optional(v.record(v.string(), v.unknown())),
});

export const DevPresenceSyncSchema = v.object({
  sessionId: v.pipe(v.string(), v.nonEmpty()),
  accountId: v.pipe(v.string(), v.nonEmpty()),
  users: v.array(v.string()),
});

export const DevPresenceClearSchema = v.object({
  sessionId: v.pipe(v.string(), v.nonEmpty()),
});
