import type { SlackAccountInfo } from "../sdk/index.ts";
import type { SlackAccountTransport } from "./client.ts";
import type { LiveEvent } from "./event.ts";
import type { SlackWorkersRepository } from "../storage/repository.ts";
import { classifySlackMethod, getBlockedMethodReason } from "./method-policy.ts";
import { BlockedExecutionError, SlackAuthError, SlackRateLimitError } from "./errors.ts";
import { RateLimitQueue } from "./rate-limit.ts";
import { PresenceSubscriptions, type PresenceWatches } from "./presence.ts";
import { Singleflight } from "./singleflight.ts";

interface SlackHubOptions {
  onEvent?: (input: LiveEvent) => void;
  writeMinIntervalMs?: number;
  onAuthInvalid?: (accountId: string, reason: string) => void;
}

export interface AccountRuntimeStatus extends SlackAccountInfo {
  auth: "unknown" | "valid" | "invalid";
  lastError?: string;
}

export interface ApiCallOptions {
  signal?: AbortSignal;
  /** Maximum wait for write rate limits, in milliseconds. */
  maxRateLimitWaitMs?: number;
  onSend?: () => (status: "confirmed" | "rejected") => void;
}

const DEFAULT_SIGNAL_RATE_LIMIT_WAIT_MS = 45_000;

export interface SlackHubSurface {
  listAccounts(): SlackAccountInfo[] | Promise<SlackAccountInfo[]>;
  resolveAccountId(requested?: string, fallback?: string, writing?: boolean): string;
  callApi(
    accountId: string,
    method: string,
    params?: Record<string, unknown>,
    opts?: ApiCallOptions,
  ): Promise<unknown>;
  readonly presence: PresenceSubscriptions;
}

