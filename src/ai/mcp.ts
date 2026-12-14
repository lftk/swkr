import {
  createMCPClient,
  validateJSONRPCMessage,
  type JSONRPCMessage,
  type MCPClient,
  type MCPTransport,
} from "@ai-sdk/mcp";
import type {
  AiMcpRemoteServerConfig,
  AiMcpServerConfig,
  AiMcpServersOption,
  AiMcpStdioServerConfig,
} from "../sdk/index.ts";

type ToolEffect = "read" | "write";
import { interpolateRecordValues, LocalAiConfigError } from "./config-merge.ts";

const DEFAULT_MCP_DISCOVERY_TIMEOUT_MS = 15_000;
const MAX_MCP_TOOL_OUTPUT_BYTES = 128 * 1024;
const MAX_TOOL_NAME_LEN = 64;

export interface WorkerStdioBridge {
  open(req: {
    connectionId: string;
    serverName: string;
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string;
  }): Promise<void>;
  send(connectionId: string, line: string, signal?: AbortSignal): Promise<void>;
  close(connectionId: string): Promise<void>;
  subscribe(
    connectionId: string,
    handlers: {
      onMessage(line: string): void;
      onError(error: string): void;
      onClosed(reason?: string): void;
    },
  ): () => void;
}

/**
 * Custom MCPTransport backed by HostStdioMcpManager over the Worker postMessage bridge.
 * Maintains an internal `onInternalClose` callback independent of `this.onclose` (which
 * `@ai-sdk/mcp`'s `createMCPClient` assigns to itself) so unexpected disconnects always
 * evict dead pooled clients.
 */
class WorkerHostStdioTransport implements MCPTransport {
  readonly supportsProtocolVersionDiscovery = false;
  readonly sendsCancellationNotification = true;
  readonly dropsAbortedResponses = false;

  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  private readonly connectionId = `mcp-${crypto.randomUUID()}`;
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private closed = false;

  constructor(
    private readonly bridge: WorkerStdioBridge,
    private readonly serverName: string,
    private readonly config: {
      command: string;
      args: string[];
      env?: Record<string, string>;
      cwd?: string;
    },
    private readonly onInternalClose?: () => void,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) {
      throw new Error(`MCP stdio transport for "${this.serverName}" is already closed`);
    }
    this.started = true;

    this.unsubscribe = this.bridge.subscribe(this.connectionId, {
      onMessage: (line) => {
        if (this.closed) return;
        try {
          const parsed = validateJSONRPCMessage(JSON.parse(line));
          this.onmessage?.(parsed);
        } catch (err) {
          this.onerror?.(
            err instanceof Error
              ? err
              : new Error(`Invalid JSON-RPC message from MCP "${this.serverName}": ${String(err)}`),
          );
        }
      },
      onError: (msg) => {
        if (!this.closed) this.onerror?.(new Error(msg));
      },
      onClosed: () => {
        this.markClosed();
      },
    });

    try {
      await this.bridge.open({
        connectionId: this.connectionId,
        serverName: this.serverName,
        command: this.config.command,
        args: this.config.args,
        env: this.config.env,
        cwd: this.config.cwd,
      });
    } catch (err) {
      this.markClosed();
      throw err;
    }
  }

  async send(message: JSONRPCMessage, options?: { signal?: AbortSignal }): Promise<void> {
    options?.signal?.throwIfAborted();
    if (this.closed) {
      throw new Error(`MCP stdio transport for "${this.serverName}" is closed`);
    }
    const line = JSON.stringify(message);
    await this.bridge.send(this.connectionId, line, options?.signal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.bridge.close(this.connectionId);
    } finally {
      this.markClosed();
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    try {
      this.onInternalClose?.();
    } finally {
      this.onclose?.();
    }
  }
}

export interface DiscoveredMcpTool {
  modelToolName: string;
  serverName: string;
  originalToolName: string;
  effect: ToolEffect;
  tool: Record<string, unknown>;
}

