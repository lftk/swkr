import {
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { binaryDigest, buildId, mainPackage, npmDir, platformPackages } from "./build.ts";
import { thirdPartyNotices } from "./notices.ts";

function checkBinary(file: string, target: string) {
  const header = Buffer.alloc(64);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header) !== header.length) throw new Error("Truncated binary: " + file);
  } finally {
    closeSync(fd);
  }
  const [os, cpu] = target.split("-");
  const valid =
    os === "darwin"
      ? header.readUInt32LE() === 0xfeedfacf &&
        header.readUInt32LE(4) === (cpu === "arm64" ? 0x0100000c : 0x01000007) &&
        header.readUInt32LE(12) === 2
      : header.readUInt32BE() === 0x7f454c46 &&
        header[4] === 2 &&
        header[5] === 1 &&
        [2, 3].includes(header.readUInt16LE(16)) &&
        header.readUInt16LE(18) === (cpu === "arm64" ? 183 : 62);
  if (!valid) throw new Error(`Expected a ${target} executable in ${file}`);
  if (os === "darwin" && process.platform === "darwin") {
    const verified = Bun.spawnSync(["codesign", "--verify", "--strict", file]);
    if (!verified.success) {
      throw new Error(
        `Invalid code signature for ${target} executable in ${file}: ${verified.stderr.toString().trim()}`,
      );
    }
  }
}

export function publishPlan(dir: string, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "dry-run": { type: "boolean" },
      publish: { type: "boolean" },
      tag: { type: "string" },
    },
  });
  if (values.publish && values["dry-run"]) throw new Error("Choose --publish or --dry-run");
  const tag = values.tag ?? (mainPackage.manifest.version.includes("-") ? "next" : "latest");
  if (!/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(tag)) throw new Error("Invalid npm tag: " + tag);

  const release = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
  if (release.id !== buildId()) {
    throw new Error("Stale build. Run bun run build:npm again.");
  }
  const notices = thirdPartyNotices();
  const root = join(import.meta.dir, "..");
  return [...platformPackages, mainPackage].map((pkg) => {
    const cwd = join(dir, pkg.dir);
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    if (!isDeepStrictEqual(manifest, pkg.manifest)) {
      throw new Error("Unexpected package manifest in " + cwd);
    }
    for (const file of pkg.manifest.files) {
      const path = join(cwd, file);
      const stat = lstatSync(path);
      if (!stat.isFile() || !stat.size || (file.startsWith("bin/") && !(stat.mode & 0o111))) {
        throw new Error(`Invalid file ${file} in ${cwd}`);
      }
      if (file === "bin/swkr" && "target" in pkg) {
        checkBinary(path, pkg.target);
        if (binaryDigest(path) !== release.binaries[pkg.target]) {
          throw new Error("Modified binary: " + path);
        }
        continue;
      }
      const source = file === "bin/swkr.js" ? "scripts/npm-launcher.cjs" : file;
      const expected =
        file === "THIRD_PARTY_NOTICES.md" ? notices : readFileSync(join(root, source), "utf8");
      if (readFileSync(path, "utf8") !== expected)
        throw new Error("Stale or modified file: " + path);
    }
    const cmd = ["npm", "publish", "--tag", tag, "--access", "public"];
    if (!values.publish) cmd.push("--dry-run");
    return {
      cwd,
      cmd,
      name: pkg.manifest.name,
      version: pkg.manifest.version,
      files: pkg.manifest.files,
    };
  });
}

type Release = ReturnType<typeof publishPlan>[number];

function pack(pkg: Release, dir: string) {
  const result = Bun.spawnSync(
    ["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", dir],
    { cwd: pkg.cwd },
  );
  if (!result.success)
    throw new Error(result.stderr.toString() || "npm pack failed for " + pkg.name);
  const [info] = JSON.parse(result.stdout.toString());
  if (!info.integrity || info.name !== pkg.name || info.version !== pkg.version) {
    throw new Error("Unexpected tarball for " + pkg.name);
  }
  const contents = info.files.map((file: { path: string }) => file.path).sort();
  if (!isDeepStrictEqual(contents, ["package.json", ...pkg.files].sort())) {
    throw new Error("Unexpected tarball contents for " + pkg.name);
  }
  return { path: join(dir, info.filename), integrity: info.integrity as string };
}

function publishedIntegrity(pkg: Release): string | null {
  const spec = pkg.name + "@" + pkg.version;
  const result = Bun.spawnSync(
    ["npm", "view", spec, "dist.integrity", "--json", "--prefer-online"],
    {
      cwd: pkg.cwd,
    },
  );
  const value = JSON.parse(result.stdout.toString() || "null");
  if (!result.success && value?.error?.code === "E404") return null;
  if (!result.success || typeof value !== "string" || !value) {
    throw new Error("Cannot verify " + spec + " on npm. " + result.stderr.toString());
  }
  return value;
}

// Resolve every conflict before publishing anything. Upload the exact tarballs we compared.
export function prepareRelease(
  plan: Release[],
  dir: string,
  lookup = publishedIntegrity,
  packOne = pack,
) {
  return plan.flatMap((pkg) => {
    const spec = pkg.name + "@" + pkg.version;
    const tarball = packOne(pkg, dir);
    const remote = lookup(pkg);
    if (remote === null) return [{ ...pkg, cmd: [...pkg.cmd, tarball.path] }];
    if (remote !== tarball.integrity) {
      throw new Error(
        `Integrity mismatch for ${spec}. Use the original artifacts or bump the version.`,
      );
    }
    console.log(`[${spec}] Already published with matching integrity. Skipping.`);
    return [];
  });
}

if (import.meta.main) {
  const plan = publishPlan(npmDir, process.argv.slice(2));
  const temp = mkdtempSync(join(tmpdir(), "swkr-release-"));
  try {
    for (const { cwd, cmd, name } of prepareRelease(plan, temp)) {
      console.log(`[${name}] ${cmd.join(" ")}`);
      const result = Bun.spawnSync(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"] });
      if (!result.success) throw new Error("npm publish failed for " + name);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
