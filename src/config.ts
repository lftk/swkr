import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { SlackCredentials } from "./slack/index.ts";

export interface SwkrConfig {
  homeDir: string;
  workersDir: string;
  dbPath: string;
  credentialsPath: string;
  socketPath: string;
}

interface CredentialsFile {
  accounts: SlackCredentials[];
}

function getDefaultHomeDir(): string {
  return process.env.SWKR_HOME ?? join(homedir(), ".swkr");
}

function resolveConfiguredPath(
  overrideValue: string | undefined,
  fileValue: string | undefined,
  homeDir: string,
  fallback: string,
): string {
  if (overrideValue !== undefined) {
    return overrideValue === ":memory:" ? ":memory:" : resolve(overrideValue);
  }
  if (fileValue !== undefined) {
    if (fileValue === ":memory:") return ":memory:";
    return isAbsolute(fileValue) ? resolve(fileValue) : resolve(homeDir, fileValue);
  }
  return resolve(fallback);
}

export function loadConfig(overrides?: Partial<SwkrConfig>): SwkrConfig {
  const homeDir = resolve(overrides?.homeDir ?? getDefaultHomeDir());
  const configPath = join(homeDir, "config.json");

  let fileConfig: Partial<SwkrConfig> = {};
  if (existsSync(configPath)) {
    fileConfig = JSON.parse(readFileSync(configPath, "utf8")) as Partial<SwkrConfig>;
  }

  return {
    homeDir,
    workersDir: resolveConfiguredPath(
      overrides?.workersDir,
      fileConfig.workersDir,
      homeDir,
      join(homeDir, "workers"),
    ),
    dbPath: resolveConfiguredPath(
      overrides?.dbPath,
      fileConfig.dbPath,
      homeDir,
      join(homeDir, "data", "swkr.db"),
    ),
    credentialsPath: resolveConfiguredPath(
      overrides?.credentialsPath,
      fileConfig.credentialsPath,
      homeDir,
      join(homeDir, "credentials.json"),
    ),
    socketPath: resolveConfiguredPath(
      overrides?.socketPath,
      fileConfig.socketPath,
      homeDir,
      join(homeDir, "run", "swkr.sock"),
    ),
  };
}

export function loadCredentials(credentialsPath: string): CredentialsFile {
  if (!existsSync(credentialsPath)) {
    return { accounts: [] };
  }
  const parsed = JSON.parse(readFileSync(credentialsPath, "utf8")) as Partial<CredentialsFile>;
  return { accounts: parsed.accounts ?? [] };
}

export function saveAccountCredentials(
  credentialsPath: string,
  credentials: SlackCredentials,
): void {
  const existing = loadCredentials(credentialsPath);
  const idx = existing.accounts.findIndex((a) => a.accountId === credentials.accountId);
  if (idx >= 0) {
    const previous = existing.accounts[idx]!;
    if (
      !previous.teamId ||
      !previous.userId ||
      credentials.teamId !== previous.teamId ||
      credentials.userId !== previous.userId
    ) {
      throw new Error("Different or unverified identity. Import with a new --account alias.");
    }
    existing.accounts[idx] = credentials;
  } else {
    existing.accounts.push(credentials);
  }
  writeCredentials(credentialsPath, existing);
}

export function removeAccountCredentials(credentialsPath: string, accountId: string): boolean {
  const existing = loadCredentials(credentialsPath);
  const next = existing.accounts.filter((a) => a.accountId !== accountId);
  if (next.length === existing.accounts.length) {
    return false;
  }
  writeCredentials(credentialsPath, { accounts: next });
  return true;
}

function writeCredentials(credentialsPath: string, credentials: CredentialsFile): void {
  const dir = dirname(credentialsPath);
  const createdDir = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (createdDir && process.platform !== "win32") {
    chmodSync(dir, 0o700);
  }
  const tempPath = join(dir, `.credentials-${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, JSON.stringify(credentials, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      chmodSync(tempPath, 0o600);
    }
    renameSync(tempPath, credentialsPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}
