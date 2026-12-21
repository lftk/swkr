import type { SlackAccountInfo } from "../sdk/index.ts";
import {
  isNonEmptyString,
  selectExecutionAccount,
  type ResolvedAccountContext,
} from "./account-selection.ts";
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
  resolveExecutionAccount(
    requested?: string,
    fallback?: string,
  ): ResolvedAccountContext | Promise<ResolvedAccountContext>;
  resolveAccountId(requested?: string, fallback?: string): string;
  assertEventIdentity(accountId: string, selfUserId: string): void;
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
  private readonly authVersion = new Map<string, number>();
  private readonly singleflight = new Singleflight();
  private readonly devPresenceBySession = new Map<string, PresenceWatches>();
  readonly presence = new PresenceSubscriptions(async (accountId, users) => {
    const client = this.clients.get(accountId);
    const status = this.statusByAccount.get(accountId);
    if (status?.auth === "invalid") return;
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
    if (!isNonEmptyString(id)) {
      throw new Error("Invalid Slack account: accountId must be a non-empty string.");
    }
    let verifiedSelfUserId: string | null = null;
    if (client.identity) {
      if (!isNonEmptyString(client.identity.teamId) || !isNonEmptyString(client.identity.userId)) {
        this.statusByAccount.set(id, {
          accountId: id,
          connected: false,
          auth: "invalid",
          lastError: "Invalid account identity: teamId and userId must be non-empty strings",
          selfUserId: null,
        });
        return;
      }
      try {
        this.repo.bindIdentity(id, client.identity.teamId, client.identity.userId);
        verifiedSelfUserId = client.identity.userId;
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
      selfUserId: verifiedSelfUserId,
    });
  }

  resolveExecutionAccount(requested?: string, fallback?: string): ResolvedAccountContext {
    return selectExecutionAccount(this.listAccounts(), { requested, fallback });
  }

  resolveAccountId(requested?: string, fallback?: string): string {
    return this.resolveExecutionAccount(requested, fallback).accountId;
  }

  assertEventIdentity(accountId: string, selfUserId: string): void {
    const resolved = this.resolveExecutionAccount(accountId);
    if (resolved.selfUserId !== selfUserId) {
      throw new Error(
        `Slack event selfUserId "${selfUserId}" does not match account "${accountId}" (${resolved.selfUserId}).`,
      );
    }
  }

  private getClient(accountId: string): SlackAccountTransport {
    this.resolveExecutionAccount(accountId);
    const client = this.clients.get(accountId);
    if (!client) {
      throw new Error(`Slack account "${accountId}" is not registered`);
    }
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
      const rawSelf =
        status.auth === "invalid"
          ? null
          : (client?.getSelfUserId() ?? client?.identity?.userId ?? status.selfUserId);
      return {
        ...status,
        connected: client?.isConnected() ?? false,
        // Before the first connection, fall back to the identity verified at import.
        selfUserId: isNonEmptyString(rawSelf) ? rawSelf : null,
      };
    });
  }

  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private stopping = false;

  private markAuthInvalid(accountId: string, reason: string): void {
    const status = this.statusByAccount.get(accountId);
    const prevVersion = this.authVersion.get(accountId) ?? 0;
    this.authVersion.set(accountId, prevVersion + 1);
    const alreadyInvalid = status?.auth === "invalid";
    if (status) {
      status.auth = "invalid";
      status.selfUserId = null;
      if (!alreadyInvalid) {
        status.lastError = reason;
      }
    }
    const timer = this.retries.get(accountId);
    if (timer) {
      clearTimeout(timer);
      this.retries.delete(accountId);
    }
    const client = this.clients.get(accountId);
    if (client) {
      void client.stop().catch(() => {});
    }
    if (!alreadyInvalid) {
      this.opts.onAuthInvalid?.(accountId, reason);
    }
  }

  async startAll(): Promise<void> {
    this.stopping = false;
    await Promise.all(
      [...this.clients.values()]
        .filter((client) => this.statusByAccount.get(client.accountId)?.auth !== "invalid")
        .map((client) => this.connect(client)),
    );
  }

  private scheduleRetry(client: SlackAccountTransport, err: unknown): void {
    const id = client.accountId;
    if (
      this.stopping ||
      err instanceof SlackAuthError ||
      this.statusByAccount.get(id)?.auth === "invalid"
    )
      return;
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
      if (err instanceof SlackAuthError) {
        this.markAuthInvalid(client.accountId, err.message);
      } else {
        const status = this.statusByAccount.get(client.accountId);
        if (status && status.auth !== "invalid") {
          status.lastError = String(err);
        }
      }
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
    if (this.statusByAccount.get(accountId)?.auth === "invalid") {
      throw new SlackAuthError("invalid_auth");
    }
    const connectAuthVersion = this.authVersion.get(accountId) ?? 0;

    await client.start({
      onIdentityVerified: ({ teamId, userId }) => {
        if ((this.authVersion.get(accountId) ?? 0) !== connectAuthVersion) {
          throw new SlackAuthError("invalid_auth");
        }
        const status = this.statusByAccount.get(accountId);
        if (!client.identity && !teamId) {
          this.markAuthInvalid(accountId, "identity_unverified");
          throw new SlackAuthError("identity_unverified");
        }
        if (teamId) {
          try {
            this.repo.bindIdentity(accountId, teamId, userId);
          } catch (err) {
            this.markAuthInvalid(accountId, "identity_changed");
            throw new SlackAuthError("identity_changed");
          }
        }
        if (status && status.auth !== "invalid") {
          status.selfUserId = userId;
        }
      },
      onConnected: async () => {
        const status = this.statusByAccount.get(accountId);
        if (
          (this.authVersion.get(accountId) ?? 0) !== connectAuthVersion ||
          status?.auth === "invalid"
        ) {
          void client.stop().catch(() => {});
          return;
        }
        if (status) {
          status.connected = true;
          const selfUserId = client.getSelfUserId() ?? client.identity?.userId ?? status.selfUserId;
          status.selfUserId = isNonEmptyString(selfUserId) ? selfUserId : null;
          status.lastError = undefined;
          status.auth = "valid";
        }
        this.attempts.delete(accountId);
        await this.presence.sync(accountId);
      },
      onDisconnected: (reason) => {
        const status = this.statusByAccount.get(accountId);
        if (status && status.auth !== "invalid") {
          status.lastError = reason;
        }
      },
      onAuthInvalid: (reason) => {
        this.markAuthInvalid(accountId, reason);
      },
      onEvent: (event) => {
        if (this.stopping) return;
        const status = this.statusByAccount.get(accountId);
        if (
          (this.authVersion.get(accountId) ?? 0) !== connectAuthVersion ||
          status?.auth === "invalid"
        ) {
          return;
        }
        const selfUserId = client.getSelfUserId() ?? client.identity?.userId;
        if (!isNonEmptyString(accountId) || !isNonEmptyString(selfUserId)) {
          console.error(`[hub:${accountId}] dropping event: account selfUserId is unavailable`);
          return;
        }
        try {
          this.opts.onEvent?.({ accountId, selfUserId, event });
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
    if (users.length > 0) {
      // Allow clearing watches on an invalidated account, but reject adding/keeping active watches.
      this.getClient(accountId);
    }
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
    if (Object.prototype.hasOwnProperty.call(params, "token") && params.token !== undefined) {
      throw new BlockedExecutionError('Slack API parameter "token" cannot be overridden');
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
        this.runWithReadRateTracking(accountId, method, async () => {
          try {
            return await client.apiCall(method, params);
          } catch (err) {
            if (err instanceof SlackAuthError) {
              this.markAuthInvalid(accountId, err.message);
            }
            throw err;
          }
        }),
      );
    }

    const maxWaitMs =
      opts.maxRateLimitWaitMs ?? (opts.signal ? DEFAULT_SIGNAL_RATE_LIMIT_WAIT_MS : undefined);
    return this.getWriteQueue(accountId).schedule(
      async () => {
        // Re-check abort and account auth validity before every send attempt (including 429 retries).
        opts.signal?.throwIfAborted();
        const current = this.getClient(accountId);
        if (current !== client) {
          throw new SlackAuthError("identity_changed");
        }
        const finish = opts.onSend?.();
        try {
          const result = await current.apiCall(method, params);
          finish?.("confirmed");
          return result;
        } catch (err) {
          if (err instanceof SlackAuthError) {
            this.markAuthInvalid(accountId, err.message);
          }
          if (
            err instanceof SlackRateLimitError ||
            err instanceof SlackAuthError ||
            err instanceof BlockedExecutionError ||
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
