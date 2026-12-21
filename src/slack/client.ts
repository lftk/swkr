import { isNonEmptyString } from "./account-selection.ts";
import { isSlackEvent, type SlackFrame } from "./event.ts";
import { BlockedExecutionError, SlackAuthError, SlackRateLimitError } from "./errors.ts";

export interface SlackCredentials {
  accountId: string;
  teamId?: string;
  userId?: string;
  /** Personal web session token starting with xoxc- */
  token: string;
  /** Personal session cookie value (d=xoxd-...) */
  cookieD: string;
  /** Optional custom API base URL, defaults to https://slack.com/api */
  apiBaseUrl?: string;
}

interface SlackClientCallbacks {
  onEvent(event: SlackFrame): void | Promise<void>;
  onConnected(): void | Promise<void>;
  onDisconnected(reason: string): void;
  onAuthInvalid(reason: string): void;
  onIdentityVerified?(identity: { teamId?: string; userId: string }): void;
}

export interface SlackAccountTransport {
  readonly accountId: string;
  readonly identity?: { teamId: string; userId: string };
  getSelfUserId(): string | null;
  isConnected(): boolean;
  start(callbacks: SlackClientCallbacks): Promise<void>;
  stop(): Promise<void>;
  subscribePresence(userIds: string[]): Promise<void>;
  apiCall<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}

const DEFAULT_API_BASE_URL = "https://slack.com/api";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";
const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 65_000;
const WS_CONNECT_TIMEOUT_MS = 30_000;
const RECONNECT_BASE_DELAY_MS = 1_500;
const RECONNECT_MAX_DELAY_MS = 60_000;
const DEFAULT_RETRY_AFTER_SEC = 5;

const AUTH_ERROR_CODES = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
]);

export interface SlackClientOptions {
  /** Override WebSocket + RTM hello handshake timeout in milliseconds (default 30000). */
  connectTimeoutMs?: number;
}

export class SlackPersonalClient implements SlackAccountTransport {
  public readonly accountId: string;
  private readonly apiBaseUrl: string;
  private readonly connectTimeoutMs: number;
  private selfUserId: string | null = null;
  private ws: WebSocket | null = null;
  private callbacks: SlackClientCallbacks | null = null;
  private stopping = false;
  private connected = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  private wsMsgId = 1;

