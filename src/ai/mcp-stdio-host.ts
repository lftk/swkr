import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const MAX_MCP_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const DEFAULT_EOF_GRACE_MS = 200;
const DEFAULT_TERM_GRACE_MS = 1_500;
const DEFAULT_KILL_WAIT_MS = 1_000;
const GROUP_POLL_MS = 25;

const SAFE_INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
];

export interface StdioMcpOpenRequest {
  connectionId: string;
  serverName: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface StdioMcpHostCallbacks {
  onOpened(connectionId: string): void;
  onMessage(connectionId: string, line: string): void;
  onError(connectionId: string, error: string): void;
  onClosed(connectionId: string, reason?: string): void;
}

interface ManagedStdioProcess {
  connectionId: string;
  serverName: string;
  proc: ReturnType<typeof Bun.spawn>;
  pid: number;
  leaderExited: boolean;
  closing: boolean;
  closed: boolean;
  closePromise?: Promise<void>;
  stderrTail: string;
}

function buildSanitizedChildEnv(explicitEnv?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }
  if (explicitEnv) {
    for (const [k, v] of Object.entries(explicitEnv)) {
      out[k] = v;
    }
  }
  return out;
}

function resolveStdioCwd(
  rawCwd: string | undefined,
  defaultCwd: string,
  disallowRelative: boolean,
): string {
  if (!rawCwd) return defaultCwd;
  const trimmed = rawCwd.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  if (disallowRelative) {
    throw new Error(
      `Relative cwd "${rawCwd}" is not allowed for stdio MCP servers in installed Workers. Use an absolute or ~/ path.`,
    );
  }
  return resolve(defaultCwd, trimmed);
}

function isProcessGroupAlive(pid: number): boolean {
  if (pid <= 0) return false;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      return code === "EPERM";
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalProcessGroup(proc: ReturnType<typeof Bun.spawn>, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform !== "win32" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      // Group may already be empty.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Leader may already have exited.
  }
}

async function waitForLeaderAndGroupExit(
  entry: ManagedStdioProcess,
  deadlineMs: number,
): Promise<boolean> {
  while (Date.now() < deadlineMs) {
    const groupAlive = isProcessGroupAlive(entry.pid);
    if (entry.leaderExited && !groupAlive) return true;

    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) break;

    if (!entry.leaderExited) {
      await Promise.race([entry.proc.exited, Bun.sleep(Math.min(GROUP_POLL_MS, remaining))]);
    } else {
      await Bun.sleep(Math.min(GROUP_POLL_MS, remaining));
    }
  }
  return entry.leaderExited && !isProcessGroupAlive(entry.pid);
}

/**
 * Host-owned lifecycle manager for stdio MCP child processes belonging to a single BunWorkerHost.
 * Tracks both active and closing connections so closeAll() always awaits every in-flight
 * termination and reaps surviving process-group descendants even if the leader exits early.
 */
export class HostStdioMcpManager {
  private readonly connections = new Map<string, ManagedStdioProcess>();
  private readonly closingTasks = new Set<Promise<void>>();
  private managerClosing = false;
  private closeAllPromise: Promise<void> | null = null;

  constructor(
    private readonly defaultCwd: string,
    private readonly isInstalled: boolean,
    private readonly callbacks: StdioMcpHostCallbacks,
  ) {}

  rejectNewOpens(): void {
    this.managerClosing = true;
  }

