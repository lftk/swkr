import { loadCredentials, type SwkrConfig } from "../config.ts";
import type { DaemonStatusResponse } from "../daemon/ipc-types.ts";
import { describeVersion } from "../daemon/version.ts";
import { formatWorkerFetchUrl } from "../runtime/http-server.ts";
import type { SlackWorkersRepository } from "../storage/repository.ts";
import { listInstalledWorkers } from "./worker.ts";

export function printStatus(
  repo: SlackWorkersRepository,
  config: SwkrConfig,
  live: DaemonStatusResponse | null,
  verbose: boolean,
  asJson = false,
): void {
  const accounts = live?.accounts ?? loadCredentials(config.credentialsPath).accounts;
  const active = new Map(live?.workers.map((w) => [w.name, w]));
  const invalid = new Map<string, unknown>();
  const entries = listInstalledWorkers(config.workersDir, (name, error) =>
    invalid.set(name, error),
  );
  const installed = new Map(entries.map((w) => [w.name, w]));
  const timers = repo.timers.listStored();
  const pending = new Map<string, number>();
  for (const { workerName } of timers) pending.set(workerName, (pending.get(workerName) ?? 0) + 1);
  const names = [...new Set([...installed.keys(), ...active.keys(), ...invalid.keys()])].sort();

  const workers = names.map((name) => {
    const worker = active.get(name);
    const installation = installed.get(name);
    const meta = installation?.meta;
    const info = worker ?? meta;
    const isAlive = worker ? worker.alive !== false : false;
    const state = repo.isPaused(name)
      ? "disabled"
      : worker
        ? isAlive
          ? "running"
          : "crashed"
        : live
          ? "unloaded"
          : "offline";
    const hasFetch = worker?.hasFetch ?? meta?.hasFetch ?? null;
    const fetchUrl =
      worker?.hasFetch && isAlive && live?.http ? formatWorkerFetchUrl(name, live.http.port) : null;
    return {
      name,
      state,
      pendingTimers: pending.get(name) ?? 0,
      entryPath: installation?.entryPath ?? worker?.entryPath ?? null,
      activeEntryPath: worker?.entryPath ?? null,
      installedAt: meta?.installedAt ?? null,
      scheduledCrons: info?.scheduledCrons ?? null,
      hasFetch,
      fetchUrl,
    };
  });

  if (asJson) {
    const payload: Record<string, unknown> = {
      daemon: live
        ? {
            running: true,
            state: live.state !== "ready" ? live.state : "running",
            pid: live.pid,
            uptimeMs: live.uptimeMs,
            version: describeVersion(live),
            protocolVersion: live.protocolVersion,
            http: live.http ?? null,
          }
        : { running: false, state: "stopped" },
      accounts: live
        ? live.accounts
        : accounts.map((a) => ({ accountId: a.accountId, connected: false })),
      workers,
      invalidWorkers: [...invalid.entries()].map(([name, error]) => ({
        name,
        error: String(error),
      })),
    };
    if (verbose) {
      payload.homeDir = live?.homeDir ?? config.homeDir;
      payload.dbPath = live?.dbPath ?? config.dbPath;
      payload.socketPath = config.socketPath;
      payload.workersDir = config.workersDir;
      payload.timers = timers;
    }
    console.log(JSON.stringify(payload));
    return;
  }

  if (live) {
    const state = live.state !== "ready" ? live.state : "running";
    console.log(
      `Daemon:     ${state} (pid=${live.pid}, uptime=${Math.round(live.uptimeMs / 1000)}s)`,
    );
    console.log(`Version:    ${describeVersion(live)}`);
    console.log(`HTTP:       ${live.http ? live.http.url : "disabled"}`);
    console.log(
      `Accounts:   ${live.accounts.filter((a) => a.connected).length}/${live.accounts.length} connected`,
    );
    for (const acc of live.accounts) {
      const error = acc.lastError ? ` error="${acc.lastError}"` : "";
      const accState = acc.connected ? "connected" : "disconnected";
      console.log(`  - ${acc.accountId}: ${accState} auth=${acc.auth}${error}`);
    }
  } else {
    console.log("Daemon:     stopped. Run swkr start to start it.");
    console.log("Accounts:   " + (accounts.map((a) => a.accountId).join(", ") || "(none)"));
  }

  const width = Math.max(4, ...names.map((n) => n.length));
  console.log(`Workers (${names.length})`);
  for (const w of workers) {
    const fetchSuffix = w.fetchUrl ? ` fetch=${w.fetchUrl}` : "";
    console.log(
      `  ${w.name.padEnd(width)}  ${w.state.padEnd(8)}  timers=${w.pendingTimers} crons=${w.scheduledCrons?.join(", ") || "-"}${fetchSuffix}`,
    );
    if (verbose) console.log(`    entry=${w.entryPath} installedAt=${w.installedAt ?? "-"}`);
  }
  for (const [name, error] of invalid)
    console.warn(`[swkr] Cannot read installed Worker ${name}: ${error}`);
  if (verbose) {
    console.log(`Database:   ${live?.dbPath ?? config.dbPath}`);
    console.log(`Socket:     ${config.socketPath}`);
    for (const timer of timers) {
      console.log(
        `  ${timer.workerName}/${timer.key}  ${new Date(timer.fireAt).toISOString()}  pending`,
      );
    }
  }
}
