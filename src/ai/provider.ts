import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type {
  AiApiMode,
  AiModelConfig,
  AiProviderId,
  AiProviderProfile,
} from "../sdk/index.ts";
import { BUILTIN_AI_PROVIDERS } from "../worker-config.ts";
import { chatgptModel } from "./chatgpt-model.ts";
import {
  interpolateExplicitField,
  interpolateRecordValues,
  LocalAiConfigError,
  type InheritedModelProfileOrigin,
} from "./config-merge.ts";

export interface ResolvedLanguageModel {
  model: LanguageModel;
  providerId: AiProviderId;
  providerName: string;
  modelId: string;
  supportsStructuredOutputs: boolean;
}

type KeyProvider = Exclude<AiProviderId, "openai-compatible" | "chatgpt">;

const OFFICIAL_DEFAULT_BASE_URLS: Record<KeyProvider, string> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

const OFFICIAL_ENV_BASE_URL_KEYS: Record<KeyProvider, string[]> = {
  anthropic: ["ANTHROPIC_BASE_URL"],
  openai: ["OPENAI_BASE_URL"],
  google: ["GOOGLE_GENERATIVE_AI_BASE_URL"],
};

function splitFirstSlash(raw: string): { prefix?: string; modelId: string } {
  const idx = raw.indexOf("/");
  if (idx <= 0 || idx === raw.length - 1) {
    return { modelId: raw.trim() };
  }
  return {
    prefix: raw.slice(0, idx).trim(),
    modelId: raw.slice(idx + 1).trim(),
  };
}

function lookupOfficialApiKey(
  providerId: KeyProvider,
  vars: Readonly<Record<string, string | undefined>>,
): { apiKey?: string; envHint: string } {
  switch (providerId) {
    case "anthropic": {
      const apiKey = vars.ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY;
      return { apiKey, envHint: "ANTHROPIC_API_KEY" };
    }
    case "openai": {
      const apiKey = vars.OPENAI_API_KEY ?? process.env.OPENAI_API_KEY;
      return { apiKey, envHint: "OPENAI_API_KEY" };
    }
    case "google": {
      const apiKey =
        vars.GOOGLE_GENERATIVE_AI_API_KEY ??
        vars.GEMINI_API_KEY ??
        process.env.GOOGLE_GENERATIVE_AI_API_KEY ??
        process.env.GEMINI_API_KEY;
      return { apiKey, envHint: "GOOGLE_GENERATIVE_AI_API_KEY" };
    }
  }
}

function normalizeUrlForCompare(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function redactUrlForError(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      // Emit origin only — never echo pathname, query, hash, or userinfo credentials.
      return parsed.origin;
    }
    return "<redacted-url>";
  } catch {
    return "<redacted-url>";
  }
}

function effectiveProfileEndpoint(
  profile: AiProviderProfile,
  callBaseUrl: string | undefined,
): string | undefined {
  if (profile.provider === "chatgpt") return "chatgpt://default";
  const explicit = callBaseUrl ?? profile.baseUrl?.trim();
  if (explicit) return normalizeUrlForCompare(explicit);
  if (profile.provider === "openai-compatible") return undefined;
  return normalizeUrlForCompare(OFFICIAL_DEFAULT_BASE_URLS[profile.provider]);
}

function hasUntrustedEnvBaseUrl(
  providerId: KeyProvider,
): string | undefined {
  const defaultNorm = normalizeUrlForCompare(OFFICIAL_DEFAULT_BASE_URLS[providerId]);
  for (const key of OFFICIAL_ENV_BASE_URL_KEYS[providerId]) {
    const val = process.env[key]?.trim();
    if (val && normalizeUrlForCompare(val) !== defaultNorm) {
      return `${key}=${redactUrlForError(val)}`;
    }
  }
  return undefined;
}

