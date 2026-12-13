import type { PresenceWatches } from "../slack/presence.ts";
import type { LiveEvent } from "../slack/event.ts";
import { basename, resolve } from "node:path";
import type {
  KvSetOptions,
  SetTimerOptions,
  SlackTimerEvent,
  SlackWorkerConfig,
  WorkerManifest,
  WorkerShutdownReason,
} from "../sdk/index.ts";
import { sanitizeWorkerName } from "../commands/worker.ts";
import {
  BlockedExecutionError,
  isBlockedExecutionError,
  isSlackRateLimitError,
  SlackRateLimitError,
} from "../slack/errors.ts";
import { classifySlackMethod } from "../slack/method-policy.ts";
import type { SlackHubSurface } from "../slack/hub.ts";
import type { SlackWorkersRepository, WorkerLogLevel } from "../storage/repository.ts";
import { findWorkerProject, suggestWorkerName } from "../worker-config.ts";
import type { TimerScheduler } from "./timers.ts";
import type {
  EnvRpcMethod,
  HostCallPayload,
  HostToWorkerMessage,
  WorkerToHostMessage,
} from "./worker-protocol.ts";

export interface WorkerRuntimeDeps {
  hub: SlackHubSurface;
  repo: SlackWorkersRepository;
  timers: TimerScheduler;
  getExtraSecrets?: (
    workerName: string,
  ) => Promise<Record<string, string>> | Record<string, string>;
  onSourceConfig?: (dir: string, config?: SlackWorkerConfig) => void;
}

export interface WorkerInstance {
  readonly entryPath: string;
  readonly manifest: WorkerManifest;
  dispatchEvent(input: LiveEvent, timeoutMs?: number): Promise<void>;
  dispatchTimer(timer: SlackTimerEvent, timeoutMs?: number): Promise<void>;
  dispatchCron(expression: string, scheduledMinute?: number, timeoutMs?: number): Promise<void>;
  abortActiveCalls?(): void;
  shutdown(timeoutMs?: number, reason?: WorkerShutdownReason): Promise<void>;
}

