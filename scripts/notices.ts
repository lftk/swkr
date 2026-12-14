import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import runtime from "../package.json";

const root = join(import.meta.dir, "..");

const LICENSE_FILE_CANDIDATES = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "LICENCE",
  "LICENCE.md",
  "LICENCE.txt",
  "license",
  "license.md",
  "license.txt",
];

// Version-pinned local license copies for npm tarballs that omit a LICENSE file.
const LOCAL_LICENSE_FALLBACKS: Record<string, string> = {
  "@4meta5/skill-loader@0.5.3": "4meta5-skill-loader-0.5.3.md",
  "@ai-sdk/provider-utils@5.0.92": "ai-sdk-provider-utils-5.0.92.md",
};

interface ResolvedPackage {
  name: string;
  version: string;
  dir: string;
}

function resolveDependencyDir(name: string, fromDir: string): string {
  let cur = realpathSync(fromDir);
  while (true) {
    const candidate = join(cur, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    const parent = dirname(cur);
    if (parent === cur) {
      throw new Error(`Could not resolve production dependency "${name}" from ${fromDir}`);
    }
    cur = parent;
  }
}

function collectProductionPackages(): ResolvedPackage[] {
  const seen = new Map<string, ResolvedPackage>();

  const walk = (name: string, fromDir: string) => {
    const dir = resolveDependencyDir(name, fromDir);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
    };
    const key = `${pkg.name}@${pkg.version}`;
    if (seen.has(key)) return;
    seen.set(key, { name: pkg.name, version: pkg.version, dir });
    for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) {
      walk(dep, dir);
    }
  };

  for (const name of Object.keys(runtime.dependencies).sort()) {
    walk(name, root);
  }

  return [...seen.values()].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
  );
}

function collectNestedLicenseNotices(pkgDir: string): string[] {
  const notices: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (depth > 0 && entry.isFile() && /^licen[cs]e(\.(md|txt))?$/i.test(entry.name)) {
        const rel = full.slice(pkgDir.length + 1);
        const body = readFileSync(full, "utf8").trim().replaceAll("\r\n", "\n");
        notices.push(`### Embedded notice (${rel})\n\n${body}`);
      }
    }
  };
  walk(pkgDir, 0);
  return notices;
}

function readPackageLicense(pkg: ResolvedPackage): string {
  const nested = collectNestedLicenseNotices(pkg.dir);
  const appendNested = (base: string): string => {
    const trimmed = base.trim().replaceAll("\r\n", "\n");
    const extra = nested.filter((n) => !trimmed.includes(n.split("\n\n").slice(1).join("\n\n")));
    return extra.length > 0 ? `${trimmed}\n\n${extra.join("\n\n")}` : trimmed;
  };

  for (const filename of LICENSE_FILE_CANDIDATES) {
    const full = join(pkg.dir, filename);
    if (existsSync(full)) {
      return appendNested(readFileSync(full, "utf8"));
    }
  }
  const entries = readdirSync(pkg.dir);
  const match = entries.find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
  if (match) {
    return appendNested(readFileSync(join(pkg.dir, match), "utf8"));
  }

  const key = `${pkg.name}@${pkg.version}`;
  const fallbackFile = LOCAL_LICENSE_FALLBACKS[key];
  if (fallbackFile) {
    return appendNested(readFileSync(join(root, "docs/licenses", fallbackFile), "utf8"));
  }

  throw new Error(
    `Missing LICENSE file for production dependency "${key}" in ${pkg.dir}. Add a verified version-pinned copy under docs/licenses/ and register it in scripts/notices.ts.`,
  );
}

export function thirdPartyNotices(): string {
  if (runtime.packageManager !== "bun@" + Bun.version) {
    throw new Error("Build with " + runtime.packageManager + " to match the bundled Bun notices.");
  }
  const sections = [
    "# Third-party notices",
    "## Bun " + Bun.version,
    "Source and upstream license information: https://github.com/oven-sh/bun/blob/" +
      Bun.revision +
      "/LICENSE.md",
    readFileSync(join(root, "docs/licenses", "bun-" + Bun.version + ".md"), "utf8").trim(),
  ];

  for (const pkg of collectProductionPackages()) {
    const license = readPackageLicense(pkg);
    sections.push(`## ${pkg.name} ${pkg.version}`, license.trim().replaceAll("\r\n", "\n"));
  }
  return sections.join("\n\n") + "\n";
}
