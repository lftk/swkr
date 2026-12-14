import { tool, type ToolSet } from "ai";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AiPinnedSkillRef, AiSkillsOption, AiSkillSummary } from "../sdk/index.ts";
import type { AiResolvedRuntimeConfig } from "./config-merge.ts";
import {
  collectProjectSkillEntries,
  discoverSkillsAtEntries,
  expandHomePath,
  isExplicitExternalSkillPath,
  readSafeSkillSupportingFile,
  validateBundledSkillsSnapshot,
  type BundledSkillRecord,
  type LoadedDiskSkill,
} from "./skill-snapshot.ts";

interface ManagedSkill {
  name: string;
  description: string;
  content: string;
  disableModelInvocation?: boolean;
  allowedTools?: string[];
  source: AiSkillSummary["source"];
  bundledFiles?: Record<string, string>;
  rootDir?: string;
  supportingPaths: string[];
}

export interface PreparedSkillsForRun {
  instructionsAddendum?: string;
  tools: ToolSet;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function normalizePinRef(ref: AiPinnedSkillRef): {
  name: string;
  source: "project" | "global" | "any";
} {
  if (typeof ref === "string") {
    return { name: ref.trim(), source: "any" };
  }
  return { name: ref.name.trim(), source: ref.source ?? "any" };
}

export class SkillManager {
  private readonly diagnostics: string[] = [];

  constructor(
    private readonly runtimeConfig: AiResolvedRuntimeConfig,
    private readonly logWarn: (msg: string) => void,
  ) {}

  async loadTieredCatalog(): Promise<{
    merged: Map<string, ManagedSkill>;
    projectTier: Map<string, ManagedSkill>;
    globalTier: Map<string, ManagedSkill>;
  }> {
    const {
      config,
      globalSkills,
      projectSkills,
      homeDir,
      sourceDir,
      isInstalled,
      bundledSkills,
    } = this.runtimeConfig;

    // 1. Global / explicit external tier (lower precedence).
    const globalEntries: Array<{
      path: string;
      source: LoadedDiskSkill["source"];
      explicit: boolean;
    }> = [];
    const defaultGlobalSkills = join(homeDir, "skills");
    if (existsSync(defaultGlobalSkills)) {
      globalEntries.push({ path: defaultGlobalSkills, source: "global", explicit: false });
    }
    const hasSeparateSkillLists = globalSkills !== undefined || projectSkills !== undefined;
    const effectiveGlobalSkills = hasSeparateSkillLists ? (globalSkills ?? []) : [];
    const effectiveProjectSkills = hasSeparateSkillLists
      ? (projectSkills ?? [])
      : (config.skills ?? []);

    // Global config paths are always resolved against homeDir / absolute / ~/, never project sourceDir.
    for (const raw of effectiveGlobalSkills) {
      const resolved = isExplicitExternalSkillPath(raw)
        ? expandHomePath(raw)
        : expandHomePath(raw, homeDir);
      globalEntries.push({ path: resolved, source: "configured", explicit: true });
    }
    // Project config explicit external paths (~/ or absolute) also belong to external tier.
    for (const raw of effectiveProjectSkills) {
      if (isExplicitExternalSkillPath(raw)) {
        globalEntries.push({ path: expandHomePath(raw), source: "configured", explicit: true });
      }
    }

    const globalLoaded = await discoverSkillsAtEntries(globalEntries, {
      includeFiles: false,
      onDiagnostic: (msg) => {
        this.diagnostics.push(msg);
        this.logWarn(msg);
      },
    });

    const globalTier = new Map<string, ManagedSkill>();
    const projectTier = new Map<string, ManagedSkill>();
    const merged = new Map<string, ManagedSkill>();

    for (const s of globalLoaded) {
      const managed: ManagedSkill = {
        name: s.name,
        description: s.description,
        content: s.content,
        disableModelInvocation: s.disableModelInvocation,
        allowedTools: s.allowedTools,
        source: s.source,
        rootDir: s.rootDir,
        supportingPaths: s.supportingPaths,
      };
      globalTier.set(s.name, managed);
      merged.set(s.name, managed);
    }

    // 2. Project tier (higher precedence; overrides global skills with same name).
    if (isInstalled) {
      if (bundledSkills) {
        validateBundledSkillsSnapshot(bundledSkills);
        for (const rec of bundledSkills.skills) {
          const managed = fromBundledRecord(rec);
          projectTier.set(rec.name, managed);
          merged.set(rec.name, managed);
        }
      }
      // Installed Workers NEVER read project skills from sourceDir at runtime.
    } else if (sourceDir) {
      const projectPaths = effectiveProjectSkills;
      const projectEntries = collectProjectSkillEntries(sourceDir, projectPaths);
      const projectLoaded = await discoverSkillsAtEntries(projectEntries, {
        includeFiles: false,
        onDiagnostic: (msg) => {
          this.diagnostics.push(msg);
          this.logWarn(msg);
        },
      });
      for (const s of projectLoaded) {
        const managed: ManagedSkill = {
          name: s.name,
          description: s.description,
          content: s.content,
          disableModelInvocation: s.disableModelInvocation,
          allowedTools: s.allowedTools,
          source: s.source,
          rootDir: s.rootDir,
          supportingPaths: s.supportingPaths,
        };
        projectTier.set(s.name, managed);
        merged.set(s.name, managed);
      }
    }

    return { merged, projectTier, globalTier };
  }