interface PendingCall {
  controller: AbortController;
  background: number;
  finished: boolean;
  sent: number;
  timeoutMs: number;
  deadlineAt: number;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_LOAD_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export class BunWorkerHost implements WorkerInstance {
  public readonly entryPath: string;
  public readonly projectDir: string;
  public manifest!: WorkerManifest;
  private readonly thread: Worker;
  private readonly activationId = crypto.randomUUID();
  private readonly watches: PresenceWatches = new Map();
  private callSeq = 1;
  private readonly pendingCalls = new Map<string, PendingCall>();
  private closed = false;

  private constructor(
    entryPath: string,
    projectDir: string,
    private readonly deps: WorkerRuntimeDeps,
  ) {
    this.entryPath = entryPath;
    this.projectDir = projectDir;
    this.thread = new Worker(resolveWorkerEntryUrl());
  }

  static async spawn(
    entryPath: string,
    deps: WorkerRuntimeDeps,
    loadTimeoutMs = DEFAULT_LOAD_TIMEOUT_MS,
    project = findWorkerProject(entryPath),
    beforeInit?: (manifest: WorkerManifest, activationId: string) => void,
  ): Promise<BunWorkerHost> {
    const absEntry = resolve(entryPath);
    const { config, projectDir } = project;
    if (project.kind === "source") deps.onSourceConfig?.(projectDir, config);
    const fallbackName = sanitizeWorkerName(
      suggestWorkerName(absEntry, projectDir, config !== undefined),
    );
    const host = new BunWorkerHost(absEntry, projectDir, deps);
    try {
      await host.load(loadTimeoutMs, config, fallbackName);
      beforeInit?.(host.manifest, host.activationId);

      const extraSecrets = deps.getExtraSecrets
        ? await deps.getExtraSecrets(host.manifest.name)
        : {};
      const mergedVars: Record<string, string> = {
        ...(config?.vars ?? {}),
        ...extraSecrets,
        ...deps.repo.secrets.getMap(host.manifest.name),
      };
      host.postToThread({ type: "set_vars", vars: mergedVars });

      if (host.manifest.hasInit && !deps.repo.isPaused(host.manifest.name)) {
        await host.invokeCall({ type: "init" }, loadTimeoutMs);
      }
      return host;
    } catch (err) {
      host.close();
      throw err;
    }
  }

  private postToThread(message: HostToWorkerMessage): void {
    this.thread.postMessage(message);
  }

  private load(
    timeoutMs: number,
    config?: SlackWorkerConfig,
    fallbackName?: string,
  ): Promise<void> {
    return new Promise<void>((resolveLoad, rejectLoad) => {
      let settled = false;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.closed = true;
        this.thread.terminate();
        rejectLoad(err);
      };

      const timer = setTimeout(() => {
        finishReject(new Error(`Timed out loading Worker ${this.entryPath}`));
      }, timeoutMs);

      this.thread.onerror = (ev) => {
        const message = ev.message || "Worker thread error";
        if (!settled) {
          finishReject(new Error(`Failed to load Worker ${this.entryPath}: ${message}`));
          return;
        }
        console.error(`[worker:${this.manifest?.name ?? this.entryPath}] uncaught error:`, message);
      };

      this.thread.addEventListener("close", () => {
        if (!settled) {
          finishReject(new Error(`Worker thread exited unexpectedly while loading ${this.entryPath}`));
          return;
        }
        if (this.closed) return;
        this.handleUnexpectedClose();
      });

      this.thread.onmessage = (ev: MessageEvent<WorkerToHostMessage>) => {
        const msg = ev.data;
        switch (msg.type) {
          case "loaded": {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (msg.ok) {
              this.manifest = msg.manifest;
              resolveLoad();
            } else {
              this.closed = true;
              this.thread.terminate();
              rejectLoad(new Error(`Failed to load Worker ${this.entryPath}: ${msg.error}`));
            }
            return;
          }

          case "background": {
            const pending = this.pendingCalls.get(msg.callId);
            if (!pending) return;
            pending.background += msg.delta;
            if (pending.finished && !pending.background) this.expire(msg.callId);
            return;
          }
          case "call_done": {
            const pending = this.pendingCalls.get(msg.callId);
            if (!pending) return;
            clearTimeout(pending.timer);
            pending.finished = true;
            if (!msg.ok || !pending.background) this.expire(msg.callId);
            if (msg.ok) {
              pending.resolve();
            } else {
              pending.reject(
                this.callError(
                  pending,
                  msg.error ?? "Worker handler error",
                  msg.errorCode,
                  msg.retryAfterSec,
                ),
              );
            }
            return;
          }

          case "log": {
            if (msg.callId && !this.pendingCalls.has(msg.callId)) return;
            this.handleWorkerLog(msg.level, msg.message, msg.data);
            return;
          }

          case "env_call": {
            void this.handleEnvCall(msg.callId, msg.rpcId, msg.method, msg.args);
            return;
          }
        }
      };

      this.postToThread({ type: "load", entryPath: this.entryPath, config, fallbackName });
    });
  }

  private handleWorkerLog(level: WorkerLogLevel, message: string, data?: unknown): void {
    const workerName = this.manifest?.name ?? basename(this.entryPath);
    this.deps.repo.logs.append({
      workerName,
      level,
      source: "worker",
      message,
      data,
    });

    const prefix = `[worker:${workerName}]`;
    const logFn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
    if (data !== undefined) {
      logFn(prefix, message, data);
    } else {
      logFn(prefix, message);
    }
  }