  constructor(
    private readonly credentials: SlackCredentials,
    options: SlackClientOptions = {},
  ) {
    if (!isNonEmptyString(credentials.accountId)) {
      throw new Error("Invalid Slack credentials: accountId must be a non-empty string.");
    }
    this.accountId = credentials.accountId;
    this.apiBaseUrl = (credentials.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
    this.connectTimeoutMs = options.connectTimeoutMs ?? WS_CONNECT_TIMEOUT_MS;
    this.selfUserId = this.identity?.userId ?? null;
  }

  get identity() {
    const { teamId, userId } = this.credentials;
    return isNonEmptyString(teamId) && isNonEmptyString(userId) ? { teamId, userId } : undefined;
  }

  getSelfUserId(): string | null {
    return this.selfUserId;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async start(callbacks: SlackClientCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.stopping = false;
    await this.connectWs();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    if (this.ws) {
      try {
        this.ws.close(1000, "shutdown");
      } catch {
        // ignore close errors during shutdown
      }
      this.ws = null;
    }
  }

  async subscribePresence(userIds: string[]): Promise<void> {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "presence_sub", ids: userIds }));
    }
  }

  async apiCall<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (key === "token" && value !== undefined) {
        throw new BlockedExecutionError('Slack API parameter "token" cannot be overridden');
      }
      if (value === undefined || value === null) continue;
      body.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    body.set("token", this.credentials.token);

    const res = await fetch(`${this.apiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        ...this.sessionHeaders(),
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") ?? String(DEFAULT_RETRY_AFTER_SEC));
      throw new SlackRateLimitError(
        Number.isFinite(retryAfter) ? retryAfter : DEFAULT_RETRY_AFTER_SEC,
      );
    }

    if (!res.ok) {
      throw new Error(`Slack HTTP ${res.status} on ${method}`);
    }

    const json = (await res.json()) as Record<string, unknown>;
    if (!json.ok) {
      const code = String(json.error ?? "unknown_error");
      if (AUTH_ERROR_CODES.has(code)) {
        this.callbacks?.onAuthInvalid(code);
        throw new SlackAuthError(code);
      }
      throw new Error(`Slack API ${method} failed: ${code}`);
    }

    return json as T;
  }

  private async connectWs(): Promise<void> {
    if (this.stopping) return;

    const rtm = await this.apiCall<{
      url: string;
      self?: { id: string; name?: string };
      team?: { id: string };
    }>("rtm.connect", {
      batch_presence_aware: 1,
      presence_sub: true,
    });

    if (this.stopping) return;
    const rtmSelfId = isNonEmptyString(rtm.self?.id) ? rtm.self.id : undefined;
    const rtmTeamId = isNonEmptyString(rtm.team?.id) ? rtm.team.id : undefined;
    if (!rtmSelfId) {
      throw new Error("Slack rtm.connect did not return a valid self.id");
    }
    if (
      this.identity &&
      (this.identity.userId !== rtmSelfId || (rtmTeamId && this.identity.teamId !== rtmTeamId))
    ) {
      this.callbacks?.onAuthInvalid("identity_changed");
      throw new SlackAuthError("identity_changed");
    }
    this.callbacks?.onIdentityVerified?.({ teamId: rtmTeamId, userId: rtmSelfId });
    this.selfUserId = rtmSelfId;

    // Bun's WebSocket constructor accepts a `{ headers }` init object as the 2nd argument.
    const ws = new WebSocket(rtm.url, {
      headers: this.sessionHeaders(),
    } as unknown as string[]);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let opened = false;
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.ws === ws) {
          this.ws = null;
          this.connected = false;
        }
        try {
          ws.close(4002, "connect timeout");
        } catch {
          // ignore
        }
        reject(
          new Error(
            opened ? "Timed out waiting for Slack RTM hello" : "WebSocket connection timed out",
          ),
        );
      }, this.connectTimeoutMs);

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        reject(err);
      };

      // Slack RTM requires waiting for the server `hello` frame before sending client
      // frames like `presence_sub`; sending immediately on `open` can be silently dropped.
      const markReady = () => {
        if (settled) return;
        if (this.ws !== ws || this.stopping) {
          try {
            ws.close(1000, "superseded");
          } catch {
            // ignore
          }
          finishReject(new Error("WebSocket superseded before hello"));
          return;
        }
        this.connected = true;
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.hasConnectedOnce = true;
        this.startHeartbeat();

        finishResolve();
        Promise.resolve(this.callbacks?.onConnected()).catch((error) => {
          console.error(`[slack:${this.accountId}] connection setup failed:`, error);
        });
      };

      ws.addEventListener("open", () => {
        if (this.ws !== ws || this.stopping) {
          try {
            ws.close(1000, "superseded");
          } catch {
            // ignore
          }
          finishReject(new Error("WebSocket superseded before open"));
          return;
        }
        opened = true;
      });

      ws.addEventListener("message", (event) => {
        if (this.ws !== ws) return;
        this.handleWsFrame(String(event.data), markReady);
      });

      ws.addEventListener("close", (event) => {
        const reason = `ws closed (${event.code} ${event.reason || "no reason"})`;
        finishReject(new Error(reason));
        this.disconnect(ws, reason);
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          finishReject(new Error("WebSocket connection error"));
          this.disconnect(ws, "WebSocket connection error", 4003);
          return;
        }
        this.disconnect(ws, "WebSocket error", 4003);
      });
    });
  }

  private disconnect(ws: WebSocket, reason: string, closeCode?: number): void {
    // Detach before closing so a delayed close event cannot affect a new socket.
    if (this.ws !== ws) return;
    this.ws = null;
    this.connected = false;
    this.stopHeartbeat();
    this.callbacks?.onDisconnected(reason);
    if (closeCode !== undefined) {
      try {
        ws.close(closeCode, reason);
      } catch {
        // Reconnect even if the transport cannot complete the close handshake.
      }
    }
    if (this.hasConnectedOnce) this.scheduleReconnect();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      const activeWs = this.ws;
      if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        this.disconnect(activeWs, "heartbeat timeout", 4000);
        return;
      }
      try {
        activeWs.send(JSON.stringify({ id: this.wsMsgId++, type: "ping" }));
      } catch {
        this.disconnect(activeWs, "heartbeat send failed", 4000);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(minDelayMs = 0): void {
    if (this.stopping || this.reconnectTimer) return;
    const expDelayMs = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempt,
    );
    const delayMs = Math.max(expDelayMs, minDelayMs);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.connectWs();
      } catch (err) {
        if (err instanceof SlackAuthError) {
          this.callbacks?.onAuthInvalid(err.message);
          return;
        }
        const retryAfterMs =
          err instanceof SlackRateLimitError ? Math.max(1, err.retryAfterSec) * 1000 : 0;
        this.scheduleReconnect(retryAfterMs);
      }
    }, delayMs);
  }

  private handleWsFrame(rawText: string, onHello?: () => void): void {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const data = parsed as Record<string, unknown>;
      const type = String(data.type ?? "");
      if (type === "hello") {
        this.lastPongAt = Date.now();
        onHello?.();
        return;
      }
      if (type === "pong") {
        this.lastPongAt = Date.now();
        return;
      }
      if (type === "goodbye") {
        if (this.ws) this.disconnect(this.ws, "server goodbye", 4001);
        return;
      }

      if (isSlackEvent(data)) void this.callbacks?.onEvent(data);
    } catch (err) {
      console.error(`[slack:${this.accountId}] failed to process ws frame:`, err);
    }
  }

  private sessionHeaders() {
    const { cookieD } = this.credentials;
    return {
      Cookie: cookieD.startsWith("d=") ? cookieD : `d=${cookieD}`,
      Origin: "https://app.slack.com",
      "User-Agent": BROWSER_USER_AGENT,
    };
  }
}