function isRemoteServerConfig(cfg: AiMcpServerConfig): cfg is AiMcpRemoteServerConfig {
  return "url" in cfg;
}

function isServerConfigObject(
  value: AiMcpServerConfig | { tools?: string[] },
): value is AiMcpServerConfig {
  return "command" in value || "url" in value;
}

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
}

export function buildCollisionSafeMcpToolName(
  serverName: string,
  originalToolName: string,
  usedNames: Set<string>,
): string {
  const sServer = sanitizeIdentifier(serverName);
  const sTool = sanitizeIdentifier(originalToolName);
  const base = `mcp_${sServer}_${sTool}`;
  const exactClean = sServer === serverName && sTool === originalToolName;
  if (exactClean && base.length <= MAX_TOOL_NAME_LEN && !usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  const hash = new Bun.CryptoHasher("sha256")
    .update(`${serverName}\0${originalToolName}`)
    .digest("hex")
    .slice(0, 6);
  const maxPrefix = MAX_TOOL_NAME_LEN - 1 - hash.length;
  const candidate = `${base.slice(0, maxPrefix)}_${hash}`;
  usedNames.add(candidate);
  return candidate;
}

function formatSafeMcpError(err: unknown): string {
  // Never log raw external error messages, URLs, or HTTP response bodies (which may contain sensitive data).
  if (err instanceof Error) {
    const safeName = /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(err.name) ? err.name : "Error";
    const statusCode = (err as { statusCode?: unknown }).statusCode;
    const code = (err as { code?: unknown }).code;
    const parts: string[] = [safeName];
    if (
      typeof statusCode === "number" &&
      Number.isInteger(statusCode) &&
      statusCode >= 100 &&
      statusCode <= 599
    ) {
      parts.push(`status=${statusCode}`);
    }
    if (typeof code === "number" && Number.isInteger(code)) {
      parts.push(`rpcCode=${code}`);
    } else if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) {
      parts.push(`code=${code}`);
    }
    return parts.join(" ");
  }
  return "Error";
}

function toSafeMcpError(
  serverName: string,
  stage: "connect" | "discover" | "execute",
  err: unknown,
  signal?: AbortSignal,
): Error {
  if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
    const abortErr = new Error(`MCP server "${serverName}" ${stage} aborted`);
    abortErr.name = "AbortError";
    return abortErr;
  }
  // Only preserve messages from errors constructed directly by our local config/validation code.
  // NEVER trust string prefixes on arbitrary upstream/SDK errors (e.g. JSON-RPC or HTTP 500 bodies).
  if (err instanceof LocalAiConfigError) {
    return err;
  }
  // Never propagate raw upstream error messages, URLs, data, stack, or HTTP response bodies.
  return new Error(`MCP server "${serverName}" ${stage} failed (${formatSafeMcpError(err)})`);
}

function determineMcpToolEffect(
  originalToolName: string,
  serverConfig: AiMcpServerConfig,
  rawTool: Record<string, unknown>,
): ToolEffect {
  // Explicit writeTools ALWAYS takes highest precedence.
  if (serverConfig.writeTools?.includes(originalToolName)) {
    return "write";
  }
  if (serverConfig.readOnlyTools?.includes(originalToolName)) {
    return "read";
  }
  // Per MCP spec, annotations.readOnlyHint is untrusted unless explicitly trusted by config.
  // @ai-sdk/mcp@2.0.115 stores official tool annotations at `rawTool.metadata.annotations`.
  if (serverConfig.trustReadOnlyAnnotations === true) {
    const metadata = rawTool.metadata as
      | { annotations?: { readOnlyHint?: boolean } }
      | undefined;
    if (metadata?.annotations?.readOnlyHint === true) {
      return "read";
    }
  }
  return "write";
}

function isMcpErrorResult(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    "isError" in output &&
    (output as { isError?: unknown }).isError === true
  );
}

