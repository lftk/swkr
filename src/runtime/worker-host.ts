import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { extractInheritedModelOrigin, mergeAiConfigs } from "../ai/config-merge.ts";
import { HostStdioMcpManager } from "../ai/mcp-stdio-host.ts";
import type { PresenceWatches } from "../slack/presence.ts";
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
import { classifySlackMethod } from "../slack/method-policy.ts";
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
  private readonly stdioMcp: HostStdioMcpManager;
  private readonly pendingStdioOpens = new Map<string, string>();
  private readonly activeRpcAborts = new Map<string, AbortController>();
  private callSeq = 1;
  private readonly pendingCalls = new Map<string, PendingCall>();
  private fallbackWorkerDbs: WorkerDbManager | null = null;
  private dbReleasePromise: Promise<void> | null = null;
  private closed = false;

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

        const globalAi = deps.getAiConfig?.() ?? {};
        const mergedAi = mergeAiConfigs(globalAi.ai, config?.ai);
        const inheritedModelOrigin = extractInheritedModelOrigin(globalAi.ai, config?.ai);
        host.postToThread({
          type: "set_ai_config",
          defaultAccount: host.manifest.defaultAccount,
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
          const accountCtx = await host.resolveExecutionAccountContext();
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

  private async resolveExecutionAccountContext(): Promise<{
    accountId: string | null;
    selfUserId: string | null;
  }> {
    try {
      const accounts = await this.deps.hub.listAccounts();
      const preferred = this.manifest.defaultAccount;
      const selected = preferred
        ? accounts.find((a) => a.accountId === preferred)
        : accounts.length === 1
          ? accounts[0]
          : undefined;
      return selected
        ? { accountId: selected.accountId, selfUserId: selected.selfUserId }
        : { accountId: null, selfUserId: null };
    } catch {
      return { accountId: null, selfUserId: null };
    }
  }

  dispatchEvent(input: LiveEvent, timeoutMs = this.manifest.timeoutMs): Promise<void> {
    return this.invokeCall({ type: "dispatch_event", ...input }, timeoutMs);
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
      pending.reject(this.callError(pending, `Worker "${label}" thread exited unexpectedly`));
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
        pending.reject(this.callError(pending, "Worker shut down"));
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

  private expire(callId: string): void {
    const pending = this.pendingCalls.get(callId);
    if (pending) {
      pending.controller.abort();
      pending.dbController.abort();
    }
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
      this.pendingCalls.set(callId, {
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