  private async handleEnvCall(
    callId: string,
    rpcId: string,
    method: EnvRpcMethod,
    args: unknown[],
  ): Promise<void> {
    try {
      const call = this.pendingCalls.get(callId);
      if (!call || this.closed) throw new BlockedExecutionError("Expired Worker call");
      const result = await this.executeEnvMethod(call, method, args);
      if (!this.closed) {
        this.postToThread({ type: "env_result", rpcId, ok: true, result });
      }
    } catch (err) {
      if (!this.closed) {
        this.postToThread({
          type: "env_result",
          rpcId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          errorCode: isBlockedExecutionError(err)
            ? "BLOCKED"
            : isSlackRateLimitError(err)
              ? "RATE_LIMITED"
              : undefined,
          retryAfterSec: isSlackRateLimitError(err) ? err.retryAfterSec : undefined,
        });
      }
    }
  }

  private async executeEnvMethod(
    call: PendingCall,
    method: EnvRpcMethod,
    args: unknown[],
  ): Promise<unknown> {
    const { hub, repo, timers } = this.deps;
    const workerName = this.manifest.name;

    switch (method) {
      case "slack.listAccounts":
        return (await hub.listAccounts()).map(({ accountId, connected, selfUserId }) => ({
          accountId,
          connected,
          selfUserId,
        }));

      case "slack.apiCall": {
        const [requestedAccountId, apiMethod, params] = args as [
          string | undefined,
          string,
          Record<string, unknown> | undefined,
        ];
        const accountId = hub.resolveAccountId(
          requestedAccountId,
          this.manifest.defaultAccount,
          classifySlackMethod(apiMethod) === "write",
        );
        const signal = call.controller.signal;
        const maxRateLimitWaitMs = Math.max(
          0,
          call.deadlineAt - Date.now() - Math.min(5_000, Math.floor(call.timeoutMs / 4)),
        );
        return hub.callApi(accountId, apiMethod, params ?? {}, {
          signal,
          maxRateLimitWaitMs,
          onSend: () => {
            call.sent++;
            return (status) => {
              if (status === "rejected") call.sent--;
            };
          },
        });
      }

      case "slack.watchPresence":
      case "slack.unwatchPresence": {
        const [requested, userId] = args as [string | undefined, string];
        const accountId = hub.resolveAccountId(requested, this.manifest.defaultAccount, true);
        return hub.presence.update(
          this.watches,
          accountId,
          userId,
          method === "slack.watchPresence",
        );
      }

      case "slack.listWatchedPresence":
        return hub.presence.list(this.watches, args[0] as string | undefined);

      case "kv.get":
        return repo.kv.get(workerName, String(args[0]));
      case "kv.set":
        repo.kv.set(workerName, String(args[0]), args[1], args[2] as KvSetOptions | undefined);
        return undefined;
      case "kv.delete":
        repo.kv.delete(workerName, String(args[0]));
        return undefined;
      case "kv.list":
        return repo.kv.list(workerName, typeof args[0] === "string" ? args[0] : "");

      case "timers.set": {
        if (!this.manifest.hasTimer) {
          throw new Error(
            `Worker "${workerName}" called env.timers.set() but does not define a timer() handler.`,
          );
        }
        const [key, opts] = args as [string, SetTimerOptions];
        timers.setTimer(workerName, key, opts, this.activationId);
        return undefined;
      }

      case "timers.cancel":
        timers.cancelTimer(workerName, String(args[0]), this.activationId);
        return undefined;

      case "timers.list":
        return timers.listTimers(
          workerName,
          typeof args[0] === "string" ? args[0] : "",
          this.activationId,
        );

      default:
        throw new Error(`Unknown env RPC method: ${String(method)}`);
    }
  }

  dispatchEvent(input: LiveEvent, timeoutMs = this.manifest.timeoutMs): Promise<void> {
    return this.invokeCall({ type: "dispatch_event", ...input }, timeoutMs);
  }

  dispatchTimer(timer: SlackTimerEvent, timeoutMs = this.manifest.timeoutMs): Promise<void> {
    return this.invokeCall({ type: "dispatch_timer", timer }, timeoutMs);
  }

