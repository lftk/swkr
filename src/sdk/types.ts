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
  /**
   * Resolved Slack account ID (`defaultAccount` or sole connected account for `init`/`timer`/`scheduled`,
   * always present for `slack` events). `null` when multiple accounts exist with no `defaultAccount`.
   */
  readonly accountId: string | null;
  /** Self user ID for the resolved account, or `null` when unavailable or ambiguous. */
  readonly selfUserId: string | null;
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

export type DbParam = string | number | bigint | boolean | null | Uint8Array;

export interface DbRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface DbPreparedStatement {
  bind(...values: DbParam[]): DbPreparedStatement;
  all<T = Record<string, unknown>>(): Promise<T[]>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<DbRunResult>;
}

export interface DbBinding {
  /** Execute DDL or multi-statement SQL without parameters (e.g. schema initialization or migrations). */
  exec(sql: string): Promise<void>;
  /** Create a parameterized prepared statement (recommended for all reads and writes). */
  prepare(sql: string): DbPreparedStatement;
  /** Execute prepared statements atomically inside a single transaction. */
  batch(statements: DbPreparedStatement[]): Promise<DbRunResult[]>;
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

export type AiProviderId = "anthropic" | "chatgpt" | "openai" | "google" | "openai-compatible";

export type AiApiMode = "responses" | "chat";

export interface AiModelConfig {
  /** Provider ID or named profile from `ai.providers`. */
  provider?: string;
  /** Model identifier (e.g. `"claude-sonnet-5-5"`, `"gpt-4.1"`, `"gemini-2.5-flash"`). */
  model: string;
  /** Optional API base URL (required for `"openai-compatible"`, optional override for others). */
  baseUrl?: string;
  /** Optional API key or `${VAR}` reference; official providers fall back to standard env/secret keys. */
  apiKey?: string;
  /** Optional extra HTTP headers (values support `${VAR}` references). */
  headers?: Record<string, string>;
  /** OpenAI API mode override (`"responses"` default for OpenAI, `"chat"` for chat completions). */
  apiMode?: AiApiMode;
  /** Local account alias from swkr openai login (chatgpt only, defaults to "default"). */
  chatgptAccount?: string;
  /** Whether the target endpoint supports native structured JSON outputs. */
  supportsStructuredOutputs?: boolean;
}

export interface AiProviderProfile {
  provider: AiProviderId;
  defaultModel?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  apiMode?: AiApiMode;
  /** Local account alias from swkr openai login (chatgpt only, defaults to "default"). */
  chatgptAccount?: string;
  supportsStructuredOutputs?: boolean;
}

export interface AiMcpServerCommonConfig {
  enabled?: boolean;
  /** When false, failure to connect degrades gracefully instead of aborting AI calls (default true). */
  required?: boolean;
  /** Optional allowlist of original MCP tool names exposed from this server. */
  allowedTools?: string[];
  /** Explicit original MCP tool names treated as side-effect-free reads (default: all MCP tools are `"write"`). */
  readOnlyTools?: string[];
  /** Explicit original MCP tool names forced to `"write"` (takes precedence over `readOnlyTools` and annotations). */
  writeTools?: string[];
  /** Opt in to trust this server's MCP `annotations.readOnlyHint === true` (default false). */
  trustReadOnlyAnnotations?: boolean;
  /** Optional handshake/initialization timeout in milliseconds (default 15000). */
  initTimeoutMs?: number;
}

export interface AiMcpStdioServerConfig extends AiMcpServerCommonConfig {
  transport?: "stdio";
  command: string;
  args?: string[];
  /** Explicit environment variables for the child process (values support `${VAR}` references). */
  env?: Record<string, string>;
  /** Working directory. Installed Workers require an absolute or `~/` path. */
  cwd?: string;
}

export interface AiMcpRemoteServerConfig extends AiMcpServerCommonConfig {
  transport: "http" | "sse";
  url: string;
  /** HTTP headers (values support `${VAR}` references). */
  headers?: Record<string, string>;
}

export type AiMcpServerConfig = AiMcpStdioServerConfig | AiMcpRemoteServerConfig;

export interface AiWorkerConfig {
  /** Default model (`"provider/model"` or full `AiModelConfig`). */
  model?: string | AiModelConfig;
  /** Default system instructions prepended to AI calls. */
  system?: string;
  /** Default maximum tool-loop steps per run (default 10). */
  maxSteps?: number;
  /** Default maximum model HTTP retries per step (default 2). */
  maxRetries?: number;
  /** Default maximum output tokens per generation. */
  maxOutputTokens?: number;
  /** Default per-AI-call timeout in milliseconds. */
  timeoutMs?: number;
  /** Skill directories or `SKILL.md` paths available to this Worker. */
  skills?: string[];
  /** Named MCP servers (`stdio`, `http`, or `sse`). */
  mcpServers?: Record<string, AiMcpServerConfig>;
  /** Named provider profiles (cannot reuse built-in provider IDs). */
  providers?: Record<string, AiProviderProfile>;
}

export type AiJsonPrimitive = string | number | boolean | null | undefined;
export type AiJsonValue =
  | AiJsonPrimitive
  | readonly AiJsonValue[]
  | { readonly [key: string]: AiJsonValue };

export interface AiJsonSchema {
  $schema?: string;
  $id?: string;
  $ref?: string;
  $defs?: Readonly<Record<string, AiJsonSchema>>;
  definitions?: Readonly<Record<string, AiJsonSchema>>;
  type?: string | readonly string[];
  title?: string;
  description?: string;
  properties?: Readonly<Record<string, AiJsonSchema>>;
  required?: readonly string[];
  items?: AiJsonSchema | readonly AiJsonSchema[];
  enum?: readonly AiJsonValue[];
  const?: AiJsonValue;
  additionalProperties?: boolean | AiJsonSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  anyOf?: readonly AiJsonSchema[];
  oneOf?: readonly AiJsonSchema[];
  allOf?: readonly AiJsonSchema[];
  readonly "~standard"?: never;
  [key: string]: AiJsonValue;
}

export interface AiSchemaNode<T = unknown, Opt extends boolean = boolean> {
  readonly _type?: () => T;
  readonly _optional?: () => Opt;
  describe(description: string): AiSchemaNode<T, Opt>;
  optional(): AiSchemaNode<T, true>;
}

export interface AiStringSchema<Opt extends boolean = false> extends AiSchemaNode<string, Opt> {
  min(length: number): AiStringSchema<Opt>;
  max(length: number): AiStringSchema<Opt>;
  describe(description: string): AiStringSchema<Opt>;
  optional(): AiStringSchema<true>;
}

export interface AiNumberSchema<Opt extends boolean = false> extends AiSchemaNode<number, Opt> {
  min(value: number): AiNumberSchema<Opt>;
  max(value: number): AiNumberSchema<Opt>;
  describe(description: string): AiNumberSchema<Opt>;
  optional(): AiNumberSchema<true>;
}

export interface AiBooleanSchema<Opt extends boolean = false> extends AiSchemaNode<boolean, Opt> {
  describe(description: string): AiBooleanSchema<Opt>;
  optional(): AiBooleanSchema<true>;
}

export interface AiEnumSchema<T extends string, Opt extends boolean = false>
  extends AiSchemaNode<T, Opt> {
  describe(description: string): AiEnumSchema<T, Opt>;
  optional(): AiEnumSchema<T, true>;
}

export interface AiArraySchema<Item, Opt extends boolean = false>
  extends AiSchemaNode<Item[], Opt> {
  min(length: number): AiArraySchema<Item, Opt>;
  max(length: number): AiArraySchema<Item, Opt>;
  describe(description: string): AiArraySchema<Item, Opt>;
  optional(): AiArraySchema<Item, true>;
}

export interface AiObjectSchema<Shape extends AiSchemaShape, Opt extends boolean = false>
  extends AiSchemaNode<InferAiSchemaShape<Shape>, Opt> {
  describe(description: string): AiObjectSchema<Shape, Opt>;
  optional(): AiObjectSchema<Shape, true>;
}

export type AiSchemaShape = Record<string, AiSchemaNode<unknown, boolean>>;

type InferAiSchemaNode<S> = S extends AiSchemaNode<infer T, boolean> ? T : unknown;

type OptionalAiShapeKeys<Shape extends AiSchemaShape> = {
  [K in keyof Shape]: Shape[K] extends AiSchemaNode<unknown, true> ? K : never;
}[keyof Shape];

type RequiredAiShapeKeys<Shape extends AiSchemaShape> = Exclude<
  keyof Shape,
  OptionalAiShapeKeys<Shape>
>;

export type InferAiSchemaShape<Shape extends AiSchemaShape> = string extends keyof Shape
  ? Record<string, unknown>
  : {
      [K in RequiredAiShapeKeys<Shape>]: InferAiSchemaNode<Shape[K]>;
    } & {
      [K in OptionalAiShapeKeys<Shape>]?: InferAiSchemaNode<Shape[K]>;
    };

export type InferAiBuilderInput<R> = [R] extends [never]
  ? Record<string, unknown>
  : R extends AiObjectSchema<infer Shape, boolean>
    ? InferAiSchemaShape<Shape>
    : R extends AiSchemaShape
      ? InferAiSchemaShape<R>
      : Record<string, unknown>;

export interface AiSchemaBuilder {
  string(): AiStringSchema<false>;
  number(): AiNumberSchema<false>;
  int(): AiNumberSchema<false>;
  boolean(): AiBooleanSchema<false>;
  enum<const Values extends readonly [string, ...string[]]>(
    values: Values,
  ): AiEnumSchema<Values[number], false>;
  array<Item extends AiSchemaNode<unknown, false>>(
    item: Item,
  ): AiArraySchema<InferAiSchemaNode<Item>, false>;
  object<Shape extends AiSchemaShape>(shape: Shape): AiObjectSchema<Shape, false>;
}

/** Standard Schema V1 compatible interface (e.g. Zod v4, Valibot, ArkType). */
export interface AiStandardSchema<TOutput = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => unknown;
    readonly types?: {
      readonly input: unknown;
      readonly output: TOutput;
    };
  };
}