  async listSkills(): Promise<AiSkillSummary[]> {
    const { merged } = await this.loadTieredCatalog();
    return [...merged.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        ...(s.disableModelInvocation ? { disableModelInvocation: true } : {}),
      }));
  }

  async prepareForRun(selection: AiSkillsOption | undefined): Promise<PreparedSkillsForRun> {
    if (!selection) {
      return { tools: {} };
    }

    const { merged, projectTier, globalTier } = await this.loadTieredCatalog();
    let pinRefs: AiPinnedSkillRef[] = [];
    let discoverMode: boolean | string[] = false;

    if (selection === true) {
      discoverMode = true;
    } else if (Array.isArray(selection)) {
      discoverMode = selection;
    } else {
      pinRefs = selection.pin ?? [];
      discoverMode = selection.discover ?? false;
    }

    // Resolve deterministically pinned skills respecting explicit source constraints.
    const pinnedSkills: ManagedSkill[] = [];
    const pinnedSourceByName = new Map<string, "project" | "global" | "any">();
    for (const rawRef of pinRefs) {
      const { name, source } = normalizePinRef(rawRef);
      if (!name) continue;
      const prevSource = pinnedSourceByName.get(name);
      if (prevSource !== undefined) {
        if (prevSource !== source) {
          throw new Error(
            `Conflicting skills.pin source constraints for "${name}" ("${prevSource}" vs "${source}").`,
          );
        }
        continue;
      }

      let skill: ManagedSkill | undefined;
      if (source === "project") {
        skill = projectTier.get(name);
        if (!skill) {
          throw new Error(
            `Pinned project skill "${name}" was not found in project/bundled skills (refusing fallback to global skills).`,
          );
        }
      } else if (source === "global") {
        skill = globalTier.get(name);
        if (!skill) {
          throw new Error(`Pinned global skill "${name}" was not found in global skills.`);
        }
      } else {
        skill = merged.get(name);
        if (!skill) {
          throw new Error(`Pinned skill "${name}" was not found in available skills.`);
        }
      }

      pinnedSourceByName.set(name, source);
      pinnedSkills.push(skill);
    }
    const pinnedNameSet = new Set<string>(pinnedSourceByName.keys());

    // Resolve discoverable skills (excluding already-pinned skills and disable-model-invocation).
    const discoverableMap = new Map<string, ManagedSkill>();
    if (discoverMode === true) {
      for (const skill of merged.values()) {
        if (skill.disableModelInvocation || pinnedNameSet.has(skill.name)) continue;
        discoverableMap.set(skill.name, skill);
      }
    } else if (Array.isArray(discoverMode)) {
      for (const rawName of discoverMode) {
        const name = rawName.trim();
        if (!name || pinnedNameSet.has(name)) continue;
        const skill = merged.get(name);
        if (!skill) {
          throw new Error(`Discoverable skill "${name}" was not found in available skills.`);
        }
        if (skill.disableModelInvocation) {
          throw new Error(
            `Skill "${name}" has disable-model-invocation=true and cannot be exposed for model discovery (use skills.pin instead).`,
          );
        }
        discoverableMap.set(skill.name, skill);
      }
    }

    const instructionParts: string[] = [];
    if (pinnedSkills.length > 0) {
      const blocks = pinnedSkills.map((s) => {
        const filesNote =
          s.supportingPaths.length > 0
            ? `\nAvailable reference files (readable via read_skill_file): ${s.supportingPaths.join(", ")}`
            : "";
        return `<pinned_skill name="${escapeXml(s.name)}">\n${s.content.trim()}${filesNote}\n</pinned_skill>`;
      });
      instructionParts.push(
        `The following pinned Agent Skills are active for this task and MUST be followed:\n\n${blocks.join("\n\n")}`,
      );
    }

    if (discoverableMap.size > 0) {
      const entries = [...discoverableMap.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(
          (s) =>
            `  <skill name="${escapeXml(s.name)}" description="${escapeXml(s.description)}" />`,
        )
        .join("\n");
      instructionParts.push(
        `<available_skills>\n${entries}\n</available_skills>\nIf a listed skill is relevant, call load_skill(name) to load its instructions before proceeding.`,
      );
    }

    const loadedSkillNames = new Set<string>(pinnedNameSet);
    const tools: ToolSet = {};

    if (discoverableMap.size > 0) {
      tools.load_skill = tool({
        description:
          "Load the full instructions and reference file listing of an available Agent Skill by name.",
        inputSchema: z.object({
          name: z.string().min(1).describe("Exact skill name from <available_skills>"),
        }),
        execute: async ({ name }) => {
          const skill = discoverableMap.get(name);
          if (!skill) {
            return {
              error: `Skill "${name}" is not in the authorized discoverable skills for this run.`,
            };
          }
          loadedSkillNames.add(skill.name);
          return {
            name: skill.name,
            description: skill.description,
            instructions: skill.content,
            files: skill.supportingPaths,
          };
        },
      });
    }

    const readablePool = new Map<string, ManagedSkill>();
    for (const s of pinnedSkills) {
      if (s.supportingPaths.length > 0) readablePool.set(s.name, s);
    }
    for (const s of discoverableMap.values()) {
      if (s.supportingPaths.length > 0) readablePool.set(s.name, s);
    }

    if (readablePool.size > 0) {
      tools.read_skill_file = tool({
        description:
          "Read a supporting text file (under references/ or assets/) from a pinned or loaded Agent Skill.",
        inputSchema: z.object({
          skillName: z.string().min(1).describe("Skill name"),
          path: z
            .string()
            .min(1)
            .describe("Relative path inside references/ or assets/ (e.g. references/guide.md)"),
        }),
        execute: async ({ skillName, path }) => {
          if (!loadedSkillNames.has(skillName)) {
            return {
              error: `Skill "${skillName}" must be pinned or loaded via load_skill before reading its files.`,
            };
          }
          const skill = readablePool.get(skillName);
          if (!skill) {
            return { error: `Skill "${skillName}" has no readable supporting files.` };
          }
          const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
          if (skill.bundledFiles) {
            const content = skill.bundledFiles[normalized];
            if (content === undefined) {
              return { error: `File "${normalized}" not found in bundled skill "${skillName}".` };
            }
            return { skillName, path: normalized, content };
          }
          if (!skill.rootDir) {
            return { error: `Skill "${skillName}" has no accessible file backing.` };
          }
          try {
            const content = readSafeSkillSupportingFile(
              skill.rootDir,
              normalized,
              new Set(skill.supportingPaths),
            );
            return { skillName, path: normalized, content };
          } catch (err) {
            return {
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
      });
    }

    return {
      instructionsAddendum:
        instructionParts.length > 0 ? instructionParts.join("\n\n") : undefined,
      tools,
    };
  }
}

function fromBundledRecord(rec: BundledSkillRecord): ManagedSkill {
  return {
    name: rec.name,
    description: rec.description,
    content: rec.content,
    disableModelInvocation: rec.disableModelInvocation,
    allowedTools: rec.allowedTools,
    source: "bundled",
    bundledFiles: rec.files,
    supportingPaths: Object.keys(rec.files).sort(),
  };
}
