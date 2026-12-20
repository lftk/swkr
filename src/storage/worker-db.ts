import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DbBatchStatement } from "../runtime/worker-protocol.ts";
import type { DbParam, DbRunResult } from "../sdk/index.ts";
import {
  acquireDatabaseOwnerLock,
  assertNoEmbeddedNul,
  assertNonEmptySql,
  assertRegularDbFilesIfPresent,
  assertSafeRootDir,
  assertWorkerDbName,
  assertWorkerDbRootDoesNotOverlapWorkersDir,
  ensurePrivateDir,
  hasWorkerDatabase,
  isDbMutatedError,
  markDbMutatedError,
  normalizeDbParams,
  purgeWorkerDatabase,
  purgeWorkerDatabaseAsync,
  workerDbDir,
  workerDbPath,
  workerDbRootDir,
  type DbExecOutcome,
  type DbOwnerLock,
} from "./worker-db-core.ts";
import type { DbThreadRequest, DbThreadResponse } from "./worker-db-thread.ts";

export {
  acquireDatabaseOwnerLock,
  assertWorkerDbRootDoesNotOverlapWorkersDir,
  hasWorkerDatabase,
  isDbMutatedError,
  purgeWorkerDatabase,
  purgeWorkerDatabaseAsync,
  workerDbDir,
  workerDbPath,
  workerDbRootDir,
  type DbExecOutcome,
  type DbOwnerLock,
};

export interface DbCallOptions {
  ownerId?: string;
  signal?: AbortSignal;
  /** Invoked synchronously right when the request is dispatched to the DB execution process (not while queued). */
  onStart?: () => void;
  /** Invoked once SQLite's authorizer confirms a prepared statement is strictly read-only before stepping it. */
  onReadOnly?: () => void;
}

const DEFAULT_OWNER_ID = "__default__";
const DEFAULT_CONN_ID = "default";
const DB_CLOSE_TIMEOUT_MS = 1_500;
const DB_EXIT_CONFIRM_MS = 6_000;
const ABORT_TERMINATE_GRACE_MS = 300;