export class SlackHub implements SlackHubSurface {
  private readonly clients = new Map<string, SlackAccountTransport>();
  private readonly writeQueues = new Map<string, RateLimitQueue>();
  private readonly statusByAccount = new Map<string, AccountRuntimeStatus>();
  private readonly singleflight = new Singleflight();
  private readonly devPresenceBySession = new Map<string, PresenceWatches>();
  readonly presence = new PresenceSubscriptions(async (accountId, users) => {
    const client = this.clients.get(accountId);
    if (client?.isConnected()) await client.subscribePresence(users);
  });
  private readonly readRateLimitUntil = new Map<string, number>();
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly repo: SlackWorkersRepository,
    private readonly opts: SlackHubOptions = {},
  ) {}

  registerAccount(client: SlackAccountTransport): void {
    const id = client.accountId;
    if (client.identity) {
      try {
        this.repo.bindIdentity(id, client.identity.teamId, client.identity.userId);
      } catch (err) {
        this.statusByAccount.set(id, {
          accountId: id,
          connected: false,
          auth: "invalid",
          lastError: String(err),
          selfUserId: null,
        });
        return;
      }
    }
    this.clients.set(id, client);
    this.writeQueues.set(id, new RateLimitQueue(this.opts.writeMinIntervalMs));
    this.statusByAccount.set(id, {
      accountId: id,
      connected: false,
      auth: "unknown",
      selfUserId: null,
    });
  }

  resolveAccountId(requested?: string, fallback?: string, writing = false): string {
    const candidate = requested ?? fallback;
    if (candidate) {
      if (!this.clients.has(candidate)) {
        throw new Error(`Slack account "${candidate}" is not registered`);
      }
      return candidate;
    }
    if (writing && this.statusByAccount.size > 1) {
      throw new BlockedExecutionError(
        "Select env.slack.account(id) or defaultAccount for writes outside events",
      );
    }
    const first = this.clients.keys().next().value;
    if (!first) {
      throw new Error("No Slack accounts are registered");
    }
    return first;
  }

  private getClient(accountId: string): SlackAccountTransport {
    const client = this.clients.get(accountId);
    if (!client) {
      throw new Error(`Slack account "${accountId}" is not registered`);
    }
    if (this.statusByAccount.get(accountId)?.auth === "invalid")
      throw new SlackAuthError("invalid_auth");
    return client;
  }

  private getWriteQueue(accountId: string): RateLimitQueue {
    const queue = this.writeQueues.get(accountId);
    if (!queue) {
      throw new Error(`Slack account "${accountId}" is not registered`);
    }
    return queue;
  }

  listAccounts(): AccountRuntimeStatus[] {
    return [...this.statusByAccount.values()].map((status) => {
      const client = this.clients.get(status.accountId);
      return {
        ...status,
        connected: client?.isConnected() ?? false,
        // Before the first connection, fall back to the identity verified at import.
        selfUserId: client?.getSelfUserId() ?? client?.identity?.userId ?? status.selfUserId,
      };
    });
  }

  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private stopping = false;

  async startAll(): Promise<void> {
    this.stopping = false;
    await Promise.all([...this.clients.values()].map((client) => this.connect(client)));
  }

  private scheduleRetry(client: SlackAccountTransport, err: unknown): void {
    const id = client.accountId;
    if (this.stopping || err instanceof SlackAuthError) return;
    clearTimeout(this.retries.get(id));
    let delay: number;
    if (err instanceof SlackRateLimitError) {
      delay = Math.max(1, err.retryAfterSec) * 1000;
    } else {
      const attempt = this.attempts.get(id) ?? 0;
      this.attempts.set(id, attempt + 1);
      delay = Math.min(60_000, 5_000 * 2 ** Math.min(attempt, 4));
    }
    this.retries.set(
      id,
      setTimeout(() => {
        this.retries.delete(id);
        void this.connect(client);
      }, delay),
    );
  }

  private async connect(client: SlackAccountTransport): Promise<void> {
    try {
      await this.startAccount(client);
    } catch (err) {
      const status = this.statusByAccount.get(client.accountId)!;
      status.lastError = String(err);
      if (err instanceof SlackAuthError) status.auth = "invalid";
      this.scheduleRetry(client, err);
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    await Promise.allSettled([...this.clients.values()].map((client) => client.stop()));
  }

  private async startAccount(client: SlackAccountTransport): Promise<void> {
    const accountId = client.accountId;

    await client.start({
      onConnected: async () => {
        const status = this.statusByAccount.get(accountId);
        if (status) {
          status.connected = true;
          status.selfUserId = client.getSelfUserId();
          status.lastError = undefined;
          status.auth = "valid";
        }
        this.attempts.delete(accountId);
        await this.presence.sync(accountId);
      },
      onDisconnected: (reason) => {
        this.statusByAccount.get(accountId)!.lastError = reason;
      },
      onAuthInvalid: (reason) => {
        const status = this.statusByAccount.get(accountId)!;
        status.auth = "invalid";
        status.lastError = reason;
        this.opts.onAuthInvalid?.(accountId, reason);
      },
      onEvent: (event) => {
        if (this.stopping) return;
        try {
          this.opts.onEvent?.({ accountId, selfUserId: client.getSelfUserId(), event });
        } catch (err) {
          console.error(`[hub:${accountId}] event dispatch failed:`, err);
        }
      },
    });
  }

  openDevPresenceSession(sessionId: string): void {
    if (!this.devPresenceBySession.has(sessionId))
      this.devPresenceBySession.set(sessionId, new Map());
  }

  async setDevPresenceUsers(sessionId: string, accountId: string, users: string[]): Promise<void> {
    const previous = this.devPresenceBySession.get(sessionId);
    if (!previous) return; // Ignore requests that outlive the event stream.
    const next = new Map(previous);
    if (users.length) next.set(accountId, new Set(users));
    else next.delete(accountId);
    this.devPresenceBySession.set(sessionId, next);
    await this.presence.replace(previous, next.size ? next : undefined);
  }

  async clearDevPresenceSession(sessionId: string): Promise<void> {
    const watches = this.devPresenceBySession.get(sessionId);
    this.devPresenceBySession.delete(sessionId);
    await this.presence.replace(watches);
  }

  async callApi(
    accountId: string,
    method: string,
    params: Record<string, unknown> = {},
    opts: ApiCallOptions = {},
  ): Promise<unknown> {
    const blockedReason = getBlockedMethodReason(method);
    if (blockedReason) {
      throw new BlockedExecutionError(blockedReason);
    }

    const client = this.getClient(accountId);
    const kind = classifySlackMethod(method);

    if (kind === "read") {
      const key = JSON.stringify([
        accountId,
        method,
        Object.keys(params)
          .sort()
          .map((name) => [name, params[name]]),
      ]);
      return this.singleflight.run(key, () =>
        this.runWithReadRateTracking(accountId, method, () => client.apiCall(method, params)),
      );
    }

    const maxWaitMs =
      opts.maxRateLimitWaitMs ?? (opts.signal ? DEFAULT_SIGNAL_RATE_LIMIT_WAIT_MS : undefined);
    return this.getWriteQueue(accountId).schedule(
      async () => {
        // Check after every queue wait, including Retry-After.
        opts.signal?.throwIfAborted();
        const finish = opts.onSend?.();
        try {
          const result = await client.apiCall(method, params);
          finish?.("confirmed");
          return result;
        } catch (err) {
          if (
            err instanceof SlackRateLimitError ||
            err instanceof SlackAuthError ||
            (err instanceof Error && err.message.startsWith("Slack API "))
          )
            finish?.("rejected");
          throw err;
        }
      },
      { signal: opts.signal, maxWaitMs },
    );
  }

  private async runWithReadRateTracking<T>(
    accountId: string,
    method: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const rateKey = JSON.stringify([accountId, method]);
    const blockedUntil = this.readRateLimitUntil.get(rateKey) ?? 0;
    const remainingMs = blockedUntil - Date.now();
    if (remainingMs > 0) {
      throw new SlackRateLimitError(Math.ceil(remainingMs / 1000));
    }
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SlackRateLimitError) {
        const until = Date.now() + Math.max(1, err.retryAfterSec) * 1000;
        this.readRateLimitUntil.set(
          rateKey,
          Math.max(this.readRateLimitUntil.get(rateKey) ?? 0, until),
        );
      }
      throw err;
    }
  }
}
