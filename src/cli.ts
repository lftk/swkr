#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseCommand, type CommandArgs } from "./commands/args.ts";
import {
  assertDaemonMatchesLocal,
  assertDaemonStatusMatchesLocal,
  startDaemon,
  stopDaemon,
} from "./commands/daemon.ts";
import { runAuthImport, runAuthRemove, runAuthStatus } from "./commands/auth.ts";
import { runLogsCommand } from "./commands/logs.ts";
import { runSecretCommand } from "./commands/secret.ts";
import { printStatus } from "./commands/status.ts";
import {
  hasDiscoverableWorker,
  installWorker,
  prepareInstallPlan,
  workerDirectory,
  uninstallWorker,
  scaffoldWorker,
  type InstallResult,
} from "./commands/worker.ts";
import { runDevSession } from "./commands/dev.ts";
import { loadConfig, type SwkrConfig } from "./config.ts";
import { checkDaemonVersion, describeVersion, runtimeVersion } from "./daemon/version.ts";
import { runDaemon } from "./daemon/run.ts";
import { DaemonIpcClient } from "./daemon/ipc-client.ts";
import { openDatabase } from "./storage/db.ts";
import { SlackWorkersRepository } from "./storage/repository.ts";
import {
  acquireDatabaseOwnerLock,
  assertWorkerDbRootDoesNotOverlapWorkersDir,
  hasWorkerDatabase,
  purgeWorkerDatabaseAsync,
} from "./storage/worker-db.ts";
import { loadWorkerConfig, resolveWorkerEntry } from "./worker-config.ts";

async function withRepo<T>(
  fn: (repo: SlackWorkersRepository, config: SwkrConfig) => Promise<T> | T,
): Promise<T> {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  try {
    return await fn(new SlackWorkersRepository(db), config);
  } finally {
    db.close();
  }
}

function resolveWorkerNameArg(arg?: string): string {
  const inferred = arg ?? loadWorkerConfig(process.cwd())?.name;
  if (!inferred) {
    throw new Error("Missing <name>. Specify a Worker name or run inside a named Worker project.");
  }
  return inferred;
}

async function main(): Promise<void> {
  if (process.env.SWKR_DB_WORKER === "1" && typeof process.send === "function") {
    const { runWorkerDbProcess } = await import("./storage/worker-db-thread.ts");
    runWorkerDbProcess();
    return;
  }
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    console.log("swkr " + describeVersion(runtimeVersion));
    return;
  }
  const command = parseCommand(argv);
  if ("help" in command) {
    console.log(command.help);
    return;
  }
  const { name, flags } = command;
  switch (name) {
    case "new":
      return handleNew(command);
    case "dev":
      return runDevSession(loadConfig(), resolve(command.args[0] ?? process.cwd()), {
        port: flags.has("--port") ? Number(flags.get("--port")) : undefined,
      });
    case "install":
      return handleInstall(command);
    case "disable":
    case "enable":
    case "reload":
      return handleWorkerCommand(command);
    case "uninstall":
      return handleUninstall(command);
    case "secret put":
    case "secret list":
    case "secret delete":
      return runSecretCommand(command, loadConfig(), (fn) => withRepo((repo) => fn(repo)));
    case "logs":
      return runLogsCommand(command, loadConfig(), (fn) => withRepo((repo) => fn(repo)));
    case "openai login":
    case "openai status":
    case "openai models":
    case "openai logout": {
      const { runOpenAICommand } = await import("./commands/openai.ts");
      return runOpenAICommand(command, loadConfig().homeDir);
    }
    case "auth import":
      return runAuthImport(flags.get("--account"));
    case "auth status":
      return runAuthStatus(flags.has("--json"));
    case "auth remove":
      return runAuthRemove(command.args[0]!);
    case "status": {
      const config = loadConfig();
      const live = await new DaemonIpcClient(config.socketPath).getStatus(true);
      checkDaemonVersion(live);
      if (live) {
        assertDaemonStatusMatchesLocal(live, config);
      }
      return withRepo((repo, cfg) =>
        printStatus(repo, cfg, live, flags.has("--verbose"), flags.has("--json")),
      );
    }
    case "daemon":
      return runDaemon(loadConfig());
    case "start":
    case "restart":
      return startDaemon(loadConfig(), name === "restart");
    case "stop":
      return stopDaemon(loadConfig());
    default:
      throw new Error("Unknown command: " + name);
  }
}

