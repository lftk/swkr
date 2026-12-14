import { loadSkillFromPath } from "@4meta5/skill-loader";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const BUNDLED_SKILLS_SNAPSHOT_VERSION = 1 as const;
export const MAX_SKILLS_PER_SCOPE = 64;
export const MAX_SKILL_BODY_BYTES = 256 * 1024;
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
export const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_SKILL_FILES_PER_SKILL = 64;
export const MAX_SKILL_SCAN_DEPTH = 4;

const ALLOWED_SUPPORTING_DIRS = new Set(["references", "assets"]);
const ALLOWED_TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".tsv",
  ".xml",
  ".html",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".py",
  ".sh",
  ".sql",
  ".graphql",
]);

export interface BundledSkillRecord {
  name: string;
  description: string;
  content: string;
  disableModelInvocation?: boolean;
  allowedTools?: string[];
  files: Record<string, string>;
}

export interface BundledSkillsSnapshot {
  version: typeof BUNDLED_SKILLS_SNAPSHOT_VERSION;
  skills: BundledSkillRecord[];
  sizeBytes: number;
}

export interface LoadedDiskSkill extends BundledSkillRecord {
  rootDir: string;
  source: "project" | "global" | "configured";
  supportingPaths: string[];
  supportingTotalBytes: number;
}

export function expandHomePath(rawPath: string, baseDir?: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  if (!baseDir) {
    throw new Error(`Relative path "${rawPath}" requires a base directory`);
  }
  return resolve(baseDir, trimmed);
}

export function isExplicitExternalSkillPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return (
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    isAbsolute(trimmed)
  );
}

export function isPathInsideRoot(rootReal: string, candidatePath: string): boolean {
  let targetReal: string;
  try {
    targetReal = realpathSync(candidatePath);
  } catch {
    return false;
  }
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function hasHiddenSegment(relPosixPath: string): boolean {
  return relPosixPath.split("/").some((segment) => segment.startsWith("."));
}

function isAllowedExtension(relPosixPath: string): boolean {
  const ext = extname(relPosixPath).toLowerCase();
  return ALLOWED_TEXT_EXTENSIONS.has(ext);
}

function isAllowedTextBuffer(relPosixPath: string, buffer: Buffer): boolean {
  if (hasHiddenSegment(relPosixPath)) return false;
  if (!isAllowedExtension(relPosixPath)) return false;
  if (buffer.includes(0)) return false;
  return true;
}

function parseAllowedTools(raw?: string): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const items = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? [...new Set(items)] : undefined;
}

