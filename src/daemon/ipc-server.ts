import { Hono } from "hono";
import { stream } from "hono/streaming";
import { validator } from "hono/validator";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import * as v from "valibot";
import type { SlackWorkersContainer } from "../container.ts";
import {
  isBlockedExecutionError,
  isSlackRateLimitError,
  SlackAuthError,
} from "../slack/errors.ts";
import { canonicalizeFsPath } from "../worker-config.ts";
import { DaemonIpcClient } from "./ipc-client.ts";
import {
  DevPresenceClearSchema,
  DevPresenceSyncSchema,
  DevSlackCallSchema,
  PurgeWorkerDbSchema,
  ReloadWorkerSchema,
  type DaemonHealthResponse,
  type DaemonPurgeDbResponse,
  type DaemonReloadResponse,
  type DaemonState,
  type DaemonStatusResponse,
  type DevSlackCallResponse,
  type WriteOutcome,
} from "./ipc-types.ts";
import { DAEMON_CAPABILITIES, runtimeVersion } from "./version.ts";

const LOG_STREAM_POLL_MS = 350;

interface DaemonIpcServerOptions {
  socketPath: string;
  container: SlackWorkersContainer;
  getState?: () => DaemonState;
  onShutdownRequested?: () => void;
}

// Accept JSON bodies even when the request omits Content-Type.
function vJson<TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(
  schema: TSchema,
) {
  return validator("json", async (value: v.InferInput<TSchema>, c) => {
    let raw: unknown = value;
    if (!c.req.header("content-type")?.includes("application/json")) {
      try {
        raw = await c.req.json();
      } catch {
        return c.text("Invalid JSON body", 400);
      }
    }
    const parsed = v.safeParse(schema, raw);
    if (!parsed.success) {
      return c.text(v.summarize(parsed.issues), 400);
    }
    return parsed.output as v.InferOutput<TSchema>;
  });
}

