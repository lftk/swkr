import type { AiProviderProfile, AiWorkerConfig } from "../sdk/index.ts";
import type { BundledSkillsSnapshot } from "./skill-snapshot.ts";

export interface InheritedModelProfileOrigin {
  profileName: string;
  globalProfile?: AiProviderProfile;
}

export interface AiResolvedRuntimeConfig {
  config: AiWorkerConfig;
  inheritedModelOrigin?: InheritedModelProfileOrigin;
  globalSkills?: string[];
  projectSkills?: string[];
  homeDir: string;
  sourceDir?: string;
  isInstalled: boolean;
  bundledSkills?: BundledSkillsSnapshot;
  globalConfigError?: string;
}

const BUILTIN_PROVIDER_NAMES = new Set([
  "anthropic",
  "chatgpt",
  "openai",
  "google",
  "openai-compatible",
]);

/**
 * Detect when a merged config inherits a global `ai.model` object carrying credentials
 * (`apiKey` or `headers`) whose referenced named provider profile was overridden in project config.
 */
export function extractInheritedModelOrigin(
  globalCfg?: AiWorkerConfig,
  projectCfg?: AiWorkerConfig,
): InheritedModelProfileOrigin | undefined {
  if (!globalCfg?.model || projectCfg?.model !== undefined || !projectCfg?.providers) {
    return undefined;
  }
  if (typeof globalCfg.model === "string") return undefined;
  const hasApiKey = globalCfg.model.apiKey !== undefined;
  const hasHeaders =
    globalCfg.model.headers !== undefined && Object.keys(globalCfg.model.headers).length > 0;
  if (!hasApiKey && !hasHeaders) return undefined;

  let profileName = globalCfg.model.provider?.trim();
  if (!profileName) {
    const modelStr = globalCfg.model.model.trim();
    const slashIdx = modelStr.indexOf("/");
    if (slashIdx > 0) {
      profileName = modelStr.slice(0, slashIdx).trim();
    }
  }
  if (!profileName || BUILTIN_PROVIDER_NAMES.has(profileName)) return undefined;
  if (!Object.hasOwn(projectCfg.providers, profileName)) return undefined;

  const globalProfile = globalCfg.providers?.[profileName];
  return {
    profileName,
    ...(globalProfile ? { globalProfile: structuredClone(globalProfile) } : {}),
  };
}

/**
 * Merge global (`~/.swkr/config.json`) and project (`swkr.jsonc`) AI configs.
 * Provider profiles and MCP servers merge by whole-entry replacement per name
 * so credentials from one scope are never spliced onto a URL from another.
 */
export function mergeAiConfigs(
  globalCfg?: AiWorkerConfig,
  projectCfg?: AiWorkerConfig,
): AiWorkerConfig {
  if (!globalCfg && !projectCfg) return {};
  if (!globalCfg) return structuredClone(projectCfg!);
  if (!projectCfg) return structuredClone(globalCfg);

  const providers =
    globalCfg.providers || projectCfg.providers
      ? {
          ...(globalCfg.providers ? structuredClone(globalCfg.providers) : {}),
          ...(projectCfg.providers ? structuredClone(projectCfg.providers) : {}),
        }
      : undefined;

  const mcpServers =
    globalCfg.mcpServers || projectCfg.mcpServers
      ? {
          ...(globalCfg.mcpServers ? structuredClone(globalCfg.mcpServers) : {}),
          ...(projectCfg.mcpServers ? structuredClone(projectCfg.mcpServers) : {}),
        }
      : undefined;

  const skills =
    globalCfg.skills || projectCfg.skills
      ? [...(globalCfg.skills ?? []), ...(projectCfg.skills ?? [])]
      : undefined;

  return {
    ...(globalCfg.model !== undefined ? { model: structuredClone(globalCfg.model) } : {}),
    ...(projectCfg.model !== undefined ? { model: structuredClone(projectCfg.model) } : {}),
    ...(globalCfg.system !== undefined ? { system: globalCfg.system } : {}),
    ...(projectCfg.system !== undefined ? { system: projectCfg.system } : {}),
    ...(globalCfg.maxSteps !== undefined ? { maxSteps: globalCfg.maxSteps } : {}),
    ...(projectCfg.maxSteps !== undefined ? { maxSteps: projectCfg.maxSteps } : {}),
    ...(globalCfg.maxRetries !== undefined ? { maxRetries: globalCfg.maxRetries } : {}),
    ...(projectCfg.maxRetries !== undefined ? { maxRetries: projectCfg.maxRetries } : {}),
    ...(globalCfg.maxOutputTokens !== undefined
      ? { maxOutputTokens: globalCfg.maxOutputTokens }
      : {}),
    ...(projectCfg.maxOutputTokens !== undefined
      ? { maxOutputTokens: projectCfg.maxOutputTokens }
      : {}),
    ...(globalCfg.timeoutMs !== undefined ? { timeoutMs: globalCfg.timeoutMs } : {}),
    ...(projectCfg.timeoutMs !== undefined ? { timeoutMs: projectCfg.timeoutMs } : {}),
    ...(skills ? { skills } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(providers ? { providers } : {}),
  };
}

const INTERPOLATION_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Interpolate `${VAR}` tokens strictly on explicit secret/header/env fields.
 * Lookup order: Worker `env.vars` (secrets over vars), then `process.env`.
 */
export class LocalAiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalAiConfigError";
  }
}

export function interpolateExplicitField(
  raw: string,
  vars: Readonly<Record<string, string | undefined>>,
  fieldLabel: string,
): string {
  return raw.replace(INTERPOLATION_PATTERN, (_match, varName: string) => {
    const val = vars[varName] ?? process.env[varName];
    if (val === undefined) {
      throw new LocalAiConfigError(
        `Missing variable "${varName}" referenced in ${fieldLabel}. Set it via "swkr secret put ${varName}" or environment.`,
      );
    }
    return val;
  });
}

export function interpolateRecordValues(
  record: Record<string, string> | undefined,
  vars: Readonly<Record<string, string | undefined>>,
  fieldPrefix: string,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = interpolateExplicitField(value, vars, `${fieldPrefix}.${key}`);
  }
  return out;
}