/**
 * Cap tool output strictly within `MAX_MCP_TOOL_OUTPUT_BYTES` (UTF-8 JSON byte budget)
 * while ALWAYS preserving `isError: true` so oversized MCP errors never turn into successes.
 */
export function capToolOutputUtf8(output: unknown): unknown {
  const isError = isMcpErrorResult(output);
  let serialized: string;
  try {
    serialized = JSON.stringify(output);
  } catch {
    return {
      ...(isError ? { isError: true } : {}),
      truncated: true,
      maxBytes: MAX_MCP_TOOL_OUTPUT_BYTES,
      preview: "[unserializable tool output]",
    };
  }
  if (Buffer.byteLength(serialized, "utf8") <= MAX_MCP_TOOL_OUTPUT_BYTES) {
    return output;
  }

  // Binary search exact prefix length so the final JSON wrapper (including JSON escaping)
  // is guaranteed <= MAX_MCP_TOOL_OUTPUT_BYTES UTF-8 bytes.
  const chars = Array.from(serialized);
  let low = 0;
  let high = Math.min(chars.length, MAX_MCP_TOOL_OUTPUT_BYTES);
  let best: Record<string, unknown> = {
    ...(isError ? { isError: true } : {}),
    truncated: true,
    maxBytes: MAX_MCP_TOOL_OUTPUT_BYTES,
    preview: "",
  };

  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate: Record<string, unknown> = {
      ...(isError ? { isError: true } : {}),
      truncated: true,
      maxBytes: MAX_MCP_TOOL_OUTPUT_BYTES,
      preview: chars.slice(0, mid).join(""),
    };
    const bytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    if (bytes <= MAX_MCP_TOOL_OUTPUT_BYTES) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Operation aborted"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(signal.reason ?? new Error("Operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

interface PooledEntry {
  client?: MCPClient;
  connecting?: Promise<MCPClient>;
  transport?: WorkerHostStdioTransport;
  abortTransport?: () => void;
  closePromise?: Promise<void>;
  activeUsers: number;
  evicted: boolean;
  closed: boolean;
}

const AD_HOC_CLEANUP_HARD_DEADLINE_MS = 250;

export class McpClientPool {
  private state: "open" | "closing" | "closed" = "open";
  private readonly pool = new Map<string, PooledEntry>();
  private readonly evictedEntries = new Set<PooledEntry>();
  private readonly pendingEvictions = new Set<Promise<void>>();
  private readonly poolAbort = new AbortController();
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly configuredServers: Record<string, AiMcpServerConfig>,
    private readonly getVars: () => Readonly<Record<string, string | undefined>>,
    private readonly stdioBridge: WorkerStdioBridge,
    private readonly logWarn: (msg: string) => void,
  ) {}

  private async discoverClientTools(
    client: MCPClient,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const MAX_TOOL_LIST_PAGES = 20;
    const deadline = Date.now() + Math.max(100, timeoutMs);
    const seenCursors = new Set<string>();
    const allTools: Awaited<ReturnType<MCPClient["listTools"]>>["tools"] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      signal.throwIfAborted();
      const remainingMs = Math.max(1, deadline - Date.now());
      const listed = await waitWithSignal(
        client.listTools({
          ...(cursor ? { params: { cursor } } : {}),
          options: { signal, timeout: remainingMs },
        }),
        signal,
      );
      if (Array.isArray(listed.tools)) {
        allTools.push(...listed.tools);
      }
      const nextCursor =
        typeof listed.nextCursor === "string" && listed.nextCursor.trim().length > 0
          ? listed.nextCursor
          : undefined;
      if (!nextCursor) {
        return client.toolsFromDefinitions({ tools: allTools }) as unknown as Record<
          string,
          unknown
        >;
      }
      if (seenCursors.has(nextCursor)) {
        throw new LocalAiConfigError("MCP tools/list pagination returned a repeated cursor");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    throw new LocalAiConfigError(`MCP tools/list pagination exceeded ${MAX_TOOL_LIST_PAGES} pages`);
  }

  async listTools(serverNames?: string[], signal?: AbortSignal): Promise<Record<string, string[]>> {
    const names = serverNames ?? Object.keys(this.configuredServers);
    const out: Record<string, string[]> = {};
    for (const name of names) {
      const cfg = this.configuredServers[name];
      if (!cfg) {
        throw new LocalAiConfigError(`Unknown MCP server "${name}"`);
      }
      if (cfg.enabled === false) continue;
      const initTimeoutMs =
        typeof cfg.initTimeoutMs === "number" &&
        Number.isFinite(cfg.initTimeoutMs) &&
        cfg.initTimeoutMs > 0
          ? cfg.initTimeoutMs
          : DEFAULT_MCP_DISCOVERY_TIMEOUT_MS;
      const connectSignal = signal
        ? AbortSignal.any([signal, this.poolAbort.signal, AbortSignal.timeout(initTimeoutMs)])
        : AbortSignal.any([this.poolAbort.signal, AbortSignal.timeout(initTimeoutMs)]);
      let leased: { client: MCPClient; release: () => void };
      try {
        leased = await this.getOrConnectPooled(name, cfg, connectSignal, initTimeoutMs);
      } catch (err) {
        throw toSafeMcpError(name, "connect", err, signal);
      }
      // Start the discovery timeout AFTER the connection/handshake completes so long handshakes
      // do not consume the tools/list discovery budget.
      const discoverySignal = signal
        ? AbortSignal.any([
            signal,
            this.poolAbort.signal,
            AbortSignal.timeout(DEFAULT_MCP_DISCOVERY_TIMEOUT_MS),
          ])
        : AbortSignal.any([
            this.poolAbort.signal,
            AbortSignal.timeout(DEFAULT_MCP_DISCOVERY_TIMEOUT_MS),
          ]);
      let tools: Record<string, unknown>;
      try {
        tools = await this.discoverClientTools(
          leased.client,
          discoverySignal,
          DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
        );
      } catch (err) {
        throw toSafeMcpError(name, "discover", err, signal);
      } finally {
        leased.release();
      }
      const allowed = cfg.allowedTools ? new Set(cfg.allowedTools) : null;
      out[name] = Object.keys(tools)
        .filter((toolName) => !allowed || allowed.has(toolName))
        .sort();
    }
    return out;
  }

  async resolveToolsForRun(
    selection: AiMcpServersOption | undefined,
    signal?: AbortSignal,
  ): Promise<{ tools: DiscoveredMcpTool[]; cleanup: () => Promise<void> }> {
    if (!selection) {
      return { tools: [], cleanup: async () => {} };
    }
    if (this.state !== "open") {
      throw new Error("MCP client pool is closing or closed");
    }

    type TargetServer = {
      name: string;
      config: AiMcpServerConfig;
      adHoc: boolean;
      callToolAllowlist?: string[];
    };

    const targets: TargetServer[] = [];

    if (selection === true) {
      for (const [name, config] of Object.entries(this.configuredServers)) {
        if (config.enabled === false) continue;
        targets.push({ name, config, adHoc: false });
      }
    } else if (Array.isArray(selection)) {
      for (const name of selection) {
        const config = this.configuredServers[name];
        if (!config) {
          throw new Error(`Requested MCP server "${name}" is not configured.`);
        }
        if (config.enabled === false) {
          throw new Error(`Requested MCP server "${name}" is disabled.`);
        }
        targets.push({ name, config, adHoc: false });
      }
    } else {
      for (const [name, entry] of Object.entries(selection)) {
        if (isServerConfigObject(entry)) {
          if (entry.enabled === false) continue;
          targets.push({ name, config: entry, adHoc: true });
        } else {
          const config = this.configuredServers[name];
          if (!config) {
            throw new Error(`Requested MCP server "${name}" is not configured.`);
          }
          if (config.enabled === false) {
            throw new Error(`Requested MCP server "${name}" is disabled.`);
          }
          targets.push({
            name,
            config,
            adHoc: false,
            callToolAllowlist: entry.tools,
          });
        }
      }
    }

    // Track ad-hoc resources FROM creation start so aborted handshakes are always cancelled & closed.
    const adHocClosers: Array<() => Promise<void>> = [];
    let cleanedUp = false;
    const discovered: DiscoveredMcpTool[] = [];
    const usedNames = new Set<string>();

    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      await Promise.allSettled(adHocClosers.map((fn) => fn()));
    };

    try {
      for (const target of targets) {
        signal?.throwIfAborted();
        const rawInitTimeout = (target.config as unknown as Record<string, unknown>).initTimeoutMs;
        const initTimeoutMs =
          typeof rawInitTimeout === "number" && Number.isFinite(rawInitTimeout) && rawInitTimeout > 0
            ? rawInitTimeout
            : DEFAULT_MCP_DISCOVERY_TIMEOUT_MS;
        const connectSignal = signal
          ? AbortSignal.any([signal, this.poolAbort.signal, AbortSignal.timeout(initTimeoutMs)])
          : AbortSignal.any([this.poolAbort.signal, AbortSignal.timeout(initTimeoutMs)]);

        let client: MCPClient;
        try {
          if (target.adHoc) {
            let resolvedClient: MCPClient | undefined;
            const adHocAbort = new AbortController();
            const initSignal = AbortSignal.any([adHocAbort.signal, connectSignal]);
            const created = this.createFreshClient(
              target.name,
              target.config,
              undefined,
              initSignal,
              initTimeoutMs,
            );
            let closeImmediately = false;
            const clientPromise = created.clientPromise.then(async (c) => {
              resolvedClient = c;
              if (closeImmediately || cleanedUp || initSignal.aborted) {
                await c.close().catch(() => {});
              }
              return c;
            });
            // Ensure late rejections on abandoned handshakes never trigger unhandled rejections.
            void clientPromise.catch(() => {});

            adHocClosers.push(async () => {
              closeImmediately = true;
              if (!adHocAbort.signal.aborted) {
                adHocAbort.abort(new Error("Ad-hoc MCP client cleaned up"));
              }
              if (resolvedClient) {
                // Close gracefully FIRST so stateful HTTP transports can send DELETE before aborting sockets.
                try {
                  await Promise.race([
                    resolvedClient.close().catch(() => {}),
                    Bun.sleep(AD_HOC_CLEANUP_HARD_DEADLINE_MS),
                  ]);
                } finally {
                  created.abortTransport();
                }
              } else {
                // Unfinished handshake: abort transport immediately to cancel hanging fetches.
                created.abortTransport();
                await Promise.race([
                  Promise.allSettled([
                    created.transport?.close().catch(() => {}),
                    clientPromise.then((c) => c.close().catch(() => {}), () => {}),
                  ]),
                  Bun.sleep(AD_HOC_CLEANUP_HARD_DEADLINE_MS),
                ]);
                // Keep asynchronous close wired for any late resolution after the hard deadline.
                void clientPromise.then((c) => c.close().catch(() => {}), () => {});
              }
            });
            client = await waitWithSignal(clientPromise, connectSignal);
          } else {
            const leased = await this.getOrConnectPooled(
              target.name,
              target.config,
              connectSignal,
              initTimeoutMs,
            );
            adHocClosers.push(async () => {
              leased.release();
            });
            client = leased.client;
          }
        } catch (err) {
          if (target.config.required === false && !signal?.aborted) {
            this.logWarn(
              `Optional MCP server "${target.name}" unavailable (${formatSafeMcpError(err)})`,
            );
            continue;
          }
          throw toSafeMcpError(target.name, "connect", err, signal);
        }

        // Start discovery timer AFTER connection/handshake completes.
        const discoverySignal = signal
          ? AbortSignal.any([
              signal,
              this.poolAbort.signal,
              AbortSignal.timeout(DEFAULT_MCP_DISCOVERY_TIMEOUT_MS),
            ])
          : AbortSignal.any([
              this.poolAbort.signal,
              AbortSignal.timeout(DEFAULT_MCP_DISCOVERY_TIMEOUT_MS),
            ]);
        let rawTools: Record<string, unknown>;
        try {
          rawTools = await this.discoverClientTools(
            client,
            discoverySignal,
            DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
          );
        } catch (err) {
          if (target.config.required === false && !signal?.aborted) {
            this.logWarn(
              `Optional MCP server "${target.name}" tool discovery failed (${formatSafeMcpError(err)})`,
            );
            continue;
          }
          throw toSafeMcpError(target.name, "discover", err, signal);
        }

        const configAllow = target.config.allowedTools ? new Set(target.config.allowedTools) : null;
        const callAllow = target.callToolAllowlist ? new Set(target.callToolAllowlist) : null;

        for (const originalName of Object.keys(rawTools).sort()) {
          if (configAllow && !configAllow.has(originalName)) continue;
          if (callAllow && !callAllow.has(originalName)) continue;

          const rawTool = rawTools[originalName] as Record<string, unknown>;
          const modelToolName = buildCollisionSafeMcpToolName(
            target.name,
            originalName,
            usedNames,
          );
          const effect = determineMcpToolEffect(originalName, target.config, rawTool);
          const origExecute = rawTool.execute as
            | ((input: unknown, opts?: unknown) => Promise<unknown>)
            | undefined;

          const wrappedTool: Record<string, unknown> = {
            ...rawTool,
            execute: origExecute
              ? async (input: unknown, opts?: unknown) => {
                  try {
                    const res = await origExecute(input, opts);
                    return capToolOutputUtf8(res);
                  } catch (err) {
                    const execSig = (opts as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
                    throw toSafeMcpError(target.name, "execute", err, execSig);
                  }
                }
              : undefined,
          };

          discovered.push({
            modelToolName,
            serverName: target.name,
            originalToolName: originalName,
            effect,
            tool: wrappedTool,
          });
        }
      }

      return { tools: discovered, cleanup };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  private closePooledEntry(entry: PooledEntry): Promise<void> {
    if (entry.closePromise) return entry.closePromise;
    entry.closed = true;
    const p = (async () => {
      try {
        if (entry.client) {
          // Gracefully close ready clients BEFORE aborting transport so stateful HTTP DELETE succeeds.
          try {
            await Promise.race([entry.client.close().catch(() => {}), Bun.sleep(500)]);
          } finally {
            entry.abortTransport?.();
          }
        } else {
          entry.abortTransport?.();
          await entry.transport?.close().catch(() => {});
          if (entry.connecting) {
            await Promise.race([
              entry.connecting.then((c) => c.close().catch(() => {}), () => {}),
              Bun.sleep(500),
            ]);
            void entry.connecting.then((c) => c.close().catch(() => {}), () => {});
          }
        }
      } finally {
        this.evictedEntries.delete(entry);
      }
    })();
    entry.closePromise = p;
    return p;
  }

  private scheduleEvictedClose(entry: PooledEntry): void {
    if (entry.closePromise) return;
    const closing = this.closePooledEntry(entry);
    this.pendingEvictions.add(closing);
    void closing.finally(() => this.pendingEvictions.delete(closing));
  }

  async closeAll(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closing";
    if (!this.poolAbort.signal.aborted) {
      this.poolAbort.abort(new Error("MCP client pool closing"));
    }
    if (this.closePromise) return this.closePromise;

    this.closePromise = (async () => {
      const entries = new Set<PooledEntry>([
        ...this.pool.values(),
        ...this.evictedEntries.values(),
      ]);
      this.pool.clear();
      this.evictedEntries.clear();
      await Promise.allSettled([
        ...[...entries].map((entry) => this.closePooledEntry(entry)),
        ...this.pendingEvictions,
      ]);
      this.state = "closed";
    })();

    return this.closePromise;
  }

  private async getOrConnectPooled(
    name: string,
    config: AiMcpServerConfig,
    signal?: AbortSignal,
    initTimeoutMs = DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
  ): Promise<{ client: MCPClient; release: () => void }> {
    if (this.state !== "open") {
      throw new LocalAiConfigError(`MCP client pool is ${this.state}`);
    }

    const leaseEntry = (targetEntry: PooledEntry, client: MCPClient) => {
      targetEntry.activeUsers++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        targetEntry.activeUsers = Math.max(0, targetEntry.activeUsers - 1);
        if (targetEntry.evicted && targetEntry.activeUsers === 0) {
          this.scheduleEvictedClose(targetEntry);
        }
      };
      return { client, release };
    };

    let entry = this.pool.get(name);
    if (entry?.client && !entry.closed && !entry.evicted) {
      return leaseEntry(entry, entry.client);
    }

    if (!entry || entry.closed || entry.evicted) {
      const created: PooledEntry = { activeUsers: 0, evicted: false, closed: false };

      const evictSelf = (closeReady = false) => {
        created.evicted = true;
        if (this.pool.get(name) === created) {
          this.pool.delete(name);
        }
        if (closeReady && created.client && !created.closePromise) {
          this.evictedEntries.add(created);
          // Do not interrupt other active callers sharing this session; close as soon as
          // the last active user releases (or immediately if no callers remain).
          if (created.activeUsers === 0) {
            this.scheduleEvictedClose(created);
          }
        }
      };

      // Shared pool initialization is bounded ONLY by pool shutdown + init timeout (NOT a single caller's signal).
      // Pass `this.poolAbort.signal` + `initTimeoutMs` so `createFreshClient` detaches its handshake timer
      // as soon as initialization succeeds (preventing live SSE GET streams from being killed after initTimeoutMs).
      const initSignal = this.poolAbort.signal;

      // Construct transport/interpolate vars BEFORE inserting into `this.pool` so synchronous config
      // errors (e.g. missing ${VAR}) never leave a half-initialized zombie entry in the pool.
      let fresh: ReturnType<McpClientPool["createFreshClient"]>;
      try {
        fresh = this.createFreshClient(name, config, () => evictSelf(true), initSignal, initTimeoutMs);
      } catch (err) {
        evictSelf(false);
        throw err;
      }

      created.transport = fresh.transport;
      created.abortTransport = fresh.abortTransport;
      entry = created;
      this.pool.set(name, created);

      const waitInitSignal = AbortSignal.any([
        this.poolAbort.signal,
        AbortSignal.timeout(initTimeoutMs),
      ]);
      const connecting = waitWithSignal(fresh.clientPromise, waitInitSignal)
        .then(async (client) => {
          if (this.state !== "open" || created.closed || created.evicted) {
            created.client = client;
            await this.closePooledEntry(created);
            throw new Error(`MCP client "${name}" closed during startup`);
          }
          created.client = client;
          created.connecting = undefined;
          return client;
        })
        .catch(async (err) => {
          created.closed = true;
          evictSelf(false);
          created.connecting = undefined;
          fresh.abortTransport();
          await fresh.transport?.close().catch(() => {});
          // If clientPromise resolves late after timeout/abort, close it asynchronously.
          void fresh.clientPromise.then((c) => c.close().catch(() => {}), () => {});
          throw err;
        });

      // Prevent unhandled rejection when caller aborts earlier than shared init failure.
      void connecting.catch(() => {});
      created.connecting = connecting;
    }

    const targetEntry = entry;
    const pending = targetEntry.connecting!;
    const client = await waitWithSignal(pending, signal);
    return leaseEntry(targetEntry, client);
  }

  private createFreshClient(
    name: string,
    config: AiMcpServerConfig,
    onUnexpectedClose?: () => void,
    initSignal?: AbortSignal,
    initTimeoutMs = DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
  ): {
    clientPromise: Promise<MCPClient>;
    transport?: WorkerHostStdioTransport;
    abortTransport: () => void;
  } {
    const vars = this.getVars();
    const transportAbort = new AbortController();
    const abortTransport = () => {
      if (!transportAbort.signal.aborted) {
        transportAbort.abort(new Error(`MCP "${name}" transport aborted`));
      }
    };

    if (isRemoteServerConfig(config)) {
      const headers = interpolateRecordValues(
        config.headers,
        vars,
        `ai.mcpServers.${name}.headers`,
      );
      let initialized = false;
      // Use a detachable handshake AbortController so an SSE GET stream opened during initialization
      // is aborted if handshake times out/cancels, yet stays alive indefinitely once initialized!
      const handshakeAbort = new AbortController();
      const onInitAbort = () => {
        if (!initialized && !handshakeAbort.signal.aborted) {
          handshakeAbort.abort(initSignal?.reason ?? new Error(`MCP "${name}" handshake aborted`));
        }
      };
      if (initSignal) {
        if (initSignal.aborted) {
          onInitAbort();
        } else {
          initSignal.addEventListener("abort", onInitAbort, { once: true });
        }
      }
      const handshakeTimer = setTimeout(() => {
        if (!initialized && !handshakeAbort.signal.aborted) {
          handshakeAbort.abort(new Error(`MCP "${name}" handshake timed out after ${initTimeoutMs}ms`));
        }
      }, initTimeoutMs);
      const detachHandshake = () => {
        clearTimeout(handshakeTimer);
        initSignal?.removeEventListener("abort", onInitAbort);
      };

      const wrappedFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const signals: AbortSignal[] = [transportAbort.signal];
        if (!initialized) signals.push(handshakeAbort.signal);
        if (init?.signal) signals.push(init.signal);
        const combined = AbortSignal.any(signals);
        return globalThis.fetch(input, { ...init, signal: combined });
      }) as typeof fetch;

      const clientPromise = createMCPClient({
        name: `swkr-${name}`,
        transport: {
          type: config.transport,
          url: config.url,
          ...(headers ? { headers } : {}),
          fetch: wrappedFetch,
        },
        initializationOptions: {
          signal: handshakeAbort.signal,
          timeout: initTimeoutMs,
        },
        onUncaughtError: (error) => {
          this.logWarn(`MCP "${name}" transport error (${formatSafeMcpError(error)})`);
          onUnexpectedClose?.();
        },
      }).then(
        (c) => {
          initialized = true;
          detachHandshake();
          return c;
        },
        (err) => {
          detachHandshake();
          throw err;
        },
      );
      return { clientPromise, abortTransport };
    }

    const stdioCfg = config as AiMcpStdioServerConfig;
    const env = interpolateRecordValues(stdioCfg.env, vars, `ai.mcpServers.${name}.env`);
    const transport = new WorkerHostStdioTransport(
      this.stdioBridge,
      name,
      {
        command: stdioCfg.command,
        args: stdioCfg.args ?? [],
        env,
        cwd: stdioCfg.cwd,
      },
      onUnexpectedClose,
    );

    const clientPromise = createMCPClient({
      name: `swkr-${name}`,
      transport,
      initializationOptions: {
        ...(initSignal ? { signal: initSignal } : {}),
        timeout: initTimeoutMs,
      },
      onUncaughtError: (error) => {
        this.logWarn(`MCP "${name}" stdio error (${formatSafeMcpError(error)})`);
      },
    });
    return {
      clientPromise,
      transport,
      abortTransport: () => {
        abortTransport();
        void transport.close().catch(() => {});
      },
    };
  }
}
