import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import {
  hasDiscoverableWorker,
  isStandaloneWorkerScript,
  listInstalledWorkers,
  workerDirectory,
} from "../commands/worker.ts";
import { basename, join, resolve, sep } from "node:path";
import { parseCronExpression } from "./cron.ts";
import {
  type WorkerProjectInfo,
  installationStamp,
  canonicalizeFsPath,
  findWorkerProject,
  loadWorkerConfig,
  resolveWorkerEntry,
} from "../worker-config.ts";
import { BunWorkerHost, type WorkerInstance, type WorkerRuntimeDeps } from "./worker-host.ts";
import { purgeWorkerDatabaseAsync } from "../storage/worker-db.ts";

const RELOAD_DEBOUNCE_MS = 300;

function discoverWorkerEntries(
  workersDir: string,
  onInvalid?: (name: string, error: unknown) => void,
): string[] {
  if (!existsSync(workersDir)) return [];
  const absDir = resolve(workersDir);
  const direct = resolveWorkerEntry(absDir, { preferBundle: true });
  if (direct) return [direct];

  return listInstalledWorkers(absDir, onInvalid).map(({ entryPath }) => entryPath);
}

interface WorkerLoaderCallbacks {
  onWorkerLoaded(worker: WorkerInstance, opts?: { deferStart?: boolean }): Promise<void> | void;
  /** Start deferred event consumption after timer handover succeeds. */
  onWorkerActivated?(workerName: string): void;
  onWorkerUnloading(workerName: string): Promise<void> | void;
}

