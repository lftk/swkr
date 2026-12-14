import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import runtime from "../package.json";
import { thirdPartyNotices } from "./notices.ts";

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
export const npmDir = join(dist, "npm");
const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;

// Fingerprint inputs so two releases with the same package version can be distinguished.
export function buildId() {
  const hash = new Bun.CryptoHasher("sha256").update(Bun.revision);
  const sources = new Bun.Glob("src/**/*.{ts,sql}");
  const licenses = new Bun.Glob("docs/licenses/**/*");
  for (const path of [
    "bun.lock",
    "tsconfig.json",
    "package.json",
    "scripts/build.ts",
    "scripts/notices.ts",
    ...Array.from(licenses.scanSync(root)).sort(),
    ...Array.from(sources.scanSync(root)).sort(),
  ]) {
    hash.update(path).update(readFileSync(join(root, path)));
  }
  return hash.digest("hex").slice(0, 12);
}

export function binaryDigest(file: string) {
  return Bun.CryptoHasher.hash("sha256", Bun.mmap(file, { shared: false }), "hex");
}

export function buildSwkr(outDir: string, target?: (typeof targets)[number]) {
  const notices = thirdPartyNotices();
  mkdirSync(outDir, { recursive: true });
  // Isolate Bun's temporary .bun-build files from other builds and the repository.
  const staging = mkdtempSync(join(outDir, ".build-"));
  try {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        ...(target ? [`--target=bun-${target}`] : []),
        join(root, "src/cli.ts"),
        join(root, "src/runtime/worker-entry.ts"),
        "--define",
        "SWKR_BUILD_ID=" + JSON.stringify(buildId()),
        "--outfile",
        resolve(outDir, "swkr"),
      ],
      { cwd: staging },
    );
    if (!result.success) throw new Error(result.stderr.toString() || "Failed to compile swkr");
    const binary = join(outDir, "swkr");
    chmodSync(binary, 0o755);
    const isDarwinTarget = target ? target.startsWith("darwin-") : process.platform === "darwin";
    if (isDarwinTarget && process.platform === "darwin") {
      // Cross-compiled Bun Mach-O outputs retain Bun's invalidated upstream signature until re-signed.
      const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", binary]);
      if (!sign.success) {
        throw new Error(sign.stderr.toString() || `Failed to ad-hoc sign ${binary}`);
      }
    }
    writeFileSync(join(outDir, "THIRD_PARTY_NOTICES.md"), notices);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const common = {
  version: runtime.version,
  license: runtime.license,
  homepage: "https://github.com/lftk/swkr#readme",
  bugs: { url: "https://github.com/lftk/swkr/issues" },
  repository: { type: "git", url: "git+https://github.com/lftk/swkr.git" },
  publishConfig: { access: "public" },
};

export const platformPackages = targets.map((target) => {
  const [os, cpu] = target.split("-");
  return {
    target,
    dir: join("platforms", target),
    manifest: {
      ...common,
      name: "@lftk/swkr-" + target,
      description: "Precompiled swkr executable for " + target,
      os: [os],
      cpu: [cpu],
      files: ["bin/swkr", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    },
  };
});

export const mainPackage = {
  dir: "swkr",
  manifest: {
    ...common,
    name: runtime.name,
    description: runtime.description,
    keywords: ["slack", "automation", "workers", "cli"],
    bin: { swkr: "bin/swkr.js" },
    files: ["bin/swkr.js", "README.md", "LICENSE"],
    os: ["darwin", "linux"],
    cpu: ["arm64", "x64"],
    optionalDependencies: Object.fromEntries(
      platformPackages.map(({ manifest }) => [manifest.name, manifest.version]),
    ),
  },
};

export function buildNpm(outDir: string, localOnly = false) {
  const selected = localOnly
    ? platformPackages.filter(({ target }) => target === process.platform + "-" + process.arch)
    : platformPackages;
  if (!selected.length) throw new Error("No swkr binary target for this host");

  mkdirSync(outDir, { recursive: true });
  const staging = mkdtempSync(join(outDir, ".npm-"));
  const id = buildId();
  const binaries: Record<string, string> = {};
  try {
    for (const pkg of [...selected, mainPackage]) {
      const dir = join(staging, pkg.dir);
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      console.log(`Building ${pkg.manifest.name}@${runtime.version}`);
      if ("target" in pkg) {
        buildSwkr(bin, pkg.target);
        binaries[pkg.target] = binaryDigest(join(bin, "swkr"));
        renameSync(join(bin, "THIRD_PARTY_NOTICES.md"), join(dir, "THIRD_PARTY_NOTICES.md"));
      } else {
        copyFileSync(join(root, "README.md"), join(dir, "README.md"));
        const launcher = join(bin, "swkr.js");
        copyFileSync(join(import.meta.dir, "npm-launcher.cjs"), launcher);
        chmodSync(launcher, 0o755);
      }
      copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
      writeFileSync(join(dir, "package.json"), JSON.stringify(pkg.manifest, null, 2) + "\n");
    }
    if (id !== buildId()) throw new Error("Sources changed during build. Run build:npm again.");
    writeFileSync(join(staging, "release.json"), JSON.stringify({ id, binaries }, null, 2) + "\n");
    // A local build must never leave stale binaries from an earlier full build.
    const destination = join(outDir, "npm");
    rmSync(destination, { recursive: true, force: true });
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { npm: { type: "boolean" }, local: { type: "boolean" } },
  });
  if (values.npm) buildNpm(dist, values.local);
  else buildSwkr(dist);
}