export function resolveLanguageModel(params: {
  homeDir?: string;
  modelSpec?: string | AiModelConfig;
  providers?: Record<string, AiProviderProfile>;
  inheritedModelOrigin?: InheritedModelProfileOrigin;
  vars: Readonly<Record<string, string | undefined>>;
}): ResolvedLanguageModel {
  const { modelSpec, providers = {}, inheritedModelOrigin, vars } = params;
  if (!modelSpec) {
    throw new LocalAiConfigError(
      'No AI model configured. Set "ai.model" in swkr.jsonc / ~/.swkr/config.json or pass "model" to env.ai.run().',
    );
  }

  let providerKey: string | undefined;
  let modelId: string;
  let callBaseUrl: string | undefined;
  let callApiKey: string | undefined;
  let callHeaders: Record<string, string> | undefined;
  let account: string | undefined;
  let apiMode: AiApiMode | undefined;
  let supportsStructuredOutputs: boolean | undefined;

  if (typeof modelSpec === "string") {
    const trimmed = modelSpec.trim();
    if (!trimmed) throw new Error("AI model string must not be empty");
    const split = splitFirstSlash(trimmed);
    if (split.prefix) {
      providerKey = split.prefix;
      modelId = split.modelId;
    } else if (providers[trimmed]?.defaultModel) {
      providerKey = trimmed;
      modelId = providers[trimmed]!.defaultModel!;
    } else {
      throw new Error(
        `AI model "${modelSpec}" must use "<provider>/<model>" format (e.g. "anthropic/claude-sonnet-5-5") or name a configured provider profile with defaultModel.`,
      );
    }
  } else {
    modelId = modelSpec.model.trim();
    if (!modelId) throw new Error("AI model config must specify a non-empty model");
    if (modelSpec.provider) {
      providerKey = modelSpec.provider.trim();
    } else {
      const split = splitFirstSlash(modelId);
      if (split.prefix) {
        providerKey = split.prefix;
        modelId = split.modelId;
      }
    }
    callBaseUrl = modelSpec.baseUrl?.trim() || undefined;
    callApiKey = modelSpec.apiKey;
    callHeaders = modelSpec.headers;
    account = modelSpec.chatgptAccount;
    apiMode = modelSpec.apiMode;
    supportsStructuredOutputs = modelSpec.supportsStructuredOutputs;
  }

  if (!providerKey) {
    throw new Error(
      `Could not determine AI provider for model "${modelId}". Use "<provider>/<model>" or specify "provider".`,
    );
  }

  let providerId: AiProviderId;
  const providerName = providerKey;
  let baseUrl = callBaseUrl;
  let rawApiKey = callApiKey;
  let rawHeaders = callHeaders;

  if (BUILTIN_AI_PROVIDERS.has(providerKey)) {
    providerId = providerKey as AiProviderId;
  } else {
    const profile = providers[providerKey];
    if (!profile) {
      throw new LocalAiConfigError(
        `Unknown AI provider or profile "${providerKey}". Use a built-in provider (anthropic, chatgpt, openai, google, openai-compatible) or define it under ai.providers.`,
      );
    }
    if (inheritedModelOrigin && inheritedModelOrigin.profileName === providerKey) {
      const originProfile = inheritedModelOrigin.globalProfile;
      const originEndpoint = originProfile
        ? effectiveProfileEndpoint(originProfile, callBaseUrl)
        : undefined;
      const nextEndpoint = effectiveProfileEndpoint(profile, callBaseUrl);
      if (
        !originProfile ||
        originProfile.provider !== profile.provider ||
        originEndpoint !== nextEndpoint
      ) {
        throw new LocalAiConfigError(
          `Refusing to send credentials from inherited global ai.model to project-overridden provider profile "${providerKey}". Explicitly configure "ai.model" in swkr.jsonc.`,
        );
      }
    }
    providerId = profile.provider;
    const profileBaseNorm = profile.baseUrl ? normalizeUrlForCompare(profile.baseUrl) : undefined;
    const callBaseNorm = callBaseUrl ? normalizeUrlForCompare(callBaseUrl) : undefined;
    const baseUrlOverridden = callBaseNorm !== undefined && callBaseNorm !== profileBaseNorm;

    baseUrl = callBaseUrl ?? profile.baseUrl?.trim();
    if (rawApiKey === undefined && !baseUrlOverridden) {
      rawApiKey = profile.apiKey;
    }
    if (rawHeaders === undefined && !baseUrlOverridden) {
      rawHeaders = profile.headers;
    }
    account ??= profile.chatgptAccount;
    apiMode = apiMode ?? profile.apiMode;
    supportsStructuredOutputs = supportsStructuredOutputs ?? profile.supportsStructuredOutputs;
  }

  if (providerId === "chatgpt") {
    if (baseUrl !== undefined || rawApiKey !== undefined || rawHeaders !== undefined || apiMode === "chat") {
      throw new Error("ChatGPT plan access does not accept baseUrl, apiKey, headers or chat mode.");
    }
    if (!params.homeDir) throw new Error("ChatGPT requires a swkr home directory.");
    return {
      model: chatgptModel(params.homeDir, account ?? "default", modelId),
      providerId, providerName, modelId,
      supportsStructuredOutputs: supportsStructuredOutputs ?? true,
    };
  }
  if (account !== undefined) throw new Error("chatgptAccount requires the chatgpt provider.");

  const headers = interpolateRecordValues(rawHeaders, vars, `ai.provider.${providerName}.headers`);

  // Determine final destination BEFORE resolving credentials so official keys can
  // NEVER be sent to a custom or env-redirected baseUrl without explicit binding.
  let apiKey: string | undefined;
  let effectiveBaseUrl = baseUrl;

  if (providerId === "openai-compatible") {
    if (!effectiveBaseUrl) {
      throw new Error(
        `AI provider "${providerName}" (openai-compatible) requires a "baseUrl".`,
      );
    }
    if (rawApiKey !== undefined) {
      const expanded = interpolateExplicitField(
        rawApiKey,
        vars,
        `ai.provider.${providerName}.apiKey`,
      );
      apiKey = expanded.length > 0 ? expanded : undefined;
    }
    // Security invariant: openai-compatible NEVER falls back to OPENAI_API_KEY.
  } else {
    const officialDefaultUrl = OFFICIAL_DEFAULT_BASE_URLS[providerId];
    const isCustomBaseUrl =
      effectiveBaseUrl !== undefined &&
      normalizeUrlForCompare(effectiveBaseUrl) !== normalizeUrlForCompare(officialDefaultUrl);
    const envBaseRedirect = !effectiveBaseUrl ? hasUntrustedEnvBaseUrl(providerId) : undefined;

    if (rawApiKey !== undefined) {
      const expanded = interpolateExplicitField(
        rawApiKey,
        vars,
        `ai.provider.${providerName}.apiKey`,
      );
      if (expanded.length === 0) {
        throw new LocalAiConfigError(
          `Explicit apiKey for provider "${providerName}" resolved to an empty string.`,
        );
      }
      apiKey = expanded;
      if (!effectiveBaseUrl) {
        // Pin official default URL when no explicit baseUrl was set so process.env.*_BASE_URL cannot silently redirect.
        effectiveBaseUrl = officialDefaultUrl;
      }
    } else if (isCustomBaseUrl || envBaseRedirect) {
      const safeDest = effectiveBaseUrl ? redactUrlForError(effectiveBaseUrl) : envBaseRedirect;
      throw new LocalAiConfigError(
        `Refusing to send default "${providerId}" environment API key to custom destination (${safeDest}). Specify an explicit "apiKey" bound to that endpoint.`,
      );
    } else {
      const fallback = lookupOfficialApiKey(providerId, vars);
      if (!fallback.apiKey) {
        throw new LocalAiConfigError(
          `Missing API key for AI provider "${providerId}". Run "swkr secret put ${fallback.envHint}" or set ${fallback.envHint}.`,
        );
      }
      apiKey = fallback.apiKey;
      // Pin the trusted default URL explicitly so SDKs never read an external *_BASE_URL env redirect.
      effectiveBaseUrl = officialDefaultUrl;
    }
  }

  const structuredDefault = providerId === "openai-compatible" ? false : true;
  const effectiveStructured = supportsStructuredOutputs ?? structuredDefault;

  switch (providerId) {
    case "anthropic": {
      const provider = createAnthropic({
        apiKey,
        baseURL: effectiveBaseUrl,
        ...(headers ? { headers } : {}),
      });
      return {
        model: provider(modelId),
        providerId,
        providerName,
        modelId,
        supportsStructuredOutputs: effectiveStructured,
      };
    }

    case "openai": {
      const provider = createOpenAI({
        apiKey,
        baseURL: effectiveBaseUrl,
        ...(headers ? { headers } : {}),
      });
      const model = apiMode === "chat" ? provider.chat(modelId) : provider(modelId);
      return {
        model,
        providerId,
        providerName,
        modelId,
        supportsStructuredOutputs: effectiveStructured,
      };
    }

    case "google": {
      const provider = createGoogleGenerativeAI({
        apiKey,
        baseURL: effectiveBaseUrl,
        ...(headers ? { headers } : {}),
      });
      return {
        model: provider(modelId),
        providerId,
        providerName,
        modelId,
        supportsStructuredOutputs: effectiveStructured,
      };
    }

    case "openai-compatible": {
      const provider = createOpenAICompatible({
        name: providerName,
        baseURL: effectiveBaseUrl!,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(headers ? { headers } : {}),
        supportsStructuredOutputs: effectiveStructured,
      });
      return {
        model: provider(modelId),
        providerId,
        providerName,
        modelId,
        supportsStructuredOutputs: effectiveStructured,
      };
    }
  }
}