export type AiToolInputSchema<TInput = Record<string, unknown>> =
  | ((s: AiSchemaBuilder) => AiSchemaShape | AiObjectSchema<any, false>)
  | AiSchemaShape
  | AiObjectSchema<any, false>
  | AiStandardSchema<TInput>
  | AiJsonSchema;

export interface AiToolExecutionContext {
  readonly signal: AbortSignal;
}

export interface AiToolDefinition<TInput = Record<string, unknown>, TOutput = unknown> {
  description: string;
  /** Optional input schema: `(s) => ({ ... })`, Standard Schema (e.g. Zod), or JSON Schema. */
  input?: AiToolInputSchema<TInput>;
  execute: (input: TInput, ctx: AiToolExecutionContext) => Promise<TOutput> | TOutput;
}

export interface AiSlackToolsScope {
  /** Fixed Slack account ID for all tool calls (never chosen by the model). */
  accountId?: string;
  /** Optional channel ID allowlist enforced on every Slack tool call and filtered result. */
  channels?: string[];
}

export type AiSlackToolsOption = boolean | AiSlackToolsScope;

export type AiPinnedSkillRef =
  | string
  | {
      name: string;
      /** Restrict where the pinned skill may resolve from (`"project"` matches bundled/project only). */
      source?: "project" | "global" | "any";
    };

