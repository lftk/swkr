import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { extractInheritedModelOrigin, mergeAiConfigs } from "../ai/config-merge.ts";
import { HostStdioMcpManager } from "../ai/mcp-stdio-host.ts";
import type { PresenceWatches } from "../slack/presence.ts";
import { isValidLiveEvent } from "../slack/account-selection.ts";
import type { LiveEvent } from "../slack/event.ts";
import type {
  AiWorkerConfig,
  DbParam,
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
import type { SlackHubSurface } from "../slack/hub.ts";
import type { SlackWorkersRepository, WorkerLogLevel } from "../storage/repository.ts";
import { isDbMutatedError, WorkerDbManager } from "../storage/worker-db.ts";
import { findWorkerProject, suggestWorkerName } from "../worker-config.ts";
import type { TimerScheduler } from "./timers.ts";
import type {
  DbBatchStatement,
  EnvRpcMethod,
  HostCallPayload,
  HostToWorkerMessage,
  SerializedFetchRequest,
  WorkerToHostMessage,
} from "./worker-protocol.ts";

export interface WorkerRuntimeDeps {
  hub: SlackHubSurface;
  repo: SlackWorkersRepository;
  timers: TimerScheduler;
  workerDbs?: WorkerDbManager;
  homeDir?: string;
  getAiConfig?: () => { ai?: AiWorkerConfig; error?: string };
  getExtraSecrets?: (
    workerName: string,
  ) => Promise<Record<string, string>> | Record<string, string>;
  onSourceConfig?: (dir: string, config?: SlackWorkerConfig) => void;
}

export class WorkerFetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerFetchTimeoutError";
  }
}

export class WorkerClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerClosedError";
  }
}

export interface WorkerInstance {
  readonly entryPath: string;
  readonly manifest: WorkerManifest;
  readonly isClosed?: boolean;
  dispatchEvent(input: LiveEvent, timeoutMs?: number): Promise<void>;
  dispatchTimer(timer: SlackTimerEvent, timeoutMs?: number): Promise<void>;
  dispatchCron(expression: string, scheduledMinute?: number, timeoutMs?: number): Promise<void>;
  dispatchFetch(request: Request, timeoutMs?: number, urlOverride?: string): Promise<Response>;
  abortActiveCalls?(): void;
  shutdown(timeoutMs?: number, reason?: WorkerShutdownReason): Promise<void>;
}

interface PendingFetch {
  headResolved: boolean;
  cancelled: boolean;
  resolveResponse: (res: Response) => void;
  rejectResponse: (err: Error) => void;
  streamController: ReadableStreamDefaultController<Uint8Array> | null;
  resolveResPull: (() => void) | null;
  streamClosed: boolean;
  resEndDeferred: boolean;
  deferredNullBodyResponse: Response | null;
  beginPostResponseUploadHandoff: (deadlineAt: number, reqBodyActive?: boolean) => boolean;
  pullRequestChunk: () => void;
  cancelRequestPump: (errorMessage?: string) => void;
  cleanupClientAbort: () => void;
  startMs: number;
  label: string;
}

interface PendingCall {
  accountId?: string;
  controller: AbortController;
  dbController: AbortController;
  background: number;
  finished: boolean;
  sent: number;
  dbPendingOps: number;
  externalEffectStarted: boolean;
  timeoutMs: number;
  deadlineAt: number;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  fetch?: PendingFetch;
}

const DEFAULT_LOAD_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_WAITUNTIL_UPLOAD_BUFFER_BYTES = 1024 * 1024;

export class BunWorkerHost implements WorkerInstance {
  public readonly entryPath: string;
  public readonly projectDir: string;
  public manifest!: WorkerManifest;
  private readonly thread: Worker;
  private readonly activationId = crypto.randomUUID();
  private readonly watches: PresenceWatches = new Map();
  private readonly stdioMcp: HostStdioMcpManager;
  private readonly pendingStdioOpens = new Map<string, string>();
  private readonly activeRpcAborts = new Map<string, AbortController>();
  private callSeq = 1;
  private readonly pendingCalls = new Map<string, PendingCall>();
  private fallbackWorkerDbs: WorkerDbManager | null = null;
  private dbReleasePromise: Promise<void> | null = null;
  private closed = false;

  get isClosed(): boolean {
    return this.closed;
  }

