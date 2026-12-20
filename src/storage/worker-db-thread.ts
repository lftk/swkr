import { DatabaseSync } from "node:sqlite";
import type { DbBatchStatement } from "../runtime/worker-protocol.ts";
import type { DbParam } from "../sdk/index.ts";
import { isDbMutatedError, WorkerDbConnection } from "./worker-db-core.ts";

const DEFAULT_CONN_ID = "default";

export type DbThreadRequest =
  | { type: "open"; reqId: string; connId?: string; filePath: string; keepAnchor?: boolean }
  | { type: "exec"; reqId: string; connId?: string; sql: string }
  | { type: "all"; reqId: string; connId?: string; sql: string; params: DbParam[] }
  | { type: "first"; reqId: string; connId?: string; sql: string; params: DbParam[] }
  | { type: "run"; reqId: string; connId?: string; sql: string; params: DbParam[] }
  | { type: "batch"; reqId: string; connId?: string; statements: DbBatchStatement[] }
  | { type: "close"; reqId: string; connId?: string; shutdown?: boolean };

export type DbThreadResponse =
  | { type: "read_only"; reqId: string }
  | { type: "session_state"; connId: string }
  | { type: "result"; reqId: string; ok: true; result?: unknown; mutated?: boolean }
  | {
      type: "result";
      reqId: string;
      ok: false;
      error: string;
      errorName?: string;
      mutated?: boolean;
    };

function startParentDeathWatchdog(): Worker | null {
  const parentPid = process.ppid;
  if (!Number.isInteger(parentPid) || parentPid <= 1) return null;
  // Run parent-liveness checks on an independent OS thread so even if the main thread is
  // blocked inside a synchronous native SQLite query (e.g. an infinite recursive CTE),
  // an unexpected parent crash/SIGKILL still terminates this child promptly.
  const code = `
    const expectedPpid = ${parentPid};
    setInterval(() => {
      try {
        if (process.ppid !== expectedPpid) {
          process.kill(process.pid, "SIGKILL");
          return;
        }
        process.kill(expectedPpid, 0);
      } catch (err) {
        if (!err || err.code !== "EPERM") {
          process.kill(process.pid, "SIGKILL");
        }
      }
    }, 250);
  `;
  const blobUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
  const watchdog = new Worker(blobUrl) as Worker & { unref?: () => void };
  watchdog.unref?.();
  return watchdog;
}

export function runWorkerDbProcess(): void {
  const conns = new Map<string, WorkerDbConnection>();
  let anchor: DatabaseSync | null = null;
  let shuttingDown = false;
  const watchdog = startParentDeathWatchdog();

  const reply = (message: DbThreadResponse): void => {
    try {
      process.send?.(message);
    } catch {
      // Parent IPC channel already closed.
    }
  };

  const closeAll = (): void => {
    for (const conn of conns.values()) {
      try {
        conn.close();
      } catch {
        // Ignore errors while tearing down.
      }
    }
    conns.clear();
    if (anchor?.isOpen) {
      try {
        anchor.close();
      } catch {
        // Ignore errors while tearing down.
      }
    }
    anchor = null;
    if (watchdog) {
      try {
        watchdog.terminate();
      } catch {
        // Ignore watchdog termination errors.
      }
    }
  };

  const getConn = (connId?: string): WorkerDbConnection => {
    const id = connId ?? DEFAULT_CONN_ID;
    const conn = conns.get(id);
    if (!conn) throw new Error("Worker database is not open");
    return conn;
  };

  // Let the parent daemon/CLI coordinate graceful shutdown (so background waitUntil tasks and
  // Worker shutdown hooks can finish reading/writing env.db before the child exits). If the
  // parent dies abruptly, the independent watchdog thread terminates this child promptly.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});

  process.on("disconnect", () => {
    shuttingDown = true;
    closeAll();
    process.exit(0);
  });

  process.on("message", (raw: unknown) => {
    if (shuttingDown || !raw || typeof raw !== "object") return;
    const msg = raw as DbThreadRequest;
    const connId = msg.connId ?? DEFAULT_CONN_ID;
    try {
      switch (msg.type) {
        case "open": {
          if (msg.keepAnchor && !anchor) {
            anchor = new DatabaseSync(msg.filePath, {
              allowExtension: false,
              defensive: true,
            });
          }
          const prev = conns.get(connId);
          if (prev) {
            prev.close();
            conns.delete(connId);
          }
          const conn = new WorkerDbConnection(msg.filePath, () =>
            reply({ type: "session_state", connId }),
          );
          conns.set(connId, conn);
          reply({ type: "result", reqId: msg.reqId, ok: true });
          return;
        }
        case "exec": {
          const out = getConn(connId).exec(msg.sql, () =>
            reply({ type: "read_only", reqId: msg.reqId }),
          );
          reply({
            type: "result",
            reqId: msg.reqId,
            ok: true,
            result: out.result,
            mutated: out.mutated,
          });
          return;
        }
        case "all": {
          const out = getConn(connId).all(msg.sql, msg.params, () =>
            reply({ type: "read_only", reqId: msg.reqId }),
          );
          reply({
            type: "result",
            reqId: msg.reqId,
            ok: true,
            result: out.result,
            mutated: out.mutated,
          });
          return;
        }
        case "first": {
          const out = getConn(connId).first(msg.sql, msg.params, () =>
            reply({ type: "read_only", reqId: msg.reqId }),
          );
          reply({
            type: "result",
            reqId: msg.reqId,
            ok: true,
            result: out.result,
            mutated: out.mutated,
          });
          return;
        }
        case "run": {
          const out = getConn(connId).run(msg.sql, msg.params, () =>
            reply({ type: "read_only", reqId: msg.reqId }),
          );
          reply({
            type: "result",
            reqId: msg.reqId,
            ok: true,
            result: out.result,
            mutated: out.mutated,
          });
          return;
        }
        case "batch": {
          const out = getConn(connId).batch(msg.statements, () =>
            reply({ type: "read_only", reqId: msg.reqId }),
          );
          reply({
            type: "result",
            reqId: msg.reqId,
            ok: true,
            result: out.result,
            mutated: out.mutated,
          });
          return;
        }
        case "close": {
          if (msg.shutdown) {
            shuttingDown = true;
            closeAll();
            reply({ type: "result", reqId: msg.reqId, ok: true });
            setImmediate(() => process.exit(0));
            return;
          }
          const existing = conns.get(connId);
          if (existing) {
            existing.close();
            conns.delete(connId);
          }
          reply({ type: "result", reqId: msg.reqId, ok: true });
          return;
        }
      }
    } catch (err) {
      reply({
        type: "result",
        reqId: msg.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        errorName: err instanceof Error ? err.name : undefined,
        mutated: isDbMutatedError(err),
      });
    }
  });
}

if (import.meta.main && process.env.SWKR_DB_WORKER === "1" && typeof process.send === "function") {
  runWorkerDbProcess();
}
