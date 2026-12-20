import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildProjectSkillsSnapshot } from "../ai/skill-snapshot.ts";
import { detectsWorkerDbBindingUsage } from "./db-capability.ts";
import {
  extractManifest,
  isValidWorkerName,
  WORKER_NAME_HINT,
  type SlackWorker,
  type SlackWorkerConfig,
  type WorkerManifest,
} from "../sdk/index.ts";
import { parseCronExpression } from "../runtime/cron.ts";
import {
  validateInstalledWorkerMeta,
  type InstalledWorkerMeta,
  readInstalledWorker,
  findWorkerProject,
  loadWorkerConfig,
  resolveWorkerEntry,
  suggestWorkerName,
} from "../worker-config.ts";
import { refreshAmbientDts, renderAmbientDts } from "./types.ts";

interface InstalledWorkerEntry {
  name: string;
  entryPath: string;
  meta?: InstalledWorkerMeta;
}

export interface InstallResult {
  workerName: string;
  bundlePath: string;
  manifest: WorkerManifest;
  sizeBytes: number;
}

export function sanitizeWorkerName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "my-slack-worker";
}

export function scaffoldWorker(targetDir: string, opts?: { name?: string }) {
  const absDir = resolve(targetDir);
  const mainPath = join(absDir, "main.ts");
  const workerName = opts?.name ?? sanitizeWorkerName(basename(absDir));
  assertWorkerName(workerName);

  const configPath = join(absDir, "swkr.jsonc");
  const dtsPath = join(absDir, "swkr.d.ts");
  const pkgPath = join(absDir, "package.json");
  const tsconfigPath = join(absDir, "tsconfig.json");
  const gitignorePath = join(absDir, ".gitignore");

  const files = [mainPath, configPath, dtsPath, pkgPath, tsconfigPath, gitignorePath];
  for (const path of files) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("File already exists: " + path);
  }
  mkdirSync(absDir, { recursive: true });

  writeFileSync(configPath, renderScaffoldConfig(workerName));
  writeFileSync(dtsPath, renderAmbientDts(loadWorkerConfig(absDir)));
  writeFileSync(
    pkgPath,
    JSON.stringify(
      {
        name: workerName,
        private: true,
        type: "module",
        // npm and Bun run an "install" script automatically during dependency installation.
        scripts: { dev: "swkr dev" },
        devDependencies: {
          "@slack/types": "^3.4.0",
          "@slack/web-api": "^8.8.0",
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "Bundler",
          allowImportingTsExtensions: true,
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["./swkr.d.ts", "./**/*.ts"],
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    gitignorePath,
    "node_modules/\n.env\n.env.*\n!.env.example\n.swkr/\ncredentials.json\nchatgpt.db*\n*.log\n.DS_Store\n",
  );
  writeFileSync(mainPath, renderScaffoldMain());

  return { workerName, targetDir: absDir };
}

export interface PreparedInstallPlan {
  sourceDir: string;
  entryFile: string;
  suggestedName: string;
  config?: SlackWorkerConfig;
  sourceProject: boolean;
  effectiveConfig: SlackWorkerConfig;
  bundleCode: string;
  manifest: WorkerManifest;
  bundledSkills?: Awaited<ReturnType<typeof buildProjectSkillsSnapshot>>;
  requiresAiCapability: boolean;
  requiresDbCapability: boolean;
}

export async function prepareInstallPlan(
  sourcePath: string,
  opts: {
    nameOverride?: string;
    onBeforeEvaluate?: (ctx: { requiresAiCapability: boolean }) => void;
  } = {},
): Promise<PreparedInstallPlan> {
  const { sourceDir, entryFile, suggestedName, config, sourceProject } =
    resolveInstallSource(sourcePath);
  const effectiveConfig: SlackWorkerConfig = { ...(config ?? {}) };
  if (opts.nameOverride !== undefined) {
    assertWorkerName(opts.nameOverride);
    effectiveConfig.name = opts.nameOverride;
  }
  assertInstalledMcpConfigSafe(effectiveConfig);

  const bundledSkills = await buildProjectSkillsSnapshot(
    sourceDir,
    effectiveConfig.ai?.skills ?? [],
    (msg) => console.warn(`[swkr] ${msg}`),
  );
  const requiresAiCapability = effectiveConfig.ai !== undefined || bundledSkills !== undefined;
  opts.onBeforeEvaluate?.({ requiresAiCapability });

  const bundleCode = await bundleWorkerEntry(entryFile);
  const { manifest, worker } = await validateWorkerBundle(bundleCode, {
    stagingDir: tmpdir(),
    entryFile,
    suggestedName,
    config: effectiveConfig,
  });
  const requiresDbCapability = detectsWorkerDbBindingUsage(worker, bundleCode);

  return {
    sourceDir,
    entryFile,
    suggestedName,
    config,
    sourceProject,
    effectiveConfig,
    bundleCode,
    manifest,
    bundledSkills,
    requiresAiCapability,
    requiresDbCapability,
  };
}

function assertInstalledMcpConfigSafe(config: SlackWorkerConfig): void {
  const servers = config.ai?.mcpServers;
  if (!servers) return;
  for (const [name, server] of Object.entries(servers)) {
    if ("command" in server && server.cwd !== undefined) {
      const trimmed = server.cwd.trim();
      const isHome = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
      if (!isHome && !isAbsolute(trimmed)) {
        throw new Error(
          `MCP server "${name}" uses relative cwd "${server.cwd}". Installed Workers require an absolute or ~/ cwd.`,
        );
      }
    }
  }
}

export async function installWorker(
  sourcePath: string,
  workersDir: string,
  opts: {
    nameOverride?: string;
    prepared?: PreparedInstallPlan;
    beforePublish?: (manifest: WorkerManifest) => void;
  } = {},
): Promise<InstallResult> {
  const plan = opts.prepared ?? (await prepareInstallPlan(sourcePath, opts));
  const {
    sourceDir,
    entryFile,
    config,
    sourceProject,
    effectiveConfig,
    bundleCode,
    manifest,
    bundledSkills,
  } = plan;

  mkdirSync(workersDir, { recursive: true, mode: 0o700 });
  opts.beforePublish?.(manifest);
  effectiveConfig.name = manifest.name;

  effectiveConfig.main = "main.js";
  const targetDir = workerDirectory(workersDir, manifest.name);
  const replacing = existsSync(targetDir);
  if (replacing) assertManagedInstallation(targetDir);
  const sizeBytes = Buffer.byteLength(bundleCode, "utf8");
  const bundleSha256 = new Bun.CryptoHasher("sha256").update(bundleCode).digest("hex");
  if (sourceProject && (config || sourceDir === resolve(sourcePath)))
    refreshAmbientDts(sourceDir, config);
  const bundlePath = join(targetDir, "main.js");
  const meta: InstalledWorkerMeta = {
    name: manifest.name,
    sourceDir,
    entryFile,
    installedAt: new Date().toISOString(),
    scheduledCrons: manifest.scheduledCrons,
    hasFetch: manifest.hasFetch,
    sizeBytes,
    bundleSha256,
    ...(bundledSkills ? { bundledSkills } : {}),
    config: effectiveConfig,
  };
  const serializedMeta = JSON.stringify(meta, null, 2) + "\n";
  // Validate the exact serialized metadata with the loader's schema BEFORE replacing any installed files.
  validateInstalledWorkerMeta(JSON.parse(serializedMeta), manifest.name, `${manifest.name}/meta.json`);
  // Stage both files first. Publishing metadata last signals a complete installation.
  const staging = join(workersDir, "." + crypto.randomUUID());
  const bundleTemp = staging + ".js.tmp";
  const metaTemp = staging + ".json.tmp";
  try {
    writeFileSync(bundleTemp, bundleCode, { flag: "wx", mode: 0o600 });
    writeFileSync(metaTemp, serializedMeta, { flag: "wx", mode: 0o600 });
    if (!replacing) mkdirSync(targetDir, { mode: 0o700 });
    renameSync(bundleTemp, bundlePath);
    renameSync(metaTemp, join(targetDir, "meta.json"));
  } finally {
    rmSync(bundleTemp, { force: true });
    rmSync(metaTemp, { force: true });
  }

  return {
    workerName: manifest.name,
    bundlePath,
    manifest,
    sizeBytes,
  };
}

function assertWorkerName(name: string): void {
  if (!isValidWorkerName(name))
    throw new Error(`Invalid Worker name "${name}". ${WORKER_NAME_HINT}`);
}

// A directory under workersDir can also be a source project. Never claim it by name alone.
function assertManagedInstallation(dir: string): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  if (
    entries.length !== 2 ||
    !entries.every((e) => e.isFile() && (e.name === "main.js" || e.name === "meta.json")) ||
    !readInstalledWorker(dir, true)
  ) {
    throw new Error(
      `Refusing to modify ${dir}. Expected only an installed main.js and meta.json. Check the directory for unrelated files.`,
    );
  }
}

export function workerDirectory(workersDir: string, name: string): string {
  assertWorkerName(name);
  const root = resolve(workersDir);
  const target = resolve(root, name);
  const stats = lstatSync(target, { throwIfNoEntry: false });
  if (dirname(target) !== root || (stats && !stats.isDirectory())) {
    throw new Error("Invalid Worker directory: " + target);
  }
  return target;
}

export function uninstallWorker(workerName: string, workersDir: string): boolean {
  const targetDir = workerDirectory(workersDir, workerName);
  if (!existsSync(targetDir)) {
    return false;
  }
  assertManagedInstallation(targetDir);
  unlinkSync(join(targetDir, "main.js"));
  unlinkSync(join(targetDir, "meta.json"));
  rmdirSync(targetDir);
  return true;
}

export function isStandaloneWorkerScript(filename: string): boolean {
  return (
    (filename.endsWith(".ts") || filename.endsWith(".js")) &&
    !filename.endsWith(".d.ts") &&
    !filename.endsWith(".test.ts") &&
    !filename.endsWith(".test.js")
  );
}

export function listInstalledWorkers(
  workersDir: string,
  onInvalid?: (name: string, error: unknown) => void,
): InstalledWorkerEntry[] {
  const absDir = resolve(workersDir);
  if (!existsSync(absDir)) return [];

  const results: InstalledWorkerEntry[] = [];
  for (const name of readdirSync(absDir).sort()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const full = join(absDir, name);
    try {
      const stats = statSync(full);
      if (stats.isDirectory()) {
        const meta = readInstalledWorker(full, true)?.meta;
        const entryPath = resolveWorkerEntry(full, { config: meta?.config });
        if (!entryPath) continue;
        results.push({ name, entryPath, meta });
      } else if (stats.isFile() && isStandaloneWorkerScript(name)) {
        results.push({ name: name.replace(/\.(ts|js)$/, ""), entryPath: full });
      }
    } catch (error) {
      if (!onInvalid) throw error;
      onInvalid(name, error);
    }
  }
  return results;
}

function effectiveEntryWorkerName(entryPath: string): string | null {
  try {
    const project = findWorkerProject(entryPath);
    return (
      project.config?.name ??
      sanitizeWorkerName(
        suggestWorkerName(entryPath, project.projectDir, project.config !== undefined),
      )
    );
  } catch {
    return null;
  }
}

/**
 * Returns true if `workersDir` contains any discoverable Worker (direct root project, installed
 * bundle, source project, or standalone `.ts`/`.js` script) whose effective runtime name matches
 * `workerName`, mirroring `WorkerLoader`'s discovery rules.
 */
export function hasDiscoverableWorker(workersDir: string, workerName: string): boolean {
  const absDir = resolve(workersDir);
  if (!existsSync(absDir)) return false;

  // Match `discoverWorkerEntries`: a direct root entry takes precedence over subdirectories.
  const direct = resolveWorkerEntry(absDir, { preferBundle: true });
  if (direct) {
    return effectiveEntryWorkerName(direct) === workerName;
  }

  for (const entry of listInstalledWorkers(absDir, () => {})) {
    if (entry.meta) {
      if (
        entry.name === workerName ||
        entry.meta.name === workerName ||
        entry.meta.config?.name === workerName
      ) {
        return true;
      }
    }
    const effectiveName = effectiveEntryWorkerName(entry.entryPath);
    if (effectiveName !== null) {
      if (effectiveName === workerName) return true;
    } else if (entry.name === workerName) {
      return true;
    }
  }
  return false;
}

function resolveInstallSource(sourcePath: string) {
  const absSource = resolve(sourcePath);
  if (!existsSync(absSource)) {
    throw new Error(`Source path does not exist: ${absSource}`);
  }

  const isFile = statSync(absSource).isFile();
  const project = findWorkerProject(absSource);
  const { projectDir: sourceDir, config } = project;
  const entryFile = isFile ? absSource : resolveWorkerEntry(sourceDir, { config });
  if (!entryFile) {
    throw new Error(`No main.ts, main.js, or configured entry found in ${sourceDir}`);
  }
  const suggestedName = suggestWorkerName(entryFile, sourceDir, config !== undefined);
  return { sourceDir, entryFile, suggestedName, config, sourceProject: project.kind === "source" };
}

async function bundleWorkerEntry(entryFile: string): Promise<string> {
  const buildResult = await Bun.build({
    entrypoints: [entryFile],
    target: "bun",
    format: "esm",
    minify: false,
    sourcemap: "inline",
    loader: {
      ".html": "text",
    },
  });

  if (!buildResult.success) {
    const details = buildResult.logs.map((log) => log.message).join("\n");
    throw new Error(`Failed to bundle Worker from ${entryFile}:\n${details}`);
  }

  const output = buildResult.outputs[0];
  if (!output) {
    throw new Error("Bundler produced no output artifact");
  }
  return output.text();
}

async function validateWorkerBundle(
  bundleCode: string,
  params: {
    stagingDir: string;
    entryFile: string;
    suggestedName: string;
    config: SlackWorkerConfig;
  },
): Promise<{ manifest: WorkerManifest; worker: SlackWorker }> {
  const validatePath = join(params.stagingDir, `.swkr-validate-${crypto.randomUUID()}.mjs`);
  writeFileSync(validatePath, bundleCode, { flag: "wx", mode: 0o600 });
  try {
    const mod = await import(`${pathToFileURL(validatePath).href}?t=${Date.now()}`);
    const worker = mod.default as SlackWorker | undefined;
    if (!worker || typeof worker !== "object") {
      throw new Error(`Worker "${params.entryFile}" must default-export a SlackWorker object`);
    }

    const manifest = extractManifest(worker, params.config, {
      fallbackName: sanitizeWorkerName(params.suggestedName),
    });
    for (const cronExpr of manifest.scheduledCrons) {
      parseCronExpression(cronExpr);
    }
    return { manifest, worker };
  } finally {
    rmSync(validatePath, { force: true });
  }
}

function renderScaffoldConfig(workerName: string): string {
  return `{
  // Slack Worker configuration
  "name": ${JSON.stringify(workerName)},
  "main": "main.ts",

  // Non-sensitive config injected into env.vars (for secrets run: swkr secret put KEY)
  // swkr dev and swkr install refresh swkr.d.ts automatically.
  "vars": {
    "ENV_LABEL": "default"
  },

  // Optional cron triggers (handled by exported \`scheduled(controller, env, ctx)\`)
  // "triggers": {
  //   "crons": ["0 8 * * *"]
  // },

  "retry": {
    "maxRetries": 2,
    "backoffMs": 500
  }
}
`;
}

function renderScaffoldMain(): string {
  return `// No runtime SDK import required — global types come from ./swkr.d.ts
export default {
  async slack(ev, env, ctx) {
    // Skip all posts from this account, including manual messages and Worker replies.
    if (ev.type !== "message" || ev.subtype || ev.user === ctx.selfUserId) return;
    env.log.info(ev.type, { account: ctx.accountId, channel: ev.channel });
    ctx.waitUntil(env.kv.set("last_seen_ts", ev.ts, { ttlMs: 24 * 60 * 60 * 1000 }));
  },
} satisfies SlackWorker;
`;
}