function createDaemonIpcApp(ctx: {
  opts: DaemonIpcServerOptions;
  startedAt: number;
  isClosed: () => boolean;
}) {
  const { opts, startedAt, isClosed } = ctx;
  const getState = (): DaemonState => opts.getState?.() ?? "ready";

  return new Hono()
    .get("/health", (c) => {
      const body: DaemonHealthResponse = {
        ok: true,
        state: getState(),
        ...runtimeVersion,
        capabilities: [...DAEMON_CAPABILITIES],
        pid: process.pid,
        startedAt,
        uptimeMs: Date.now() - startedAt,
      };
      return c.json(body);
    })
    .get("/status", (c) => {
      const snapshot = opts.container.getStatusSnapshot();
      const body: DaemonStatusResponse = {
        ...snapshot,
        state: getState(),
        ...runtimeVersion,
        pid: process.pid,
        startedAt,
        uptimeMs: Date.now() - startedAt,
      };
      return c.json(body);
    })
    .use("*", async (c, next) => {
      if (getState() === "stopping") {
        return c.text("Daemon stopping", 503);
      }
      await next();
    })
    .post("/workers/reload", vJson(ReloadWorkerSchema), async (c) => {
      try {
        const { name, force } = c.req.valid("json");
        const reloaded = await opts.container.loader.reloadByName(name, Boolean(force));
        const body: DaemonReloadResponse = { ok: true, reloaded };
        return c.json(body);
      } catch (err) {
        return c.text(String(err), 409);
      }
    })
    .post("/workers/purge-db", vJson(PurgeWorkerDbSchema), async (c) => {
      try {
        const { name, expectedPid, expectedDbPath, expectedWorkersDir } = c.req.valid("json");
        if (expectedPid !== undefined && expectedPid !== process.pid) {
          return c.text(
            `Daemon PID mismatch (expected pid=${expectedPid}, got pid=${process.pid}); refusing to purge.`,
            409,
          );
        }
        if (
          expectedDbPath !== undefined &&
          canonicalizeFsPath(expectedDbPath) !== opts.container.resolvedDbPath
        ) {
          return c.text(
            `Daemon dbPath mismatch (expected ${expectedDbPath}, got ${opts.container.resolvedDbPath}); refusing to purge.`,
            409,
          );
        }
        if (
          expectedWorkersDir !== undefined &&
          canonicalizeFsPath(expectedWorkersDir) !== opts.container.resolvedWorkersDir
        ) {
          return c.text(
            `Daemon workersDir mismatch (expected ${expectedWorkersDir}, got ${opts.container.resolvedWorkersDir}); refusing to purge.`,
            409,
          );
        }
        const purged = await opts.container.loader.purgeWorkerDatabase(
          name,
          opts.container.resolvedDbPath,
        );
        const body: DaemonPurgeDbResponse = { ok: true, purged };
        return c.json(body);
      } catch (err) {
        return c.text(err instanceof Error ? err.message : String(err), 409);
      }
    })
    .get("/logs", (c) => {
      const workerName = c.req.query("worker") || undefined;
      const limitRaw = Number(c.req.query("limit") ?? "20");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 20;
      const follow = c.req.query("follow") === "1";

      if (!follow) {
        const rows = opts.container.repo.logs.list({ workerName, limit });
        return c.json({ logs: rows });
      }

      c.header("Content-Type", "application/x-ndjson; charset=utf-8");
      c.header("Cache-Control", "no-cache");
      const signal = c.req.raw.signal;
      const repo = opts.container.repo;

      return stream(c, async (s) => {
        let lastId = 0;
        let aborted = false;
        s.onAbort(() => {
          aborted = true;
        });

        for (const row of repo.logs.list({ workerName, limit })) {
          await s.writeln(JSON.stringify(row));
          if (row.id > lastId) lastId = row.id;
        }

        while (!isClosed() && !aborted && !signal.aborted) {
          await s.sleep(LOG_STREAM_POLL_MS);
          if (isClosed() || aborted || signal.aborted) break;
          for (const row of repo.logs.listAfterId(lastId, workerName, 100)) {
            await s.writeln(JSON.stringify(row));
            if (row.id > lastId) lastId = row.id;
          }
        }
      });
    })
    .get("/dev/accounts", (c) => {
      return c.json({ accounts: opts.container.hub.listAccounts() });
    })
    .get("/dev/secrets", (c) => {
      const workerName = c.req.query("worker");
      if (!workerName) return c.json({ error: "Missing worker" }, 400);
      return c.json({ secrets: opts.container.repo.secrets.getMap(workerName) });
    })
    .post("/dev/slack/call", vJson(DevSlackCallSchema), async (c) => {
      let writeOutcome: WriteOutcome = "not_sent";
      try {
        const body = c.req.valid("json");
        const result = await opts.container.hub.callApi(
          body.accountId,
          body.method,
          body.params ?? {},
          {
            signal: c.req.raw.signal,
            onSend: () => {
              writeOutcome = "unknown";
              return (status) => {
                writeOutcome = status;
              };
            },
          },
        );
        const payload: DevSlackCallResponse = {
          ok: true,
          result,
          writeOutcome,
        };
        return c.json(payload, 200);
      } catch (err) {
        const payload: DevSlackCallResponse = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          errorCode: isBlockedExecutionError(err)
            ? "BLOCKED"
            : isSlackRateLimitError(err)
              ? "RATE_LIMITED"
              : undefined,
          retryAfterSec: isSlackRateLimitError(err) ? err.retryAfterSec : undefined,
          writeOutcome,
        };
        return c.json(payload, 400);
      }
    })
    .post("/dev/presence/sync", vJson(DevPresenceSyncSchema), async (c) => {
      const body = c.req.valid("json");
      try {
        await opts.container.hub.setDevPresenceUsers(body.sessionId, body.accountId, body.users);
        return c.json({ ok: true as const });
      } catch (err) {
        return c.json(
          {
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
            errorCode: err instanceof SlackAuthError ? "AUTH_INVALID" : undefined,
            authCode: err instanceof SlackAuthError ? err.code : undefined,
          },
          400,
        );
      }
    })
    .post("/dev/presence/clear", vJson(DevPresenceClearSchema), async (c) => {
      const body = c.req.valid("json");
      await opts.container.hub.clearDevPresenceSession(body.sessionId);
      return c.json({ ok: true as const });
    })
    .get("/dev/events", (c) => {
      const sessionId = c.req.query("session") || undefined;
      return streamDevEventsResponse(opts.container, isClosed, sessionId, c.req.raw.signal);
    })
    .post("/shutdown", (c) => {
      setTimeout(() => {
        opts.onShutdownRequested?.();
      }, 20);
      return c.json({ ok: true as const });
    })
    .notFound((c) => c.json({ error: "Not found" }, 404));
}