function handleNew({ args, flags }: CommandArgs): void {
  const customName = flags.get("--name");
  const targetArg = args[0]!;
  const res = scaffoldWorker(targetArg, { name: customName });
  console.log(`Created Slack Worker "${res.workerName}" in ${res.targetDir}`);
  console.log(`\nNext steps:`);
  console.log(`  cd ${targetArg}`);
  console.log(`  npm install           # Or bun install for @slack/types and @slack/web-api`);
  console.log(`  swkr start            # Start the daemon if not already running`);
  console.log(`  swkr dev              # Attach with hot reload (real Slack writes)`);
  console.log(`  swkr install          # Install the Worker in ~/.swkr/workers/${res.workerName}`);
}

function assertAccountCtxCapability(
  health: { pid: number; capabilities?: string[] } | null | undefined,
  action: string,
): void {
  if (health && !(health.capabilities ?? []).includes("account-ctx-v1")) {
    throw new Error(
      `Running daemon (pid=${health.pid}) does not support required account context semantics (missing capability "account-ctx-v1"). Run "swkr restart" before ${action}.`,
    );
  }
}

async function handleInstall({ args, flags }: CommandArgs): Promise<void> {
  const sourceArg = args[0] ?? process.cwd();
  const config = loadConfig();

  const ipc = new DaemonIpcClient(config.socketPath);
  const initialHealth = (await assertDaemonMatchesLocal(ipc, config))?.health ?? null;
  const prepared = await prepareInstallPlan(sourceArg, {
    nameOverride: flags.get("--name"),
    onBeforeEvaluate: ({ requiresAiCapability }) => {
      if (
        initialHealth &&
        !(initialHealth.capabilities ?? []).includes("ai-v1") &&
        requiresAiCapability
      ) {
        throw new Error(
          `Running daemon (pid=${initialHealth.pid}) does not support AI Workers or bundled skills (missing capability "ai-v1"). Run "swkr restart" before installing.`,
        );
      }
    },
  });
  // Refresh daemon identity, paths, and capabilities right before publishing files so a
  // daemon started or replaced during bundling cannot receive an incompatible Worker.
  const before = (await assertDaemonMatchesLocal(ipc, config))?.health ?? null;
  if (before && !(before.capabilities ?? []).includes("ai-v1") && prepared.requiresAiCapability) {
    throw new Error(
      `Running daemon (pid=${before.pid}) does not support AI Workers or bundled skills (missing capability "ai-v1"). Run "swkr restart" before installing.`,
    );
  }
  if (before && !(before.capabilities ?? []).includes("db-v1") && prepared.requiresDbCapability) {
    throw new Error(
      `Running daemon (pid=${before.pid}) does not support Worker databases (env.db; missing capability "db-v1"). Run "swkr restart" before installing.`,
    );
  }
  const res = await installWorker(sourceArg, config.workersDir, {
    nameOverride: flags.get("--name"),
    prepared,
    beforePublish(manifest) {
      if (before && !(before.capabilities ?? []).includes("fetch-v1") && manifest.hasFetch) {
        throw new Error(
          `Running daemon (pid=${before.pid}) does not support HTTP fetch Workers (missing capability "fetch-v1"). Run "swkr restart" before installing.`,
        );
      }
      assertAccountCtxCapability(before, "installing");
    },
  });
  const health = await ipc.health(true);
  if (health?.pid !== before?.pid) {
    checkDaemonVersion(health);
    assertAccountCtxCapability(health, "activating");
  }
  printInstallSuccess(res);
  const start = flags.has("--start");
  if (start && health?.state !== "ready") await startDaemon(config);
  await activate(ipc, res.workerName, { requireDaemon: start });
}

