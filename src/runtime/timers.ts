import type { SetTimerOptions, SlackTimerEvent } from "../sdk/index.ts";
import type { ClaimedTimer, SlackWorkersRepository } from "../storage/repository.ts";
import { isBlockedExecutionError } from "../slack/errors.ts";
import type { WorkerInstance } from "./worker-host.ts";

const IDLE_WAKEUP_MS = 5_000;
const WAKEUP_RETRY_MS = 5_000;
const MIN_WAKEUP_MS = 5;
const MAX_WAKEUP_MS = 60_000;
const DEFAULT_TIMER_LEASE_MS = 90_000;
const TIMER_LEASE_GRACE_MS = 30_000;

type StagedTimerOp =
  | { kind: "set"; key: string; fireAt: number; payload: unknown }
  | { kind: "cancel"; key: string };

interface HandoverState {
  candidateOwnerId: string;
  touchedKeys: Set<string>;
  staged: StagedTimerOp[];
  committed: boolean;
}

export class TimerScheduler {
  private readonly workers = new Map<string, WorkerInstance>();
  private readonly handovers = new Map<string, HandoverState>();
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private pumping = false;
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly repo: SlackWorkersRepository) {}

  registerWorker(worker: WorkerInstance): void {
    const name = worker.manifest.name;
    const prev = this.workers.get(name);
    this.workers.set(name, worker);
    if (this.running) {
      try {
        this.rescheduleWakeup();
      } catch (err) {
        if (prev) this.workers.set(name, prev);
        else this.workers.delete(name);
        throw err;
      }
    }
  }

  unregisterWorker(workerName: string): void {
    this.workers.delete(workerName);
    if (this.running) {
      this.safeRescheduleWakeup();
    }
  }

  // Pause dispatch and stage timer changes until init succeeds.
  beginHandover(workerName: string, candidateOwnerId: string): void {
    this.handovers.set(workerName, {
      candidateOwnerId,
      touchedKeys: new Set(),
      staged: [],
      committed: false,
    });
  }

  // Keep touched keys protected until the outgoing Worker finishes shutdown.
  commitHandover(workerName: string, candidateOwnerId: string): void {
    const current = this.handovers.get(workerName);
    if (!current || current.candidateOwnerId !== candidateOwnerId) return;
    if (current.staged.length > 0) {
      this.repo.db
        .transaction(() => {
          for (const op of current.staged) {
            if (op.kind === "set") {
              this.repo.timers.upsert(workerName, op.key, op.fireAt, op.payload);
            } else {
              this.repo.timers.cancel(workerName, op.key);
            }
          }
        })
        .immediate();
      current.staged.length = 0;
    }
    current.committed = true;
  }

  finishHandover(workerName: string, candidateOwnerId: string): void {
    const current = this.handovers.get(workerName);
    if (!current || current.candidateOwnerId !== candidateOwnerId) return;
    this.handovers.delete(workerName);
    if (this.running) {
      this.safeRescheduleWakeup();
    }
  }

  setTimer(workerName: string, key: string, opts: SetTimerOptions, ownerId?: string): void {
    if (!key) {
      throw new Error("Timer key must be non-empty");
    }
    const raw = opts as { delayMs?: unknown; fireAt?: unknown; payload?: unknown };
    if (raw.delayMs !== undefined && raw.fireAt !== undefined) {
      throw new Error("SetTimerOptions cannot specify both delayMs and fireAt");
    }
    if (raw.delayMs === undefined && raw.fireAt === undefined) {
      throw new Error("SetTimerOptions requires either delayMs or fireAt");
    }
    const fireAt =
      typeof raw.fireAt === "number"
        ? raw.fireAt
        : typeof raw.delayMs === "number"
          ? Date.now() + Math.max(0, raw.delayMs)
          : Number.NaN;
    if (!Number.isFinite(fireAt)) {
      throw new Error(`Invalid timer fireAt: ${String(fireAt)}`);
    }
    const handover = this.handovers.get(workerName);
    if (handover) {
      if (ownerId === handover.candidateOwnerId) {
        handover.touchedKeys.add(key);
        if (!handover.committed) {
          // Surface serialization errors during init, before committing the handover.
          JSON.stringify(raw.payload ?? null);
          handover.staged.push({ kind: "set", key, fireAt, payload: raw.payload });
          return;
        }
      } else if (handover.committed && handover.touchedKeys.has(key)) {
        return;
      }
    }

    this.repo.timers.upsert(workerName, key, fireAt, raw.payload);
    if (this.running && !handover) {
      this.safeRescheduleWakeup();
    }
  }

  cancelTimer(workerName: string, key: string, ownerId?: string): boolean {
    const handover = this.handovers.get(workerName);
    if (handover) {
      if (ownerId === handover.candidateOwnerId) {
        handover.touchedKeys.add(key);
        if (!handover.committed) {
          handover.staged.push({ kind: "cancel", key });
          return true;
        }
      } else if (handover.committed && handover.touchedKeys.has(key)) {
        return false;
      }
    }
    const cancelled = this.repo.timers.cancel(workerName, key);
    if (this.running && !handover) {
      this.safeRescheduleWakeup();
    }
    return cancelled;
  }

  listTimers(workerName: string, prefix = "", ownerId?: string): SlackTimerEvent[] {
    const base = this.repo.timers.list(workerName, prefix);
    const handover = this.handovers.get(workerName);
    if (!handover || ownerId !== handover.candidateOwnerId || handover.staged.length === 0) {
      return base;
    }
    const byKey = new Map(base.map((t) => [t.key, t]));
    const now = Date.now();
    for (const op of handover.staged) {
      if (!op.key.startsWith(prefix)) continue;
      if (op.kind === "set") {
        byKey.set(op.key, {
          key: op.key,
          fireAt: Math.round(op.fireAt),
          createdAt: now,
          payload: op.payload ?? null,
        });
      } else {
        byKey.delete(op.key);
      }
    }
    return [...byKey.values()].sort((a, b) => a.fireAt - b.fireAt);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.triggerBackgroundTick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    await Promise.allSettled([...this.inflight]);
  }

  private getDispatchableWorkers(): string[] {
    return [...this.workers.keys()].filter((name) => !this.handovers.has(name));
  }

  async tick(): Promise<number> {
    if (this.pumping) return 0;
    this.pumping = true;
    let fired = 0;

    try {
      const activeWorkers = this.getDispatchableWorkers();
      if (activeWorkers.length === 0) return 0;

      const due = this.repo.timers.claimDue(Date.now(), activeWorkers, (workerName) => {
        const worker = this.workers.get(workerName);
        if (!worker) return DEFAULT_TIMER_LEASE_MS;
        return Math.max(DEFAULT_TIMER_LEASE_MS, worker.manifest.timeoutMs + TIMER_LEASE_GRACE_MS);
      });
      for (const item of due) {
        const worker = this.workers.get(item.workerName);
        if (!worker || this.handovers.has(item.workerName)) continue;
        fired += 1;

        const job = this.fire(worker, item)
          .catch((err) =>
            console.error(`[timer:${item.workerName}:${item.timer.key}] storage error:`, err),
          )
          .finally(() => {
            this.inflight.delete(job);
          });
        this.inflight.add(job);
      }
      return fired;
    } finally {
      this.pumping = false;
      if (this.running) {
        this.safeRescheduleWakeup();
      }
    }
  }

  private async fire(worker: WorkerInstance, item: ClaimedTimer): Promise<void> {
    const startMs = Date.now();
    let acknowledge = true;
    try {
      await worker.dispatchTimer(item.timer);
    } catch (err) {
      // A blocked write must not retry, even if storing the error fails.
      acknowledge = isBlockedExecutionError(err);
      console.error(`[timer:${item.workerName}:${item.timer.key}] error:`, err);
      this.repo.logs.append({
        workerName: item.workerName,
        level: "error",
        source: `timer:${item.timer.key}`,
        message: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startMs,
      });
    } finally {
      if (acknowledge) this.repo.timers.acknowledge(item);
    }
  }

  private scheduleRetryWakeup(): void {
    if (!this.running || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.triggerBackgroundTick();
    }, WAKEUP_RETRY_MS);
  }

  private triggerBackgroundTick(): void {
    if (!this.running) return;
    void this.tick().catch((err) => {
      console.error("[timers] background tick failed:", err);
      if (this.running && !this.wakeTimer) {
        this.scheduleRetryWakeup();
      }
    });
  }

  private safeRescheduleWakeup(): void {
    try {
      this.rescheduleWakeup();
    } catch (err) {
      console.error(`[timers] rescheduleWakeup failed; retrying in ${WAKEUP_RETRY_MS}ms:`, err);
      this.scheduleRetryWakeup();
    }
  }

  private rescheduleWakeup(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (!this.running) return;

    const activeWorkers = this.getDispatchableWorkers();
    const nextFireAt = this.repo.timers.getNextFireAt(activeWorkers);
    const delayMs =
      nextFireAt === null
        ? IDLE_WAKEUP_MS
        : Math.max(MIN_WAKEUP_MS, Math.min(nextFireAt - Date.now(), MAX_WAKEUP_MS));

    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.triggerBackgroundTick();
    }, delayMs);
  }
}
