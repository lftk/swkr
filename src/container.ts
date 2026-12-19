import type { LiveEvent } from "./slack/event.ts";
import type { Database } from "bun:sqlite";
import { loadGlobalAiConfig, type SwkrConfig } from "./config.ts";
import { CronScheduler } from "./runtime/cron.ts";
import { EventDispatcher } from "./runtime/dispatcher.ts";
import { TimerScheduler } from "./runtime/timers.ts";
import type { WorkerRuntimeDeps } from "./runtime/worker-host.ts";
import { WorkerLoader } from "./runtime/worker-loader.ts";
import type { SlackAccountTransport } from "./slack/client.ts";
import { SlackHub, type AccountRuntimeStatus } from "./slack/hub.ts";
import { openDatabase } from "./storage/db.ts";
import { SlackWorkersRepository } from "./storage/repository.ts";
import {
  acquireDatabaseOwnerLock,
  assertWorkerDbRootDoesNotOverlapWorkersDir,
  WorkerDbManager,
  type DbOwnerLock,
} from "./storage/worker-db.ts";
import { canonicalizeFsPath } from "./worker-config.ts";

interface ContainerOptions {
  config: SwkrConfig;
  clients: SlackAccountTransport[];
  watchWorkers?: boolean;
}

interface LoadedWorkerStatus {
  name: string;
  entryPath: string;
  scheduledCrons: string[];
}

export interface RuntimeStatusSnapshot {
  homeDir: string;
  dbPath: string;
  workersDir: string;
  accounts: AccountRuntimeStatus[];
  workers: LoadedWorkerStatus[];
}

export class SlackWorkersContainer {
  public readonly db: Database;
  public readonly dbPath: string;
  public readonly workersDir: string;
  public readonly repo: SlackWorkersRepository;
  public readonly workerDbs: WorkerDbManager;
  public readonly hub: SlackHub;
  public readonly cron: CronScheduler;
  public readonly timers: TimerScheduler;
  private readonly dispatcher: EventDispatcher;
  public readonly loader: WorkerLoader;
  private readonly eventListeners = new Set<(input: LiveEvent) => void>();
  public readonly resolvedDbPath: string;
  public readonly resolvedWorkersDir: string;
  private readonly dbOwnerLock: DbOwnerLock | null;

  constructor(private readonly opts: ContainerOptions) {
    this.dbPath = opts.config.dbPath;
    this.workersDir = opts.config.workersDir;
    this.resolvedDbPath =
      opts.config.dbPath === ":memory:" ? ":memory:" : canonicalizeFsPath(opts.config.dbPath);
    this.resolvedWorkersDir = canonicalizeFsPath(opts.config.workersDir);
    assertWorkerDbRootDoesNotOverlapWorkersDir(this.resolvedDbPath, this.resolvedWorkersDir);
    this.dbOwnerLock = acquireDatabaseOwnerLock(this.resolvedDbPath);
    try {
      this.db = openDatabase(this.resolvedDbPath);
    } catch (err) {
      this.dbOwnerLock?.release();
      throw err;
    }
    this.repo = new SlackWorkersRepository(this.db);
    this.workerDbs = WorkerDbManager.forSystemDbPath(this.resolvedDbPath);
    this.cron = new CronScheduler(this.db);
    this.timers = new TimerScheduler(this.repo);

    this.hub = new SlackHub(this.repo, {
      onEvent: (input) => {
        this.dispatcher.dispatch(input);
        for (const listener of this.eventListeners) {
          try {
            listener(input);
          } catch (error) {
            console.error("[container] event listener failed:", error);
          }
        }
      },
      onAuthInvalid: (accountId, reason) => {
        console.error(
          `[auth] Slack account "${accountId}" credentials are invalid (${reason}). Run \`swkr auth import\` to re-authenticate.`,
        );
      },
    });
    this.dispatcher = new EventDispatcher(this.repo);

    for (const client of opts.clients) {
      this.hub.registerAccount(client);
    }

    this.loader = createWorkerLoader(
      {
        hub: this.hub,
        repo: this.repo,
        timers: this.timers,
        workerDbs: this.workerDbs,
        homeDir: opts.config.homeDir,
        getAiConfig: () =>
          opts.config.aiOverridden
            ? { ai: opts.config.ai }
            : loadGlobalAiConfig(opts.config.homeDir),
      },
      this.dispatcher,
      this.cron,
    );
  }

  getStatusSnapshot(): RuntimeStatusSnapshot {
    return {
      homeDir: this.opts.config.homeDir,
      dbPath: this.resolvedDbPath,
      workersDir: this.resolvedWorkersDir,
      accounts: this.hub.listAccounts(),
      workers: this.loader.listWorkers().map(({ manifest, entryPath }) => ({
        name: manifest.name,
        entryPath,
        scheduledCrons: manifest.scheduledCrons,
      })),
    };
  }

  onEvent(listener: (input: LiveEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async start(): Promise<void> {
    await this.loader.loadDirectory(this.opts.config.workersDir, {
      watch: this.opts.watchWorkers,
      onInstalledWorkerError: (entry, error) =>
        console.error(`[loader] activation failed for ${entry}`, error),
    });
    await this.hub.startAll();
    this.cron.start();
    this.timers.start();
  }

  async stop(): Promise<void> {
    try {
      this.cron.stop();
      this.loader.abortAll();
      await this.timers.stop();
      await this.loader.stopAll();
      await this.workerDbs.closeAll();
      await this.hub.stopAll();
      this.db.close();
    } finally {
      this.dbOwnerLock?.release();
    }
  }
}

export function createWorkerLoader(
  deps: WorkerRuntimeDeps,
  dispatcher: EventDispatcher,
  cron: CronScheduler,
): WorkerLoader {
  return new WorkerLoader(deps, {
    onWorkerLoaded(worker, opts) {
      const { name, scheduledCrons, hasSlack } = worker.manifest;
      dispatcher.registerWorker(worker, opts);
      deps.timers.registerWorker(worker);
      for (const expr of scheduledCrons) {
        cron.register(name, expr, (minute) => worker.dispatchCron(expr, minute));
      }
      console.log(`[worker] loaded "${name}" (slack=${hasSlack}, crons=${scheduledCrons.length})`);
    },
    onWorkerActivated: (name) => dispatcher.startWorker(name),
    async onWorkerUnloading(name) {
      cron.unregisterWorker(name);
      deps.timers.unregisterWorker(name);
      await dispatcher.unregisterWorker(name);
    },
  });
}
