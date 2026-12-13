import type { SwkrConfig } from "../config.ts";
import { DaemonIpcClient } from "../daemon/ipc-client.ts";
import type { SlackWorkersRepository, WorkerLogRow } from "../storage/repository.ts";
import type { CommandArgs } from "./args.ts";

const LOG_POLL_INTERVAL_MS = 400;

export async function runLogsCommand(
  { args: [workerName], flags }: CommandArgs,
  config: SwkrConfig,
  withRepo: <T>(fn: (repo: SlackWorkersRepository) => Promise<T> | T) => Promise<T>,
): Promise<void> {
  const limit = Number(flags.get("--limit") ?? 20);
  const follow = flags.has("--follow");
  const ipc = new DaemonIpcClient(config.socketPath);

  const health = await ipc.checkedHealth();
  if (!follow) {
    const liveLogs = await ipc.listLogs({ workerName, limit });
    if (liveLogs !== null) {
      for (const row of liveLogs) printLogRow(row);
      return;
    }
    await withRepo((repo) => {
      for (const row of repo.logs.list({ workerName, limit })) {
        printLogRow(row);
      }
    });
    return;
  }

  // Prefer streaming directly from running swkr daemon over Unix socket
  const abortController = new AbortController();
  const requestStop = () => abortController.abort();
  process.on("SIGINT", requestStop);
  process.on("SIGTERM", requestStop);

  if (health) {
    console.log(
      `--- Streaming logs from daemon${workerName ? ` for "${workerName}"` : ""} (Ctrl+C to exit) ---`,
    );
    await ipc.streamLogs({ workerName, limit, signal: abortController.signal }, (row) =>
      printLogRow(row),
    );
    return;
  }

  // Offline fallback: poll SQLite directly
  await withRepo(async (repo) => {
    let lastId = 0;
    for (const row of repo.logs.list({ workerName, limit })) {
      printLogRow(row);
      if (row.id > lastId) lastId = row.id;
    }

    console.log(
      `--- Tailing logs from SQLite${workerName ? ` for "${workerName}"` : ""} (Ctrl+C to exit) ---`,
    );
    while (!abortController.signal.aborted) {
      await Bun.sleep(LOG_POLL_INTERVAL_MS);
      for (const row of repo.logs.listAfterId(lastId, workerName, 100)) {
        printLogRow(row);
        if (row.id > lastId) lastId = row.id;
      }
    }
  });
}

function printLogRow(row: WorkerLogRow): void {
  const ts = new Date(row.createdAt).toISOString();
  const duration = row.durationMs !== null ? ` (${row.durationMs}ms)` : "";
  const data = row.dataJson ? ` ${row.dataJson}` : "";
  console.log(
    `[${ts}] [${row.level.toUpperCase()}] [${row.workerName}] [${row.source}]${duration} ${row.message}${data}`,
  );
}
