import type { LiveEvent } from "../slack/event.ts";
import { hc } from "hono/client";
import { existsSync } from "node:fs";
import { isValidLiveEvent } from "../slack/account-selection.ts";
import { BlockedExecutionError, SlackAuthError, SlackRateLimitError } from "../slack/errors.ts";
import type { AccountRuntimeStatus } from "../slack/hub.ts";
import type { WorkerLogRow } from "../storage/repository.ts";
import type { DaemonIpcApp } from "./ipc-server.ts";
import type {
  DaemonHealthResponse,
  DaemonPurgeDbResponse,
  DaemonReloadResponse,
  DaemonStatusResponse,
  DevSlackCallResponse,
  WriteOutcome,
} from "./ipc-types.ts";
import { checkDaemonVersion } from "./version.ts";

async function readNdjsonStream<T>(
  body: ReadableStream<Uint8Array>,
  onRow: (row: T) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line) onRow(JSON.parse(line) as T);
        newlineIdx = buffer.indexOf("\n");
      }
    }
  } catch {
    // stream interrupted by abort or daemon stop
  }
}

function isConnRefused(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "ECONNREFUSED" || code === "ENOENT";
}

/**
 * Local Unix domain socket RPC client (powered by Hono `hc`) used by `swkr` to talk to `swkr daemon`.
 */
export class DaemonIpcClient {
  private readonly rpc: ReturnType<typeof hc<DaemonIpcApp>>;

