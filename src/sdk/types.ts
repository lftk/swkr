export interface SlackWorkerVars {
  [key: string]: string | undefined;
}

export interface SlackAccountInfo {
  accountId: string;
  connected: boolean;
  selfUserId: string | null;
}

/** Native RTM presence frames can carry one user or a batch. */
export interface SlackPresenceChangeEvent {
  type: "presence_change";
  user?: string;
  users?: string[];
  presence: string;
}

/** Add private RTM events via the type parameter without widening known discriminants. */
export type SlackEvent<Extra extends { type: string } = never> =
  | import("@slack/types").SlackEvent
  | SlackPresenceChangeEvent
  | Extra;

export interface SlackTimerEvent {
  key: string;
  fireAt: number;
  createdAt: number;
  payload: unknown;
}

export interface SlackScheduledController {
  cron: string;
  scheduledTime: number;
}

export interface SlackExecutionContext {
  /**
   * Extend the lifetime of background work past handler completion;
   * Best effort only. Shutdown waits up to its deadline, crashes lose pending work.
   */
  readonly waitUntil: (promise: Promise<unknown>) => void;
  /** Aborted when the handler times out or the Worker is shutting down. */
  readonly signal: AbortSignal;
}

export interface RetryPolicy {
  /** Number of automatic retries on handler error (default 2). */
  maxRetries?: number;
  /** Base backoff delay in ms (default 500, doubled per retry). */
  backoffMs?: number;
}

export interface SlackEventContext extends SlackExecutionContext {
  readonly accountId: string;
  readonly selfUserId: string | null;
}

export interface PresenceWatch {
  accountId: string;
  user: string;
}

export type SetTimerOptions =
  | {
      /** Relative delay in milliseconds from now. Mutually exclusive with `fireAt`. */
      delayMs: number;
      fireAt?: never;
      /** Arbitrary JSON-serializable payload passed back to `timer(ev, env, ctx)`. */
      payload?: unknown;
    }
  | {
      /** Absolute Unix timestamp in milliseconds. Mutually exclusive with `delayMs`. */
      fireAt: number;
      delayMs?: never;
      /** Arbitrary JSON-serializable payload passed back to `timer(ev, env, ctx)`. */
      payload?: unknown;
    };

export interface KvSetOptions {
  /** Time-to-live in milliseconds. Omit to keep the value until deleted or replaced. */
  ttlMs?: number;
}

export interface KvEntry {
  key: string;
  value: unknown;
}

type SlackMethods = import("@slack/web-api").Methods;
type SlackApiCallResult = import("@slack/web-api").WebAPICallResult;

/** Parameters for Slack's personal session `client.counts` endpoint. */
export interface SlackClientCountsArguments {
  thread_count_by_last_read?: boolean;
  org_wide_aware?: boolean;
  include_file_channels?: boolean;
  [key: string]: unknown;
}

export interface SlackClientCountItem {
  id: string;
  last_read?: string;
  latest?: string;
  updated?: string;
  mention_count?: number;
  has_unreads?: boolean;
  [key: string]: unknown;
}

export interface SlackClientCountIm extends SlackClientCountItem {
  dm_count?: number;
}

export interface SlackClientCountsResponse extends SlackApiCallResult {
  channels?: SlackClientCountItem[];
  mpims?: SlackClientCountItem[];
  ims?: SlackClientCountIm[];
  threads?: {
    has_unreads?: boolean;
    mention_count?: number;
    mention_count_by_channel?: Record<string, number>;
    [key: string]: unknown;
  };
  channel_badges?: {
    channels?: number;
    dms?: number;
    app_dms?: number;
    thread_mentions?: number;
    thread_unreads?: number;
    [key: string]: unknown;
  };
}

type SlackWebApiNamespaces = Omit<
  SlackMethods,
  | "apiCall"
  | "filesUploadV2"
  | "eventNames"
  | "listeners"
  | "listenerCount"
  | "emit"
  | "on"
  | "addListener"
  | "once"
  | "removeListener"
  | "off"
  | "removeAllListeners"
>;

/**
 * Full Slack Web API surface derived directly from `@slack/web-api`,
 * plus typed personal session unread counts (`client.counts`).
 */
export type SlackWebApiSurface = SlackWebApiNamespaces & {
  readonly client: {
    counts(params?: SlackClientCountsArguments): Promise<SlackClientCountsResponse>;
  };
};

export type SlackAccountClient = SlackWebApiSurface & {
  /** Escape hatch for private or undocumented Slack API methods (e.g. `subscriptions.thread.getView`). */
  apiCall<T = SlackApiCallResult>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Watch a user's presence in memory for this Worker instance. Register in init to renew on restart or reload. */
  watchPresence(userId: string): Promise<void>;
  /** Stop watching a user for this instance without affecting other Workers. */
  unwatchPresence(userId: string): Promise<void>;
  /** List this instance's watches for the selected account, or all accounts when unscoped. */
  listWatchedPresence(): Promise<PresenceWatch[]>;
};

export type SlackBinding = SlackAccountClient & {
  /** Target a specific Slack account/workspace explicitly. */
  account(accountId: string): SlackAccountClient;
  /** List all configured Slack accounts and their connection states. */
  listAccounts(): Promise<SlackAccountInfo[]>;
};

export interface KvBinding {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, opts?: KvSetOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<KvEntry[]>;
}

export interface TimersBinding {
  /** Schedule a durable one-shot timer persisted in SQLite (survives restarts & hot reloads). */
  set(key: string, opts: SetTimerOptions): Promise<void>;
  /** Cancel a pending durable timer by key. */
  cancel(key: string): Promise<void>;
  /** List pending timers belonging to this Worker. */
  list(prefix?: string): Promise<SlackTimerEvent[]>;
}

export interface LogBinding {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface SlackWorkerEnv {
  workerName: string;
  /** Merged environment variables from `swkr.jsonc` (`vars`) and stored `swkr secret` values. */
  vars: Readonly<SlackWorkerVars>;
  slack: SlackBinding;
  kv: KvBinding;
  timers: TimersBinding;
  log: LogBinding;
}

/**
 * Optional declarative project config file (`swkr.jsonc`).
 */
export interface SlackWorkerConfig {
  name?: string;
  main?: string;
  /** Optional default Slack account ID used outside event handlers (e.g. timers, scheduled, init). */
  defaultAccount?: string;
  vars?: Record<string, string>;
  triggers?: {
    crons?: string[];
  };
  retry?: RetryPolicy;
  /** Handler timeout in milliseconds for `slack`, `timer`, and `scheduled` calls (default 60000). */
  timeoutMs?: number;
}

export type WorkerShutdownReason = "reload" | "shutdown";

export interface WorkerShutdownContext {
  /** `"reload"` on hot reload or reinstall. `"shutdown"` on daemon stop, disable, or uninstall. */
  reason: WorkerShutdownReason;
}

export interface SlackWorker<Extra extends { type: string } = never> {
  slack?(
    event: SlackEvent<Extra>,
    env: SlackWorkerEnv,
    ctx: SlackEventContext,
  ): Promise<void> | void;
  timer?(
    timer: SlackTimerEvent,
    env: SlackWorkerEnv,
    ctx: SlackExecutionContext,
  ): Promise<void> | void;
  scheduled?(
    controller: SlackScheduledController,
    env: SlackWorkerEnv,
    ctx: SlackExecutionContext,
  ): Promise<void> | void;
  init?(env: SlackWorkerEnv): Promise<void> | void;
  shutdown?(env: SlackWorkerEnv, ctx: WorkerShutdownContext): Promise<void> | void;
}