export class WorkerLoader {
  private readonly workersByEntry = new Map<string, BunWorkerHost>();
  private watcher: FSWatcher | null = null;
  private watchedDir: string | null = null;
  private singleEntryFile: string | null = null;
  private singleEntryUsesConfigMain = false;
  private readonly reloadTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly deps: WorkerRuntimeDeps,
    private readonly callbacks: WorkerLoaderCallbacks,
  ) {}

  // IPC and fs.watch share the result of each published meta.json, including failed init.
  private readonly installations = new Map<string, { stamp: string; error?: unknown }>();
  private changes: Promise<void> = Promise.resolve();

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.changes.then(action);
    this.changes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  listWorkers(): BunWorkerHost[] {
    return [...this.workersByEntry.values()];
  }

  async loadDirectory(
    workersDir: string,
    opts: {
      watch?: boolean;
      /** A daemon can keep serving other Workers when an installed Worker fails to start. */
      onInstalledWorkerError?: (entry: string, error: unknown) => void;
    } = {},
  ): Promise<void> {
    const absDir = resolve(workersDir);
    const isFile = existsSync(absDir) && statSync(absDir).isFile();
    this.singleEntryFile = isFile ? absDir : null;
    const project = isFile ? findWorkerProject(absDir) : null;
    this.singleEntryUsesConfigMain = Boolean(
      isFile &&
      project?.config?.main &&
      canonicalizeFsPath(resolve(project.projectDir, project.config.main)) ===
        canonicalizeFsPath(absDir),
    );
    this.watchedDir = project ? project.projectDir : absDir;
    for (const entry of discoverWorkerEntries(absDir, opts.onInstalledWorkerError)) {
      try {
        await this.reloadEntry(entry);
      } catch (err) {
        if (!opts.onInstalledWorkerError || !this.installations.has(entry)) throw err;
        opts.onInstalledWorkerError(entry, err);
      }
    }

    const watchRoot = this.watchedDir;
    if (opts.watch && existsSync(watchRoot)) {
      this.watcher = watch(watchRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const rel = String(filename);
        if (isIgnoredWatchPath(rel)) return;

        let entry: string | null;
        try {
          entry = this.resolveChangedEntry(watchRoot, rel);
        } catch (err) {
          console.error("[loader] invalid configuration", err);
          return;
        }
        if (!entry) return;

        const prevTimer = this.reloadTimers.get(entry);
        if (prevTimer) clearTimeout(prevTimer);
        this.reloadTimers.set(
          entry,
          setTimeout(() => {
            this.reloadTimers.delete(entry);
            void this.reloadEntry(entry).catch((err) => console.error("[loader]", err));
          }, RELOAD_DEBOUNCE_MS),
        );
      });
    }
  }

  async reloadByName(workerName?: string, force = false): Promise<string[]> {
    if (!this.watchedDir) throw new Error("Daemon is starting");
    const root = this.watchedDir;
    if (workerName) {
      const dir = workerDirectory(root, workerName);
      return this.serialize(async () => {
        const current = this.listWorkers().find((w) => w.manifest.name === workerName);
        const entry = resolveWorkerEntry(dir, { preferBundle: true });
        if (!entry || this.deps.repo.isPaused(workerName)) {
          this.installations.delete(join(dir, "main.js"));
          if (current) await this.detach(current);
          else await this.deps.workerDbs?.close(workerName);
          return [];
        }
        const worker = await this.activate(entry, findWorkerProject(entry), current, force);
        return worker ? [worker.manifest.name] : [];
      });
    }

    const discovered = discoverWorkerEntries(root);
    for (const entry of discovered) await this.reloadEntry(entry, force);
    for (const entry of this.workersByEntry.keys()) {
      if (!existsSync(entry)) await this.reloadEntry(entry);
    }
    return this.listWorkers().map((w) => w.manifest.name);
  }

  async purgeWorkerDatabase(workerName: string, systemDbPath: string): Promise<boolean> {
    if (!this.watchedDir) throw new Error("Daemon is starting");
    const root = this.watchedDir;
    const dir = workerDirectory(root, workerName);
    const assertNotInstalledOrActive = () => {
      const current = this.listWorkers().find((w) => w.manifest.name === workerName);
      const entry = resolveWorkerEntry(dir, { preferBundle: true });
      const discovered = hasDiscoverableWorker(root, workerName);
      if (current || entry || discovered) {
        throw new Error(
          `Worker "${workerName}" is still installed or active; refusing to purge database.`,
        );
      }
    };
    return this.serialize(async () => {
      assertNotInstalledOrActive();
      await this.deps.workerDbs?.ensureClosed(workerName);
      // Re-check immediately before every unlink attempt in case a concurrent install published
      // files onto disk while waiting for native SQLite execution to exit.
      const purged = await purgeWorkerDatabaseAsync(systemDbPath, workerName, {
        beforeEachAttempt: assertNotInstalledOrActive,
      });
      // Clear retained KV, timers, secrets, logs, and disabled state inside the same serialized
      // daemon queue so a concurrent reinstall cannot observe half-purged state or lose new state.
      this.deps.repo.clearWorkerState(workerName, true);
      return purged;
    });
  }

  private async detach(worker: WorkerInstance): Promise<void> {
    await this.callbacks.onWorkerUnloading(worker.manifest.name);
    await worker.shutdown();
    this.workersByEntry.delete(worker.entryPath);
    await this.deps.workerDbs?.close(worker.manifest.name);
  }

  async reloadEntry(entryPath: string, force = false): Promise<void> {
    const entry = resolve(entryPath);
    await this.serialize(async () => {
      const project = findWorkerProject(entry);
      // Standalone files sharing a directory are independent Workers.
      const current =
        this.workersByEntry.get(entry) ??
        (project.config !== undefined
          ? this.listWorkers().find((w) => w.projectDir === project.projectDir)
          : undefined);
      if (
        !existsSync(entry) ||
        (project.kind === "installed" && this.deps.repo.isPaused(basename(project.projectDir)))
      ) {
        this.installations.delete(entry);
        if (current) await this.detach(current);
        return;
      }
      await this.activate(entry, project, current, force);
    });
  }

  private async activate(
    entry: string,
    project: WorkerProjectInfo,
    current?: BunWorkerHost,
    force = false,
  ): Promise<WorkerInstance | null> {
    if (project.kind === "source") return this.replace(entry, project, current);

    // Read the metadata stamp inside the queue to coalesce IPC and file watcher requests.
    const { stamp } = project;
    const last = this.installations.get(entry);
    if (!force && last?.stamp === stamp) {
      if ("error" in last) throw last.error;
      if (current) return current;
    }
    try {
      const worker = await this.replace(entry, project, current);
      this.installations.set(entry, { stamp });
      return worker;
    } catch (error) {
      this.installations.set(entry, { stamp, error });
      throw error;
    }
  }

  private async replace(
    entry: string,
    project: WorkerProjectInfo,
    current?: BunWorkerHost,
  ): Promise<WorkerInstance | null> {
    let candidate: BunWorkerHost | undefined;
    let detachedCurrent = false;
    let attachingCandidate = false;
    let committed = false;
    let handover: { name: string; owner: string } | undefined;
    try {
      candidate = await BunWorkerHost.spawn(
        entry,
        this.deps,
        undefined,
        project,
        (manifest, activationId) => {
          const name = manifest.name;
          if (
            project.kind === "installed" &&
            installationStamp(project.projectDir) !== project.stamp
          ) {
            throw new Error("Installed Worker changed during activation");
          }
          if (this.listWorkers().some((w) => w !== current && w.manifest.name === name)) {
            throw new Error("Duplicate Worker name: " + name);
          }
          for (const expr of manifest.scheduledCrons) parseCronExpression(expr);
          if (current) {
            handover = { name, owner: activationId };
            this.deps.timers.beginHandover(name, activationId);
          }
        },
      );
      const name = candidate.manifest.name;
      if (this.deps.repo.isPaused(name)) {
        await candidate.shutdown();
        return null;
      }
      if (current) {
        detachedCurrent = true;
        await this.callbacks.onWorkerUnloading(current.manifest.name);
      }
      attachingCandidate = true;
      // Start dispatch only after timer handover commits.
      const useTwoPhase = Boolean(this.callbacks.onWorkerActivated);
      await this.callbacks.onWorkerLoaded(
        candidate,
        useTwoPhase ? { deferStart: true } : undefined,
      );
      if (handover) this.deps.timers.commitHandover(handover.name, handover.owner);
      committed = true;
      if (current) {
        this.workersByEntry.delete(current.entryPath);
      }
      this.workersByEntry.set(entry, candidate);
      const presenceReady = candidate.activatePresence(current);
      if (useTwoPhase) {
        try {
          this.callbacks.onWorkerActivated?.(candidate.manifest.name);
        } catch (actErr) {
          console.error(
            `[loader] onWorkerActivated failed for "${candidate.manifest.name}":`,
            actErr,
          );
        }
      }
      await presenceReady;
      if (current) {
        await current.shutdown(undefined, "reload").catch((shutdownErr) => {
          console.error(
            `[loader] error shutting down superseded Worker "${current.manifest.name}":`,
            shutdownErr,
          );
        });
      }
      return candidate;
    } catch (err) {
      if (committed) {
        throw err;
      }
      if (attachingCandidate && candidate) {
        try {
          await this.callbacks.onWorkerUnloading(candidate.manifest.name);
        } catch {
          // ignore cleanup failure on aborted candidate
        }
      }
      if (candidate) await candidate.shutdown().catch(() => {});
      if (detachedCurrent && current) {
        try {
          const deferStart = Boolean(this.callbacks.onWorkerActivated);
          await this.callbacks.onWorkerLoaded(
            current,
            deferStart ? { deferStart: true } : undefined,
          );
          if (deferStart) {
            this.callbacks.onWorkerActivated!(current.manifest.name);
          }
        } catch (resumeErr) {
          try {
            await this.callbacks.onWorkerUnloading(current.manifest.name);
          } catch {
            // ignore teardown failure while detaching the previous instance
          }
          this.workersByEntry.delete(current.entryPath);
          await current.shutdown().catch(() => {});
          console.error(
            `[loader] failed to re-attach active Worker "${current.manifest.name}":`,
            resumeErr,
          );
        }
      }
      throw err;
    } finally {
      if (handover) this.deps.timers.finishHandover(handover.name, handover.owner);
    }
  }

  abortAll(): void {
    for (const worker of this.workersByEntry.values()) {
      worker.abortActiveCalls?.();
    }
  }

  async stopAll(): Promise<void> {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    for (const timer of this.reloadTimers.values()) {
      clearTimeout(timer);
    }
    this.reloadTimers.clear();

    await this.changes;
    const workers = [...this.workersByEntry.values()];
    this.workersByEntry.clear();
    this.installations.clear();
    for (const worker of workers) {
      await this.callbacks.onWorkerUnloading(worker.manifest.name);
      await worker.shutdown();
    }
  }

  private resolveChangedEntry(workersDir: string, relFilename: string): string | null {
    if (this.singleEntryFile) {
      if (this.singleEntryUsesConfigMain) {
        const cfgMain = loadWorkerConfig(workersDir)?.main;
        if (cfgMain) return resolve(workersDir, cfgMain);
      }
      return this.singleEntryFile;
    }
    const direct = resolveWorkerEntry(workersDir, { preferBundle: true });
    if (direct) return direct;

    const parts = relFilename.split(/[\\/]/).filter(Boolean);
    if (parts.length === 0) return null;
    const first = parts[0]!;
    if (first.startsWith(".")) return null;

    if (parts.length === 1 && isStandaloneWorkerScript(first)) {
      return resolve(join(workersDir, first));
    }

    const subDir = join(workersDir, first);
    const existingEntry = resolveWorkerEntry(subDir, { preferBundle: true });
    if (existingEntry) return existingEntry;

    const subDirPrefix = `${resolve(subDir)}${sep}`;
    for (const loadedPath of this.workersByEntry.keys()) {
      if (loadedPath.startsWith(subDirPrefix)) {
        return loadedPath;
      }
    }
    return null;
  }
}

function isIgnoredWatchPath(relPath: string): boolean {
  return (
    relPath.includes("node_modules") ||
    relPath.includes(".git") ||
    relPath.includes(".swkr-load-") ||
    relPath.endsWith(".d.ts") ||
    relPath.endsWith("~") ||
    relPath.endsWith(".swp") ||
    relPath.endsWith(".tmp")
  );
}