function normalizeSkillDirPath(entryPath: string): string {
  const abs = resolve(entryPath);
  const stats = statSync(abs, { throwIfNoEntry: false });
  if (!stats) {
    throw new Error(`Skill path does not exist: ${entryPath}`);
  }
  if (stats.isFile()) {
    if (basename(abs) !== "SKILL.md") {
      throw new Error(`Skill file must be named SKILL.md, got: ${entryPath}`);
    }
    return dirname(abs);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Skill path must be a directory or SKILL.md file: ${entryPath}`);
  }
  return abs;
}

function collectSafeSupportingFiles(
  skillRootReal: string,
  includeContent: boolean,
): { files: Record<string, string>; supportingPaths: string[]; totalBytes: number } {
  const files: Record<string, string> = {};
  const supportingPaths: string[] = [];
  let totalBytes = 0;

  const walk = (dirPath: string, depth: number) => {
    if (depth > MAX_SKILL_SCAN_DEPTH) {
      throw new Error(
        `Skill directory "${skillRootReal}" exceeds max scan depth (${MAX_SKILL_SCAN_DEPTH})`,
      );
    }
    const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(dirPath, entry.name);
      const lstat = lstatSync(fullPath);
      // Reject all symlinks under supporting directories to prevent intra-root hidden-file aliases or root escapes.
      if (lstat.isSymbolicLink()) {
        throw new Error(`Symlink is not allowed inside skill supporting files: ${fullPath}`);
      }
      if (!isPathInsideRoot(skillRootReal, fullPath)) {
        throw new Error(`Skill supporting path escapes skill root: ${fullPath}`);
      }
      if (lstat.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!lstat.isFile()) continue;

      const relPosix = relative(skillRootReal, fullPath).split(sep).join("/");
      const topDir = relPosix.split("/")[0] ?? "";
      if (!ALLOWED_SUPPORTING_DIRS.has(topDir)) continue;
      if (hasHiddenSegment(relPosix)) continue;
      if (!isAllowedExtension(relPosix)) continue;
      if (
        !relPosix ||
        relPosix.startsWith("/") ||
        relPosix.includes("\\") ||
        relPosix.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg.startsWith("."))
      ) {
        throw new Error(`Invalid skill supporting file path "${relPosix}"`);
      }

      if (supportingPaths.length >= MAX_SKILL_FILES_PER_SKILL) {
        throw new Error(
          `Skill "${skillRootReal}" exceeds maximum supporting file count (${MAX_SKILL_FILES_PER_SKILL})`,
        );
      }
      if (lstat.size > MAX_SKILL_FILE_BYTES) {
        throw new Error(
          `Skill file "${relPosix}" (${lstat.size} bytes) exceeds max file size (${MAX_SKILL_FILE_BYTES} bytes)`,
        );
      }

      if (includeContent) {
        const buf = readFileSync(fullPath);
        if (!isAllowedTextBuffer(relPosix, buf)) {
          throw new Error(`Skill file "${relPosix}" is not a valid UTF-8 text file`);
        }
        totalBytes += buf.byteLength;
        files[relPosix] = buf.toString("utf8");
      } else {
        totalBytes += lstat.size;
      }
      supportingPaths.push(relPosix);
    }
  };

  for (const subdir of ALLOWED_SUPPORTING_DIRS) {
    const candidate = join(skillRootReal, subdir);
    if (!existsSync(candidate)) continue;
    const lstat = lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Skill subdirectory "${subdir}" cannot be a symlink`);
    }
    if (!isPathInsideRoot(skillRootReal, candidate)) {
      throw new Error(`Skill subdirectory "${subdir}" escapes skill root`);
    }
    if (lstat.isDirectory()) {
      walk(candidate, 1);
    }
  }

  return { files, supportingPaths, totalBytes };
}

export async function loadValidatedSkillDir(
  dirPath: string,
  opts: {
    source: LoadedDiskSkill["source"];
    includeFiles?: boolean;
  },
): Promise<LoadedDiskSkill> {
  const absDir = normalizeSkillDirPath(dirPath);
  const rootReal = realpathSync(absDir);
  const skillMdPath = join(rootReal, "SKILL.md");
  if (!existsSync(skillMdPath)) {
    throw new Error(`Missing SKILL.md in ${dirPath}`);
  }
  const skillMdLstat = lstatSync(skillMdPath);
  if (skillMdLstat.isSymbolicLink()) {
    throw new Error(`SKILL.md cannot be a symlink: ${skillMdPath}`);
  }
  if (!skillMdLstat.isFile()) {
    throw new Error(`SKILL.md is not a regular file: ${skillMdPath}`);
  }
  if (skillMdLstat.size > MAX_SKILL_BODY_BYTES) {
    throw new Error(
      `SKILL.md in "${dirPath}" (${skillMdLstat.size} bytes) exceeds max size (${MAX_SKILL_BODY_BYTES} bytes)`,
    );
  }

  const parsed = await loadSkillFromPath(rootReal);
  const name = parsed.metadata.name?.trim();
  const description = parsed.metadata.description?.trim();
  if (!name || !description) {
    throw new Error(`SKILL.md in "${dirPath}" must define non-empty name and description`);
  }
  const bodyBytes = Buffer.byteLength(parsed.content, "utf8");
  if (bodyBytes > MAX_SKILL_BODY_BYTES) {
    throw new Error(
      `Skill "${name}" body (${bodyBytes} bytes) exceeds max size (${MAX_SKILL_BODY_BYTES} bytes)`,
    );
  }

  const { files, supportingPaths, totalBytes: supportingTotalBytes } = collectSafeSupportingFiles(
    rootReal,
    Boolean(opts.includeFiles),
  );

  return {
    name,
    description,
    content: parsed.content,
    disableModelInvocation: parsed.metadata["disable-model-invocation"] === true ? true : undefined,
    allowedTools: parseAllowedTools(parsed.metadata["allowed-tools"]),
    files,
    rootDir: rootReal,
    source: opts.source,
    supportingPaths,
    supportingTotalBytes,
  };
}

