import { parseCronExpression } from "./runtime/cron.ts";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import * as v from "valibot";
import {
  BUNDLED_SKILLS_SNAPSHOT_VERSION,
  validateBundledSkillsSnapshot,
  type BundledSkillsSnapshot,
} from "./ai/skill-snapshot.ts";
import {
  isValidWorkerName,
  MAX_HANDLER_TIMEOUT_MS,
  WORKER_NAME_HINT,
  type SlackWorkerConfig,
} from "./sdk/index.ts";

const NonEmptyTrimmedString = v.pipe(
  v.string(),
  v.check((s) => s.trim().length > 0, "must be a non-empty string"),
);

const NonNegativeSafeInt = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const PositiveSafeInt = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const PositiveTimeoutMs = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(1),
  v.maxValue(MAX_HANDLER_TIMEOUT_MS),
);

const AI_PROVIDER_IDS = [
  "anthropic",
  "chatgpt",
  "openai",
  "google",
  "openai-compatible",
] as const;
export const BUILTIN_AI_PROVIDERS = new Set<string>(AI_PROVIDER_IDS);
const AiProviderIdSchema = v.picklist(AI_PROVIDER_IDS);
const AiApiModeSchema = v.picklist(["responses", "chat"]);

const AiModelConfigSchema = v.strictObject({
  provider: v.optional(NonEmptyTrimmedString),
  model: NonEmptyTrimmedString,
  baseUrl: v.optional(NonEmptyTrimmedString),
  apiKey: v.optional(v.string()),
  headers: v.optional(v.record(v.string(), v.string())),
  apiMode: v.optional(AiApiModeSchema),
  chatgptAccount: v.optional(NonEmptyTrimmedString),
  supportsStructuredOutputs: v.optional(v.boolean()),
});

const AiProviderProfileSchema = v.strictObject({
  provider: AiProviderIdSchema,
  defaultModel: v.optional(NonEmptyTrimmedString),
  baseUrl: v.optional(NonEmptyTrimmedString),
  apiKey: v.optional(v.string()),
  headers: v.optional(v.record(v.string(), v.string())),
  apiMode: v.optional(AiApiModeSchema),
  chatgptAccount: v.optional(NonEmptyTrimmedString),
  supportsStructuredOutputs: v.optional(v.boolean()),
});

const AiMcpStdioServerSchema = v.strictObject({
  transport: v.optional(v.literal("stdio")),
  command: NonEmptyTrimmedString,
  args: v.optional(v.array(v.string())),
  env: v.optional(v.record(v.string(), v.string())),
  cwd: v.optional(NonEmptyTrimmedString),
  enabled: v.optional(v.boolean()),
  required: v.optional(v.boolean()),
  allowedTools: v.optional(v.array(NonEmptyTrimmedString)),
  readOnlyTools: v.optional(v.array(NonEmptyTrimmedString)),
  writeTools: v.optional(v.array(NonEmptyTrimmedString)),
  trustReadOnlyAnnotations: v.optional(v.boolean()),
  initTimeoutMs: v.optional(PositiveTimeoutMs),
});