  private constructor(
    entryPath: string,
    projectDir: string,
    defaultStdioCwd: string,
    isInstalled: boolean,
    private readonly deps: WorkerRuntimeDeps,
  ) {
    this.entryPath = entryPath;
    this.projectDir = projectDir;
    this.stdioMcp = new HostStdioMcpManager(defaultStdioCwd, isInstalled, {
      onOpened: (connectionId) => {
        const reqId = this.pendingStdioOpens.get(connectionId);
        if (reqId) {
          this.pendingStdioOpens.delete(connectionId);
          this.safePostToThread({ type: "mcp_stdio_ack", reqId, ok: true });
        }
      },
      onMessage: (connectionId, line) => {
        this.safePostToThread({ type: "mcp_stdio_message", connectionId, line });
      },
      onError: (connectionId, error) => {
        const reqId = this.pendingStdioOpens.get(connectionId);
        if (reqId) {
          this.pendingStdioOpens.delete(connectionId);
          this.safePostToThread({ type: "mcp_stdio_ack", reqId, ok: false, error });
          return;
        }
        this.safePostToThread({ type: "mcp_stdio_error", connectionId, error });
      },
      onClosed: (connectionId, reason) => {
        const reqId = this.pendingStdioOpens.get(connectionId);
        if (reqId) {
          this.pendingStdioOpens.delete(connectionId);
          this.safePostToThread({
            type: "mcp_stdio_ack",
            reqId,
            ok: false,
            error: reason ?? "stdio MCP closed during startup",
          });
        }
        this.safePostToThread({ type: "mcp_stdio_closed", connectionId, reason });
      },
    });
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
    const homeDir = resolve(deps.homeDir ?? process.env.SWKR_HOME ?? resolve(homedir(), ".swkr"));
    let loadEntryPath = absEntry;
    let verifiedTempFile: string | null = null;
    const cleanupVerifiedTemp = () => {
      if (verifiedTempFile) {
        try {
          rmSync(verifiedTempFile, { force: true });
        } catch {
          // ignore cleanup failure
        }
        verifiedTempFile = null;
      }
    };

    if (project.kind === "installed" && project.bundleSha256) {
      // Read bytes ONCE, verify sha256, and import from an immutable private staging copy under
      // `$SWKR_HOME/run/loads/` (OUTSIDE `workers/<name>/`) so:
      // 1) a concurrent rename cannot swap main.js between digest verification and import(), and
      // 2) `workers/<name>/` strictly preserves the two-file contract (main.js + meta.json)
      //    so concurrent install/uninstall or crash residuals never block management commands.
      const bytes = readFileSync(absEntry);
      const actualSha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (actualSha !== project.bundleSha256) {
        throw new Error(
          `Installed Worker bundle "${absEntry}" digest mismatch (expected ${project.bundleSha256}, got ${actualSha}). Reinstall the Worker.`,
        );
      }
      const tempName = `.swkr-load-${crypto.randomUUID()}.mjs`;
      const loadStagingDir = join(homeDir, "run", "loads");
      try {
        mkdirSync(loadStagingDir, { recursive: true, mode: 0o700 });
        const stagedPath = join(loadStagingDir, tempName);
        writeFileSync(stagedPath, bytes, { flag: "wx", mode: 0o600 });
        verifiedTempFile = stagedPath;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EACCES" || code === "EROFS") {
          const fallbackPath = join(tmpdir(), tempName);
          writeFileSync(fallbackPath, bytes, { flag: "wx", mode: 0o600 });
          verifiedTempFile = fallbackPath;
        } else {
          throw err;
        }
      }
      loadEntryPath = verifiedTempFile;
    }