function findSkillDirsInRoot(rootDir: string, maxDepth = MAX_SKILL_SCAN_DEPTH): string[] {
  const rootReal = realpathSync(rootDir);
  const found: string[] = [];
  const seenDirs = new Set<string>();

  const walk = (currentDir: string, depth: number) => {
    let realCurrent: string;
    try {
      realCurrent = realpathSync(currentDir);
    } catch {
      return;
    }
    if (seenDirs.has(realCurrent)) return;
    seenDirs.add(realCurrent);

    if (existsSync(join(realCurrent, "SKILL.md"))) {
      found.push(realCurrent);
      return;
    }
    if (depth >= maxDepth) return;

    let entries;
    try {
      entries = readdirSync(realCurrent, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const childPath = join(realCurrent, entry.name);
      let childStat;
      try {
        childStat = lstatSync(childPath);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;
      if (!isPathInsideRoot(rootReal, childPath)) continue;
      if (childStat.isDirectory()) {
        walk(childPath, depth + 1);
      }
    }
  };

  walk(rootReal, 0);
  return found;
}

class ScopeConflictError extends Error {}

export async function discoverSkillsAtEntries(
  entries: Array<{
    path: string;
    source: LoadedDiskSkill["source"];
    explicit: boolean;
  }>,
  opts: {
    includeFiles?: boolean;
    onDiagnostic?: (message: string) => void;
  } = {},
): Promise<LoadedDiskSkill[]> {
  const seenCanonicalDirs = new Set<string>();
  const byName = new Map<string, LoadedDiskSkill>();
  let totalBytes = 0;

  // Process explicit entries before default discovery so explicit errors are never
  // masked by an earlier best-effort scan of the same directory.
  const ordered = [
    ...entries.filter((e) => e.explicit),
    ...entries.filter((e) => !e.explicit),
  ];

  for (const entry of ordered) {
    if (!existsSync(entry.path)) {
      if (entry.explicit) {
        throw new Error(`Configured skill path does not exist: ${entry.path}`);
      }
      continue;
    }

    const stats = statSync(entry.path);
    const skillDirs = stats.isFile()
      ? [normalizeSkillDirPath(entry.path)]
      : existsSync(join(entry.path, "SKILL.md"))
        ? [realpathSync(entry.path)]
        : findSkillDirsInRoot(entry.path);

    if (entry.explicit && skillDirs.length === 0) {
      throw new Error(`No SKILL.md found at configured skill path: ${entry.path}`);
    }

    for (const dir of skillDirs) {
      const canonical = realpathSync(dir);
      if (seenCanonicalDirs.has(canonical)) continue;

      if (byName.size >= MAX_SKILLS_PER_SCOPE) {
        throw new ScopeConflictError(
          `Skill count exceeds maximum allowed (${MAX_SKILLS_PER_SCOPE})`,
        );
      }

      let skill: LoadedDiskSkill;
      try {
        skill = await loadValidatedSkillDir(canonical, {
          source: entry.source,
          includeFiles: opts.includeFiles,
        });
      } catch (err) {
        if (entry.explicit) {
          throw err;
        }
        opts.onDiagnostic?.(
          `Skipped invalid skill at ${canonical}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      seenCanonicalDirs.add(canonical);

      // Same-tier duplicates and total budget overflows are ALWAYS hard errors (never swallowed).
      if (byName.has(skill.name)) {
        throw new ScopeConflictError(
          `Duplicate skill name "${skill.name}" found in same scope (${byName.get(skill.name)!.rootDir} and ${skill.rootDir})`,
        );
      }
      totalBytes += Buffer.byteLength(skill.content, "utf8") + skill.supportingTotalBytes;
      if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
        throw new ScopeConflictError(
          `Total skill content (${totalBytes} bytes) exceeds limit (${MAX_SKILL_TOTAL_BYTES} bytes)`,
        );
      }
      byName.set(skill.name, skill);
    }
  }

  return [...byName.values()];
}

export function collectProjectSkillEntries(
  sourceDir: string,
  projectSkillPaths: string[] = [],
): Array<{ path: string; source: "project" | "configured"; explicit: boolean }> {
  const sourceReal = realpathSync(sourceDir);
  const entries: Array<{ path: string; source: "project" | "configured"; explicit: boolean }> = [];

  const defaultProjectSkillsDir = join(sourceDir, "skills");
  if (existsSync(defaultProjectSkillsDir)) {
    if (!isPathInsideRoot(sourceReal, defaultProjectSkillsDir)) {
      throw new Error(
        `Project skills directory "${defaultProjectSkillsDir}" escapes Worker project directory "${sourceDir}".`,
      );
    }
    entries.push({ path: defaultProjectSkillsDir, source: "project", explicit: false });
  }

  for (const raw of projectSkillPaths) {
    if (isExplicitExternalSkillPath(raw)) continue;
    const resolved = expandHomePath(raw, sourceDir);
    if (!existsSync(resolved)) {
      throw new Error(`Configured project skill path does not exist: ${raw}`);
    }
    if (!isPathInsideRoot(sourceReal, resolved)) {
      throw new Error(
        `Relative skill path "${raw}" escapes Worker project directory "${sourceDir}". Use an absolute or ~/ path for external skills.`,
      );
    }
    entries.push({ path: resolved, source: "configured", explicit: true });
  }

  return entries;
}

export async function buildProjectSkillsSnapshot(
  sourceDir: string,
  configuredSkillPaths: string[] = [],
  onDiagnostic?: (message: string) => void,
): Promise<BundledSkillsSnapshot | undefined> {
  const entries = collectProjectSkillEntries(sourceDir, configuredSkillPaths);
  if (entries.length === 0) return undefined;

  const loaded = await discoverSkillsAtEntries(entries, {
    includeFiles: true,
    onDiagnostic,
  });
  if (loaded.length === 0) return undefined;

  const skills: BundledSkillRecord[] = loaded.map((s) => ({
    name: s.name,
    description: s.description,
    content: s.content,
    ...(s.disableModelInvocation ? { disableModelInvocation: true } : {}),
    ...(s.allowedTools ? { allowedTools: s.allowedTools } : {}),
    files: s.files,
  }));

  const sizeBytes = Buffer.byteLength(JSON.stringify(skills), "utf8");
  if (sizeBytes > MAX_SKILL_TOTAL_BYTES) {
    throw new Error(
      `Bundled skills snapshot (${sizeBytes} bytes) exceeds max size (${MAX_SKILL_TOTAL_BYTES} bytes)`,
    );
  }

  const snapshot: BundledSkillsSnapshot = {
    version: BUNDLED_SKILLS_SNAPSHOT_VERSION,
    skills,
    sizeBytes,
  };
  validateBundledSkillsSnapshot(snapshot);
  return snapshot;
}

export function validateBundledSkillsSnapshot(snapshot: BundledSkillsSnapshot): void {
  if (snapshot.version !== BUNDLED_SKILLS_SNAPSHOT_VERSION) {
    throw new Error(`Unsupported bundledSkills snapshot version: ${String(snapshot.version)}`);
  }
  if (snapshot.skills.length > MAX_SKILLS_PER_SCOPE) {
    throw new Error(`Bundled skills count exceeds limit (${MAX_SKILLS_PER_SCOPE})`);
  }
  const actualSerializedBytes = Buffer.byteLength(JSON.stringify(snapshot.skills), "utf8");
  if (actualSerializedBytes > MAX_SKILL_TOTAL_BYTES) {
    throw new Error(
      `Bundled skills serialized snapshot (${actualSerializedBytes} bytes) exceeds limit (${MAX_SKILL_TOTAL_BYTES} bytes)`,
    );
  }
  if (snapshot.sizeBytes !== actualSerializedBytes) {
    throw new Error(
      `Bundled skills sizeBytes mismatch (declared ${snapshot.sizeBytes}, actual ${actualSerializedBytes})`,
    );
  }

  const seenNames = new Set<string>();
  let totalBytes = 0;
  for (const skill of snapshot.skills) {
    if (!skill.name.trim() || !skill.description.trim()) {
      throw new Error("Bundled skill must have non-empty name and description");
    }
    if (seenNames.has(skill.name)) {
      throw new Error(`Duplicate bundled skill name "${skill.name}"`);
    }
    seenNames.add(skill.name);
    const bodyBytes = Buffer.byteLength(skill.content, "utf8");
    if (bodyBytes > MAX_SKILL_BODY_BYTES) {
      throw new Error(`Bundled skill "${skill.name}" body exceeds max size`);
    }
    totalBytes += bodyBytes;
    const fileEntries = Object.entries(skill.files);
    if (fileEntries.length > MAX_SKILL_FILES_PER_SKILL) {
      throw new Error(`Bundled skill "${skill.name}" exceeds max supporting files`);
    }
    for (const [relPath, text] of fileEntries) {
      if (
        !relPath ||
        relPath.startsWith("/") ||
        relPath.includes("\\") ||
        relPath
          .split("/")
          .some((seg) => seg === "" || seg === "." || seg === ".." || seg.startsWith("."))
      ) {
        throw new Error(`Invalid bundled skill file path "${relPath}" in skill "${skill.name}"`);
      }
      const topDir = relPath.split("/")[0] ?? "";
      if (!ALLOWED_SUPPORTING_DIRS.has(topDir)) {
        throw new Error(
          `Bundled skill file "${relPath}" must reside under references/ or assets/`,
        );
      }
      if (!isAllowedExtension(relPath)) {
        throw new Error(`Bundled skill file "${relPath}" uses a disallowed extension`);
      }
      if (text.includes("\0")) {
        throw new Error(`Bundled skill file "${relPath}" contains binary NUL bytes`);
      }
      const fileBytes = Buffer.byteLength(text, "utf8");
      if (fileBytes > MAX_SKILL_FILE_BYTES) {
        throw new Error(`Bundled skill file "${relPath}" exceeds max size`);
      }
      totalBytes += fileBytes;
    }
  }
  if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
    throw new Error(`Bundled skills total content exceeds limit (${MAX_SKILL_TOTAL_BYTES} bytes)`);
  }
}

export function readSafeSkillSupportingFile(
  skillRootReal: string,
  relPath: string,
  authorizedPaths?: Set<string>,
): string {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized
      .split("/")
      .some((seg) => seg === "" || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new Error(`Invalid skill file path: "${relPath}"`);
  }
  if (authorizedPaths && !authorizedPaths.has(normalized)) {
    throw new Error(`Skill file "${relPath}" is not in the authorized supporting files list`);
  }
  const topDir = normalized.split("/")[0] ?? "";
  if (!ALLOWED_SUPPORTING_DIRS.has(topDir)) {
    throw new Error(`Skill file "${relPath}" must reside under references/ or assets/`);
  }
  if (!isAllowedExtension(normalized)) {
    throw new Error(`Skill file "${relPath}" uses a disallowed file extension`);
  }
  // Check EVERY path segment from skillRootReal down to target to reject intermediate symlinks.
  let currentPath = skillRootReal;
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length; i++) {
    currentPath = join(currentPath, segments[i]!);
    if (!existsSync(currentPath)) {
      throw new Error(`Skill file not found: "${relPath}"`);
    }
    const segStat = lstatSync(currentPath);
    if (segStat.isSymbolicLink()) {
      throw new Error(`Symlink is not allowed in skill supporting path: "${relPath}"`);
    }
  }
  const fullPath = resolve(skillRootReal, normalized);
  const lstat = lstatSync(fullPath);
  if (!isPathInsideRoot(skillRootReal, fullPath)) {
    throw new Error(`Skill file path escapes skill directory: "${relPath}"`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Skill path is not a regular file: "${relPath}"`);
  }
  if (lstat.size > MAX_SKILL_FILE_BYTES) {
    throw new Error(`Skill file "${relPath}" exceeds max size (${MAX_SKILL_FILE_BYTES} bytes)`);
  }
  const buf = readFileSync(fullPath);
  if (!isAllowedTextBuffer(normalized, buf)) {
    throw new Error(`Skill file "${relPath}" is not an allowed text file`);
  }
  return buf.toString("utf8");
}
