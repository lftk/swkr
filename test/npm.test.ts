import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { prepareRelease, publishPlan } from "../scripts/publish-npm.ts";
import { buildNpm } from "../scripts/build.ts";
import { version } from "../package.json";
import { localSlack, until } from "./local-slack.ts";

const root = mkdtempSync("/tmp/swkr-npm-");
const dist = join(root, "npm");
const main = join(dist, "swkr");
const launcher = join(main, "bin/swkr.js");
const host = process.platform + "-" + process.arch;
const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];
const names = targets.map((target) => "@lftk/swkr-" + target);
const node = Bun.which("node")!;
const env = { HOME: root, SWKR_HOME: root, SWKR_HTTP_PORT: "0", PATH: join(root, "empty") };

beforeAll(() => {
  expect(node).toBeTruthy();
  buildNpm(root);
  // Emulate the one optional package npm selects for this machine.
  mkdirSync(join(dist, "node_modules/@lftk"), { recursive: true });
  symlinkSync(join(dist, "platforms", host), join(dist, "node_modules/@lftk/swkr-" + host));
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("npm manifests ship a Node launcher and four version-pinned native packages", async () => {
  const pkg = await Bun.file(join(main, "package.json")).json();
  expect(pkg).toMatchObject({
    name: "@lftk/swkr",
    version,
    bin: { swkr: "bin/swkr.js" },
    license: "MIT",
    homepage: "https://github.com/lftk/swkr#readme",
    bugs: { url: "https://github.com/lftk/swkr/issues" },
    repository: { type: "git", url: "git+https://github.com/lftk/swkr.git" },
    publishConfig: { access: "public" },
    optionalDependencies: Object.fromEntries(names.map((name) => [name, version])),
  });
  expect(Object.keys(pkg.optionalDependencies)).toHaveLength(4);
  expect(pkg.description).toBeTruthy();
  expect(pkg.keywords).toContain("slack");
  expect(pkg.os.sort()).toEqual(["darwin", "linux"]);
  expect(pkg.cpu.sort()).toEqual(["arm64", "x64"]);
  expect(pkg.files).toEqual(["bin/swkr.js", "README.md", "LICENSE"]);
  expect(pkg.private).toBeUndefined();
  expect(readFileSync(launcher, "utf8")).toStartWith("#!/usr/bin/env node\n");
  expect(statSync(launcher).mode & 0o777).toBe(0o755);
  expect(readdirSync(join(dist, "platforms")).sort()).toEqual([...targets].sort());
  for (const target of targets) {
    const [os, cpu] = target.split("-");
    const dir = join(dist, "platforms", target);
    const platform = await Bun.file(join(dir, "package.json")).json();
    expect(platform).toMatchObject({
      name: "@lftk/swkr-" + target,
      version,
      os: [os],
      cpu: [cpu],
      files: ["bin/swkr", "LICENSE", "THIRD_PARTY_NOTICES.md"],
      publishConfig: { access: "public" },
      license: "MIT",
    });
    expect(platform.private).toBeUndefined();
    const notices = readFileSync(join(dir, "THIRD_PARTY_NOTICES.md"), "utf8");
    for (const item of [
      Bun.revision,
      "JavaScriptCore",
      "TJ Holowaychuk",
      "Hexagon",
      "Yusuke Wada",
      "Fabian Hiller",
      "Vercel, Inc.",
      "Stefan Terdell",
      "Evgeny Poberezkin",
      "Amar Singh",
    ]) {
      expect(notices).toContain(item);
    }
    const binary = join(dir, "bin/swkr");
    expect(statSync(binary).mode & 0o777).toBe(0o755);
    // Check the executable header without running foreign code.
    const bytes = Buffer.from(await Bun.file(binary).slice(0, 20).arrayBuffer());
    if (os === "darwin") {
      expect(bytes.readUInt32LE()).toBe(0xfeedfacf);
      expect(bytes.readUInt32LE(4)).toBe(cpu === "arm64" ? 0x0100000c : 0x01000007);
      if (process.platform === "darwin") {
        const verified = Bun.spawnSync(["codesign", "--verify", "--strict", binary]);
        expect(verified.success).toBe(true);
      }
    } else {
      expect(bytes.readUInt32BE()).toBe(0x7f454c46);
      expect(bytes.readUInt16LE(18)).toBe(cpu === "arm64" ? 183 : 62);
    }
  }
});

test("release preflight checks all packages and puts the main package last", () => {
  const plan = publishPlan(dist, ["--dry-run"]);
  expect(plan.map((p) => p.name)).toEqual([...names, "@lftk/swkr"]);
  for (const { cmd } of plan) {
    expect(cmd).toContain("--dry-run");
    expect(cmd[cmd.indexOf("--tag") + 1]).toBe(version.includes("-") ? "next" : "latest");
  }
  const override = publishPlan(dist, ["--dry-run", "--tag", "canary"]);
  for (const { cmd } of override) expect(cmd[cmd.indexOf("--tag") + 1]).toBe("canary");
  expect(publishPlan(dist, [])).toEqual(plan);
  expect(publishPlan(dist, ["--publish"]).every((p) => !p.cmd.includes("--dry-run"))).toBe(true);
  expect(() => publishPlan(dist, ["--publish", "--dry-run"])).toThrow();
});

test("preflight rejects truncated binaries, incorrect architectures and stale builds", () => {
  const binary = join(dist, "platforms/linux-x64/bin/swkr");
  renameSync(binary, binary + ".original");
  try {
    writeFileSync(binary, "invalid", { mode: 0o755 });
    expect(() => publishPlan(dist, [])).toThrow("Truncated");
    const header = Buffer.alloc(64);
    header.writeUInt32BE(0x7f454c46);
    header.set([2, 1], 4);
    header.writeUInt16LE(3, 16);
    header.writeUInt16LE(183, 18);
    writeFileSync(binary, header);
    expect(() => publishPlan(dist, [])).toThrow("linux-x64");
    header.writeUInt16LE(62, 18);
    writeFileSync(binary, header);
    expect(() => publishPlan(dist, [])).toThrow("Modified binary");
  } finally {
    renameSync(binary + ".original", binary);
  }
  const stamp = join(dist, "release.json");
  const original = readFileSync(stamp);
  try {
    writeFileSync(stamp, JSON.stringify({ id: "stale" }));
    expect(() => publishPlan(dist, [])).toThrow("Stale build");
  } finally {
    writeFileSync(stamp, original);
  }
});

test("resume compares exact tarballs before publishing and stops on conflict or network errors", () => {
  const plan = publishPlan(dist, []);
  const pack = ({ name }: (typeof plan)[number]) => ({
    path: name + ".tgz",
    integrity: "sha512-" + name,
  });
  const pending = prepareRelease(
    plan,
    root,
    (pkg) => (names.slice(0, 2).includes(pkg.name) ? pack(pkg).integrity : null),
    pack,
  );
  expect(pending.map((p) => p.name)).toEqual([...names.slice(2), "@lftk/swkr"]);
  for (const p of pending) {
    expect(p.cmd).toContain("--dry-run");
    expect(p.cmd.at(-1)).toBe(pack(p).path);
  }
  expect(() =>
    prepareRelease(plan, root, (pkg) => (pkg.name === "@lftk/swkr" ? "different" : null), pack),
  ).toThrow("Integrity mismatch");
  expect(() =>
    prepareRelease(
      plan,
      root,
      () => {
        throw new Error("offline");
      },
      pack,
    ),
  ).toThrow("offline");
});

test("local builds omit foreign binaries, refuse incomplete releases and explain missing dependencies", () => {
  const local = join(root, "local");
  buildNpm(local, true);
  const dir = join(local, "npm");
  expect(readdirSync(join(dir, "platforms"))).toEqual([host]);
  expect(() => publishPlan(dir, ["--dry-run"])).toThrow();
  const result = Bun.spawnSync([node, join(dir, "swkr/bin/swkr.js"), "--version"], { env });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("--omit=optional");
  expect(result.stderr.toString()).toContain("@lftk/swkr-" + host);
});

test("Node launcher explains unsupported platforms", () => {
  const result = Bun.spawnSync(
    [
      node,
      "-e",
      'Object.defineProperty(process, "platform", { value: "win32" }); require(process.argv[1])',
      launcher,
    ],
    { env },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("does not support win32-");
});

test("Node launcher inherits stdout, stderr, arguments and exit status", () => {
  const run = (...args: string[]) => Bun.spawnSync([node, launcher, ...args], { env, cwd: root });
  const info = run("--version");
  expect(info.exitCode).toBe(0);
  expect(info.stdout.toString()).toStartWith("swkr " + version + " (");
  const help = run("--help");
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain("swkr daemon");
  const invalid = run("daemon", "--invalid");
  expect(invalid.exitCode).toBe(1);
  expect(invalid.stderr.toString()).toContain("--invalid");
}, 15000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(
    "Node launcher forwards " + signal + " and waits for daemon cleanup",
    async () => {
      const slack = localSlack();
      writeFileSync(
        join(root, "credentials.json"),
        JSON.stringify({ accounts: [slack.credentials] }),
        { mode: 0o600 },
      );
      const child = Bun.spawn([node, launcher, "daemon"], {
        env,
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const socket = join(root, "run/swkr.sock");
      try {
        await until(() => slack.sockets.size === 1);
        expect(existsSync(socket)).toBe(true);
        if (process.platform !== "win32") {
          expect(statSync(join(root, "run")).mode & 0o777).toBe(0o700);
          expect(statSync(socket).mode & 0o777).toBe(0o600);
        }
        child.kill(signal);
        await until(() => child.exitCode !== null);
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stdout).text()).toContain("received " + signal);
        expect(existsSync(socket)).toBe(false);
      } finally {
        if (child.exitCode === null) child.kill("SIGTERM");
        await slack.stop();
      }
    },
    10000,
  );
}