    let host: BunWorkerHost;
    try {
      if (project.kind === "source") deps.onSourceConfig?.(projectDir, config);
      const fallbackName = sanitizeWorkerName(
        suggestWorkerName(absEntry, projectDir, config !== undefined),
      );
      const defaultStdioCwd = project.kind === "source" ? projectDir : homeDir;
      host = new BunWorkerHost(
        absEntry,
        projectDir,
        defaultStdioCwd,
        project.kind === "installed",
        deps,
      );
      try {
        try {
          await host.load(loadTimeoutMs, loadEntryPath, config, fallbackName);
        } finally {
          cleanupVerifiedTemp();
        }
        const extraSecrets = deps.getExtraSecrets
          ? await deps.getExtraSecrets(host.manifest.name)
          : {};
        const accountCtx = await host.resolveExecutionAccountContext();
        beforeInit?.(host.manifest, host.activationId);

        const mergedVars: Record<string, string> = {
          ...(config?.vars ?? {}),
          ...extraSecrets,
          ...deps.repo.secrets.getMap(host.manifest.name),
        };
        host.postToThread({ type: "set_vars", vars: mergedVars });

        const globalAi = deps.getAiConfig?.() ?? {};
        const mergedAi = mergeAiConfigs(globalAi.ai, config?.ai);
        const inheritedModelOrigin = extractInheritedModelOrigin(globalAi.ai, config?.ai);
        host.postToThread({
          type: "set_ai_config",
          defaultAccount: accountCtx.accountId,
          config: {
            config: mergedAi,
            ...(inheritedModelOrigin ? { inheritedModelOrigin } : {}),
            // Always pass explicit source-separated arrays so SkillManager never falls back
            // to merged `config.skills` and misinterprets global relative paths as project paths.
            globalSkills: globalAi.ai?.skills ?? [],
            projectSkills: config?.ai?.skills ?? [],
            homeDir,
            isInstalled: project.kind === "installed",
            ...(project.kind === "source" ? { sourceDir: projectDir } : {}),
            ...(project.kind === "installed" && project.bundledSkills
              ? { bundledSkills: project.bundledSkills }
              : {}),
            ...(globalAi.error ? { globalConfigError: globalAi.error } : {}),
          },
        });

        if (host.manifest.hasInit && !deps.repo.isPaused(host.manifest.name)) {
          await host.invokeCall({ type: "init", ...accountCtx }, loadTimeoutMs);
        }
        return host;
      } catch (err) {
        await host.closeAndWait();
        throw err;
      }
    } finally {
      cleanupVerifiedTemp();
    }
  }

  private postToThread(message: HostToWorkerMessage): void {
    this.thread.postMessage(message);
  }

  private safePostToThread(message: HostToWorkerMessage): void {
    if (this.closed) return;
    try {
      this.thread.postMessage(message);
    } catch {
      // Thread may already be terminating.
    }
  }

  private load(
    timeoutMs: number,
    loadEntryPath: string,
    config?: SlackWorkerConfig,
    fallbackName?: string,
  ): Promise<void> {
    return new Promise<void>((resolveLoad, rejectLoad) => {
      let settled = false;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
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
              this.close();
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
          case "fetch_req_pull": {
            const fetchState = this.pendingCalls.get(msg.callId)?.fetch;
            if (!fetchState) {
              this.safePostToThread({ type: "fetch_req_end", callId: msg.callId });
              return;
            }
            fetchState.pullRequestChunk();
            return;
          }

          case "fetch_req_cancel": {
            const fetchState = this.pendingCalls.get(msg.callId)?.fetch;
            fetchState?.cancelRequestPump();
            return;
          }

          case "fetch_res_head": {
            const pending = this.pendingCalls.get(msg.callId);
            const fetchState = pending?.fetch;
            if (!pending || !fetchState || fetchState.headResolved) return;

            let response: Response;
            try {
              const headers = new Headers(msg.headers);
              if (!msg.hasBody) {
                response = new Response(null, {
                  status: msg.status,
                  statusText: msg.statusText,
                  headers,
                });
              } else {
                const body = new ReadableStream<Uint8Array>(
                  {
                    start: (controller) => {
                      fetchState.streamController = controller;
                    },
                    pull: () => {
                      if (fetchState.streamClosed || fetchState.cancelled) return;
                      return new Promise<void>((resolve) => {
                        fetchState.resolveResPull = resolve;
                        this.safePostToThread({ type: "fetch_res_pull", callId: msg.callId });
                      });
                    },
                    cancel: () => {
                      if (fetchState.streamClosed || fetchState.cancelled) return;
                      fetchState.cancelled = true;
                      fetchState.streamClosed = true;
                      const resolvePull = fetchState.resolveResPull;
                      fetchState.resolveResPull = null;
                      fetchState.cleanupClientAbort();
                      this.safePostToThread({ type: "fetch_res_cancel", callId: msg.callId });
                      resolvePull?.();
                    },
                  },
                  { highWaterMark: 0 },
                );
                response = new Response(body, {
                  status: msg.status,
                  statusText: msg.statusText,
                  headers,
                });
              }
            } catch (err) {
              clearTimeout(pending.timer);
              this.expire(msg.callId, "Invalid Worker response");
              this.safePostToThread({ type: "fetch_res_cancel", callId: msg.callId });
              fetchState.rejectResponse(err instanceof Error ? err : new Error(String(err)));
              return;
            }

            clearTimeout(pending.timer);
            fetchState.headResolved = true;
            if (!msg.hasBody) {
              if (
                (pending.background > 0 || msg.reqBodyActive) &&
                fetchState.beginPostResponseUploadHandoff(pending.deadlineAt, msg.reqBodyActive)
              ) {
                fetchState.deferredNullBodyResponse = response;
              } else {
                fetchState.streamClosed = true;
                fetchState.cleanupClientAbort();
                fetchState.resolveResponse(response);
              }
              return;
            }
            fetchState.resolveResponse(response);
            return;
          }

          case "fetch_res_chunk": {
            const fetchState = this.pendingCalls.get(msg.callId)?.fetch;
            if (!fetchState || fetchState.streamClosed || fetchState.cancelled) return;
            const resolvePull = fetchState.resolveResPull;
            fetchState.resolveResPull = null;
            try {
              fetchState.streamController?.enqueue(msg.chunk);
            } catch {
              fetchState.cancelled = true;
              fetchState.streamClosed = true;
              fetchState.cleanupClientAbort();
              this.safePostToThread({ type: "fetch_res_cancel", callId: msg.callId });
            }
            resolvePull?.();
            return;
          }

          case "fetch_res_end": {
            const pending = this.pendingCalls.get(msg.callId);
            const fetchState = pending?.fetch;
            if (!pending || !fetchState || fetchState.streamClosed) return;
            if (
              (pending.background > 0 || msg.reqBodyActive) &&
              fetchState.beginPostResponseUploadHandoff(pending.deadlineAt, msg.reqBodyActive)
            ) {
              fetchState.resEndDeferred = true;
              return;
            }
            fetchState.streamClosed = true;
            const resolvePull = fetchState.resolveResPull;
            fetchState.resolveResPull = null;
            fetchState.cleanupClientAbort();
            try {
              fetchState.streamController?.close();
            } catch {
              // already closed
            }
            resolvePull?.();
            return;
          }

          case "fetch_res_error": {
            const fetchState = this.pendingCalls.get(msg.callId)?.fetch;
            if (!fetchState || fetchState.streamClosed) return;
            fetchState.resEndDeferred = false;
            fetchState.streamClosed = true;
            const resolvePull = fetchState.resolveResPull;
            fetchState.resolveResPull = null;
            fetchState.cleanupClientAbort();
            try {
              fetchState.streamController?.error(new Error(msg.error));
            } catch {
              // already errored or closed
            }
            resolvePull?.();
            return;
          }

          case "call_done": {
            const pending = this.pendingCalls.get(msg.callId);
            if (!pending) return;
            clearTimeout(pending.timer);
            pending.finished = true;
            if (pending.fetch) {
              const fetchState = pending.fetch;
              if (!msg.ok || !pending.background) {
                this.expire(msg.callId, msg.ok ? undefined : msg.error ?? "Worker fetch error");
              }
              if (!fetchState.headResolved) {
                fetchState.cleanupClientAbort();
                if (msg.ok) {
                  fetchState.rejectResponse(
                    new Error(`Worker "${this.manifest.name}" fetch() completed without a Response`),
                  );
                } else {
                  fetchState.rejectResponse(
                    this.callError(
                      pending,
                      msg.error ?? "Worker fetch handler error",
                      msg.errorCode,
                      msg.retryAfterSec,
                    ),
                  );
                }
              } else {
                if (
                  !fetchState.streamClosed &&
                  !(msg.ok && (fetchState.resEndDeferred || fetchState.deferredNullBodyResponse))
                ) {
                  fetchState.streamClosed = true;
                  const resolvePull = fetchState.resolveResPull;
                  fetchState.resolveResPull = null;
                  fetchState.cleanupClientAbort();
                  try {
                    if (msg.ok) fetchState.streamController?.close();
                    else
                      fetchState.streamController?.error(
                        new Error(msg.error ?? "Worker fetch stream error"),
                      );
                  } catch {
                    // already closed
                  }
                  resolvePull?.();
                }
                if (!msg.ok && !fetchState.cancelled) {
                  this.deps.repo.logs.append({
                    workerName: this.manifest.name,
                    level: "error",
                    source: "fetch",
                    message: `${fetchState.label}: ${msg.error ?? "Worker fetch stream error"}`,
                    durationMs: Date.now() - fetchState.startMs,
                  });
                }
              }
              return;
            }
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

          case "cancel_rpc": {
            this.activeRpcAborts.get(msg.rpcId)?.abort("rpc_cancelled");
            return;
          }

          case "mcp_stdio_open": {
            this.pendingStdioOpens.set(msg.connectionId, msg.reqId);
            this.stdioMcp.open({
              connectionId: msg.connectionId,
              serverName: msg.serverName,
              command: msg.command,
              args: msg.args,
              env: msg.env,
              cwd: msg.cwd,
            });
            return;
          }

          case "mcp_stdio_send": {
            void this.stdioMcp
              .send(msg.connectionId, msg.line)
              .then(() => {
                this.safePostToThread({ type: "mcp_stdio_ack", reqId: msg.reqId, ok: true });
              })
              .catch((err) => {
                this.safePostToThread({
                  type: "mcp_stdio_ack",
                  reqId: msg.reqId,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            return;
          }

          case "mcp_stdio_close": {
            void this.stdioMcp
              .closeConnection(msg.connectionId)
              .then(() => {
                this.safePostToThread({ type: "mcp_stdio_ack", reqId: msg.reqId, ok: true });
              })
              .catch((err) => {
                this.safePostToThread({
                  type: "mcp_stdio_ack",
                  reqId: msg.reqId,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            return;
          }
        }
      };

      this.postToThread({ type: "load", entryPath: loadEntryPath, config, fallbackName });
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
    const rpcAbort = new AbortController();
    this.activeRpcAborts.set(rpcId, rpcAbort);
    try {
      const call = this.pendingCalls.get(callId);
      if (!call || this.closed) throw new BlockedExecutionError("Expired Worker call");
      const result = await this.executeEnvMethod(call, rpcAbort.signal, method, args);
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
    } finally {
      this.activeRpcAborts.delete(rpcId);
    }
  }

  private async executeEnvMethod(
    call: PendingCall,
    rpcSignal: AbortSignal,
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

      case "slack.resolveAccount": {
        const [requestedAccountId] = args as [string | undefined];
        return this.resolveCallAccountId(requestedAccountId, call.accountId);
      }

      case "slack.apiCall": {
        const [requestedAccountId, apiMethod, params] = args as [
          string | undefined,
          string,
          Record<string, unknown> | undefined,
        ];
        const accountId = this.resolveCallAccountId(requestedAccountId, call.accountId);
        const signal = AbortSignal.any([call.controller.signal, rpcSignal]);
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
        const accountId = this.resolveCallAccountId(requested, call.accountId);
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

      case "db.exec": {
        const signal = AbortSignal.any([
          call.dbController.signal,
          rpcSignal,
          AbortSignal.timeout(call.timeoutMs),
        ]);
        let tracked = false;
        try {
          const out = await this.getWorkerDbs().exec(workerName, args[0] as string, {
            ownerId: this.activationId,
            signal,
            onStart: () => {
              tracked = true;
              call.dbPendingOps++;
            },
            onReadOnly: () => {
              if (tracked) {
                tracked = false;
                call.dbPendingOps--;
              }
            },
          });
          if (out.mutated) call.externalEffectStarted = true;
          return undefined;
        } catch (err) {
          if (isDbMutatedError(err)) call.externalEffectStarted = true;
          throw err;
        } finally {
          if (tracked) call.dbPendingOps--;
        }
      }
      case "db.all": {
        const [sql, params] = args as [string, DbParam[]];
        const signal = AbortSignal.any([
          call.dbController.signal,
          rpcSignal,
          AbortSignal.timeout(call.timeoutMs),
        ]);
        let tracked = false;
        try {
          const out = await this.getWorkerDbs().all(workerName, sql, params, {
            ownerId: this.activationId,
            signal,
            onStart: () => {
              tracked = true;
              call.dbPendingOps++;
            },
            onReadOnly: () => {
              if (tracked) {
                tracked = false;
                call.dbPendingOps--;
              }
            },
          });
          if (out.mutated) call.externalEffectStarted = true;
          return out.result;
        } catch (err) {
          if (isDbMutatedError(err)) call.externalEffectStarted = true;
          throw err;
        } finally {
          if (tracked) call.dbPendingOps--;
        }
      }
      case "db.first": {
        const [sql, params] = args as [string, DbParam[]];
        const signal = AbortSignal.any([
          call.dbController.signal,
          rpcSignal,
          AbortSignal.timeout(call.timeoutMs),
        ]);
        let tracked = false;
        try {
          const out = await this.getWorkerDbs().first(workerName, sql, params, {
            ownerId: this.activationId,
            signal,
            onStart: () => {
              tracked = true;
              call.dbPendingOps++;
            },
            onReadOnly: () => {
              if (tracked) {
                tracked = false;
                call.dbPendingOps--;
              }
            },
          });
          if (out.mutated) call.externalEffectStarted = true;
          return out.result;
        } catch (err) {
          if (isDbMutatedError(err)) call.externalEffectStarted = true;
          throw err;
        } finally {
          if (tracked) call.dbPendingOps--;
        }
      }
      case "db.run": {
        const [sql, params] = args as [string, DbParam[]];
        const signal = AbortSignal.any([
          call.dbController.signal,
          rpcSignal,
          AbortSignal.timeout(call.timeoutMs),
        ]);
        let tracked = false;
        try {
          const out = await this.getWorkerDbs().run(workerName, sql, params, {
            ownerId: this.activationId,
            signal,
            onStart: () => {
              tracked = true;
              call.dbPendingOps++;
            },
            onReadOnly: () => {
              if (tracked) {
                tracked = false;
                call.dbPendingOps--;
              }
            },
          });
          if (out.mutated) call.externalEffectStarted = true;
          return out.result;
        } catch (err) {
          if (isDbMutatedError(err)) call.externalEffectStarted = true;
          throw err;
        } finally {
          if (tracked) call.dbPendingOps--;
        }
      }
      case "db.batch": {
        const [statements] = args as [DbBatchStatement[]];
        const signal = AbortSignal.any([
          call.dbController.signal,
          rpcSignal,
          AbortSignal.timeout(call.timeoutMs),
        ]);
        let tracked = false;
        try {
          const out = await this.getWorkerDbs().batch(workerName, statements, {
            ownerId: this.activationId,
            signal,
            onStart: () => {
              tracked = true;
              call.dbPendingOps++;
            },
            onReadOnly: () => {
              if (tracked) {
                tracked = false;
                call.dbPendingOps--;
              }
            },
          });
          if (out.mutated) call.externalEffectStarted = true;
          return out.result;
        } catch (err) {
          if (isDbMutatedError(err)) call.externalEffectStarted = true;
          throw err;
        } finally {
          if (tracked) call.dbPendingOps--;
        }
      }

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

      case "runtime.markExternalEffect": {
        if (call.controller.signal.aborted || this.closed) {
          throw new BlockedExecutionError("Expired or aborted Worker call");
        }
        call.externalEffectStarted = true;
        return undefined;
      }

      default:
        throw new Error(`Unknown env RPC method: ${String(method)}`);
    }
  }

  private resolveCallAccountId(
    requestedAccountId: string | undefined,
    callAccountId: string | undefined,
  ): string {
    if (requestedAccountId !== undefined) {
      return this.deps.hub.resolveAccountId(requestedAccountId);
    }
    if (callAccountId !== undefined) {
      return this.deps.hub.resolveAccountId(callAccountId);
    }
    return this.deps.hub.resolveAccountId(undefined, this.manifest.defaultAccount);
  }

  private async resolveExecutionAccountContext(): Promise<{
    accountId: string;
    selfUserId: string;
  }> {
    return await this.deps.hub.resolveExecutionAccount(undefined, this.manifest.defaultAccount);
  }

  dispatchEvent(input: LiveEvent, timeoutMs = this.manifest.timeoutMs): Promise<void> {
    const normalized =
      input && typeof input === "object"
        ? { accountId: input.accountId, selfUserId: input.selfUserId, event: input.event }
        : input;
    if (!isValidLiveEvent(normalized)) {
      return Promise.reject(
        new Error("Invalid Slack event: accountId, selfUserId, and event.type must be non-empty strings."),
      );
    }
    try {
      this.deps.hub.assertEventIdentity(normalized.accountId, normalized.selfUserId);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return this.invokeCall(
      {
        type: "dispatch_event",
        accountId: normalized.accountId,
        selfUserId: normalized.selfUserId,
        event: normalized.event,
      },
      timeoutMs,
    );
  }

  async dispatchTimer(timer: SlackTimerEvent, timeoutMs = this.manifest.timeoutMs): Promise<void> {
    const accountCtx = await this.resolveExecutionAccountContext();
    return this.invokeCall({ type: "dispatch_timer", timer, ...accountCtx }, timeoutMs);
  }

  async dispatchCron(
    expression: string,
    scheduledMinute?: number,
    timeoutMs = this.manifest.timeoutMs,
  ): Promise<void> {
    const minute = scheduledMinute ?? Math.floor(Date.now() / 60_000);
    const startMs = Date.now();
    try {
      const accountCtx = await this.resolveExecutionAccountContext();
      await this.invokeCall(
        {
          type: "dispatch_cron",
          expression,
          scheduledTime: minute * 60_000,
          ...accountCtx,
        },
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

  async dispatchFetch(
    request: Request,
    timeoutMs = this.manifest.timeoutMs,
    urlOverride?: string,
  ): Promise<Response> {
    if (this.closed) {
      throw new WorkerClosedError(`Worker "${this.manifest?.name}" is closed`);
    }
    const startMs = Date.now();
    const requestUrl = urlOverride ?? request.url;
    const url = new URL(requestUrl);
    const label = `${request.method.toUpperCase()} ${url.pathname}`;
    let clientAborted = false;

    try {
      const accountCtx = await this.resolveExecutionAccountContext();
      if (this.closed) {
        throw new WorkerClosedError(`Worker "${this.manifest?.name}" is closed`);
      }
      if (request.signal.aborted) {
        clientAborted = true;
        throw new Error("Client aborted request");
      }

      const method = request.method.toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
      const serialized: SerializedFetchRequest = {
        url: requestUrl,
        method,
        headers: Array.from(request.headers.entries()),
        hasBody,
      };
      const callId = `call-${this.callSeq++}`;

      return await new Promise<Response>((resolveResponse, rejectResponse) => {
        const reqStream = hasBody ? request.body : null;
        let reqReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let reqDone = !reqStream;
        let reqError: string | null = null;
        let waitingPull = false;
        let workerConsumingReq = false;
        let drainingForWaitUntil = false;
        let reqLoopRunning = false;
        const bufferedChunks: Uint8Array[] = [];
        let bufferedBytes = 0;
        let deferredUploadTimer: ReturnType<typeof setTimeout> | null = null;
        let fetchState!: PendingFetch;

        const clearDeferredUploadTimer = () => {
          if (deferredUploadTimer) {
            clearTimeout(deferredUploadTimer);
            deferredUploadTimer = null;
          }
        };

        const finishDeferredResponse = (deferredError?: Error) => {
          clearDeferredUploadTimer();
          if (!fetchState) return;
          if (fetchState.deferredNullBodyResponse) {
            const res = fetchState.deferredNullBodyResponse;
            fetchState.deferredNullBodyResponse = null;
            fetchState.streamClosed = true;
            fetchState.cleanupClientAbort();
            if (deferredError) {
              fetchState.rejectResponse(deferredError);
            } else {
              fetchState.resolveResponse(res);
            }
          }
          if (fetchState.resEndDeferred && !fetchState.streamClosed) {
            fetchState.resEndDeferred = false;
            fetchState.streamClosed = true;
            const resolvePull = fetchState.resolveResPull;
            fetchState.resolveResPull = null;
            fetchState.cleanupClientAbort();
            try {
              if (deferredError) fetchState.streamController?.error(deferredError);
              else fetchState.streamController?.close();
            } catch {
              // already closed
            }
            resolvePull?.();
          }
        };

        const cancelRequestPump = (errorMessage?: string) => {
          clearDeferredUploadTimer();
          drainingForWaitUntil = false;
          if (reqDone) {
            finishDeferredResponse();
            return;
          }
          reqDone = true;
          if (reqReader) {
            void reqReader.cancel(errorMessage ?? "cancelled").catch(() => {});
            reqReader = null;
          } else if (reqStream && !reqStream.locked) {
            void reqStream.cancel(errorMessage ?? "cancelled").catch(() => {});
          }
          if (errorMessage) {
            waitingPull = false;
            reqError = errorMessage;
            this.safePostToThread({
              type: "fetch_req_error",
              callId,
              error: errorMessage,
            });
          } else if (waitingPull) {
            waitingPull = false;
            this.safePostToThread({ type: "fetch_req_end", callId });
          }
          finishDeferredResponse();
        };

        const advanceReqReader = () => {
          if (reqLoopRunning || reqDone || !reqStream || this.closed) return;
          reqLoopRunning = true;
          void (async () => {
            let idleReadTimer: ReturnType<typeof setTimeout> | null = null;
            const clearIdleReadTimer = () => {
              if (idleReadTimer) {
                clearTimeout(idleReadTimer);
                idleReadTimer = null;
              }
            };
            try {
              reqReader ??= reqStream.getReader();
              while (!reqDone && !this.closed) {
                const wantForPull = waitingPull;
                // Allow reading at bufferedBytes === MAX so exact 1 MiB uploads still observe EOF.
                const wantForDrain =
                  drainingForWaitUntil && bufferedBytes <= MAX_WAITUNTIL_UPLOAD_BUFFER_BYTES;
                if (!wantForPull && !wantForDrain) break;

                // Bound stalled request uploads even after response headers have started streaming
                // (e.g., `return new Response(request.body)`) without affecting SSE responses.
                clearIdleReadTimer();
                idleReadTimer = setTimeout(() => {
                  idleReadTimer = null;
                  if (reqDone) return;
                  const timeoutMsg = `Worker "${this.manifest.name}" upload read timed out after ${timeoutMs}ms`;
                  const err = new WorkerFetchTimeoutError(timeoutMsg);
                  finishDeferredResponse(err);
                  this.safePostToThread({ type: "cancel", callId, reason: "timeout" });
                  this.expire(callId, timeoutMsg);
                }, timeoutMs);

                const { done, value } = await reqReader.read();
                clearIdleReadTimer();
                if (reqDone || this.closed) break;
                if (done) {
                  reqDone = true;
                  drainingForWaitUntil = false;
                  reqReader = null;
                  if (waitingPull) {
                    waitingPull = false;
                    this.safePostToThread({ type: "fetch_req_end", callId });
                  }
                  finishDeferredResponse();
                  break;
                }
                if (value && value.byteLength > 0) {
                  if (waitingPull) {
                    waitingPull = false;
                    this.safePostToThread({ type: "fetch_req_chunk", callId, chunk: value });
                  } else if (drainingForWaitUntil) {
                    if (bufferedBytes + value.byteLength > MAX_WAITUNTIL_UPLOAD_BUFFER_BYTES) {
                      if (workerConsumingReq) {
                        // Active background upload: buffer this chunk and pause drain until Worker pulls.
                        bufferedChunks.push(value);
                        bufferedBytes += value.byteLength;
                        break;
                      }
                      // Un-pulled upload exceeded cap: release deferred response without blocking.
                      reqDone = true;
                      drainingForWaitUntil = false;
                      reqError = "Request body exceeded post-response background buffer limit";
                      const r = reqReader;
                      reqReader = null;
                      void r?.cancel("buffer_limit").catch(() => {});
                      finishDeferredResponse();
                      break;
                    }
                    bufferedChunks.push(value);
                    bufferedBytes += value.byteLength;
                  }
                }
              }
            } catch (err) {
              clearIdleReadTimer();
              if (!reqDone && !this.closed) {
                reqDone = true;
                drainingForWaitUntil = false;
                reqReader = null;
                const message = err instanceof Error ? err.message : String(err);
                if (waitingPull) {
                  waitingPull = false;
                  this.safePostToThread({ type: "fetch_req_error", callId, error: message });
                } else {
                  reqError = message;
                }
                finishDeferredResponse();
              }
            } finally {
              clearIdleReadTimer();
              reqLoopRunning = false;
              if (
                !reqDone &&
                !this.closed &&
                (waitingPull ||
                  (drainingForWaitUntil && bufferedBytes <= MAX_WAITUNTIL_UPLOAD_BUFFER_BYTES))
              ) {
                advanceReqReader();
              }
            }
          })();
        };

        const pullRequestChunk = () => {
          if (drainingForWaitUntil) {
            workerConsumingReq = true;
          }
          if (bufferedChunks.length > 0) {
            const next = bufferedChunks.shift()!;
            bufferedBytes -= next.byteLength;
            this.safePostToThread({ type: "fetch_req_chunk", callId, chunk: next });
            advanceReqReader();
            return;
          }
          if (reqError !== null) {
            const message = reqError;
            reqError = null;
            this.safePostToThread({ type: "fetch_req_error", callId, error: message });
            return;
          }
          if (reqDone || !reqStream || this.closed) {
            this.safePostToThread({ type: "fetch_req_end", callId });
            finishDeferredResponse();
            return;
          }
          waitingPull = true;
          advanceReqReader();
        };

        const beginPostResponseUploadHandoff = (
          deadlineAt: number,
          reqBodyActive = false,
        ): boolean => {
          workerConsumingReq = reqBodyActive || waitingPull;
          if (reqDone || !reqStream || this.closed) return false;
          if (!drainingForWaitUntil) {
            drainingForWaitUntil = true;
            const remainingMs = Math.max(1, deadlineAt - Date.now());
            deferredUploadTimer = setTimeout(() => {
              deferredUploadTimer = null;
              if (reqDone) return;
              const timeoutMsg = `Worker "${this.manifest.name}" upload timed out after ${timeoutMs}ms`;
              const err = new WorkerFetchTimeoutError(timeoutMsg);
              // Reject/error any deferred response FIRST, then deliver cancel BEFORE expiring
              // so abort listeners fire and further host RPCs from this timed-out call are blocked.
              finishDeferredResponse(err);
              this.safePostToThread({ type: "cancel", callId, reason: "timeout" });
              this.expire(callId, timeoutMsg);
            }, remainingMs);
            advanceReqReader();
          }
          return !reqDone;
        };

        const onClientAbort = () => {
          const call = this.pendingCalls.get(callId);
          if (!call || !call.fetch) return;
          if (!call.fetch.headResolved) {
            clientAborted = true;
            clearTimeout(call.timer);
            // Send cancel BEFORE expire() rejects pending upload reads so abort listeners fire reliably.
            this.safePostToThread({ type: "cancel", callId, reason: "client_disconnect" });
            this.expire(callId, "Client aborted request");
            rejectResponse(new Error("Client aborted request"));
          } else {
            // Notify Worker of client disconnect BEFORE settling any deferred response or erroring
            // the upload stream so request.signal abort listeners always observe the disconnect.
            if (!call.fetch.cancelled) {
              call.fetch.cancelled = true;
              this.safePostToThread({ type: "fetch_res_cancel", callId });
            }
            if (call.fetch.deferredNullBodyResponse || call.fetch.resEndDeferred) {
              clientAborted = true;
              finishDeferredResponse(new Error("Client aborted request"));
            }
            if (!reqDone) {
              call.fetch.cancelRequestPump("Client aborted request");
            }
            if (!call.fetch.streamClosed) {
              call.fetch.streamClosed = true;
              const resolvePull = call.fetch.resolveResPull;
              call.fetch.resolveResPull = null;
              try {
                call.fetch.streamController?.close();
              } catch {
                // already closed
              }
              resolvePull?.();
            }
          }
        };

        let abortCleaned = false;
        const cleanupClientAbort = () => {
          if (abortCleaned) return;
          abortCleaned = true;
          request.signal.removeEventListener("abort", onClientAbort);
        };
        request.signal.addEventListener("abort", onClientAbort, { once: true });

        const timer = setTimeout(() => {
          const call = this.pendingCalls.get(callId);
          if (!call || call.fetch?.headResolved) return;
          const timeoutMsg = `Worker "${this.manifest.name}" timed out after ${timeoutMs}ms`;
          // Send cancel BEFORE expire() rejects pending upload reads so abort listeners fire reliably.
          this.safePostToThread({ type: "cancel", callId, reason: "timeout" });
          this.expire(callId, timeoutMsg);
          rejectResponse(new WorkerFetchTimeoutError(timeoutMsg));
        }, timeoutMs);

        fetchState = {
          headResolved: false,
          cancelled: false,
          resolveResponse,
          rejectResponse,
          streamController: null,
          resolveResPull: null,
          streamClosed: false,
          resEndDeferred: false,
          deferredNullBodyResponse: null,
          beginPostResponseUploadHandoff,
          pullRequestChunk,
          cancelRequestPump,
          cleanupClientAbort,
          startMs,
          label,
        };

        this.pendingCalls.set(callId, {
          accountId: accountCtx.accountId,
          resolve: () => {},
          reject: rejectResponse,
          timer,
          controller: new AbortController(),
          dbController: new AbortController(),
          background: 0,
          finished: false,
          sent: 0,
          dbPendingOps: 0,
          externalEffectStarted: false,
          timeoutMs,
          deadlineAt: Date.now() + timeoutMs,
          fetch: fetchState,
        });

        this.postToThread({
          type: "dispatch_fetch",
          callId,
          request: serialized,
          ...accountCtx,
        });
      });
    } catch (err) {
      if (!clientAborted) {
        this.deps.repo.logs.append({
          workerName: this.manifest.name,
          level: "error",
          source: "fetch",
          message: `${label}: ${err instanceof Error ? err.message : String(err)}`,
          durationMs: Date.now() - startMs,
        });
      }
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
      // Always abort Slack/external RPCs (preserving queued Slack write cancellation on unload).
      pending.controller.abort();
      // Preserve env.db access for completed handlers' ctx.waitUntil() tasks during the graceful
      // shutdown budget; unfinished handlers' DB calls are cancelled immediately, and close()
      // aborts everything once shutdown completes or times out.
      if (!pending.finished) {
        pending.dbController.abort();
      }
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
    this.stdioMcp.rejectNewOpens();
    if (this.closed) {
      await Promise.all([this.stdioMcp.closeAll(1_500), this.releaseWorkerDb()]);
      return;
    }
    const release = this.deps.hub.presence.replace(this.watches).catch((error) => {
      console.error(`[worker:${this.manifest.name}] presence cleanup failed:`, error);
    });
    try {
      await this.invokeCall({ type: "shutdown", reason, timeoutMs }, timeoutMs);
    } catch {
      // proceed to terminate
    }
    await this.closeAndWait(1_500);
    await release;
  }

  private handleUnexpectedClose(): void {
    const label = this.manifest?.name ?? this.entryPath;
    console.error(`[worker:${label}] thread exited unexpectedly`);
    this.closed = true;
    void this.releaseWorkerDb();
    this.pendingStdioOpens.clear();
    void this.stdioMcp.closeAll(1_500);
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.controller.abort();
      pending.dbController.abort();
      if (pending.fetch) {
        const hadDeferredNull = pending.fetch.deferredNullBodyResponse !== null;
        pending.fetch.deferredNullBodyResponse = null;
        pending.fetch.resEndDeferred = false;
        pending.fetch.cancelRequestPump();
        pending.fetch.cleanupClientAbort();
        const err = new WorkerClosedError(`Worker "${label}" thread exited unexpectedly`);
        if (!pending.fetch.headResolved || hadDeferredNull) {
          pending.fetch.rejectResponse(err);
        } else if (!pending.fetch.streamClosed) {
          pending.fetch.streamClosed = true;
          const resolvePull = pending.fetch.resolveResPull;
          pending.fetch.resolveResPull = null;
          try {
            pending.fetch.streamController?.error(err);
          } catch {
            // already closed
          }
          resolvePull?.();
        }
      } else {
        pending.reject(this.callError(pending, `Worker "${label}" thread exited unexpectedly`));
      }
    }
    this.pendingCalls.clear();
    void this.deps.hub.presence.replace(this.watches).catch((error) => {
      console.error(`[worker:${label}] presence cleanup failed:`, error);
    });
  }

  private getWorkerDbs(): WorkerDbManager {
    if (this.deps.workerDbs) return this.deps.workerDbs;
    if (!this.fallbackWorkerDbs) {
      this.fallbackWorkerDbs = new WorkerDbManager(":memory:");
    }
    return this.fallbackWorkerDbs;
  }

  private releaseWorkerDb(): Promise<void> {
    if (this.dbReleasePromise) return this.dbReleasePromise;
    this.dbReleasePromise = (async () => {
      if (this.manifest && this.deps.workerDbs) {
        await this.deps.workerDbs.release(this.manifest.name, this.activationId);
      }
      if (this.fallbackWorkerDbs) {
        const fallback = this.fallbackWorkerDbs;
        this.fallbackWorkerDbs = null;
        await fallback.closeAll();
      }
    })();
    return this.dbReleasePromise;
  }

  private close(): void {
    if (!this.closed) {
      this.closed = true;
      void this.releaseWorkerDb();
      this.pendingStdioOpens.clear();
      for (const pending of this.pendingCalls.values()) {
        clearTimeout(pending.timer);
        pending.controller.abort();
        pending.dbController.abort();
        if (pending.fetch) {
          const hadDeferredNull = pending.fetch.deferredNullBodyResponse !== null;
          pending.fetch.deferredNullBodyResponse = null;
          pending.fetch.resEndDeferred = false;
          pending.fetch.cancelRequestPump();
          pending.fetch.cleanupClientAbort();
          const err = new WorkerClosedError("Worker shut down");
          if (!pending.fetch.headResolved || hadDeferredNull) {
            pending.fetch.rejectResponse(err);
          } else if (!pending.fetch.streamClosed) {
            pending.fetch.streamClosed = true;
            const resolvePull = pending.fetch.resolveResPull;
            pending.fetch.resolveResPull = null;
            try {
              pending.fetch.streamController?.error(err);
            } catch {
              // already closed
            }
            resolvePull?.();
          }
        } else {
          pending.reject(this.callError(pending, "Worker shut down"));
        }
      }
      this.pendingCalls.clear();
      this.thread.terminate();
    }
    void this.stdioMcp.closeAll(1_500);
  }

  private async closeAndWait(stdioBudgetMs = 1_500): Promise<void> {
    this.close();
    await Promise.all([this.stdioMcp.closeAll(stdioBudgetMs), this.releaseWorkerDb()]);
  }

  private expire(callId: string, reqError?: string): void {
    const call = this.pendingCalls.get(callId);
    if (!call) return;
    if (call.fetch) {
      call.fetch.cancelRequestPump(reqError);
      call.fetch.cleanupClientAbort();
    }
    call.controller.abort();
    call.dbController.abort();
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
    if (call.externalEffectStarted || call.dbPendingOps > 0) {
      return new BlockedExecutionError(`Check external side effect outcome. ${message}`);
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
      const callAccountId = "accountId" in payload ? payload.accountId : undefined;
      this.pendingCalls.set(callId, {
        accountId: callAccountId,
        resolve: resolveCall,
        reject: rejectCall,
        timer,
        controller: new AbortController(),
        dbController: new AbortController(),
        background: 0,
        finished: false,
        sent: 0,
        dbPendingOps: 0,
        externalEffectStarted: false,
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