async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolveTimer) => {
        timer = setTimeout(resolveTimer, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveWorkerDbSpawnCmd(): string[] {
  if (import.meta.url.includes("/$bunfs/")) {
    return [process.execPath];
  }
  return [process.execPath, fileURLToPath(new URL("./worker-db-thread.ts", import.meta.url))];
}

function reconstructError(message: string, name?: string, mutated?: boolean): Error {
  const err =
    name === "TypeError"
      ? new TypeError(message)
      : name === "RangeError"
        ? new RangeError(message)
        : new Error(message);
  if (mutated) markDbMutatedError(err);
  return err;
}

function toAbortError(signal: AbortSignal, mutated: boolean): Error {
  const reason = signal.reason;
  const err =
    reason instanceof Error
      ? new Error(reason.message)
      : new Error(
          typeof reason === "string" && reason
            ? `Database operation aborted: ${reason}`
            : "Database operation aborted",
        );
  err.name = "AbortError";
  if (mutated) markDbMutatedError(err);
  return err;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(toAbortError(signal, false));
  // Always attach a single reaction directly on `promise` so callers with and without
  // an AbortSignal resume in identical FIFO microtask order.
  if (!signal) {
    return promise.then((value) => value);
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(toAbortError(signal, false));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

interface QueuedRequest {
  reqId: string;
  payload: DbThreadRequest;
  signal?: AbortSignal;
  onStart?: () => void;
  onReadOnly?: () => void;
  onAbort?: () => void;
  started: boolean;
  confirmedReadOnly: boolean;
  settled: boolean;
  resolve: (out: DbExecOutcome<unknown>) => void;
  reject: (err: Error) => void;
}

/**
 * Isolated OS child process executing SQLite operations over Bun's structured-clone IPC channel.
 * Running SQLite in a dedicated child process keeps synchronous SQLite calls off the daemon event
 * loop AND allows immediate interruption (`SIGKILL`) of runaway native queries (e.g. infinite CTEs
 * or external lock waits) without wedging the Worker or daemon.
 */
class DbProcessClient {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly queue: QueuedRequest[] = [];
  private active: QueuedRequest | null = null;
  private reqSeq = 1;
  private closing = false;
  private exited = false;
  private readonly customizedConns = new Set<string>();
  private closePromise: Promise<void> | null = null;
  private abortKillTimer: ReturnType<typeof setTimeout> | null = null;
  public readonly exitPromise: Promise<void>;

  constructor(
    private readonly onDeactivate: (client: DbProcessClient, unexpected: boolean) => void,
    private readonly onExit: (client: DbProcessClient) => void,
  ) {
    let resolveExit!: () => void;
    this.exitPromise = new Promise<void>((r) => {
      resolveExit = r;
    });

    this.proc = Bun.spawn(resolveWorkerDbSpawnCmd(), {
      env: { ...process.env, SWKR_DB_WORKER: "1" },
      stdio: ["ignore", "ignore", "ignore"],
      ipc: (message) => {
        if (message && typeof message === "object") {
          this.handleResponse(message as DbThreadResponse);
        }
      },
    });

    void this.proc.exited.then(() => {
      const wasClosing = this.closing;
      this.exited = true;
      if (!wasClosing) {
        this.failAll(new Error("Worker DB process exited unexpectedly"), true);
      }
      this.onExit(this);
      resolveExit();
    });
  }

  get isAlive(): boolean {
    return !this.closing && !this.exited;
  }

  get hasExited(): boolean {
    return this.exited;
  }

  hasSessionState(connId = DEFAULT_CONN_ID): boolean {
    return this.customizedConns.has(connId);
  }

  getCustomizedConnIds(): string[] {
    return [...this.customizedConns];
  }

  openConnection(connId: string, filePath: string, keepAnchor = false): void {
    void this.enqueue((reqId) => ({
      type: "open",
      reqId,
      connId,
      filePath,
      keepAnchor,
    })).catch((err) => {
      if (!keepAnchor) {
        this.failAll(err instanceof Error ? err : new Error(String(err)), false);
      }
    });
  }

  async closeConnection(connId: string): Promise<void> {
    if (this.closing || this.exited) return;
    this.customizedConns.delete(connId);
    await this.enqueue((reqId) => ({ type: "close", reqId, connId })).catch(() => {});
  }

  async call<T>(
    build: (reqId: string) => DbThreadRequest,
    signal?: AbortSignal,
    onStart?: () => void,
    onReadOnly?: () => void,
  ): Promise<DbExecOutcome<T>> {
    if (this.closing || this.exited) {
      throw new Error("Worker database connection is closed");
    }
    if (signal?.aborted) {
      throw toAbortError(signal, false);
    }
    return (await this.enqueue(build, signal, onStart, onReadOnly)) as DbExecOutcome<T>;
  }

  close(exitWaitMs = DB_CLOSE_TIMEOUT_MS): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      if (this.exited) return;
      if (!this.closing) {
        if (this.abortKillTimer) {
          clearTimeout(this.abortKillTimer);
          this.abortKillTimer = null;
        }
        const closeReq = this.enqueue((reqId) => ({
          type: "close",
          reqId,
          shutdown: true,
        })).catch(() => {});
        this.closing = true;
        this.onDeactivate(this, false);
        await raceWithTimeout(
          Promise.all([closeReq, this.exitPromise]),
          Math.min(DB_CLOSE_TIMEOUT_MS, exitWaitMs),
        );
      }
      this.terminateProcess(new Error("Worker database connection closed"), false);
      if (!this.exited && exitWaitMs > 0) {
        await raceWithTimeout(this.exitPromise, exitWaitMs);
      }
    })();
    return this.closePromise;
  }

  async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return true;
    await raceWithTimeout(this.exitPromise, timeoutMs);
    return this.exited;
  }

  private enqueue(
    build: (reqId: string) => DbThreadRequest,
    signal?: AbortSignal,
    onStart?: () => void,
    onReadOnly?: () => void,
  ): Promise<DbExecOutcome<unknown>> {
    if (this.closing || this.exited) {
      return Promise.reject(new Error("Worker database connection is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal, false));
    }

    const reqId = `db-${this.reqSeq++}`;
    const payload = build(reqId);

    return new Promise<DbExecOutcome<unknown>>((resolveReq, rejectReq) => {
      const item: QueuedRequest = {
        reqId,
        payload,
        signal,
        onStart,
        onReadOnly,
        started: false,
        confirmedReadOnly: false,
        settled: false,
        resolve: resolveReq,
        reject: rejectReq,
      };

      if (signal) {
        const onAbort = () => {
          if (item.settled) return;
          if (!item.started) {
            const idx = this.queue.indexOf(item);
            if (idx >= 0) this.queue.splice(idx, 1);
            this.finishItem(item);
            rejectReq(toAbortError(signal, false));
            return;
          }
          // Already executing in the DB child process: reject caller immediately (preserving
          // retryability if SQLite's authorizer already confirmed the statement is read-only)
          // and SIGKILL the process if it stays busy past the grace window.
          this.finishItem(item);
          rejectReq(toAbortError(signal, !item.confirmedReadOnly));
          if (!this.abortKillTimer) {
            this.abortKillTimer = setTimeout(() => {
              this.abortKillTimer = null;
              if (this.active === item) {
                this.failAll(new Error("Worker database operation timed out"), true);
              }
            }, ABORT_TERMINATE_GRACE_MS);
          }
        };
        item.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.queue.push(item);
      this.pump();
    });
  }

  private pump(): void {
    if (this.exited || this.active) return;
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.settled) continue;
      if (next.signal?.aborted) {
        this.finishItem(next);
        next.reject(toAbortError(next.signal, false));
        continue;
      }
      this.active = next;
      next.started = true;
      try {
        this.proc.send(next.payload);
        next.onStart?.();
      } catch (err) {
        this.active = null;
        this.finishItem(next);
        next.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      return;
    }
  }

  private handleResponse(msg: DbThreadResponse): void {
    if (msg.type === "session_state") {
      this.customizedConns.add(msg.connId);
      return;
    }
    const active = this.active;
    if (!active || active.reqId !== msg.reqId) return;
    if (msg.type === "read_only") {
      if (!active.confirmedReadOnly) {
        active.confirmedReadOnly = true;
        active.onReadOnly?.();
      }
      return;
    }
    this.active = null;
    if (this.abortKillTimer) {
      clearTimeout(this.abortKillTimer);
      this.abortKillTimer = null;
    }
    if (!active.settled) {
      this.finishItem(active);
      if (msg.ok) {
        active.resolve({ result: msg.result, mutated: Boolean(msg.mutated) });
      } else {
        active.reject(reconstructError(msg.error, msg.errorName, msg.mutated));
      }
    }
    this.pump();
  }

  private finishItem(item: QueuedRequest): void {
    item.settled = true;
    if (item.signal && item.onAbort) {
      item.signal.removeEventListener("abort", item.onAbort);
      item.onAbort = undefined;
    }
  }

  private failAll(err: Error, markActiveMutated: boolean): void {
    this.closing = true;
    this.onDeactivate(this, true);
    this.terminateProcess(err, markActiveMutated);
  }

  private terminateProcess(err: Error, markActiveMutated: boolean): void {
    const active = this.active;
    this.active = null;
    const queued = this.queue.splice(0);
    if (this.abortKillTimer) {
      clearTimeout(this.abortKillTimer);
      this.abortKillTimer = null;
    }
    if (!this.exited) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
    }

    if (active && !active.settled) {
      this.finishItem(active);
      const activeErr = new Error(err.message);
      if (markActiveMutated && !active.confirmedReadOnly) markDbMutatedError(activeErr);
      active.reject(activeErr);
    }
    for (const item of queued) {
      if (item.settled) continue;
      this.finishItem(item);
      item.reject(err);
    }
  }
}

interface MemoryWorkerSlot {
  uri: string;
  client: DbProcessClient;
  openedOwners: Set<string>;
}

export class WorkerDbManager {
  private readonly connections = new Map<string, Map<string, DbProcessClient>>();
  private readonly memorySlots = new Map<string, MemoryWorkerSlot>();
  private readonly closingClients = new Map<string, Set<DbProcessClient>>();
  private readonly pendingOpens = new Map<string, Promise<{ client: DbProcessClient; connId: string }>>();
  private readonly retiredOwners = new Set<string>();
  private readonly invalidatedOwners = new Set<string>();
  private readonly closeGeneration = new Map<string, number>();

  constructor(private readonly rootDir: string) {}

  static forSystemDbPath(systemDbPath: string): WorkerDbManager {
    if (systemDbPath === ":memory:") {
      return new WorkerDbManager(":memory:");
    }
    return new WorkerDbManager(workerDbRootDir(systemDbPath));
  }

  isOpen(workerName: string, ownerId?: string): boolean {
    if (this.rootDir === ":memory:") {
      const slot = this.memorySlots.get(workerName);
      if (ownerId !== undefined) {
        return Boolean(slot && slot.client.isAlive && slot.openedOwners.has(ownerId));
      }
      if (slot && slot.client.isAlive && slot.openedOwners.size > 0) return true;
      const closing = this.closingClients.get(workerName);
      return Boolean(closing && closing.size > 0);
    }
    const slots = this.connections.get(workerName);
    if (ownerId !== undefined) {
      const client = slots?.get(ownerId);
      return Boolean(client && client.isAlive);
    }
    if (slots) {
      for (const client of slots.values()) {
        if (client.isAlive) return true;
      }
    }
    const closing = this.closingClients.get(workerName);
    return Boolean(closing && closing.size > 0);
  }

  async exec(
    workerName: string,
    sql: string,
    opts?: DbCallOptions,
  ): Promise<DbExecOutcome<void>> {
    const checked = assertNoEmbeddedNul(sql);
    if (opts?.signal?.aborted) {
      throw toAbortError(opts.signal, false);
    }
    const { client, connId } = await this.getOrOpen(workerName, opts?.ownerId, opts?.signal);
    return client.call<void>(
      (reqId) => ({ type: "exec", reqId, connId, sql: checked }),
      opts?.signal,
      opts?.onStart,
      opts?.onReadOnly,
    );
  }

  async all(
    workerName: string,
    sql: string,
    params: DbParam[],
    opts?: DbCallOptions,
  ): Promise<DbExecOutcome<Record<string, unknown>[]>> {
    const query = assertNonEmptySql(sql);
    normalizeDbParams(params);
    if (opts?.signal?.aborted) {
      throw toAbortError(opts.signal, false);
    }
    const { client, connId } = await this.getOrOpen(workerName, opts?.ownerId, opts?.signal);
    return client.call<Record<string, unknown>[]>(
      (reqId) => ({ type: "all", reqId, connId, sql: query, params }),
      opts?.signal,
      opts?.onStart,
      opts?.onReadOnly,
    );
  }

  async first(
    workerName: string,
    sql: string,
    params: DbParam[],
    opts?: DbCallOptions,
  ): Promise<DbExecOutcome<Record<string, unknown> | null>> {
    const query = assertNonEmptySql(sql);
    normalizeDbParams(params);
    if (opts?.signal?.aborted) {
      throw toAbortError(opts.signal, false);
    }
    const { client, connId } = await this.getOrOpen(workerName, opts?.ownerId, opts?.signal);
    return client.call<Record<string, unknown> | null>(
      (reqId) => ({ type: "first", reqId, connId, sql: query, params }),
      opts?.signal,
      opts?.onStart,
      opts?.onReadOnly,
    );
  }

  async run(
    workerName: string,
    sql: string,
    params: DbParam[],
    opts?: DbCallOptions,
  ): Promise<DbExecOutcome<DbRunResult>> {
    const query = assertNonEmptySql(sql);
    normalizeDbParams(params);
    if (opts?.signal?.aborted) {
      throw toAbortError(opts.signal, false);
    }
    const { client, connId } = await this.getOrOpen(workerName, opts?.ownerId, opts?.signal);
    return client.call<DbRunResult>(
      (reqId) => ({ type: "run", reqId, connId, sql: query, params }),
      opts?.signal,
      opts?.onStart,
      opts?.onReadOnly,
    );
  }

  async batch(
    workerName: string,
    statements: DbBatchStatement[],
    opts?: DbCallOptions,
  ): Promise<DbExecOutcome<DbRunResult[]>> {
    if (!Array.isArray(statements)) {
      throw new TypeError("env.db.batch() expects an array of prepared statements");
    }
    for (const stmt of statements) {
      if (!stmt || typeof stmt !== "object") {
        throw new TypeError("Invalid statement in env.db.batch()");
      }
      assertNonEmptySql(stmt.sql);
      normalizeDbParams(stmt.params);
    }
    if (opts?.signal?.aborted) {
      throw toAbortError(opts.signal, false);
    }
    if (statements.length === 0) {
      opts?.onReadOnly?.();
      return { result: [], mutated: false };
    }
    const { client, connId } = await this.getOrOpen(workerName, opts?.ownerId, opts?.signal);
    return client.call<DbRunResult[]>(
      (reqId) => ({ type: "batch", reqId, connId, statements }),
      opts?.signal,
      opts?.onStart,
      opts?.onReadOnly,
    );
  }

  async release(workerName: string, ownerId: string): Promise<void> {
    const openKey = `${workerName}\0${ownerId}`;
    this.invalidatedOwners.delete(openKey);
    const pending = this.pendingOpens.get(openKey);
    if (pending) {
      this.retiredOwners.add(openKey);
      await pending.catch(() => {});
    }
    if (this.rootDir === ":memory:") {
      const slot = this.memorySlots.get(workerName);
      if (slot && slot.openedOwners.has(ownerId)) {
        slot.openedOwners.delete(ownerId);
        await slot.client.closeConnection(ownerId);
      }
      return;
    }
    const slots = this.connections.get(workerName);
    const client = slots?.get(ownerId);
    if (!client) return;
    await client.close();
  }

  async close(workerName: string, exitWaitMs = DB_CLOSE_TIMEOUT_MS): Promise<void> {
    this.closeGeneration.set(workerName, (this.closeGeneration.get(workerName) ?? 0) + 1);
    const pendingPrefix = `${workerName}\0`;
    for (const key of [...this.invalidatedOwners]) {
      if (key.startsWith(pendingPrefix)) {
        this.invalidatedOwners.delete(key);
      }
    }
    const pendingForWorker: Promise<unknown>[] = [];
    for (const [key, promise] of this.pendingOpens) {
      if (key.startsWith(pendingPrefix)) {
        this.retiredOwners.add(key);
        pendingForWorker.push(promise.catch(() => {}));
      }
    }
    if (pendingForWorker.length > 0) {
      await raceWithTimeout(Promise.all(pendingForWorker), exitWaitMs);
    }
    const all = this.collectAllClients(workerName);
    this.memorySlots.delete(workerName);
    await Promise.all(all.map((client) => client.close(exitWaitMs)));
    for (const key of [...this.invalidatedOwners]) {
      if (key.startsWith(pendingPrefix)) {
        this.invalidatedOwners.delete(key);
      }
    }
  }

  /**
   * Closes every active and terminating DB process for `workerName` and confirms each process
   * has actually exited before returning. Throws if any native SQLite process is still alive.
   */
  async ensureClosed(workerName: string, timeoutMs = DB_EXIT_CONFIRM_MS): Promise<void> {
    await this.close(workerName, timeoutMs);
    const remaining = this.collectAllClients(workerName);
    const results = await Promise.all(remaining.map((client) => client.waitForExit(timeoutMs)));
    if (results.some((exited) => !exited) || this.hasUnexitedClients(workerName)) {
      throw new Error(
        `Worker "${workerName}" database process did not exit within ${timeoutMs}ms; refusing destructive operation while native SQLite execution is still active.`,
      );
    }
  }

  async closeAll(exitWaitMs = DB_CLOSE_TIMEOUT_MS): Promise<void> {
    const names = new Set([
      ...this.connections.keys(),
      ...this.memorySlots.keys(),
      ...this.closingClients.keys(),
    ]);
    for (const key of this.pendingOpens.keys()) {
      const workerName = key.slice(0, key.indexOf("\0"));
      if (workerName) names.add(workerName);
    }
    await Promise.all([...names].map((name) => this.close(name, exitWaitMs)));
  }

  private collectAllClients(workerName: string): DbProcessClient[] {
    const memClient = this.memorySlots.get(workerName)?.client;
    return [
      ...new Set([
        ...(this.connections.get(workerName)?.values() ?? []),
        ...(memClient ? [memClient] : []),
        ...(this.closingClients.get(workerName) ?? []),
      ]),
    ];
  }

  private hasUnexitedClients(workerName: string): boolean {
    for (const client of this.collectAllClients(workerName)) {
      if (!client.hasExited) return true;
    }
    return false;
  }

  private trackClosing(workerName: string, client: DbProcessClient): void {
    if (client.hasExited) return;
    let set = this.closingClients.get(workerName);
    if (!set) {
      set = new Set();
      this.closingClients.set(workerName, set);
    }
    set.add(client);
  }

  private untrackClosing(workerName: string, client: DbProcessClient): void {
    const set = this.closingClients.get(workerName);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) {
      this.closingClients.delete(workerName);
    }
  }

  private openSyncForOwner(
    workerName: string,
    ownerId: string,
  ): { client: DbProcessClient; connId: string } {
    const openKey = `${workerName}\0${ownerId}`;
    if (this.rootDir === ":memory:") {
      let slot = this.memorySlots.get(workerName);
      if (!slot || !slot.client.isAlive) {
        const id = crypto.randomUUID().replace(/-/g, "");
        const uri = `file:swkr_mem_${id}?mode=memory&cache=shared`;
        const client = new DbProcessClient(
          (deactivated, unexpected) => {
            const currentSlot = this.memorySlots.get(workerName);
            if (unexpected) {
              // Killing the shared in-memory process destroys the entire in-memory database,
              // so every owner that was using it must reinitialize rather than silently
              // reopening an empty database.
              if (currentSlot?.client === deactivated) {
                for (const activeOwner of currentSlot.openedOwners) {
                  this.invalidatedOwners.add(`${workerName}\0${activeOwner}`);
                }
              }
              for (const customizedOwner of deactivated.getCustomizedConnIds()) {
                this.invalidatedOwners.add(`${workerName}\0${customizedOwner}`);
              }
            }
            if (currentSlot?.client === deactivated) {
              this.memorySlots.delete(workerName);
            }
            this.trackClosing(workerName, deactivated);
          },
          (exited) => {
            if (this.memorySlots.get(workerName)?.client === exited) {
              this.memorySlots.delete(workerName);
            }
            this.untrackClosing(workerName, exited);
          },
        );
        slot = { uri, client, openedOwners: new Set() };
        this.memorySlots.set(workerName, slot);
      }
      if (!slot.openedOwners.has(ownerId)) {
        slot.openedOwners.add(ownerId);
        slot.client.openConnection(ownerId, slot.uri, true);
      }
      return { client: slot.client, connId: ownerId };
    }

    let slots = this.connections.get(workerName);
    const existing = slots?.get(ownerId);
    if (existing && existing.isAlive) {
      return { client: existing, connId: DEFAULT_CONN_ID };
    }

    const root = resolve(this.rootDir);
    assertSafeRootDir(root);
    ensurePrivateDir(root);
    const dir = resolve(root, workerName);
    if (dirname(dir) !== root) {
      throw new Error(`Invalid Worker database directory: ${dir}`);
    }
    ensurePrivateDir(dir);
    const filePath = join(dir, "db.sqlite");
    assertRegularDbFilesIfPresent(filePath);

    if (!slots) {
      slots = new Map();
      this.connections.set(workerName, slots);
    }

    const client = new DbProcessClient(
      (deactivated, unexpected) => {
        if (unexpected && deactivated.hasSessionState(DEFAULT_CONN_ID)) {
          this.invalidatedOwners.add(openKey);
        }
        const currentSlots = this.connections.get(workerName);
        if (currentSlots?.get(ownerId) === deactivated) {
          currentSlots.delete(ownerId);
          if (currentSlots.size === 0) {
            this.connections.delete(workerName);
          }
        }
        this.trackClosing(workerName, deactivated);
      },
      (exited) => {
        const currentSlots = this.connections.get(workerName);
        if (currentSlots?.get(ownerId) === exited) {
          currentSlots.delete(ownerId);
          if (currentSlots.size === 0) {
            this.connections.delete(workerName);
          }
        }
        this.untrackClosing(workerName, exited);
      },
    );
    client.openConnection(DEFAULT_CONN_ID, filePath, false);
    slots.set(ownerId, client);
    return { client, connId: DEFAULT_CONN_ID };
  }

  private async getOrOpen(
    workerName: string,
    ownerId = DEFAULT_OWNER_ID,
    signal?: AbortSignal,
  ): Promise<{ client: DbProcessClient; connId: string }> {
    assertWorkerDbName(workerName);
    const openKey = `${workerName}\0${ownerId}`;
    if (this.invalidatedOwners.has(openKey)) {
      throw new Error(
        `Worker "${workerName}" database session was terminated after customizing connection-local settings; reload the Worker to reinitialize.`,
      );
    }

    // Check shared pending open FIRST so concurrent callers never bypass the barrier and reorder FIFO requests.
    const inFlight = this.pendingOpens.get(openKey);
    if (inFlight) {
      const handle = await awaitWithAbort(inFlight, signal);
      if (this.invalidatedOwners.has(openKey)) {
        throw new Error(
          `Worker "${workerName}" database session was terminated after customizing connection-local settings; reload the Worker to reinitialize.`,
        );
      }
      return handle;
    }

    if (this.rootDir === ":memory:") {
      const slot = this.memorySlots.get(workerName);
      if (slot && slot.client.isAlive && slot.openedOwners.has(ownerId)) {
        return { client: slot.client, connId: ownerId };
      }
    } else {
      const existing = this.connections.get(workerName)?.get(ownerId);
      if (existing && existing.isAlive) {
        return { client: existing, connId: DEFAULT_CONN_ID };
      }
    }

    // Fast path: when no previous DB process for this Worker is still terminating, open
    // synchronously so concurrent `Promise.all([exec, run])` calls preserve exact FIFO order.
    const closing = this.closingClients.get(workerName);
    if (!closing || closing.size === 0) {
      return this.openSyncForOwner(workerName, ownerId);
    }

    const startGen = this.closeGeneration.get(workerName) ?? 0;
    const openPromise = (async () => {
      const currentClosing = this.closingClients.get(workerName);
      if (currentClosing && currentClosing.size > 0) {
        const done = await Promise.all(
          [...currentClosing].map((c) => c.waitForExit(DB_CLOSE_TIMEOUT_MS)),
        );
        if (done.some((exited) => !exited)) {
          throw new Error(
            `Worker "${workerName}" has a previous database process still terminating; retry shortly.`,
          );
        }
      }

      if (
        this.retiredOwners.has(openKey) ||
        (this.closeGeneration.get(workerName) ?? 0) !== startGen
      ) {
        throw new Error("Worker database connection is closed");
      }
      if (this.invalidatedOwners.has(openKey)) {
        throw new Error(
          `Worker "${workerName}" database session was terminated after customizing connection-local settings; reload the Worker to reinitialize.`,
        );
      }

      return this.openSyncForOwner(workerName, ownerId);
    })();

    this.pendingOpens.set(openKey, openPromise);
    void openPromise
      .finally(() => {
        if (this.pendingOpens.get(openKey) === openPromise) {
          this.pendingOpens.delete(openKey);
        }
        this.retiredOwners.delete(openKey);
      })
      .catch(() => {});

    return await awaitWithAbort(openPromise, signal);
  }
}
