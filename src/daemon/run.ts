import { mkdirSync } from "node:fs";
import { loadCredentials, type SwkrConfig } from "../config.ts";
import { SlackWorkersContainer } from "../container.ts";
import { SlackPersonalClient } from "../slack/client.ts";
import { DaemonIpcServer } from "./ipc-server.ts";
import type { DaemonState } from "./ipc-types.ts";

export function daemonAccounts(config: SwkrConfig) {
  const { accounts } = loadCredentials(config.credentialsPath);
  if (!accounts.length) {
    throw new Error(
      `No Slack accounts found in ${config.credentialsPath}. Run "swkr auth import" first.`,
    );
  }
  return accounts;
}

export async function runDaemon(config: SwkrConfig): Promise<void> {
  const accounts = daemonAccounts(config);
  mkdirSync(config.workersDir, { recursive: true, mode: 0o700 });
  let container!: SlackWorkersContainer;

  let state: DaemonState = "starting";
  const ipc = new DaemonIpcServer({
    socketPath: config.socketPath,
    get container() {
      return container;
    },
    getState: () => state,
    onShutdownRequested: () => void shutdown("ipc shutdown"),
  });

  console.log(
    `[swkr daemon] starting (workersDir=${config.workersDir}, accounts=${accounts.length})`,
  );
  await ipc.start();
  // Only the process that bound the control socket may initialize shared storage.
  async function initialize() {
    container = new SlackWorkersContainer({
      config,
      clients: accounts.map((creds) => new SlackPersonalClient(creds)),
      watchWorkers: true,
    });
    await container.start();
  }
  const startup = initialize();

  async function shutdown(reason: string) {
    if (state === "stopping") return;
    state = "stopping";
    console.log(`[swkr daemon] received ${reason}, shutting down gracefully...`);
    try {
      // Keep ownership of the socket until the old consumers and database have drained.
      await startup;
      await container.stop();
      ipc.stop();
      process.exit(0);
    } catch (err) {
      console.error("[swkr daemon] shutdown failed:", err);
      ipc.stop();
      process.exit(1);
    }
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  try {
    await startup;
  } catch (err) {
    ipc.stop();
    throw err;
  }
  if (state === "starting") {
    state = "ready";
    const httpInfo = container.http?.info;
    console.log(
      `[swkr daemon] ready (socket=${config.socketPath}, http=${httpInfo ? httpInfo.url : "disabled"}).`,
    );
  }
}