const AiMcpRemoteServerSchema = v.strictObject({
  transport: v.picklist(["http", "sse"]),
  url: v.pipe(
    NonEmptyTrimmedString,
    v.check((u) => {
      try {
        const parsed = new URL(u);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    }, "must be a valid http(s) URL"),
  ),
  headers: v.optional(v.record(v.string(), v.string())),
  enabled: v.optional(v.boolean()),
  required: v.optional(v.boolean()),
  allowedTools: v.optional(v.array(NonEmptyTrimmedString)),
  readOnlyTools: v.optional(v.array(NonEmptyTrimmedString)),
  writeTools: v.optional(v.array(NonEmptyTrimmedString)),
  trustReadOnlyAnnotations: v.optional(v.boolean()),
  initTimeoutMs: v.optional(PositiveTimeoutMs),
});

const AiMcpServerSchema = v.union([AiMcpStdioServerSchema, AiMcpRemoteServerSchema]);

const AiProvidersRecordSchema = v.pipe(
  v.record(NonEmptyTrimmedString, AiProviderProfileSchema),
  v.check(
    (providers) => Object.keys(providers).every((k) => !BUILTIN_AI_PROVIDERS.has(k)),
    "provider profile names cannot reuse built-in provider IDs (anthropic, chatgpt, openai, google, openai-compatible)",
  ),
);

export const AiConfigSchema = v.strictObject({
  model: v.optional(v.union([NonEmptyTrimmedString, AiModelConfigSchema])),
  system: v.optional(v.string()),
  maxSteps: v.optional(v.pipe(PositiveSafeInt, v.maxValue(50))),
  maxRetries: v.optional(v.pipe(NonNegativeSafeInt, v.maxValue(10))),
  maxOutputTokens: v.optional(PositiveSafeInt),
  timeoutMs: v.optional(PositiveTimeoutMs),
  skills: v.optional(v.array(NonEmptyTrimmedString)),
  mcpServers: v.optional(v.record(NonEmptyTrimmedString, AiMcpServerSchema)),
  providers: v.optional(AiProvidersRecordSchema),
});

const BundledSkillRecordSchema = v.strictObject({
  name: NonEmptyTrimmedString,
  description: NonEmptyTrimmedString,
  content: v.string(),
  disableModelInvocation: v.optional(v.boolean()),
  allowedTools: v.optional(v.array(NonEmptyTrimmedString)),
  files: v.record(v.string(), v.string()),
});

export const BundledSkillsSnapshotSchema = v.pipe(
  v.strictObject({
    version: v.literal(BUNDLED_SKILLS_SNAPSHOT_VERSION),
    skills: v.array(BundledSkillRecordSchema),
    sizeBytes: NonNegativeSafeInt,
  }),
  v.check((snapshot) => {
    try {
      validateBundledSkillsSnapshot(snapshot);
      return true;
    } catch {
      return false;
    }
  }, "invalid bundledSkills snapshot"),
);

const CronExpressionSchema = v.pipe(
  v.string(),
  v.check((expr) => {
    try {
      parseCronExpression(expr);
      return true;
    } catch {
      return false;
    }
  }, "invalid cron expression"),
);

const WorkerConfigSchema = v.strictObject({
  name: v.optional(
    v.pipe(v.string(), v.check(isValidWorkerName, "invalid Worker name. " + WORKER_NAME_HINT)),
  ),
  main: v.optional(NonEmptyTrimmedString),
  defaultAccount: v.optional(NonEmptyTrimmedString),
  vars: v.optional(v.record(v.string(), v.string())),
  retry: v.optional(
    v.strictObject({
      maxRetries: v.optional(NonNegativeSafeInt),
      backoffMs: v.optional(NonNegativeSafeInt),
    }),
  ),
  timeoutMs: v.optional(PositiveTimeoutMs),
  triggers: v.optional(
    v.strictObject({
      crons: v.optional(v.array(CronExpressionSchema)),
    }),
  ),
  ai: v.optional(AiConfigSchema),
});

const InstalledWorkerSchema = v.object({
  name: v.string(),
  sourceDir: v.string(),
  entryFile: v.string(),
  installedAt: v.string(),
  scheduledCrons: v.array(v.string()),
  hasFetch: v.optional(v.boolean()),
  sizeBytes: NonNegativeSafeInt,
  bundleSha256: v.optional(NonEmptyTrimmedString),
  bundledSkills: v.optional(BundledSkillsSnapshotSchema),
  config: WorkerConfigSchema,
});

export type InstalledWorkerMeta = v.InferOutput<typeof InstalledWorkerSchema>;

function isScriptPath(filePath: string): boolean {
  return filePath.endsWith(".ts") || filePath.endsWith(".js") || filePath.endsWith(".mjs");
}

export function canonicalizeFsPath(filePath: string): string {
  const abs = resolve(filePath);
  const suffix: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return suffix.length === 0 ? real : join(real, ...suffix.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) {
        return abs;
      }
      suffix.push(basename(cur));
      cur = parent;
    }
  }
}