async function activate(
  ipc: DaemonIpcClient,
  name: string,
  { requireDaemon = false, force = false } = {},
) {
  const response = await ipc.reloadWorker(name, force);
  if (!response) {
    if (requireDaemon) throw new Error("Daemon offline after start. Activation unconfirmed.");
    console.log(
      "  daemon: offline, activation pending. Run swkr start to activate installed Workers.",
    );
  } else if (response.reloaded.includes(name)) console.log("  daemon: activated " + name);
  else if (await withRepo((repo) => repo.isPaused(name)))
    console.log("  daemon: disabled, activation pending");
  else throw new Error("Activation unconfirmed for " + name);
}

function printInstallSuccess(res: InstallResult): void {
  const kb = (res.sizeBytes / 1024).toFixed(1);
  console.log(`Installed Worker "${res.workerName}" (${kb} KB) -> ${res.bundlePath}`);
  console.log("  slack:       " + res.manifest.hasSlack);
  if (res.manifest.hasFetch) {
    console.log("  fetch:       true");
  }
  console.log(
    "  write as:    " +
      (res.manifest.defaultAccount
        ? `event account (fallback: ${res.manifest.defaultAccount})`
        : "event account (fallback: first valid account)"),
  );
  if (res.manifest.scheduledCrons.length > 0) {
    console.log(`  scheduled:   ${res.manifest.scheduledCrons.join(", ")}`);
  }
}