  open(req: StdioMcpOpenRequest): void {
    if (this.managerClosing) {
      this.callbacks.onError(req.connectionId, "Worker Host is shutting down; stdio MCP open rejected");
      this.callbacks.onClosed(req.connectionId, "host_closing");
      return;
    }
    if (this.connections.has(req.connectionId)) {
      this.callbacks.onError(req.connectionId, `Duplicate stdio MCP connectionId: ${req.connectionId}`);
      return;
    }

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      const cwd = resolveStdioCwd(req.cwd, this.defaultCwd, this.isInstalled);
      proc = Bun.spawn([req.command, ...req.args], {
        cwd,
        env: buildSanitizedChildEnv(req.env),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onError(req.connectionId, `Failed to spawn MCP server "${req.serverName}": ${msg}`);
      this.callbacks.onClosed(req.connectionId, "spawn_failed");
      return;
    }

    const entry: ManagedStdioProcess = {
      connectionId: req.connectionId,
      serverName: req.serverName,
      proc,
      pid: proc.pid,
      leaderExited: false,
      closing: false,
      closed: false,
      stderrTail: "",
    };

    if (this.managerClosing) {
      void proc.exited.then(() => {
        entry.leaderExited = true;
      });
      void this.terminateEntry(entry, DEFAULT_TERM_GRACE_MS);
      return;
    }

    this.connections.set(req.connectionId, entry);
    this.callbacks.onOpened(req.connectionId);

    void this.pumpStdout(entry);
    void this.pumpStderr(entry);
    void proc.exited.then((code) => {
      entry.leaderExited = true;
      if (!entry.closing) {
        const tail = entry.stderrTail.trim();
        const reason =
          code === 0
            ? "exited"
            : `exited with code ${code}${tail ? `: ${tail.slice(-400)}` : ""}`;
        // Immediately notify Worker so dead connection is evicted without waiting on group cleanup.
        if (!entry.closed) {
          entry.closed = true;
          this.callbacks.onClosed(entry.connectionId, reason);
        }
        // Still reap any surviving process-group descendants asynchronously (tracked in closingTasks).
        void this.terminateEntry(entry, DEFAULT_TERM_GRACE_MS, reason);
      }
    });
  }

  async send(connectionId: string, line: string): Promise<void> {
    const entry = this.connections.get(connectionId);
    if (!entry || entry.closing || entry.closed) {
      throw new Error(`stdio MCP connection "${connectionId}" is not open`);
    }
    if (line.includes("\n") || line.includes("\r")) {
      throw new Error("MCP stdio JSON-RPC message must not contain embedded newlines");
    }
    const payload = line + "\n";
    if (Buffer.byteLength(payload, "utf8") > MAX_MCP_FRAME_BYTES) {
      throw new Error(`MCP stdio message exceeds max frame size (${MAX_MCP_FRAME_BYTES} bytes)`);
    }
    const stdin = entry.proc.stdin;
    if (!stdin || typeof stdin === "number") {
      throw new Error(`stdio MCP connection "${connectionId}" has no writable stdin`);
    }
    const written = stdin.write(payload);
    if (written instanceof Promise) {
      await written;
    }
    await stdin.flush();
  }

  async closeConnection(connectionId: string, budgetMs = DEFAULT_TERM_GRACE_MS): Promise<void> {
    const entry = this.connections.get(connectionId);
    if (!entry) return;
    await this.terminateEntry(entry, budgetMs, "closed");
  }

  closeAll(budgetMs = 2_000): Promise<void> {
    this.managerClosing = true;
    if (this.closeAllPromise) return this.closeAllPromise;

    this.closeAllPromise = (async () => {
      const active = [...this.connections.values()];
      for (const entry of active) {
        void this.terminateEntry(entry, budgetMs, "closed");
      }
      // Wait for BOTH newly terminated entries AND any previously in-flight closeConnection/unexpected-exit tasks!
      while (this.closingTasks.size > 0) {
        await Promise.allSettled([...this.closingTasks]);
      }
    })();
    return this.closeAllPromise;
  }

  private terminateEntry(
    entry: ManagedStdioProcess,
    budgetMs: number,
    closeReason = "closed",
  ): Promise<void> {
    if (entry.closePromise) return entry.closePromise;
    entry.closing = true;
    this.connections.delete(entry.connectionId);

    const task = (async () => {
      const effectiveBudget = Math.max(10, budgetMs);
      const totalDeadline = Date.now() + effectiveBudget;
      const killReserve = Math.min(
        DEFAULT_KILL_WAIT_MS,
        Math.max(1, Math.floor(effectiveBudget / 3)),
      );
      const termDeadline = Math.max(Date.now(), totalDeadline - killReserve);
      try {
        // 1. Invite graceful EOF exit (bounded within shared totalDeadline).
        const stdin = entry.proc.stdin;
        if (stdin && typeof stdin !== "number") {
          await Promise.race([
            Promise.resolve()
              .then(() => stdin.end())
              .catch(() => {}),
            Bun.sleep(Math.min(100, Math.max(0, termDeadline - Date.now()))),
          ]);
        }

        const eofDeadline = Math.min(
          termDeadline,
          Date.now() + Math.min(DEFAULT_EOF_GRACE_MS, Math.max(0, Math.floor(effectiveBudget / 4))),
        );
        if (await waitForLeaderAndGroupExit(entry, eofDeadline)) return;

        // 2. Send SIGTERM to the entire process group (even if leader already exited!).
        signalProcessGroup(entry.proc, "SIGTERM");
        if (await waitForLeaderAndGroupExit(entry, termDeadline)) return;

        // 3. Escalate to SIGKILL on the entire process group within the remaining totalDeadline.
        signalProcessGroup(entry.proc, "SIGKILL");
        const killed = await waitForLeaderAndGroupExit(entry, totalDeadline);
        if (!killed) {
          console.warn(
            `[swkr] stdio MCP "${entry.serverName}" (pgid=${entry.pid}) did not confirm exit after SIGKILL`,
          );
        }
      } finally {
        if (!entry.closed) {
          entry.closed = true;
          this.callbacks.onClosed(entry.connectionId, closeReason);
        }
      }
    })();

    entry.closePromise = task;
    this.closingTasks.add(task);
    void task.finally(() => {
      this.closingTasks.delete(task);
    });
    return task;
  }

  private async pumpStdout(entry: ManagedStdioProcess): Promise<void> {
    const stdout = entry.proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";

    const emitFrame = (rawLine: string): boolean => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) return true;
      if (Buffer.byteLength(line, "utf8") > MAX_MCP_FRAME_BYTES) {
        this.callbacks.onError(
          entry.connectionId,
          `MCP server "${entry.serverName}" emitted frame exceeding ${MAX_MCP_FRAME_BYTES} bytes`,
        );
        void this.terminateEntry(entry, DEFAULT_TERM_GRACE_MS, "frame_too_large");
        return false;
      }
      if (!entry.closing && !entry.closed) {
        this.callbacks.onMessage(entry.connectionId, line);
      }
      return true;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer, "utf8") > MAX_MCP_FRAME_BYTES * 2) {
          this.callbacks.onError(
            entry.connectionId,
            `MCP server "${entry.serverName}" exceeded max stdio frame size (${MAX_MCP_FRAME_BYTES} bytes)`,
          );
          void this.terminateEntry(entry, DEFAULT_TERM_GRACE_MS, "frame_too_large");
          return;
        }

        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          if (!emitFrame(line)) return;
        }
      }

      const rawTrailing = buffer + decoder.decode();
      if (rawTrailing.trim()) {
        // Check raw byte length BEFORE trimming so EOF framing matches newline-delimited framing.
        emitFrame(rawTrailing);
      }
    } catch (err) {
      if (!entry.closing && !entry.closed) {
        this.callbacks.onError(
          entry.connectionId,
          `MCP stdout read error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  private async pumpStderr(entry: ManagedStdioProcess): Promise<void> {
    const stderr = entry.proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const reader = stderr.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        entry.stderrTail += decoder.decode(value, { stream: true });
        if (entry.stderrTail.length > MAX_STDERR_BYTES) {
          entry.stderrTail = entry.stderrTail.slice(-MAX_STDERR_BYTES);
        }
      }
    } catch {
      // ignore stderr errors during shutdown
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }
}