export function installationStamp(dir: string): string | undefined {
  const stat = statSync(join(dir, "meta.json"), { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.mtimeNs}`;
}

export function validateInstalledWorkerMeta(
  raw: unknown,
  expectedDirName: string,
  label = "meta.json",
): InstalledWorkerMeta {
  const result = v.safeParse(InstalledWorkerSchema, raw);
  if (!result.success) throw new Error(`${label}: ${result.issues[0]!.message}`);
  const meta = result.output;
  if (
    meta.name !== expectedDirName ||
    meta.config.name !== meta.name ||
    meta.config.main !== "main.js"
  ) {
    throw new Error(label + ": inconsistent installed Worker name or entry");
  }
  return meta;
}

export function readInstalledWorker(dir: string, strict = false) {
  const stamp = installationStamp(dir);
  if (!stamp) return;
  const path = join(dir, "meta.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (strict) throw new Error(`${path}: ${error}`);
    return;
  }
  // A source project can have its own unrelated meta.json.
  if (
    !raw ||
    typeof raw !== "object" ||
    !("entryFile" in raw) ||
    !("installedAt" in raw || ("sourceDir" in raw && "config" in raw))
  )
    return;
  const meta = validateInstalledWorkerMeta(raw, basename(dir), path);
  return { meta, stamp };
}

function readDirConfig(dir: string): SlackWorkerConfig | undefined {
  const path = join(dir, "swkr.jsonc");
  if (!existsSync(path)) return;
  try {
    const result = v.safeParse(WorkerConfigSchema, Bun.JSONC.parse(readFileSync(path, "utf8")));
    if (!result.success) {
      const issue = result.issues[0]!;
      const field = v.getDotPath(issue) ?? "config";
      throw new Error(`invalid ${field}: ${issue.message}`);
    }
    return result.output;
  } catch (err) {
    throw new Error(`${path}: ${err}`);
  }
}

export type WorkerProjectInfo =
  | { kind: "source"; projectDir: string; config?: SlackWorkerConfig }
  | {
      kind: "installed";
      projectDir: string;
      config: SlackWorkerConfig;
      stamp: string;
      bundleSha256?: string;
      bundledSkills?: BundledSkillsSnapshot;
    };

export function findWorkerProject(workerDirOrEntry: string): WorkerProjectInfo {
  const abs = resolve(workerDirOrEntry);
  const stats = statSync(abs, { throwIfNoEntry: false });
  const isFile = stats ? stats.isFile() : isScriptPath(abs);
  const dir = isFile ? dirname(abs) : abs;

  const directConfig = readDirConfig(dir);
  if (directConfig) {
    return { projectDir: dir, config: directConfig, kind: "source" };
  }

  // Check both symlink paths and real paths for an owning swkr.jsonc before reading meta.json.
  const targetCanonical = canonicalizeFsPath(abs);
  const canonicalDir = isFile ? dirname(targetCanonical) : targetCanonical;
  if (isFile && canonicalDir !== dir) {
    const canonicalConfig = readDirConfig(canonicalDir);
    if (canonicalConfig) {
      if (canonicalConfig.main) {
        if (canonicalizeFsPath(resolve(canonicalDir, canonicalConfig.main)) === targetCanonical) {
          return { projectDir: canonicalDir, config: canonicalConfig, kind: "source" };
        }
      } else {
        return { projectDir: canonicalDir, config: canonicalConfig, kind: "source" };
      }
    }
  }
  const walkRoots = [dir];
  if (canonicalDir !== dir) {
    walkRoots.push(canonicalDir);
  }
  for (const startDir of walkRoots) {
    let cur = startDir;
    let prev = "";
    while (cur !== prev) {
      const base = basename(cur);
      if (base === "node_modules") break;
      const ancestorConfig = readDirConfig(cur);
      if (ancestorConfig?.main) {
        const mainCanonical = canonicalizeFsPath(resolve(cur, ancestorConfig.main));
        if (isFile) {
          if (mainCanonical === targetCanonical) {
            return { projectDir: cur, config: ancestorConfig, kind: "source" };
          }
        } else if (
          mainCanonical === targetCanonical ||
          mainCanonical.startsWith(targetCanonical + sep)
        ) {
          return { projectDir: cur, config: ancestorConfig, kind: "source" };
        }
      }
      prev = cur;
      cur = dirname(cur);
    }
  }

  const installation = readInstalledWorker(dir);
  if (installation) {
    return {
      projectDir: dir,
      config: installation.meta.config,
      kind: "installed",
      stamp: installation.stamp,
      bundleSha256: installation.meta.bundleSha256,
      bundledSkills: installation.meta.bundledSkills,
    };
  }
  return { projectDir: dir, config: undefined, kind: "source" };
}

export function suggestWorkerName(
  entryFile: string,
  projectDir: string,
  hasConfig = false,
): string {
  const absEntry = resolve(entryFile);
  const absProject = resolve(projectDir);
  if (hasConfig || canonicalizeFsPath(absProject) !== canonicalizeFsPath(dirname(absEntry))) {
    return basename(absProject);
  }
  const stem = basename(absEntry, extname(absEntry));
  if (stem === "main" || stem === "index") {
    return basename(absProject);
  }
  return stem;
}

export function loadWorkerConfig(workerDirOrEntry: string): SlackWorkerConfig | undefined {
  return findWorkerProject(workerDirOrEntry).config;
}

// Explicit main paths must exist. Installed bundles take precedence only with preferBundle.
export function resolveWorkerEntry(
  workerDir: string,
  opts: { preferBundle?: boolean; config?: SlackWorkerConfig } = {},
): string | null {
  const absDir = resolve(workerDir);
  if (statSync(absDir, { throwIfNoEntry: false })?.isFile()) {
    return absDir;
  }
  if (opts.preferBundle && readInstalledWorker(absDir, true)) {
    const bundle = join(absDir, "main.js");
    return existsSync(bundle) ? bundle : null;
  }
  const project = opts.config
    ? { projectDir: absDir, config: opts.config }
    : findWorkerProject(absDir);
  const config = project.config;

  if (config?.main) {
    const explicit = resolve(project.projectDir, config.main);
    if (!existsSync(explicit)) {
      throw new Error(
        `Configured main entry "${config.main}" does not exist in ${project.projectDir}`,
      );
    }
    return explicit;
  }

  for (const candidate of [join(absDir, "main.ts"), join(absDir, "main.js")]) {
    if (existsSync(candidate)) {
      return resolve(candidate);
    }
  }
  return null;
}