export type DaemonIpcApp = ReturnType<typeof createDaemonIpcApp>;

function streamDevEventsResponse(
  container: SlackWorkersContainer,
  isClosed: () => boolean,
  sessionId: string | undefined,
  signal: AbortSignal,
): Response {
  const encoder = new TextEncoder();
  const HEARTBEAT_MS = 5_000;

  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    unsubscribe = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    signal.removeEventListener("abort", cleanup);
    if (sessionId) {
      void container.hub.clearDevPresenceSession(sessionId).catch((error) => {
        console.error("[dev] presence cleanup failed:", error);
      });
    }
    try {
      activeController?.close();
    } catch {
      // already closed
    }
  };

  const readable = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        activeController = controller;
        if (sessionId) container.hub.openDevPresenceSession(sessionId);
        unsubscribe = container.onEvent((input) => {
          // A slow consumer cannot catch up. Close the stream instead of silently dropping frames.
          if (isClosed() || signal.aborted || (controller.desiredSize ?? 0) <= 0) return cleanup();
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(input)}\n`));
          } catch {
            cleanup();
          }
        });
        heartbeat = setInterval(() => {
          if (closed || isClosed() || signal.aborted) return cleanup();
          if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
          try {
            controller.enqueue(encoder.encode("\n"));
          } catch {
            cleanup();
          }
        }, HEARTBEAT_MS);
        signal.addEventListener("abort", cleanup, { once: true });

        controller.enqueue(encoder.encode("\n"));
      },
      cancel: () => {
        cleanup();
      },
    },
    { highWaterMark: 1024 },
  );

  return new Response(readable, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}

export class DaemonIpcServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly startedAt = Date.now();
  private closed = false;
  private socketInode?: number;
  private readonly app: DaemonIpcApp;

  constructor(private readonly opts: DaemonIpcServerOptions) {
    this.app = createDaemonIpcApp({
      opts,
      startedAt: this.startedAt,
      isClosed: () => this.closed,
    });
  }

  async start(): Promise<void> {
    const { socketPath } = this.opts;
    const socketDir = dirname(socketPath);
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(socketDir, 0o700);
    }

    const previous = lstatSync(socketPath, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isSocket()) throw new Error("Not a Unix socket: " + socketPath);
      const probe = new DaemonIpcClient(socketPath);
      const alive = await probe.health(true);
      if (alive) {
        throw new Error(
          `Another swkr daemon instance (pid=${alive.pid}) is already running on ${socketPath}`,
        );
      }
      // Only unlink the stale socket we actually probed.
      const current = lstatSync(socketPath, { throwIfNoEntry: false });
      if (current?.ino === previous.ino) rmSync(socketPath, { force: true });
    }

    this.server = Bun.serve({
      unix: socketPath,
      fetch: (req, server) => {
        const url = new URL(req.url);
        const isStream =
          url.pathname === "/dev/events" ||
          (url.pathname === "/logs" && url.searchParams.get("follow") === "1");
        // Long-lived NDJSON streams can be idle between events.
        server.timeout(req, isStream ? 0 : 130);
        return this.app.fetch(req);
      },
    });

    this.socketInode = lstatSync(socketPath).ino;
    if (process.platform !== "win32") {
      chmodSync(socketPath, 0o600);
    }
  }

  stop(): void {
    this.closed = true;
    if (this.server) {
      this.server.stop(true);
      this.server = null;
      const path = this.opts.socketPath;
      if (lstatSync(path, { throwIfNoEntry: false })?.ino === this.socketInode) {
        rmSync(path, { force: true });
      }
    }
  }
}