export interface AiSkillsSelection {
  /** Discoverable skills exposed via `<available_skills>` + `load_skill` / `read_skill_file`. */
  discover?: boolean | string[];
  /** Deterministically pinned skills whose full instructions are injected directly into system instructions. */
  pin?: AiPinnedSkillRef[];
}

export type AiSkillsOption = false | true | string[] | AiSkillsSelection;

export interface AiMcpServerCallGrant {
  /** Narrow exposed tools to this subset of original MCP tool names. */
  tools?: string[];
}

export type AiMcpServersOption =
  | false
  | true
  | string[]
  | Record<string, AiMcpServerConfig | AiMcpServerCallGrant>;

export interface AiMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AiSkillSummary {
  name: string;
  description: string;
  source: "bundled" | "project" | "global" | "configured";
  disableModelInvocation?: boolean;
}

export interface AiToolCallRecord {
  toolName: string;
  input: unknown;
  output?: unknown;
  isError?: boolean;
}

export interface AiUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AiRunOptions {
  /** Override default model (`"provider/model"` or full `AiModelConfig`). */
  model?: string | AiModelConfig;
  /** System instructions. */
  system?: string;
  /** Single-turn user prompt (mutually exclusive with `messages`). */
  prompt?: string;
  /** Multi-turn conversation messages (mutually exclusive with `prompt`). */
  messages?: AiMessage[];
  /** Custom Worker-defined tools available to the agent loop. */
  tools?: Record<string, AiToolDefinition<any, any>>;
  /** Scoped built-in Slack tools bound to a Worker-fixed account (default `false`). */
  slackTools?: AiSlackToolsOption;
  /** Skills to pin or make discoverable (default `false`). */
  skills?: AiSkillsOption;
  /** Authorized MCP servers to expose to this run (default `false`). */
  mcpServers?: AiMcpServersOption;
  /** Maximum tool-calling steps (default from config or 10). */
  maxSteps?: number;
  /** Maximum model HTTP retries per step (default from config or 2). */
  maxRetries?: number;
  /** Sampling temperature. */
  temperature?: number;
  /** Maximum output tokens per generation. */
  maxOutputTokens?: number;
  /** Per-call execution timeout in milliseconds (bounded by active handler signal). */
  timeoutMs?: number;
  /**
   * Abort the generation immediately via `AbortController.abort()` when any write tool throws or
   * returns `isError: true` (default `true`). Setting `false` only suppresses immediate abort of
   * already in-flight operations; subsequent writes in the run are still locked out and the call
   * still rejects so partial side effects are never silently masked.
   */
  abortOnWriteToolError?: boolean;
  /** Optional abort signal (automatically linked with active handler `ctx.signal`). */
  signal?: AbortSignal;
}

