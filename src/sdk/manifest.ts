import type { RetryPolicy, SlackWorker, SlackWorkerConfig } from "./types.ts";

const WORKER_NAME_PATTERN = /^(?!node_modules$)[a-z0-9_][a-z0-9._-]*$/;
const FETCH_SUBDOMAIN_LABEL = /^[a-z0-9_][a-z0-9_-]*$/;

export const WORKER_NAME_HINT =
  "Use lowercase a-z, digits, _ . or - starting with a letter, digit or _. node_modules is reserved.";

export const DEFAULT_HANDLER_TIMEOUT_MS = 60_000;
export const MAX_HANDLER_TIMEOUT_MS = 2_147_483_647;

export function isValidWorkerName(name: string): boolean {
  return typeof name === "string" && WORKER_NAME_PATTERN.test(name);
}

/** Valid `<name>.localhost` subdomain label sequence (subset of `isValidWorkerName`). */
export function isValidFetchWorkerName(name: string): boolean {
  if (!isValidWorkerName(name)) return false;
  if (name.length > 243 || name.startsWith(".") || name.endsWith(".") || name.includes("..")) {
    return false;
  }
  if (!name.split(".").every((label) => label.length <= 63 && FETCH_SUBDOMAIN_LABEL.test(label))) {
    return false;
  }
  try {
    const expectedHost = `${name}.localhost`;
    return new URL(`http://${expectedHost}/`).hostname === expectedHost;
  } catch {
    return false;
  }
}

export interface WorkerManifest {
  name: string;
  defaultAccount?: string;
  retry: Required<RetryPolicy>;
  timeoutMs: number;
  scheduledCrons: string[];
  hasInit: boolean;
  hasTimer: boolean;
  hasSlack: boolean;
  hasFetch: boolean;
}

const handlers = new Set<keyof SlackWorker>([
  "slack",
  "timer",
  "scheduled",
  "fetch",
  "init",
  "shutdown",
]);

export function extractManifest(
  worker: SlackWorker,
  config?: SlackWorkerConfig,
  opts?: { fallbackName?: string },
): WorkerManifest {
  const name = config?.name ?? opts?.fallbackName;
  if (!name || !isValidWorkerName(name)) {
    throw new Error(`Invalid or missing Worker name "${name ?? ""}". Set "name" in swkr.jsonc.`);
  }
  for (const [key, value] of Object.entries(worker)) {
    if (!handlers.has(key as keyof SlackWorker) || typeof value !== "function") {
      throw new Error(
        `Invalid Worker method "${key}". Export only handlers and configure ${name} in swkr.jsonc.`,
      );
    }
  }
  const scheduledCrons = [...new Set(config?.triggers?.crons ?? [])];
  if (Boolean(worker.scheduled) !== scheduledCrons.length > 0) {
    throw new Error(
      `Worker "${name}" requires scheduled() and triggers.crons in swkr.jsonc together.`,
    );
  }
  const hasFetch = typeof worker.fetch === "function";
  if (hasFetch && !isValidFetchWorkerName(name)) {
    throw new Error(
      `Worker "${name}" defines fetch() but its name is not a valid .localhost subdomain (avoid consecutive/trailing dots, labels > 63 chars, or labels starting with "-").`,
    );
  }
  const rawTimeout = config?.timeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(MAX_HANDLER_TIMEOUT_MS, Math.max(1, Math.trunc(rawTimeout)))
    : DEFAULT_HANDLER_TIMEOUT_MS;
  return {
    name,
    defaultAccount: config?.defaultAccount,
    retry: {
      maxRetries: Math.max(0, config?.retry?.maxRetries ?? 2),
      backoffMs: Math.max(10, config?.retry?.backoffMs ?? 500),
    },
    timeoutMs,
    scheduledCrons,
    hasInit: typeof worker.init === "function",
    hasTimer: typeof worker.timer === "function",
    hasSlack: typeof worker.slack === "function",
    hasFetch,
  };
}
