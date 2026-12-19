import { existsSync } from "node:fs";
import type { SlackAccountInfo } from "../sdk/index.ts";
import { createWorkerLoader } from "../container.ts";
import { loadGlobalAiConfig, type SwkrConfig } from "../config.ts";
import { DaemonIpcClient } from "../daemon/ipc-client.ts";
import { CronScheduler } from "../runtime/cron.ts";
import { EventDispatcher } from "../runtime/dispatcher.ts";
import { TimerScheduler } from "../runtime/timers.ts";
import { BlockedExecutionError } from "../slack/errors.ts";
import { type ApiCallOptions, type SlackHubSurface } from "../slack/hub.ts";
import { PresenceSubscriptions } from "../slack/presence.ts";
import { classifySlackMethod, getBlockedMethodReason } from "../slack/method-policy.ts";
import { openDatabase } from "../storage/db.ts";
import { SlackWorkersRepository } from "../storage/repository.ts";
import { WorkerDbManager } from "../storage/worker-db.ts";
import { refreshAmbientDts } from "./types.ts";

const DEV_ACCOUNT_REFRESH_MS = 10_000;

// Web API calls and presence share the daemon connection. Worker state stays local.
class DaemonSlackProxy implements SlackHubSurface {
  readonly presence = new PresenceSubscriptions();

  constructor(
    private readonly ipc: DaemonIpcClient,
    private accounts: SlackAccountInfo[],
  ) {}

  async refreshAccounts(): Promise<SlackAccountInfo[]> {
    try {
      this.accounts = await this.ipc.getDevAccounts();
    } catch {
      // keep last known snapshot if daemon is momentarily busy
    }
    return this.accounts;
  }

  async listAccounts(): Promise<SlackAccountInfo[]> {
    return this.refreshAccounts();
  }

  resolveAccountId(requested?: string, fallback?: string, writing = false): string {
    const candidate = requested ?? fallback;
    if (candidate) {
      if (!this.accounts.some((a) => a.accountId === candidate)) {
        throw new Error(`Slack account "${candidate}" is not registered in daemon`);
      }
      return candidate;
    }
    if (writing && this.accounts.length > 1) {
      throw new BlockedExecutionError(
        "Select env.slack.account(id) or defaultAccount for writes outside events",
      );
    }
    const first = this.accounts[0]?.accountId;
    if (!first) {
      throw new Error("No Slack accounts are registered in daemon");
    }
    return first;
  }

  async callApi(
    accountId: string,
    method: string,
    params: Record<string, unknown> = {},
    opts: ApiCallOptions = {},
  ): Promise<unknown> {
    const blockedReason = getBlockedMethodReason(method);
    if (blockedReason) {
      throw new BlockedExecutionError(blockedReason);
    }

    opts.signal?.throwIfAborted();
    const finish = classifySlackMethod(method) === "write" ? opts.onSend?.() : undefined;
    try {
      const { result } = await this.ipc.devSlackCall({ accountId, method, params }, opts.signal);
      finish?.("confirmed");
      return result;
    } catch (err) {
      // An ambiguous outcome must not trigger duplicate writes.
      const outcome = (err as { writeOutcome?: string }).writeOutcome;
      if (outcome === "rejected" || outcome === "not_sent") finish?.("rejected");
      throw err;
    }
  }
}

export async function runDevSession(baseConfig: SwkrConfig, targetDir: string): Promise<void> {
  if (!existsSync(targetDir)) {
    throw new Error(`Target path does not exist: ${targetDir}`);
  }
  const ipc = new DaemonIpcClient(baseConfig.socketPath);
  const health = await ipc.checkedHealth();
  if (!health) {
    throw new Error(
      `Daemon is not running on ${baseConfig.socketPath}. Start it with "swkr start" first.`,
    );
  }

  const status = await ipc.getStatus();
  if (!status) {
    throw new Error("Could not read status from running swkr daemon.");
  }

  const accounts = await ipc.getDevAccounts();
  if (accounts.length === 0) {
    throw new Error('No Slack accounts configured in daemon. Run "swkr auth import" first.');
  }

  const installedNames = new Set(status.workers.map((w) => w.name));
  const sessionId = `dev-${crypto.randomUUID()}`;
  const db = openDatabase(":memory:");
  const repo = new SlackWorkersRepository(db);
  const workerDbs = WorkerDbManager.forSystemDbPath(":memory:");
  const cron = new CronScheduler(db);
  const timers = new TimerScheduler(repo);
  const proxy = new DaemonSlackProxy(ipc, accounts);
  const dispatcher = new EventDispatcher(repo);
  const loader = createWorkerLoader(
    {
      hub: proxy,
      repo,
      timers,
      workerDbs,
      homeDir: baseConfig.homeDir,
      getAiConfig: () =>
        baseConfig.aiOverridden
          ? { ai: baseConfig.ai }
          : loadGlobalAiConfig(baseConfig.homeDir),
      getExtraSecrets: (name) => ipc.getDevSecrets(name),
      onSourceConfig: refreshAmbientDts,
    },
    dispatcher,
    cron,
  );

  const streamAbort = new AbortController();
  let cleanedUp = false;
  let shuttingDown = false;
  let accountRefreshTimer: ReturnType<typeof setInterval> | null = null;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    proxy.presence.disconnect();
    streamAbort.abort();
    if (accountRefreshTimer) {
      clearInterval(accountRefreshTimer);
      accountRefreshTimer = null;
    }
    cron.stop();
    await timers.stop();
    await loader.stopAll();
    await workerDbs.closeAll();
    await ipc.clearDevPresence(sessionId);
    db.close();
  };

  const onSignal = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[swkr dev] received ${signal}, shutting down gracefully...`);
    void cleanup().finally(() => process.exit(0));
  };

  const onSigInt = () => onSignal("SIGINT");
  const onSigTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    console.log(
      `[swkr dev] attached to daemon (pid=${health.pid}, dir=${targetDir}, accounts=${accounts.length}, live writes enabled, state=in-memory)`,
    );

    await loader.loadDirectory(targetDir, { watch: true });
    if (loader.listWorkers().length === 0) {
      throw new Error(`No Slack Worker entry found in ${targetDir}`);
    }
    for (const { manifest } of loader.listWorkers()) {
      if (installedNames.has(manifest.name)) {
        console.warn(
          `[swkr dev] "${manifest.name}" is also running in the daemon. Both can write to Slack.`,
        );
      }
    }
    cron.start();
    timers.start();

    accountRefreshTimer = setInterval(() => {
      void proxy.refreshAccounts();
    }, DEV_ACCOUNT_REFRESH_MS);
    const streamed = await ipc.streamDevEvents(
      { sessionId, signal: streamAbort.signal },
      (input) => dispatcher.dispatch(input),
      async () => {
        await proxy.presence.connect((accountId, users) =>
          ipc.syncDevPresence(sessionId, accountId, users),
        );
        console.log("[swkr dev] ready.");
      },
    );

    if (!shuttingDown) {
      if (!streamed) {
        console.error("[swkr dev] lost connection to daemon.");
      } else {
        console.error("[swkr dev] daemon event stream ended.");
      }
      shuttingDown = true;
      await cleanup();
      process.exit(1);
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await cleanup();
  }
}
