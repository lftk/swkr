import type { Database } from "bun:sqlite";
import { Cron } from "croner";

interface CronEntry {
  workerName: string;
  expression: string;
  parsed: Cron;
  handler: (scheduledMinute: number) => Promise<void> | void;
}

const CRON_TICK_INTERVAL_MS = 15_000;
const ALLOWED_CRON_ALIASES = new Set([
  "@hourly",
  "@daily",
  "@weekly",
  "@monthly",
  "@yearly",
  "@annually",
]);

/**
 * Minute-granularity cron scheduler backed by `croner` parsing/matching
 * and SQLite `worker_crons` deduplication across restarts.
 */
export class CronScheduler {
  private readonly entries: CronEntry[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly lastMinute = new Map<string, number>();
  private readonly running = new Set<string>();

  constructor(private readonly db?: Database) {}

  register(
    workerName: string,
    expression: string,
    handler: (scheduledMinute: number) => Promise<void> | void,
  ): void {
    const parsed = parseCronExpression(expression);
    this.entries.push({ workerName, expression, parsed, handler });
  }

  unregisterWorker(workerName: string): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.workerName === workerName) {
        this.entries.splice(i, 1);
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, CRON_TICK_INTERVAL_MS);
    void this.tick(new Date());
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now: Date): Promise<void> {
    const minute = Math.floor(now.getTime() / 60_000);
    await Promise.all(
      this.entries.map(async (entry) => {
        const key = entry.workerName + ":" + entry.expression;
        if (!matchesParsedCron(entry.parsed, now) || this.lastMinute.get(key) === minute) return;
        this.lastMinute.set(key, minute);
        if (
          this.db &&
          !this.db
            .query(
              `INSERT INTO worker_crons(worker_name, expression, minute, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(worker_name, expression) DO UPDATE SET
                 minute = excluded.minute,
                 updated_at = excluded.updated_at
               WHERE minute < excluded.minute`,
            )
            .run(entry.workerName, entry.expression, minute, now.getTime()).changes
        )
          return;
        // A matching minute during an earlier run is deliberately skipped.
        if (this.running.has(key)) return;
        this.running.add(key);
        try {
          await entry.handler(minute);
        } catch (err) {
          console.error(`[cron:${key}] error:`, err);
        } finally {
          this.running.delete(key);
        }
      }),
    );
  }
}

export function parseCronExpression(expr: string): Cron {
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5 && !ALLOWED_CRON_ALIASES.has(trimmed.toLowerCase())) {
    throw new Error(`Invalid cron expression "${expr}": expected 5 fields`);
  }
  return new Cron(trimmed, { paused: true });
}

export function matchesParsedCron(parsed: Cron, date: Date): boolean {
  const minuteStart = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    0,
    0,
  );
  return parsed.match(minuteStart);
}