async function handleUninstall({ args, flags }: CommandArgs): Promise<void> {
  const workerName = resolveWorkerNameArg(args[0]);
  const config = loadConfig();
  const ipc = new DaemonIpcClient(config.socketPath);
  const live = await assertDaemonMatchesLocal(ipc, config);
  const purge = flags.has("--purge");
  if (purge) {
    assertWorkerDbRootDoesNotOverlapWorkersDir(config.dbPath, config.workersDir);
  }
  const targetDir = workerDirectory(config.workersDir, workerName);

  // Fail fast before mutating installed files if a running daemon lacks db-v1 for purge,
  // or if another daemon owns config.dbPath (e.g. on a different socketPath).
  if (
    purge &&
    live &&
    !(live.health.capabilities ?? []).includes("db-v1") &&
    hasWorkerDatabase(config.dbPath, workerName)
  ) {
    throw new Error(
      `Running daemon (pid=${live.health.pid}) does not support coordinated database purge (missing capability "db-v1"). Run "swkr restart" and retry.`,
    );
  }
  if (purge && !live) {
    const probeLock = acquireDatabaseOwnerLock(config.dbPath);
    probeLock?.release();
  }

  const purgeDbCoordinated = async (clearOfflineState?: () => void): Promise<boolean> => {
    // Re-check live daemon availability right before purging so a daemon that started
    // during uninstall/reload cannot be bypassed via uncoordinated offline file deletion,
    // and a daemon that vanished mid-command fails closed.
    const currentLive = await assertDaemonMatchesLocal(ipc, config);
    if (currentLive) {
      if ((currentLive.health.capabilities ?? []).includes("db-v1")) {
        const res = await ipc.purgeWorkerDb(workerName, {
          expectedPid: currentLive.health.pid,
          expectedDbPath: config.dbPath,
          expectedWorkersDir: config.workersDir,
        });
        if (res === null) {
          throw new Error(
            `Running daemon (pid=${currentLive.health.pid}) became unreachable before acknowledging database purge; refusing uncoordinated cleanup. Retry once the daemon has stopped or restarted.`,
          );
        }
        return true;
      } else if (hasWorkerDatabase(config.dbPath, workerName)) {
        throw new Error(
          `Running daemon (pid=${currentLive.health.pid}) does not support coordinated database purge (missing capability "db-v1"). Run "swkr restart" and retry.`,
        );
      }
    } else if (live) {
      throw new Error(
        `Running daemon (pid=${live.health.pid}) became unreachable before acknowledging database purge; refusing uncoordinated cleanup. Retry once the daemon has stopped or restarted.`,
      );
    }
    const offlineLock = acquireDatabaseOwnerLock(config.dbPath);
    try {
      const assertNotDiscoverable = () => {
        if (
          resolveWorkerEntry(targetDir, { preferBundle: true }) ||
          hasDiscoverableWorker(config.workersDir, workerName)
        ) {
          throw new Error(
            `Worker "${workerName}" is still discoverable in ${config.workersDir}; refusing to purge database.`,
          );
        }
        assertWorkerDbRootDoesNotOverlapWorkersDir(config.dbPath, config.workersDir);
      };
      await purgeWorkerDatabaseAsync(config.dbPath, workerName, {
        beforeEachAttempt: assertNotDiscoverable,
      });
      clearOfflineState?.();
      return true;
    } finally {
      offlineLock?.release();
    }
  };

  await withRepo(async (repo) => {
    const removedFiles = uninstallWorker(workerName, config.workersDir);
    if (!removedFiles) {
      const activeOrStandalone =
        Boolean(live?.status.workers.some((w) => w.name === workerName)) ||
        hasDiscoverableWorker(config.workersDir, workerName);
      if (activeOrStandalone) {
        throw new Error(
          `Worker "${workerName}" is an active or standalone Worker in ${config.workersDir}; refusing to purge data.`,
        );
      }
      if (purge && (repo.hasWorkerState(workerName) || hasWorkerDatabase(config.dbPath, workerName))) {
        const reloadRes = await ipc.reloadWorker(workerName);
        if (
          reloadRes?.reloaded.includes(workerName) ||
          resolveWorkerEntry(targetDir, { preferBundle: true }) ||
          hasDiscoverableWorker(config.workersDir, workerName)
        ) {
          throw new Error(
            `Worker "${workerName}" was reinstalled concurrently; refusing to purge retained data.`,
          );
        }
        const cleared = await purgeDbCoordinated(() => repo.clearWorkerState(workerName, true));
        if (!cleared) {
          repo.clearWorkerState(workerName, true);
        }
        console.log(`Purged retained data for uninstalled Worker "${workerName}".`);
        return;
      }
      console.error(`Worker "${workerName}" is not installed in ${config.workersDir}`);
      process.exit(1);
    }

    const reloadRes = await ipc.reloadWorker(workerName);
    if (
      reloadRes?.reloaded.includes(workerName) ||
      resolveWorkerEntry(targetDir, { preferBundle: true }) ||
      hasDiscoverableWorker(config.workersDir, workerName)
    ) {
      throw new Error(
        `Worker "${workerName}" is still discoverable or was reinstalled in ${config.workersDir}; aborting data cleanup.`,
      );
    }
    let cleared = false;
    if (purge) {
      cleared = await purgeDbCoordinated(() => repo.clearWorkerState(workerName, true));
    }
    if (!cleared) {
      repo.clearWorkerState(workerName, purge);
    }
    console.log(
      purge
        ? "Purged Worker data."
        : `Retained KV, database, secrets and logs for same-name reuse. Run swkr uninstall ${workerName} --purge to delete them.`,
    );
    console.log(`Uninstalled Worker "${workerName}" from ${config.workersDir}`);
  });
}

async function handleWorkerCommand({ name: cmd, args }: CommandArgs) {
  const config = loadConfig();
  const name = resolveWorkerNameArg(args[0]);
  const dir = workerDirectory(config.workersDir, name);
  if (!resolveWorkerEntry(dir, { preferBundle: true })) throw new Error("Worker not installed");
  const ipc = new DaemonIpcClient(config.socketPath);
  const live = await assertDaemonMatchesLocal(ipc, config);
  if (cmd === "reload") {
    if (!live) {
      throw new Error("Daemon is not running. Start it with swkr start before reloading.");
    }
    assertAccountCtxCapability(live.health, "reloading");
    await activate(ipc, name, { requireDaemon: true, force: true });
    return;
  }
  if (cmd === "enable") {
    assertAccountCtxCapability(live?.health, "enabling");
  }
  await withRepo(async (repo) => {
    if (cmd === "disable") {
      repo.setPaused(name, true);
      await ipc.reloadWorker(name);
      console.log("Disabled", name);
    } else {
      repo.setPaused(name, false);
      await activate(ipc, name);
    }
  });
}

main().catch((err) => {
  console.error("[swkr]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