  async dispatchCron(
    expression: string,
    scheduledMinute?: number,
    timeoutMs = this.manifest.timeoutMs,
  ): Promise<void> {
    const minute = scheduledMinute ?? Math.floor(Date.now() / 60_000);
    const startMs = Date.now();
    try {
      await this.invokeCall(
        { type: "dispatch_cron", expression, scheduledTime: minute * 60_000 },
        timeoutMs,
      );
    } catch (err) {
      this.deps.repo.logs.append({
        workerName: this.manifest.name,
        level: "error",
        source: `cron:${expression}`,
        message: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startMs,
      });
      throw err;
    }
  }

  // Swap only after init and timer handover commit. A failed candidate never publishes.
  async activatePresence(previous?: BunWorkerHost): Promise<void> {
    await this.deps.hub.presence.replace(previous?.watches, this.watches).catch((error) => {
      console.error(`[worker:${this.manifest.name}] presence sync failed:`, error);
    });
  }

  abortActiveCalls(): void {
    if (this.closed) return;
    for (const pending of this.pendingCalls.values()) {
      pending.controller.abort();
    }
    try {
      this.postToThread({ type: "abort_active" });
    } catch {
      // ignore if thread is already closing
    }
  }

  async shutdown(
    timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    reason: WorkerShutdownReason = "shutdown",
  ): Promise<void> {
    if (this.closed) return;
    const release = this.deps.hub.presence.replace(this.watches).catch((error) => {
      console.error(`[worker:${this.manifest.name}] presence cleanup failed:`, error);
    });
    try {
      await this.invokeCall({ type: "shutdown", reason }, timeoutMs);
    } catch {
      // proceed to terminate
    }
    this.close();
    await release;
  }

  private handleUnexpectedClose(): void {
    const label = this.manifest?.name ?? this.entryPath;
    console.error(`[worker:${label}] thread exited unexpectedly`);
    this.closed = true;
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.controller.abort();
      pending.reject(this.callError(pending, `Worker "${label}" thread exited unexpectedly`));
    }
    this.pendingCalls.clear();
    void this.deps.hub.presence.replace(this.watches).catch((error) => {
      console.error(`[worker:${label}] presence cleanup failed:`, error);
    });
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.controller.abort();
      pending.reject(new Error("Worker shut down"));
    }
    this.pendingCalls.clear();
    this.thread.terminate();
  }

  private expire(callId: string): void {
    this.pendingCalls.get(callId)?.controller.abort();
    this.pendingCalls.delete(callId);
  }

  private callError(
    call: PendingCall,
    message: string,
    errorCode?: string,
    retryAfterSec?: number,
  ): Error {
    if (call.sent) {
      return new BlockedExecutionError(`Check Slack write outcome. ${message}`);
    }
    if (errorCode === "BLOCKED") {
      return new BlockedExecutionError(message);
    }
    if (errorCode === "RATE_LIMITED" && typeof retryAfterSec === "number") {
      return new SlackRateLimitError(retryAfterSec, message);
    }
    return new Error(message);
  }

  private invokeCall(payload: HostCallPayload, timeoutMs: number): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error(`Worker "${this.manifest?.name}" is closed`));
    }
    const callId = `call-${this.callSeq++}`;
    return new Promise<void>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        const call = this.pendingCalls.get(callId);
        if (!call) return;
        this.expire(callId);
        this.postToThread({ type: "cancel", callId });
        rejectCall(
          this.callError(call, `Worker "${this.manifest.name}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      this.pendingCalls.set(callId, {
        resolve: resolveCall,
        reject: rejectCall,
        timer,
        controller: new AbortController(),
        background: 0,
        finished: false,
        sent: 0,
        timeoutMs,
        deadlineAt: Date.now() + timeoutMs,
      });
      this.postToThread({ ...payload, callId });
    });
  }
}

function resolveWorkerEntryUrl(): URL {
  if (import.meta.url.includes("/$bunfs/")) {
    return new URL("./runtime/worker-entry.js", import.meta.url);
  }
  return new URL("./worker-entry.ts", import.meta.url);
}
