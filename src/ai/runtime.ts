import {
  AISDKError,
  APICallError,
  isStepCount,
  RetryError,
  tool,
  ToolLoopAgent,
  type ToolSet,
} from "ai";
import { MAX_HANDLER_TIMEOUT_MS } from "../sdk/manifest.ts";
import type {
  AiBinding,
  AiRunOptions,
  AiRunResult,
  AiSkillSummary,
  AiToolCallRecord,
  AiToolDefinition,
  AiUsage,
  SlackBinding,
} from "../sdk/index.ts";
import { LocalAiConfigError, type AiResolvedRuntimeConfig } from "./config-merge.ts";
import { McpClientPool, type WorkerStdioBridge } from "./mcp.ts";
import { resolveLanguageModel } from "./provider.ts";
import { aiSchemaBuilder, resolveToolInputSchema } from "./tool-schema.ts";
import { SkillManager } from "./skills.ts";
import { buildScopedSlackTools } from "./slack-tools.ts";

const DEFAULT_MAX_STEPS = 10;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_AI_CALL_TIMEOUT_MS = 60_000;
const MAX_ALLOWED_STEPS = 50;
const MAX_ALLOWED_RETRIES = 10;

export interface WorkerAiRuntimeDeps {
  runtimeConfig: AiResolvedRuntimeConfig;
  defaultAccount?: string;
  getVars: () => Readonly<Record<string, string | undefined>>;
  getActiveCallContext: () => {
    callId: string;
    signal: AbortSignal;
    accountId?: string;
  } | null;
  runWithRpcSignal: <T>(signal: AbortSignal, fn: () => Promise<T>) => Promise<T>;
  markExternalEffect: () => Promise<void>;
  resolveSlackAccount?: (requested?: string) => Promise<string>;
  slack: SlackBinding;
  stdioBridge: WorkerStdioBridge;
  logWarn: (message: string) => void;
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => {
      release = r;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function isMcpErrorOutput(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    "isError" in output &&
    (output as { isError?: unknown }).isError === true
  );
}

function validateNumericOption(
  value: number | undefined,
  name: string,
  min: number,
  max: number,
): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid env.ai option "${name}": expected integer between ${min} and ${max}`);
  }
}

function extractToolCalls(steps: ReadonlyArray<Record<string, unknown>>): AiToolCallRecord[] {
  const records: AiToolCallRecord[] = [];
  for (const step of steps) {
    const calls = (step.toolCalls ?? []) as Array<{
      toolCallId?: string;
      toolName: string;
      input: unknown;
    }>;
    const results = (step.toolResults ?? []) as Array<{
      toolCallId?: string;
      toolName: string;
      output: unknown;
    }>;
    const contentParts = (step.content ?? []) as Array<{
      type?: string;
      toolCallId?: string;
      toolName?: string;
      error?: unknown;
    }>;

    const resultById = new Map<string, { output: unknown; isError: boolean }>();
    for (const r of results) {
      if (r.toolCallId) {
        resultById.set(r.toolCallId, {
          output: r.output,
          isError: isMcpErrorOutput(r.output),
        });
      }
    }
    for (const part of contentParts) {
      if (part.type === "tool-error" && part.toolCallId && !resultById.has(part.toolCallId)) {
        resultById.set(part.toolCallId, {
          output: { error: "tool execution error" },
          isError: true,
        });
      }
    }
    for (const c of calls) {
      const matched = c.toolCallId ? resultById.get(c.toolCallId) : undefined;
      records.push({
        toolName: c.toolName,
        input: c.input,
        ...(matched ? { output: matched.output, isError: matched.isError } : {}),
      });
    }
  }
  return records;
}

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_ERR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,48}$/;

function extractSafeRequestId(headers?: Record<string, string>): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  for (const [key, val] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      (lower === "x-request-id" || lower === "request-id" || lower === "anthropic-request-id") &&
      typeof val === "string"
    ) {
      const trimmed = val.trim();
      if (SAFE_REQUEST_ID_PATTERN.test(trimmed)) return trimmed;
    }
  }
  return undefined;
}

function findControlledLocalError(err: unknown, depth = 0): LocalAiConfigError | null {
  if (depth > 4 || !err || typeof err !== "object") return null;
  if (err instanceof LocalAiConfigError) return err;
  if (RetryError.isInstance(err)) {
    return findControlledLocalError(err.lastError, depth + 1);
  }
  const cause = (err as { cause?: unknown }).cause;
  return cause ? findControlledLocalError(cause, depth + 1) : null;
}

function sanitizeModelRunError(err: unknown, providerName: string): Error {
  const controlled = findControlledLocalError(err);
  if (controlled) return controlled;

  const target = RetryError.isInstance(err) ? (err.lastError ?? err) : err;

  if (APICallError.isInstance(target)) {
    const parts: string[] = ["APICallError"];
    const status = typeof target.statusCode === "number" ? target.statusCode : undefined;
    if (status !== undefined) parts.push(`status=${status}`);
    if (typeof target.isRetryable === "boolean") parts.push(`retryable=${target.isRetryable}`);
    const reqId = extractSafeRequestId(target.responseHeaders);
    if (reqId) parts.push(`requestId=${reqId}`);
    const safeErr = new Error(
      `AI provider "${providerName}" request failed (${parts.join(" ")})`,
    ) as Error & {
      provider?: string;
      statusCode?: number;
      isRetryable?: boolean;
      requestId?: string;
    };
    safeErr.provider = providerName;
    if (status !== undefined) safeErr.statusCode = status;
    if (typeof target.isRetryable === "boolean") safeErr.isRetryable = target.isRetryable;
    if (reqId) safeErr.requestId = reqId;
    return safeErr;
  }

  if (RetryError.isInstance(err)) {
    const errName = target instanceof Error && target.name ? target.name : "Error";
    const rawCode = (target as { code?: unknown } | null)?.code;
    const code =
      typeof rawCode === "string" && SAFE_ERR_CODE_PATTERN.test(rawCode) ? ` code=${rawCode}` : "";
    return new Error(`AI provider "${providerName}" failed after retries (${errName}${code})`);
  }

  if (AISDKError.isInstance(err)) {
    return new Error(`AI provider "${providerName}" error (${err.name})`);
  }

  const errName = err instanceof Error && err.name ? err.name : "Error";
  const rawCode = (err as { code?: unknown } | null)?.code;
  const code =
    typeof rawCode === "string" && SAFE_ERR_CODE_PATTERN.test(rawCode) ? ` code=${rawCode}` : "";
  return new Error(`AI provider "${providerName}" error (${errName}${code})`);
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  toAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(toAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      promise.catch(() => {});
      reject(toAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function normalizeUsage(raw: unknown): AiUsage {
  if (!raw || typeof raw !== "object") return {};
  const u = raw as {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  return {
    ...(typeof u.inputTokens === "number" ? { inputTokens: u.inputTokens } : {}),
    ...(typeof u.outputTokens === "number" ? { outputTokens: u.outputTokens } : {}),
    ...(typeof u.totalTokens === "number" ? { totalTokens: u.totalTokens } : {}),
  };
}

export class WorkerAiRuntime implements AiBinding {
  private readonly skillManager: SkillManager;
  private readonly mcpPool: McpClientPool;
  private closed = false;

  constructor(private readonly deps: WorkerAiRuntimeDeps) {
    this.skillManager = new SkillManager(deps.runtimeConfig, deps.logWarn);
    this.mcpPool = new McpClientPool(
      deps.runtimeConfig.config.mcpServers ?? {},
      deps.getVars,
      deps.stdioBridge,
      deps.logWarn,
    );
  }

  async listSkills(): Promise<AiSkillSummary[]> {
    this.assertReady();
    this.requireActiveCall();
    return this.skillManager.listSkills();
  }

  async listMcpTools(serverNames?: string[]): Promise<Record<string, string[]>> {
    this.assertReady();
    const active = this.requireActiveCall();
    return this.mcpPool.listTools(serverNames, active.signal);
  }

  readonly schema = aiSchemaBuilder;
  tool = ((def: AiToolDefinition<any, any>) => def) as AiBinding["tool"];

  async run(options: AiRunOptions): Promise<AiRunResult> {
    return this.executeRun(options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.mcpPool.closeAll();
  }

  private assertReady(): void {
    if (this.closed) {
      throw new Error("Worker AI runtime is closed");
    }
    if (this.deps.runtimeConfig.globalConfigError) {
      throw new Error(`Invalid global AI config: ${this.deps.runtimeConfig.globalConfigError}`);
    }
  }

  private requireActiveCall() {
    const ctx = this.deps.getActiveCallContext();
    if (!ctx) {
      throw new Error("env.ai cannot be called outside an active Worker call");
    }
    ctx.signal.throwIfAborted();
    return ctx;
  }

  private async executeRun(options: AiRunOptions): Promise<AiRunResult> {
    this.assertReady();
    const active = this.requireActiveCall();

    const hasPrompt = options.prompt !== undefined;
    const hasMessages = options.messages !== undefined;
    if (hasPrompt === hasMessages) {
      throw new Error('Specify exactly one of "prompt" or "messages" in env.ai call.');
    }
    if (options.messages) {
      for (const msg of options.messages) {
        if (msg.role !== "user" && msg.role !== "assistant") {
          throw new Error(
            `Unsupported message role "${String((msg as { role?: unknown }).role)}". Use "system" option for system instructions and "user" / "assistant" in messages.`,
          );
        }
      }
    }

    validateNumericOption(options.maxSteps, "maxSteps", 1, MAX_ALLOWED_STEPS);
    validateNumericOption(options.maxRetries, "maxRetries", 0, MAX_ALLOWED_RETRIES);
    validateNumericOption(options.maxOutputTokens, "maxOutputTokens", 1, 1_000_000);
    validateNumericOption(options.timeoutMs, "timeoutMs", 1, MAX_HANDLER_TIMEOUT_MS);

    const baseCfg = this.deps.runtimeConfig.config;
    if (options.model === null) {
      throw new LocalAiConfigError(
        'Invalid AI model: "model" must be a non-empty string or model config object.',
      );
    }
    const useInheritedModel = options.model === undefined;
    const resolvedModel = resolveLanguageModel({
      homeDir: this.deps.runtimeConfig.homeDir,
      modelSpec: useInheritedModel ? baseCfg.model : options.model,
      providers: baseCfg.providers,
      ...(useInheritedModel && this.deps.runtimeConfig.inheritedModelOrigin
        ? { inheritedModelOrigin: this.deps.runtimeConfig.inheritedModelOrigin }
        : {}),
      vars: this.deps.getVars(),
    });

    const usesPlan = resolvedModel.providerId === "chatgpt";
    const timeoutMs = options.timeoutMs ?? baseCfg.timeoutMs ?? DEFAULT_AI_CALL_TIMEOUT_MS;
    const deadlineAt = performance.now() + timeoutMs;
    const deadlineTimeoutError = new Error(`env.ai.run timed out after ${timeoutMs}ms (ai.timeoutMs)`);
    const runAbort = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    const signals: AbortSignal[] = [active.signal, runAbort.signal, deadline];
    if (options.signal) signals.push(options.signal);
    const combinedSignal = AbortSignal.any(signals);
    combinedSignal.throwIfAborted();

    const abortOnWriteToolError = options.abortOnWriteToolError ?? true;
    const writeMutex = new AsyncMutex();
    let writeFailure: Error | null = null;
    let hasWriteTool = false;

    const isDeadlineExceeded = (): boolean => deadline.aborted || performance.now() >= deadlineAt;
    const triggerDeadlineAbortIfExpired = (): boolean => {
      if (!isDeadlineExceeded()) return false;
      // Synchronously abort runAbort when monotonic clock passes deadlineAt (e.g. after sync JS block)
      // so the AI SDK loop and any pending step checks stop immediately without issuing another model call.
      if (!runAbort.signal.aborted) {
        runAbort.abort(deadlineTimeoutError);
      }
      return true;
    };
    const isAbortedOrExpired = (): boolean => {
      if (triggerDeadlineAbortIfExpired()) return true;
      return combinedSignal.aborted;
    };

    const toAbortError = (): Error => {
      if (writeFailure && writeFailure !== deadline.reason && writeFailure !== deadlineTimeoutError) {
        return writeFailure;
      }
      if (triggerDeadlineAbortIfExpired()) {
        if (
          !combinedSignal.aborted ||
          combinedSignal.reason === deadline.reason ||
          combinedSignal.reason === deadlineTimeoutError
        ) {
          return deadlineTimeoutError;
        }
      }
      if (combinedSignal.reason instanceof Error) return combinedSignal.reason;
      return new Error("env.ai.run aborted");
    };

    const failWriteRun = (err: Error): never => {
      if (!writeFailure) writeFailure = err;
      if (abortOnWriteToolError && !runAbort.signal.aborted) {
        runAbort.abort(err);
      }
      throw err;
    };

    const wrapWriteExecutor = <TInput, TRes>(
      toolName: string,
      isSlackWrite: boolean,
      exec: (input: TInput, signal: AbortSignal) => Promise<TRes>,
    ) => {
      return async (input: TInput): Promise<TRes> => {
        return writeMutex.run<TRes>(async () => {
          if (writeFailure) {
            throw writeFailure;
          }
          if (isAbortedOrExpired()) throw toAbortError();
          if (!isSlackWrite) {
            await raceWithSignal(this.deps.markExternalEffect(), combinedSignal, toAbortError);
            if (writeFailure) throw writeFailure;
            if (isAbortedOrExpired()) throw toAbortError();
          }
          try {
            const result = await raceWithSignal(
              this.deps.runWithRpcSignal(combinedSignal, () => exec(input, combinedSignal)),
              combinedSignal,
              toAbortError,
            );
            if (isAbortedOrExpired()) {
              throw toAbortError();
            }
            if (isMcpErrorOutput(result)) {
              // Do not echo raw potentially sensitive MCP error payloads into error stacks/logs.
              return failWriteRun(
                new Error(`Write tool "${toolName}" failed (MCP returned isError=true)`),
              );
            }
            return result;
          } catch (err) {
            if (isAbortedOrExpired() && !writeFailure) {
              throw toAbortError();
            }
            const error =
              err instanceof Error
                ? err
                : new Error(`Write tool "${toolName}" failed`);
            return failWriteRun(error);
          }
        });
      };
    };

    const mergedTools: ToolSet = {};
    const registerTool = (name: string, definition: ToolSet[string]) => {
      if (name in mergedTools) {
        throw new LocalAiConfigError(
          `Duplicate AI tool name "${name}" across tools/skills/slackTools/mcpServers`,
        );
      }
      mergedTools[name] = usesPlan ? {
        ...definition,
        providerOptions: {
          openai: { namespace: { name: "swkr", description: "Tools provided by this Slack Worker" } },
        },
      } as ToolSet[string] : definition;
    };

    let mcpCleanup: (() => Promise<void>) | undefined;
    try {
      // 1. Custom Worker-defined tools (serialized with Host side-effect guard; validated inputs).
      if (options.tools) {
        for (const [name, def] of Object.entries(options.tools) as Array<
          [string, AiToolDefinition<unknown, unknown>]
        >) {
          if (isAbortedOrExpired()) throw toAbortError();
          const validatedInputSchema = resolveToolInputSchema(def.input);
          if (isAbortedOrExpired()) throw toAbortError();
          hasWriteTool = true;
          registerTool(
            name,
            tool({
              description: def.description,
              inputSchema: validatedInputSchema,
              execute: wrapWriteExecutor(name, false, async (input, signal) =>
                def.execute(input, { signal }),
              ),
            }),
          );
        }
      }

      // 2. Built-in Slack tools (default false).
      if (options.slackTools) {
        if (isAbortedOrExpired()) throw toAbortError();
        const slackScope = options.slackTools === true ? {} : options.slackTools;
        const slackEntries = await raceWithSignal(
          this.deps.runWithRpcSignal(combinedSignal, () =>
            buildScopedSlackTools({
              slack: this.deps.slack,
              scope: slackScope,
              eventAccountId: active.accountId,
              defaultAccount: this.deps.defaultAccount,
              resolveAccount: this.deps.resolveSlackAccount,
            }),
          ),
          combinedSignal,
          toAbortError,
        );
        for (const entry of slackEntries) {
          if (entry.effect === "write") {
            hasWriteTool = true;
            const origExec = entry.tool.execute as (input: unknown) => Promise<unknown>;
            registerTool(entry.modelToolName, {
              ...entry.tool,
              execute: wrapWriteExecutor(entry.modelToolName, entry.isSlackWrite, (input) =>
                origExec(input),
              ),
            } as unknown as ToolSet[string]);
          } else {
            const origExec = entry.tool.execute as (input: unknown) => Promise<unknown>;
            registerTool(entry.modelToolName, {
              ...entry.tool,
              execute: async (input: unknown) => {
                if (writeFailure) throw writeFailure;
                if (combinedSignal.aborted) throw toAbortError();
                const out = await raceWithSignal(
                  this.deps.runWithRpcSignal(combinedSignal, () => origExec(input)),
                  combinedSignal,
                  toAbortError,
                );
                if (combinedSignal.aborted) throw toAbortError();
                return out;
              },
            } as unknown as ToolSet[string]);
          }
        }
      }

      // 3. Skills (default false; supports deterministic pin and/or progressive discover).
      if (isAbortedOrExpired()) throw toAbortError();
      const preparedSkills = await raceWithSignal(
        this.skillManager.prepareForRun(options.skills),
        combinedSignal,
        toAbortError,
      );
      for (const [name, skillTool] of Object.entries(preparedSkills.tools)) {
        registerTool(name, skillTool);
      }

      // 4. MCP servers (default false).
      if (isAbortedOrExpired()) throw toAbortError();
      const mcpResolved = await raceWithSignal(
        this.mcpPool.resolveToolsForRun(options.mcpServers, combinedSignal),
        combinedSignal,
        toAbortError,
      );
      mcpCleanup = mcpResolved.cleanup;

      for (const entry of mcpResolved.tools) {
        if (entry.effect === "write") {
          hasWriteTool = true;
          const origExec = entry.tool.execute as (
            input: unknown,
            execOpts?: { abortSignal?: AbortSignal },
          ) => Promise<unknown>;
          registerTool(entry.modelToolName, {
            ...entry.tool,
            execute: wrapWriteExecutor(entry.modelToolName, false, (input, signal) =>
              origExec(input, { abortSignal: signal }),
            ),
          } as unknown as ToolSet[string]);
        } else {
          const origExec = entry.tool.execute as (
            input: unknown,
            execOpts?: { abortSignal?: AbortSignal },
          ) => Promise<unknown>;
          registerTool(entry.modelToolName, {
            ...entry.tool,
            execute: async (input: unknown) => {
              if (writeFailure) throw writeFailure;
              if (combinedSignal.aborted) throw toAbortError();
              const out = await raceWithSignal(
                origExec(input, { abortSignal: combinedSignal }),
                combinedSignal,
                toAbortError,
              );
              if (combinedSignal.aborted) throw toAbortError();
              return out;
            },
          } as unknown as ToolSet[string]);
        }
      }

      const instructionSegments = [
        baseCfg.system,
        options.system,
        preparedSkills.instructionsAddendum,
      ].filter((s): s is string => typeof s === "string" && s.trim().length > 0);
      const instructions =
        instructionSegments.length > 0 ? instructionSegments.join("\n\n") : undefined;

      const maxSteps = options.maxSteps ?? baseCfg.maxSteps ?? DEFAULT_MAX_STEPS;
      const maxRetries = options.maxRetries ?? baseCfg.maxRetries ?? DEFAULT_MAX_RETRIES;
      const maxOutputTokens = options.maxOutputTokens ?? baseCfg.maxOutputTokens;

      if (usesPlan && (maxOutputTokens !== undefined || options.temperature !== undefined)) {
        this.deps.logWarn("ChatGPT plan requests ignore maxOutputTokens and temperature.");
      }
      const agent = new ToolLoopAgent({
        model: resolvedModel.model,
        ...(instructions ? { instructions } : {}),
        ...(Object.keys(mergedTools).length > 0 ? { tools: mergedTools } : {}),
        stopWhen: [isStepCount(maxSteps), () => isAbortedOrExpired()],
        maxRetries,
        ...(usesPlan ? { providerOptions: { openai: { store: false, systemMessageMode: "developer" } } } : {}),
        ...(!usesPlan && maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(!usesPlan && options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(hasWriteTool ? { toolCallConcurrency: 1 } : {}),
      });

      const generateInput = hasPrompt
        ? { prompt: options.prompt!, abortSignal: combinedSignal }
        : { messages: options.messages!, abortSignal: combinedSignal };

      if (isAbortedOrExpired()) {
        throw toAbortError();
      }

      let result;
      try {
        result = await raceWithSignal(agent.generate(generateInput), combinedSignal, toAbortError);
      } catch (genErr) {
        if (writeFailure && writeFailure !== deadline.reason) throw writeFailure;
        if (isAbortedOrExpired()) throw toAbortError();
        throw sanitizeModelRunError(genErr, resolvedModel.providerName);
      }

      if (writeFailure) {
        throw writeFailure;
      }
      if (isAbortedOrExpired()) {
        throw toAbortError();
      }

      // Run MCP cleanup within the remaining caller budget; if cleanup exceeds the deadline
      // or the caller aborts during cleanup, reject promptly while cleanup completes in background.
      if (mcpCleanup) {
        const cleanupFn = mcpCleanup;
        mcpCleanup = undefined;
        const cleanupTask = cleanupFn().catch(() => {});
        const remainingMs = Math.max(0, Math.ceil(deadlineAt - performance.now()));
        if (remainingMs === 0 || isAbortedOrExpired()) {
          throw toAbortError();
        }
        const cleanupSignal = AbortSignal.any([combinedSignal, AbortSignal.timeout(remainingMs)]);
        await raceWithSignal(cleanupTask, cleanupSignal, toAbortError);
        if (writeFailure) throw writeFailure;
        if (isAbortedOrExpired()) throw toAbortError();
      }

      const stepsArr = (result.steps ?? []) as unknown as Array<Record<string, unknown>>;
      const toolCalls = extractToolCalls(stepsArr);

      return {
        text: result.text ?? "",
        finishReason: String(result.finishReason ?? "unknown"),
        steps: stepsArr.length,
        toolCalls,
        usage: normalizeUsage(result.totalUsage ?? result.usage),
      };
    } catch (err) {
      if (writeFailure && writeFailure !== deadline.reason) throw writeFailure;
      if (isAbortedOrExpired()) {
        throw toAbortError();
      }
      throw err;
    } finally {
      if (mcpCleanup) {
        const cleanupTask = mcpCleanup().catch(() => {});
        const remainingMs = Math.max(0, Math.ceil(deadlineAt - performance.now()));
        if (remainingMs > 0 && !combinedSignal.aborted) {
          const errCleanupSignal = AbortSignal.any([
            combinedSignal,
            AbortSignal.timeout(remainingMs),
          ]);
          await raceWithSignal(cleanupTask, errCleanupSignal, toAbortError).catch(() => {});
        }
      }
    }
  }
}
