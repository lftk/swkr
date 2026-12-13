import type { Database } from "bun:sqlite";
import { KvStore, LogStore, SecretStore, TimerStore } from "./stores/worker-state.ts";

export type { ClaimedTimer, WorkerLogLevel, WorkerLogRow } from "./stores/worker-state.ts";

export class SlackWorkersRepository {
  public readonly kv: KvStore;
  public readonly secrets: SecretStore;
  public readonly logs: LogStore;
  public readonly timers: TimerStore;

  constructor(public readonly db: Database) {
    this.kv = new KvStore(db);
    this.secrets = new SecretStore(db);
    this.logs = new LogStore(db);
    this.timers = new TimerStore(db);
  }

  bindIdentity(account: string, team: string, user: string): void {
    const now = Date.now();
    this.db
      .transaction(() => {
        const existing = this.db
          .query<
            { team_id: string | null; user_id: string | null },
            [string]
          >(`SELECT team_id, user_id FROM accounts WHERE account_id = ?`)
          .get(account);

        if (!existing) {
          this.db
            .query(
              `INSERT INTO accounts(account_id, team_id, user_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(account, team, user, now, now);
          return;
        }

        if (existing.team_id === null && existing.user_id === null) {
          this.db
            .query(
              `UPDATE accounts SET team_id = ?, user_id = ?, updated_at = ? WHERE account_id = ?`,
            )
            .run(team, user, now, account);
          return;
        }

        if (existing.team_id !== team || existing.user_id !== user) {
          throw new Error(
            "Account identity changed for " + account + ". Use a new --account alias.",
          );
        }
      })
      .immediate();
  }

  isPaused(name: string): boolean {
    return !!this.db
      .query(`SELECT 1 FROM worker_state WHERE worker_name = ? AND paused_at IS NOT NULL`)
      .get(name);
  }

  setPaused(name: string, paused: boolean): void {
    const now = Date.now();
    if (paused) {
      this.db
        .query(
          `INSERT INTO worker_state(worker_name, paused_at, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(worker_name) DO UPDATE SET
           paused_at = COALESCE(paused_at, excluded.paused_at), updated_at = excluded.updated_at`,
        )
        .run(name, now, now, now);
    } else if (
      !this.db
        .query(
          "UPDATE worker_state SET paused_at = NULL, updated_at = ? WHERE worker_name = ? AND paused_at IS NOT NULL",
        )
        .run(now, name).changes
    ) {
      throw new Error(name + " is not disabled");
    }
  }

  hasWorkerState(workerName: string): boolean {
    for (const table of [
      "worker_timers",
      "worker_state",
      "worker_crons",
      "worker_kv",
      "worker_secrets",
      "worker_logs",
    ]) {
      const row = this.db
        .query(`SELECT 1 FROM ${table} WHERE worker_name = ? LIMIT 1`)
        .get(workerName);
      if (row) return true;
    }
    return false;
  }

  clearWorkerState(workerName: string, purge = false): void {
    this.db
      .transaction(() => {
        for (const table of ["worker_timers", "worker_state", "worker_crons"]) {
          this.db.query(`DELETE FROM ${table} WHERE worker_name = ?`).run(workerName);
        }
        if (purge) {
          for (const table of ["worker_kv", "worker_secrets", "worker_logs"]) {
            this.db.query(`DELETE FROM ${table} WHERE worker_name = ?`).run(workerName);
          }
        }
      })
      .immediate();
  }
}