  constructor(private readonly socketPath: string) {
    const unixFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      fetch(input, { ...init, unix: this.socketPath })) as typeof fetch;
    this.rpc = hc<DaemonIpcApp>("http://swkr", { fetch: unixFetch });
  }

  async health(strict = false): Promise<DaemonHealthResponse | null> {
    if (!existsSync(this.socketPath)) return null;
    try {
      const res = await this.rpc.health.$get(undefined, {
        init: { signal: AbortSignal.timeout(1_500) },
      });
      if (!res.ok) throw new Error("Unexpected health response: " + res.status);
      const health = (await res.json()) as DaemonHealthResponse;
      if (!health.ok || !health.pid) throw new Error("Invalid daemon health response");
      return health;
    } catch (err) {
      if (strict && !isConnRefused(err)) throw err;
      return null;
    }
  }

  // Probe before changing files or state that a live daemon could immediately observe.
  // Keep plain health() and shutdown() usable for duplicate detection and upgrades.
  async checkedHealth() {
    const health = await this.health(true);
    checkDaemonVersion(health);
    return health;
  }

  async getStatus(strict = false): Promise<DaemonStatusResponse | null> {
    if (!existsSync(this.socketPath)) return null;
    try {
      const res = await this.rpc.status.$get(undefined, {
        init: { signal: AbortSignal.timeout(3_000) },
      });
      if (!res.ok) {
        if (strict) throw new Error(`Unexpected daemon status response: ${res.status}`);
        return null;
      }
      return (await res.json()) as DaemonStatusResponse;
    } catch (err) {
      if (strict && !isConnRefused(err)) throw err;
      return null;
    }
  }

  async reloadWorker(name?: string, force = false): Promise<DaemonReloadResponse | null> {
    if (!existsSync(this.socketPath)) return null;
    let res;
    try {
      res = await this.rpc.workers.reload.$post(
        { json: { name, force: force || undefined } },
        { init: { signal: AbortSignal.timeout(120_000) } },
      );
    } catch (err) {
      if (isConnRefused(err)) return null;
      throw new Error("Activation unconfirmed: " + err);
    }
    if (!res.ok) throw new Error("Activation failed: " + (await res.text()));
    return (await res.json()) as DaemonReloadResponse;
  }

  async purgeWorkerDb(
    name: string,
    expected?: { expectedPid?: number; expectedDbPath?: string; expectedWorkersDir?: string },
  ): Promise<DaemonPurgeDbResponse | null> {
    if (!existsSync(this.socketPath)) return null;
    let res;
    try {
      res = await this.rpc.workers["purge-db"].$post(
        { json: { name, ...expected } },
        { init: { signal: AbortSignal.timeout(30_000) } },
      );
    } catch (err) {
      if (isConnRefused(err)) return null;
      throw new Error("Database purge unconfirmed: " + err);
    }
    if (!res.ok) throw new Error("Database purge failed: " + (await res.text()));
    return (await res.json()) as DaemonPurgeDbResponse;
  }

  async listLogs(opts?: { workerName?: string; limit?: number }): Promise<WorkerLogRow[] | null> {
    if (!existsSync(this.socketPath)) return null;
    try {
      const res = await this.rpc.logs.$get(
        {
          query: {
            ...(opts?.workerName ? { worker: opts.workerName } : {}),
            ...(opts?.limit ? { limit: String(opts.limit) } : {}),
          },
        },
        { init: { signal: AbortSignal.timeout(3_000) } },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { logs: WorkerLogRow[] };
      return body.logs;
    } catch {
      return null;
    }
  }

  async streamLogs(
    opts: { workerName?: string; limit?: number; signal?: AbortSignal },
    onRow: (row: WorkerLogRow) => void,
  ): Promise<boolean> {
    if (!existsSync(this.socketPath)) return false;
    let res;
    try {
      res = await this.rpc.logs.$get(
        {
          query: {
            follow: "1",
            ...(opts.workerName ? { worker: opts.workerName } : {}),
            ...(opts.limit ? { limit: String(opts.limit) } : {}),
          },
        },
        { init: { signal: opts.signal } },
      );
    } catch {
      return false;
    }
    if (!res.ok || !res.body) return false;
    await readNdjsonStream<WorkerLogRow>(res.body, onRow);
    return true;
  }

  async getDevAccounts(): Promise<AccountRuntimeStatus[]> {
    const res = await this.rpc.dev.accounts.$get(undefined, {
      init: { signal: AbortSignal.timeout(5_000) },
    });
    if (!res.ok) throw new Error(`Failed to fetch daemon accounts: ${res.status}`);
    const body = (await res.json()) as { accounts: AccountRuntimeStatus[] };
    return body.accounts;
  }

  async getDevSecrets(workerName: string): Promise<Record<string, string>> {
    const res = await this.rpc.dev.secrets.$get(
      { query: { worker: workerName } },
      { init: { signal: AbortSignal.timeout(5_000) } },
    );
    if (!res.ok) return {};
    const body = (await res.json()) as { secrets?: Record<string, string> };
    return body.secrets ?? {};
  }

  async devSlackCall(
    input: {
      accountId: string;
      method: string;
      params?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<{
    result: unknown;
    writeOutcome: WriteOutcome;
  }> {
    const res = await this.rpc.dev.slack.call.$post(
      { json: input },
      { init: { signal: signal ?? AbortSignal.timeout(65_000) } },
    );
    const body = (await res.json()) as DevSlackCallResponse;
    const writeOutcome = body.writeOutcome ?? "unknown";
    if (!res.ok || !body.ok) {
      const errBody = body.ok ? undefined : body;
      const err =
        errBody?.errorCode === "BLOCKED"
          ? new BlockedExecutionError(errBody.error ?? "Slack call blocked by daemon")
          : errBody?.errorCode === "RATE_LIMITED" && typeof errBody.retryAfterSec === "number"
            ? new SlackRateLimitError(
                errBody.retryAfterSec,
                errBody.error ?? `Slack rate limited; retry after ${errBody.retryAfterSec}s`,
              )
            : new Error(errBody?.error ?? `Daemon Slack call failed (${res.status})`);
      (err as Error & { writeOutcome?: string }).writeOutcome = writeOutcome;
      throw err;
    }
    return { result: body.result, writeOutcome };
  }

  async syncDevPresence(sessionId: string, accountId: string, users: string[]): Promise<void> {
    const res = await this.rpc.dev.presence.sync.$post(
      { json: { sessionId, accountId, users } },
      { init: { signal: AbortSignal.timeout(5_000) } },
    );
    if (!res.ok) {
      let body: { error?: string; errorCode?: string; authCode?: string } | undefined;
      try {
        body = (await res.json()) as { error?: string; errorCode?: string; authCode?: string };
      } catch {
        // ignore non-JSON body
      }
      if (body?.errorCode === "AUTH_INVALID") {
        throw new SlackAuthError(body.authCode ?? "invalid_auth", body.error);
      }
      throw new Error(body?.error ?? `Failed to sync dev presence: ${res.status}`);
    }
  }

  async clearDevPresence(sessionId: string): Promise<void> {
    if (!existsSync(this.socketPath)) return;
    try {
      await this.rpc.dev.presence.clear.$post(
        { json: { sessionId } },
        { init: { signal: AbortSignal.timeout(3_000) } },
      );
    } catch {
      // daemon may already be stopped
    }
  }

  async streamDevEvents(
    opts: { sessionId: string; signal?: AbortSignal },
    onEvent: (row: LiveEvent) => void,
    onReady?: () => void | Promise<void>,
  ): Promise<boolean> {
    if (!existsSync(this.socketPath)) return false;
    let res;
    try {
      res = await this.rpc.dev.events.$get(
        { query: { session: opts.sessionId } },
        { init: { signal: opts.signal } },
      );
    } catch {
      return false;
    }
    if (!res.ok || !res.body) return false;
    await onReady?.();
    await readNdjsonStream<unknown>(res.body, (row) => {
      if (!isValidLiveEvent(row)) {
        console.error(
          "[swkr dev] dropping invalid Slack event from daemon (missing accountId, selfUserId, or event.type). Run `swkr restart` if the daemon is outdated.",
        );
        return;
      }
      onEvent(row);
    });
    return true;
  }

  async shutdown(): Promise<boolean> {
    if (!existsSync(this.socketPath)) return false;
    try {
      const res = await this.rpc.shutdown.$post(undefined, {
        init: { signal: AbortSignal.timeout(3_000) },
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}
