import type { Database } from "bun:sqlite";
import type { KvEntry, KvSetOptions, SlackTimerEvent } from "../../sdk/index.ts";
import { escapeLikePrefix } from "../sql.ts";

export type WorkerLogLevel = "info" | "warn" | "error";

export interface WorkerLogRow {
  id: number;
  workerName: string;
  level: WorkerLogLevel;
  source: string;
  message: string;
  dataJson: string | null;
  durationMs: number | null;
  createdAt: number;
}

interface AppendWorkerLogInput {
  workerName: string;
  level: WorkerLogLevel;
  source: string;
  message: string;
  data?: unknown;
  durationMs?: number;
}

interface SecretKeyRow {
  key: string;
  updatedAt: number;
}

export interface ClaimedTimer {
  version: string;
  leaseId: string;
  workerName: string;
  timer: SlackTimerEvent;
}

interface StoredTimerRow {
  workerName: string;
  key: string;
  fireAt: number;
  createdAt: number;
  updatedAt: number;
}

interface WorkerLogDbRow {
  id: number;
  worker_name: string;
  level: string;
  source: string;
  message: string;
  data_json: string | null;
  duration_ms: number | null;
  created_at: number;
}

interface TimerDbRow {
  key: string;
  fire_at: number;
  payload_json: string;
  created_at: number;
}

interface ClaimedTimerDbRow extends TimerDbRow {
  version: string;
  worker_name: string;
}

export class KvStore {
  constructor(private readonly db: Database) {}

  get<T = unknown>(workerName: string, key: string): T | null {
    const row = this.db
      .query<
        { value_json: string; expires_at: number | null },
        [string, string]
      >(`SELECT value_json, expires_at FROM worker_kv WHERE worker_name = ? AND key = ?`)
      .get(workerName, key);
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.delete(workerName, key);
      return null;
    }
    return JSON.parse(row.value_json) as T;
  }

  set(workerName: string, key: string, value: unknown, opts?: KvSetOptions): void {
    const now = Date.now();
    const ttl = opts?.ttlMs;
    if (ttl !== undefined && !Number.isFinite(ttl)) {
      throw new Error(`Invalid KV ttlMs: ${String(ttl)}`);
    }
    const expiresAt = ttl === undefined ? null : now + Math.ceil(Math.max(0, ttl));

    this.db
      .query(
        `INSERT INTO worker_kv(worker_name, key, value_json, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(worker_name, key) DO UPDATE SET
           value_json = excluded.value_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(workerName, key, JSON.stringify(value), expiresAt, now);
  }

  delete(workerName: string, key: string): void {
    this.db.query(`DELETE FROM worker_kv WHERE worker_name = ? AND key = ?`).run(workerName, key);
  }

  list(workerName: string, prefix = ""): KvEntry[] {
    const now = Date.now();
    const rows = this.db
      .query<{ key: string; value_json: string }, [string, string, number]>(
        `SELECT key, value_json FROM worker_kv
         WHERE worker_name = ? AND key LIKE ? ESCAPE '\\' AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY key ASC`,
      )
      .all(workerName, escapeLikePrefix(prefix), now);
    return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value_json) }));
  }
}

export class SecretStore {
  constructor(private readonly db: Database) {}

  set(workerName: string, key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO worker_secrets(worker_name, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(worker_name, key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(workerName, key, value, Date.now());
  }

  delete(workerName: string, key: string): boolean {
    const res = this.db
      .query(`DELETE FROM worker_secrets WHERE worker_name = ? AND key = ?`)
      .run(workerName, key);
    return res.changes > 0;
  }

  listKeys(workerName: string): SecretKeyRow[] {
    return this.db
      .query<{ key: string; updated_at: number }, [string]>(
        `SELECT key, updated_at FROM worker_secrets WHERE worker_name = ? ORDER BY key ASC`,
      )
      .all(workerName)
      .map((row) => ({ key: row.key, updatedAt: row.updated_at }));
  }

  getMap(workerName: string): Record<string, string> {
    const rows = this.db
      .query<
        { key: string; value: string },
        [string]
      >(`SELECT key, value FROM worker_secrets WHERE worker_name = ?`)
      .all(workerName);
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return out;
  }
}

const MAX_LOG_ROWS = 10_000;

export class LogStore {
  constructor(private readonly db: Database) {}

  append(input: AppendWorkerLogInput): number {
    let dataJson: string | null = null;
    if (input.data !== undefined) {
      try {
        dataJson = JSON.stringify(input.data);
      } catch {
        dataJson = JSON.stringify(Bun.inspect(input.data));
      }
    }
    return this.db.transaction(() => {
      const { lastInsertRowid } = this.db
        .query(
          `INSERT INTO worker_logs(worker_name, level, source, message, data_json, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.workerName,
          input.level,
          input.source,
          input.message,
          dataJson,
          input.durationMs !== undefined ? Math.max(0, Math.round(input.durationMs)) : null,
          Date.now(),
        );
      // Purging one Worker leaves gaps in the IDs. Count rows from the newest end.
      if (lastInsertRowid > MAX_LOG_ROWS) {
        this.db
          .query(
            `DELETE FROM worker_logs WHERE id <= (
             SELECT id FROM worker_logs ORDER BY id DESC LIMIT 1 OFFSET ?
           )`,
          )
          .run(MAX_LOG_ROWS);
      }
      return Number(lastInsertRowid);
    })();
  }

  list(opts?: { workerName?: string; limit?: number }): WorkerLogRow[] {
    const limit = Math.min(Math.max(1, opts?.limit ?? 50), 1000);
    if (opts?.workerName) {
      return this.db
        .query<
          WorkerLogDbRow,
          [string, number]
        >(`SELECT * FROM worker_logs WHERE worker_name = ? ORDER BY id DESC LIMIT ?`)
        .all(opts.workerName, limit)
        .reverse()
        .map(toWorkerLog);
    }
    return this.db
      .query<WorkerLogDbRow, [number]>(`SELECT * FROM worker_logs ORDER BY id DESC LIMIT ?`)
      .all(limit)
      .reverse()
      .map(toWorkerLog);
  }

  listAfterId(afterId: number, workerName?: string, limit = 100): WorkerLogRow[] {
    if (workerName) {
      return this.db
        .query<
          WorkerLogDbRow,
          [number, string, number]
        >(`SELECT * FROM worker_logs WHERE id > ? AND worker_name = ? ORDER BY id ASC LIMIT ?`)
        .all(afterId, workerName, limit)
        .map(toWorkerLog);
    }
    return this.db
      .query<
        WorkerLogDbRow,
        [number, number]
      >(`SELECT * FROM worker_logs WHERE id > ? ORDER BY id ASC LIMIT ?`)
      .all(afterId, limit)
      .map(toWorkerLog);
  }
}

