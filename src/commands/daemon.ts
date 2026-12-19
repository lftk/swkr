import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { SwkrConfig } from "../config.ts";
import { DaemonIpcClient } from "../daemon/ipc-client.ts";
import type { DaemonHealthResponse, DaemonStatusResponse } from "../daemon/ipc-types.ts";
import { checkDaemonVersion, checkProtocol } from "../daemon/version.ts";
import { daemonAccounts } from "../daemon/run.ts";
import { canonicalizeFsPath } from "../worker-config.ts";

const WAIT_MS = 120_000;

function spawnDaemon(logPath: string) {
  const command = import.meta.url.includes("/$bunfs/")
    ? [process.execPath, "daemon"]
    : [process.execPath, join(import.meta.dir, "..", "cli.ts"), "daemon"];

  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const fd = openSync(logPath, "a", 0o600);
  try {
    const child = Bun.spawn(command, {
      detached: true,
      stdin: "ignore",
      stdout: fd,
      stderr: fd,
    });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

export function assertDaemonStatusMatchesLocal(
  status: DaemonStatusResponse,
  config: SwkrConfig,
): void {
  if (!isAbsolute(status.dbPath)) {
    throw new Error(
      `Running daemon reported non-absolute dbPath "${status.dbPath}". Refusing to operate across ambiguous paths.`,
    );
  }
  if (canonicalizeFsPath(status.dbPath) !== canonicalizeFsPath(config.dbPath)) {
    throw new Error(
      `Running daemon uses database "${status.dbPath}", which differs from local dbPath "${config.dbPath}". Refusing to modify state.`,
    );
  }
  if (!isAbsolute(status.workersDir)) {
    throw new Error(
      `Running daemon reported non-absolute workersDir "${status.workersDir}". Refusing to operate across ambiguous paths.`,
    );
  }
  if (canonicalizeFsPath(status.workersDir) !== canonicalizeFsPath(config.workersDir)) {
    throw new Error(
      `Running daemon uses workersDir "${status.workersDir}", which differs from local workersDir "${config.workersDir}". Refusing to modify state.`,
    );
  }
}

export async function assertDaemonMatchesLocal(
  ipc: DaemonIpcClient,
  config: SwkrConfig,
): Promise<{ health: DaemonHealthResponse; status: DaemonStatusResponse } | null> {
  const health = await ipc.checkedHealth();
  if (!health) return null;
  const status = await ipc.getStatus(true);
  if (!status) {
    throw new Error("Could not verify running daemon database path before modifying state.");
  }
  assertDaemonStatusMatchesLocal(status, config);
  return { health, status };
}

export async function stopDaemon(config: SwkrConfig, current?: DaemonHealthResponse) {
  const ipc = new DaemonIpcClient(config.socketPath);
  const health = current ?? (await ipc.health(true));
  if (!health) {
    console.log("Daemon is not running.");
    return;
  }
  if (health.state !== "stopping" && !(await ipc.shutdown())) {
    throw new Error("Unable to request daemon shutdown.");
  }
  const deadline = Date.now() + WAIT_MS;
  while (existsSync(config.socketPath)) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the daemon to stop.");
    await Bun.sleep(50);
    const other = await ipc.health();
    if (other && other.pid !== health.pid) {
      throw new Error("Another daemon has taken over the socket. Check swkr status.");
    }
  }
  console.log(`Stopped daemon (pid=${health.pid}).`);
}

export async function startDaemon(config: SwkrConfig, restart = false) {
  const ipc = new DaemonIpcClient(config.socketPath);
  let current = await ipc.health(true);
  if (current && (restart || current.state === "stopping")) {
    daemonAccounts(config);
    await stopDaemon(config, current);
    current = null;
  }
  const logPath = join(config.homeDir, "logs", "swkr.log");
  if (!current) daemonAccounts(config);
  const child = current ? null : spawnDaemon(logPath);
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const health = await ipc.health();
    if (health) checkProtocol(health);
    if (health?.state === "ready") {
      const status = await ipc.getStatus();
      if (status && status.pid === health.pid && status.state === "ready") {
        checkDaemonVersion(status);
        const connected = status.accounts.filter((a) => a.connected).length;
        const action = child?.pid === status.pid ? "started" : "already running";
        console.log(`Slack Workers ${action} (pid=${status.pid})`);
        console.log(`  Accounts: ${connected}/${status.accounts.length} connected`);
        console.log(`  Workers:  ${status.workers.length} active`);
        if (status.http) console.log(`  HTTP:     ${status.http.url}`);
        if (connected < status.accounts.length)
          console.log("  Run swkr status --verbose to inspect account errors.");
        else console.log("  Run swkr status or swkr logs -f for details.");
        return;
      }
    }
    if (
      !health &&
      ((child && (child.exitCode !== null || child.signalCode !== null)) ||
        (current && !existsSync(config.socketPath)))
    ) {
      throw new Error(`Daemon exited before startup completed. Check ${logPath}`);
    }
    await Bun.sleep(50);
  }
  throw new Error(`Startup unconfirmed. Check swkr status and ${logPath}`);
}