export interface AiRunResult {
  text: string;
  finishReason: string;
  steps: number;
  toolCalls: AiToolCallRecord[];
  usage: AiUsage;
}

export interface AiBinding {
  /** Zero-dependency schema builder for custom tool inputs (property-order-independent when passed directly). */
  readonly schema: AiSchemaBuilder;
  /** Run an AI agent loop with optional tools, skills, and MCP servers. */
  run(options: AiRunOptions): Promise<AiRunResult>;
  /** Define a typed custom tool with a schema builder callback, direct `env.ai.schema` value, Standard Schema (e.g. Zod), JSON Schema, or no input. */
  tool<R extends AiSchemaShape | AiObjectSchema<any, false>, TOutput = unknown>(def: {
    description: string;
    input: (s: AiSchemaBuilder) => R;
    execute: (
      input: InferAiBuilderInput<NoInfer<R>>,
      ctx: AiToolExecutionContext,
    ) => Promise<TOutput> | TOutput;
  }): AiToolDefinition<InferAiBuilderInput<R>, TOutput>;
  tool<Shape extends AiSchemaShape, TOutput = unknown>(def: {
    description: string;
    input: Shape | AiObjectSchema<Shape, false>;
    execute: (
      input: InferAiSchemaShape<NoInfer<Shape>>,
      ctx: AiToolExecutionContext,
    ) => Promise<TOutput> | TOutput;
  }): AiToolDefinition<InferAiSchemaShape<Shape>, TOutput>;
  tool<TInput, TOutput = unknown>(def: {
    description: string;
    input: AiStandardSchema<TInput>;
    execute: (input: TInput, ctx: AiToolExecutionContext) => Promise<TOutput> | TOutput;
  }): AiToolDefinition<TInput, TOutput>;
  tool<TInput = Record<string, unknown>, TOutput = unknown>(def: {
    description: string;
    input: AiJsonSchema;
    execute: (input: TInput, ctx: AiToolExecutionContext) => Promise<TOutput> | TOutput;
  }): AiToolDefinition<TInput, TOutput>;
  tool<TOutput = unknown>(def: {
    description: string;
    input?: undefined;
    execute: (
      input: Record<string, never>,
      ctx: AiToolExecutionContext,
    ) => Promise<TOutput> | TOutput;
  }): AiToolDefinition<Record<string, never>, TOutput>;
  /** List discovered Agent Skills available to this Worker. */
  listSkills(): Promise<AiSkillSummary[]>;
  /** List configured MCP server names and their currently discovered original tool names. */
  listMcpTools(serverNames?: string[]): Promise<Record<string, string[]>>;
}

export interface SlackWorkerEnv {
  workerName: string;
  /** Merged environment variables from `swkr.jsonc` (`vars`) and stored `swkr secret` values. */
  vars: Readonly<SlackWorkerVars>;
  slack: SlackBinding;
  kv: KvBinding;
  db: DbBinding;
  timers: TimersBinding;
  log: LogBinding;
  ai: AiBinding;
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
  /** Handler timeout in milliseconds for `slack`, `timer`, `scheduled`, and `fetch` calls (default 60000). */
  timeoutMs?: number;
  /** Optional AI provider, skill, and MCP server configuration for `env.ai`. */
  ai?: AiWorkerConfig;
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
  fetch?(
    request: Request,
    env: SlackWorkerEnv,
    ctx: SlackExecutionContext,
  ): Promise<Response> | Response;
  init?(env: SlackWorkerEnv, ctx: SlackExecutionContext): Promise<void> | void;
  shutdown?(env: SlackWorkerEnv, ctx: WorkerShutdownContext): Promise<void> | void;
}