export class TimerStore {
  constructor(private readonly db: Database) {}

  upsert(workerName: string, key: string, fireAt: number, payload: unknown): void {
    if (!Number.isFinite(fireAt)) {
      throw new Error(`Invalid timer fireAt: ${String(fireAt)}`);
    }
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO worker_timers(
           worker_name, key, fire_at, payload_json, version, lease_until, lease_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)
         ON CONFLICT(worker_name, key) DO UPDATE SET
           fire_at = excluded.fire_at,
           payload_json = excluded.payload_json,
           version = excluded.version,
           lease_until = 0,
           lease_id = NULL,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        workerName,
        key,
        Math.round(fireAt),
        JSON.stringify(payload ?? null),
        crypto.randomUUID(),
        now,
        now,
      );
  }

  cancel(workerName: string, key: string): boolean {
    return (
      this.db
        .query("DELETE FROM worker_timers WHERE worker_name = ? AND key = ?")
        .run(workerName, key).changes > 0
    );
  }

  list(workerName: string, prefix = ""): SlackTimerEvent[] {
    const rows = this.db
      .query<TimerDbRow, [string, string]>(
        `SELECT key, fire_at, payload_json, created_at FROM worker_timers
         WHERE worker_name = ? AND key LIKE ? ESCAPE '\\'
         ORDER BY fire_at ASC`,
      )
      .all(workerName, escapeLikePrefix(prefix));
    return rows.map(toTimerEvent);
  }

  listStored(): StoredTimerRow[] {
    return this.db
      .query<StoredTimerRow, []>(
        `SELECT worker_name AS workerName, key, fire_at AS fireAt,
                created_at AS createdAt, updated_at AS updatedAt
         FROM worker_timers ORDER BY fire_at ASC`,
      )
      .all();
  }

  getNextFireAt(activeWorkers: string[]): number | null {
    if (activeWorkers.length === 0) return null;
    const placeholders = activeWorkers.map(() => "?").join(", ");
    const row = this.db
      .query<{ next_fire: number | null }, string[]>(
        `SELECT MIN(available_at) AS next_fire
           FROM worker_timers
           WHERE worker_name IN (${placeholders})`,
      )
      .get(...activeWorkers);
    return row?.next_fire ?? null;
  }

  claimDue(
    nowMs: number,
    activeWorkers: string[],
    leaseMs: number | ((workerName: string) => number) = 90_000,
  ): ClaimedTimer[] {
    if (activeWorkers.length === 0) return [];
    const placeholders = activeWorkers.map(() => "?").join(", ");
    const tx = this.db.transaction(() => {
      const rows = this.db
        .query<ClaimedTimerDbRow, (string | number)[]>(
          `SELECT worker_name, key, fire_at, payload_json, created_at, version
           FROM worker_timers
           WHERE available_at <= ? AND worker_name IN (${placeholders})
           ORDER BY available_at ASC
           LIMIT 100`,
        )
        .all(nowMs, ...activeWorkers);

      const claim = this.db.query(
        `UPDATE worker_timers
         SET lease_until = ?, lease_id = ?, updated_at = ?
         WHERE worker_name = ? AND key = ?`,
      );
      return rows.map((row) => {
        const leaseId = crypto.randomUUID();
        const rowLeaseMs = typeof leaseMs === "function" ? leaseMs(row.worker_name) : leaseMs;
        claim.run(nowMs + rowLeaseMs, leaseId, nowMs, row.worker_name, row.key);
        return {
          workerName: row.worker_name,
          timer: toTimerEvent(row),
          version: row.version,
          leaseId,
        };
      });
    });
    return tx.immediate();
  }

  acknowledge(item: ClaimedTimer): boolean {
    return (
      this.db
        .query(
          `DELETE FROM worker_timers
           WHERE worker_name = ? AND key = ? AND version = ? AND lease_id = ?`,
        )
        .run(item.workerName, item.timer.key, item.version, item.leaseId).changes === 1
    );
  }
}

function toWorkerLog(row: WorkerLogDbRow): WorkerLogRow {
  return {
    id: row.id,
    workerName: row.worker_name,
    level: row.level === "warn" || row.level === "error" ? row.level : "info",
    source: row.source,
    message: row.message,
    dataJson: row.data_json,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

function toTimerEvent(row: TimerDbRow): SlackTimerEvent {
  return {
    key: row.key,
    fireAt: row.fire_at,
    createdAt: row.created_at,
    payload: JSON.parse(row.payload_json),
  };
}
