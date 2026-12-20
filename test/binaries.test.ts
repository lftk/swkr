import { test, expect, beforeAll, afterAll } from "bun:test";
import { join, resolve } from "node:path";
import {
  cpSync,
  readFileSync,
  statSync,
  symlinkSync,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { installWorker } from "../src/commands/worker.ts";
import { buildSwkr } from "../scripts/build.ts";
import { localSlack, until } from "./local-slack.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { DaemonIpcClient } from "../src/daemon/ipc-client.ts";

const root = resolve(import.meta.dir, "..");
const bin = mkdtempSync("/tmp/swkr-bin-");
beforeAll(() => {
  buildSwkr(bin);
  expect(readdirSync(bin).sort()).toEqual(["THIRD_PARTY_NOTICES.md", "swkr"]);
}, 30000);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

async function harness(handler?: Parameters<typeof localSlack>[0]) {
  const home = mkdtempSync("/tmp/swkr-e2e-");
  // Installed CLI and its detached child must work away from the repo with no Bun on PATH.
  const env = { HOME: home, SWKR_HOME: home, SWKR_HTTP_PORT: "0", PATH: join(home, "empty") };
  const options = { cwd: home, env, stdout: "pipe", stderr: "pipe" } as const;
  const mock = localSlack(handler);
  const src = join(home, "src");
  mkdirSync(src);
  const entry = join(src, "main.ts");
  writeFileSync(join(home, "credentials.json"), JSON.stringify({ accounts: [mock.credentials] }), {
    mode: 0o600,
  });
  const repo = new SlackWorkersRepository(openDatabase(join(home, "data", "swkr.db")));
  const ipc = new DaemonIpcClient(join(home, "run", "swkr.sock"));
  let daemon: ReturnType<typeof launch> | undefined;
  function launch(...args: string[]) {
    return Bun.spawn([join(bin, "swkr"), ...args], options);
  }
  async function putSecret(worker: string, key: string, value: string) {
    const child = Bun.spawn([join(bin, "swkr"), "secret", "put", key, "--worker", worker], {
      ...options,
      stdin: new Blob([value + "\n"]),
    });
    if (await child.exited) throw new Error(await new Response(child.stderr).text());
  }
  function source(...args: string[]) {
    return capture(Bun.spawn([process.execPath, join(root, "src/cli.ts"), ...args], options));
  }
  function cli(...args: string[]) {
    return capture(launch(...args));
  }
  async function capture(child: ReturnType<typeof launch>) {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  async function run(...args: string[]) {
    const { code, out, err } = await cli(...args);
    if (code) throw new Error(args.join(" ") + " failed: " + out + err);
    return out;
  }
  async function start() {
    daemon = launch("daemon");
    await until(() => !!mock.sockets.size || daemon?.exitCode != null);
    if (daemon.exitCode != null) throw new Error(await new Response(daemon.stderr).text());
    expect((await ipc.health())?.ok).toBe(true);
  }
  async function stop() {
    if (!daemon) return;
    daemon.kill("SIGTERM");
    expect(await daemon.exited).toBe(0);
    daemon = undefined;
    await until(() => !mock.sockets.size);
  }
  return {
    repo,
    ipc,
    launch,
    putSecret,
    source,
    cli,
    run,
    start,
    stop,
    entry,
    mock,
    home,
    src,
    async close() {
      try {
        await stop();
      } finally {
        repo.db.close();
        await mock.stop();
        rmSync(home, { recursive: true, force: true });
      }
    },
  };
}

test("ChatGPT login runs without Slack or a browser launcher and handles denied consent", async () => {
  const h = await harness();
  const child = h.launch("openai", "login");
  try {
    const reader = child.stdout.getReader();
    const line = new TextDecoder().decode((await reader.read()).value);
    const start = line.match(/http:\/\/127\.0\.0\.1:\d+\/start\/[\w-]+/)![0];
    const response = await fetch(start, { redirect: "manual" });
    const auth = new URL(response.headers.get("location")!);
    expect(auth.origin).toBe("https://auth.openai.com");
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", auth.searchParams.get("state")!);
    callback.searchParams.set("error", "access_denied");
    expect((await fetch(callback)).status).toBe(400);
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("denied");
    expect(JSON.parse(await h.run("openai", "status", "--json"))).toEqual({ accounts: [] });
    expect((await h.cli("openai", "models")).err).toContain("swkr openai login");
  } finally {
    if (child.exitCode === null) child.kill();
    await h.close();
  }
}, 10000);

test("scaffold skips self messages, keeps text out of logs and explains secret activation", async () => {
  const h = await harness();
  try {
    await h.run("new", h.src, "--name", "example");
    const ignored = readFileSync(join(h.src, ".gitignore"), "utf8").split("\n");
    expect(ignored).toEqual(
      expect.arrayContaining([".env", ".env.*", ".swkr/", "credentials.json", "*.log"]),
    );
    await h.start();
    await h.run("install", h.src);
    h.mock.send({ type: "message", channel: "C", ts: "0", user: "U", text: "manual" });
    h.mock.send({ type: "message", channel: "C", ts: "1", user: "Alice", text: "private message" });
    await until(() => h.repo.kv.get("example", "last_seen_ts") === "1");
    const logs = h.repo.logs.list({ workerName: "example" });
    expect(JSON.stringify(logs)).not.toContain("private message");
    expect(logs.filter((r) => r.source === "worker")).toHaveLength(1);
    const row = logs.find((r) => r.source === "worker")!;
    expect(row.message).toBe("message");
    expect(await h.run("logs", "example", "--limit=20")).toContain("[example] [worker] message");
    expect(await h.run("logs", "other")).toBe("");
    expect(JSON.parse(row.dataJson!)).toEqual({ account: "work", channel: "C" });
    h.repo.secrets.set("example", "test", "value");
    expect(await h.run("secret", "delete", "test", "--worker", "example")).toContain(
      "daemon restart",
    );
    expect(h.mock.requests.filter((r) => r.method.startsWith("chat."))).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 10000);

test("start waits for readiness, is idempotent and restart waits for shutdown", async () => {
  const h = await harness();
  const { ipc } = h;
  try {
    writeFileSync(
      h.entry,
      `export default {
      async init(env) {
        await Bun.sleep(150);
        await env.kv.set("previousShutdown", (await env.kv.get("stopped")) ?? false);
        await env.slack.chat.postMessage({channel:"C", text:"trial"});
      },
      async shutdown(env) {
        await Bun.sleep(200);
        await env.kv.set("stopped", true);
      }
    }`,
    );
    expect(await h.run("install", h.src, "--name", "lifecycle")).toContain("swkr start");
    expect(await ipc.health()).toBeNull();

    const starting = h.run("start");
    await until(() => existsSync(join(h.home, "run", "swkr.sock")));
    const repeated = h.run("start");
    const first = await starting;
    const health = await ipc.health();
    expect(first).toContain("Slack Workers started");
    expect(first).toContain("1/1 connected");
    expect(first).toContain("1 active");
    expect(health).toMatchObject({ state: "ready" });
    const live = await h.ipc.getStatus();
    expect(live?.protocolVersion).toBe(1);
    expect(live?.version).toBe(health?.version);
    expect(live?.buildId).toBe(health?.buildId);
    expect((await h.cli("status")).err).toBe("");
    expect(await repeated).toContain("already running");
    expect((await ipc.health())?.pid).toBe(health?.pid);
    expect(h.repo.kv.get("lifecycle", "previousShutdown")).toBe(false);
    expect(await h.run("restart")).toContain("started");
    expect((await ipc.health())?.pid).not.toBe(health?.pid);
    expect(h.repo.kv.get("lifecycle", "previousShutdown")).toBe(true);
    expect(h.mock.requests.filter((r) => r.method === "chat.postMessage")).toHaveLength(2);
    expect(h.mock.requests.filter((r) => r.method === "rtm.connect")).toHaveLength(2);
    expect(await h.run("stop")).toContain("Stopped");
    expect(await ipc.health()).toBeNull();
    expect(await h.run("stop")).toContain("not running");
    expect(await Bun.file(join(h.home, "logs", "swkr.log")).text()).toContain(
      "shutting down gracefully",
    );
  } finally {
    await h.run("stop");
    await h.close();
  }
}, 15000);

test("install --start activates exactly once on cold start and hot reload, reporting rejection", async () => {
  const h = await harness();
  const install = () => h.run("install", h.src, "--name", "auto", "--start");
  try {
    writeFileSync(
      h.entry,
      `export default {async init(env) {
      await env.kv.set("init", ((await env.kv.get("init")) ?? 0) + 1);
      await env.slack.chat.postMessage({channel:"C",text:"test"});
    }}`,
    );
    expect(await install()).toContain("activated auto");
    expect(h.repo.kv.get("auto", "init")).toBe(1);
    expect(await install()).toContain("activated auto");
    await Bun.sleep(450);
    expect(h.repo.kv.get("auto", "init")).toBe(2);
    expect(h.mock.requests.filter((r) => r.method === "rtm.connect")).toHaveLength(1);
    expect(h.mock.requests.filter((r) => r.method === "chat.postMessage")).toHaveLength(2);
    const dir = join(h.home, "workers", "auto");
    expect(readdirSync(dir).sort()).toEqual(["main.js", "meta.json"]);
    expect((await h.ipc.getStatus())?.workers[0]?.entryPath).toBe(join(dir, "main.js"));
    const meta = await Bun.file(join(dir, "meta.json")).json();
    expect(new Date(meta.installedAt).toISOString()).toBe(meta.installedAt);
    expect(meta).not.toHaveProperty("deployedAt");
    const status = JSON.parse(await h.run("status", "--json"));
    expect(status.workers[0].installedAt).toBe(meta.installedAt);
    expect(status.workers[0]).not.toHaveProperty("deployedAt");
    expect(status.invalidWorkers).toEqual([]);
    expect(status).not.toHaveProperty("invalidDeployments");
    expect(meta).not.toHaveProperty("version");
    expect(meta).not.toHaveProperty("previous");
    writeFileSync(
      h.entry,
      `export default {async init(env){
      await env.kv.set("failures", ((await env.kv.get("failures")) ?? 0) + 1);
      throw new Error("broken")
    }}`,
    );
    const bad = await h.cli("install", h.src, "--name", "auto", "--start");
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("Activation failed");
    expect(await h.run("status")).toMatch(/auto\s+running/);
    await Bun.sleep(450);
    expect(h.repo.kv.get("auto", "failures")).toBe(1);
    expect(h.repo.kv.get("auto", "init")).toBe(2);
    expect(readFileSync(join(dir, "main.js"), "utf8")).toContain("broken");
    await h.run("stop");
    const cold = await h.cli("install", h.src, "--name", "auto", "--start");
    expect(cold.code).toBe(1);
    expect(cold.err).toContain("Activation failed");
    expect(await h.run("status")).toMatch(/auto\s+unloaded/);
    expect(h.repo.kv.get("auto", "failures")).toBe(2);
    writeFileSync(h.entry, 'export default {async init(env){await env.kv.set("recovered",true)}}');
    expect(await install()).toContain("activated auto");
    expect(h.repo.kv.get("auto", "recovered")).toBe(true);
  } finally {
    await h.run("stop");
    await h.close();
  }
}, 15000);

test("a watcher-first installation uses the new config and a later IPC request reuses the same thread", async () => {
  const h = await harness();
  try {
    const config = join(h.src, "swkr.jsonc");
    const configure = (label: string) =>
      writeFileSync(config, JSON.stringify({ name: "watched", vars: { LABEL: label } }));
    writeFileSync(
      h.entry,
      `export default {
      async init(env) {
        const starts = await env.kv.get("starts") ?? [];
        await env.kv.set("starts", [...starts, env.vars.LABEL]);
      }
    }`,
    );
    configure("first");
    await h.start();
    await h.run("install", h.src);
    configure("second");
    // Publish without CLI notification so fs.watch wins the race.
    await installWorker(h.src, join(h.home, "workers"));
    const starts = () => h.repo.kv.get<string[]>("watched", "starts");
    await until(() => starts()?.length === 2);
    expect((await h.ipc.reloadWorker("watched"))?.reloaded).toEqual(["watched"]);
    expect(starts()).toEqual(["first", "second"]);
  } finally {
    await h.close();
  }
}, 10000);

test("foreground daemon owns the CLI process and handles a graceful stop", async () => {
  const h = await harness();
  const child = h.launch("daemon");
  try {
    await until(() => h.mock.sockets.size === 1);
    const status = await h.run("status");
    expect(status).toContain("pid=" + child.pid);
    expect(child.exitCode).toBeNull();
    await h.run("stop");
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toContain("[swkr daemon] ready");
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    await h.close();
  }
}, 10000);

test("start and install --start report missing credentials without starting a daemon", async () => {
  const h = await harness();
  try {
    rmSync(join(h.home, "credentials.json"));
    writeFileSync(h.entry, "export default {slack(){}}");
    for (const args of [["start"], ["install", h.src, "--name", "pending", "--start"]]) {
      const result = await h.cli(...args);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("swkr auth import");
    }
    expect(await h.run("status")).toMatch(/pending\s+offline/);
    expect(h.mock.requests).toEqual([]);
  } finally {
    await h.close();
  }
});

test("concurrent starts share a daemon and never replace a regular file at the socket path", async () => {
  const h = await harness();
  const path = join(h.home, "run", "swkr.sock");
  try {
    const results = await Promise.all(Array.from({ length: 4 }, () => h.run("start")));
    expect(new Set(results.map((s) => s.match(/pid=(\d+)/)?.[1])).size).toBe(1);
    expect(h.mock.requests.filter((r) => r.method === "rtm.connect")).toHaveLength(1);
    await h.run("stop");
    writeFileSync(path, "keep this file");
    const error = await h.cli("start");
    expect(error.code).not.toBe(0);
    expect(await Bun.file(path).text()).toBe("keep this file");
  } finally {
    if (await new DaemonIpcClient(path).health()) await h.run("stop");
    await h.close();
  }
}, 15000);

test("ordinary standalone commands use embedded types without starting Slack", async () => {
  const h = await harness();
  try {
    expect(await h.run("--help")).toContain("swkr daemon");
    expect(await h.run("--version")).toMatch(/^swkr \S+ \([a-f0-9]{12}\)/);
    expect(await h.run("status")).toContain("stopped");
    expect((await h.cli("daemon", "--invalid")).code).toBe(1);
    const next = await h.run("new", h.src, "--name", "embedded");
    expect(next).toContain("npm install");
    expect(next).toContain("bun install");
    expect(next).toContain("swkr install");
    expect(next).not.toContain("swkr deploy");
    const pkg = await Bun.file(join(h.src, "package.json")).json();
    // Installing dependencies must never invoke a Worker lifecycle command.
    expect(pkg.scripts).toEqual({ dev: "swkr dev" });
    expect(pkg.devDependencies["@slack/types"]).toBeTruthy();
    expect(pkg.devDependencies["@slack/web-api"]).toBeTruthy();
    writeFileSync(join(h.src, "swkr.jsonc"), JSON.stringify({ vars: { REGION: "test" } }));
    const installed = await h.run("install", h.src, "--name", "embedded");
    expect(installed).toContain('Installed Worker "embedded"');
    expect(installed).toContain("offline");
    const types = await Bun.file(join(h.src, "swkr.d.ts")).text();
    expect(types).toContain("interface SlackWorkerEnv");
    expect(types).toContain('import("@slack/types").SlackEvent');
    expect(types).toContain("REGION: string");
    expect(types).not.toContain("ENV_LABEL: string");
    expect(await h.ipc.health()).toBeNull();
    expect(h.mock.requests).toEqual([]);
    expect(existsSync(join(h.home, "logs", "swkr.log"))).toBe(false);
  } finally {
    await h.close();
  }
});

test("explicit daemon owns the foreground, rejects duplicates and drains on SIGINT", async () => {
  const h = await harness();
  const child = h.launch("daemon");
  try {
    await until(() => h.mock.sockets.size === 1);
    const duplicate = await h.cli("daemon");
    expect(duplicate.code).toBe(1);
    expect(duplicate.err).toContain("already running");
    expect(await h.ipc.health()).toMatchObject({
      pid: child.pid,
      protocolVersion: 1,
    });
    expect(h.mock.requests.filter((r) => r.method === "rtm.connect")).toHaveLength(1);
    child.kill("SIGINT");
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toContain("received SIGINT");
    expect(await h.ipc.health()).toBeNull();
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    await h.close();
  }
}, 10000);

test("source CLI starts its own Worker runtime and the installed CLI can upgrade it", async () => {
  const h = await harness();
  try {
    writeFileSync(
      h.entry,
      'export default {async init(env){ await env.kv.set("init",(await env.kv.get("init")??0)+1) }}',
    );
    expect((await h.source("install", h.src, "--name", "transition")).out).toContain("offline");
    expect((await h.source("start")).out).toContain("1 active");
    const old = await h.ipc.health();
    expect(old?.buildId).toBe("source");
    expect((await h.source("status")).err).toBe("");
    for (const cmd of ["status", "start"]) {
      const result = await h.cli(cmd);
      expect(result.code).toBe(0);
      expect(result.err).toContain("swkr restart");
      expect(result.out).toContain("pid=" + old?.pid);
    }
    expect(await h.run("restart")).toContain("started");
    const health = await h.ipc.health();
    expect(health?.pid).not.toEqual(old?.pid);
    expect(health?.buildId).toMatch(/^[a-f0-9]{12}$/);
    expect((await h.ipc.getStatus())?.buildId).toEqual(health?.buildId);
    expect((await h.cli("status")).err).toBe("");
    expect(h.repo.kv.get("transition", "init")).toBe(2);
    expect((await h.source("stop")).code).toBe(0);
    expect(await h.ipc.health()).toBeNull();
  } finally {
    await h.run("stop");
    await h.close();
  }
}, 15000);

test("incompatible IPC cannot mutate live installations or start a competing daemon", async () => {
  const h = await harness();
  const run = join(h.home, "run");
  mkdirSync(run, { recursive: true });
  const requests: string[] = [];
  const server = Bun.serve({
    unix: join(run, "swkr.sock"),
    fetch(req) {
      requests.push(req.method + " " + new URL(req.url).pathname);
      return Response.json({
        ok: true,
        pid: process.pid,
        state: "ready",
        protocolVersion: 999,
      });
    },
  });
  try {
    writeFileSync(h.entry, "export default {slack(){}}");
    for (const args of [["install", h.src, "--start"], ["status"], ["start"]]) {
      const result = await h.cli(...args);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Incompatible daemon IPC");
      expect(result.err).toContain("swkr restart");
    }
    expect(requests.every((r) => r.startsWith("GET "))).toBe(true);
    expect(existsSync(join(h.home, "workers"))).toBe(false);
    expect(h.mock.requests).toEqual([]);
  } finally {
    await server.stop(true);
    await h.close();
  }
});

test("secret put hides terminal input, preserves multiline values and cancels without writing", async () => {
  const h = await harness();
  try {
    for (const cancel of [false, true]) {
      let output = "";
      await using terminal = new Bun.Terminal({
        data(_, bytes) {
          output += new TextDecoder().decode(bytes);
        },
      });
      const child = Bun.spawn([join(bin, "swkr"), "secret", "put", "KEY", "--worker", "demo"], {
        env: { SWKR_HOME: h.home },
        terminal,
      });
      try {
        await until(() => output.includes("Input is hidden"));
        terminal.write(cancel ? "private-cancel\x03" : "private-1\rprivate-2\r\x04");
        await until(() => child.exitCode !== null);
        expect(await child.exited).toBe(cancel ? 130 : 0);
        expect(output).not.toContain("private-");
        expect(h.repo.secrets.getMap("demo").KEY).toBe("private-1\nprivate-2");
      } finally {
        if (child.exitCode == null) child.kill();
      }
    }
    await h.putSecret("demo", "KEY", "a\nb");
    expect(h.repo.secrets.getMap("demo").KEY).toBe("a\nb");
  } finally {
    await h.close();
  }
}, 15000);

test("auth import hides multiline pastes and submits on Enter without waiting for EOF", async () => {
  const h = await harness();
  try {
    const help = await h.run("auth", "import", "--help");
    expect(help).toContain("https://app.slack.com/client");
    expect(help).toContain("Copy as cURL");
    expect(help).toContain("press Enter");

    // Deliberately omit the cookie so parsing stops before any network call.
    const lastLine = "  --data-raw 'token=xoxc-private'";
    for (const paste of [
      "\x1b[200~curl 'https://example.invalid'\r\n\r\n" + lastLine + "\r\n\x1b[201~",
      "curl 'https://example.invalid' \\\r\n" + lastLine,
    ]) {
      let output = "";
      await using terminal = new Bun.Terminal({
        data(_, bytes) {
          output += new TextDecoder().decode(bytes);
        },
      });
      const child = Bun.spawn([join(bin, "swkr"), "auth", "import", "--account", "demo"], {
        env: { SWKR_HOME: h.home },
        terminal,
      });
      try {
        await until(() => output.includes("Input is hidden"));
        expect(output).toContain('"demo"');
        expect(output).toContain("https://app.slack.com/client");
        terminal.write(paste);
        if (paste.startsWith("\x1b")) await until(() => output.includes("Paste received"));
        terminal.write("\r");
        await until(() => output.includes("Could not find d=xoxd-"));
        expect(await child.exited).toBe(1);
        expect(output).not.toContain("xoxc-private");
      } finally {
        if (child.exitCode == null) child.kill();
      }
    }
  } finally {
    await h.close();
  }
}, 15000);

test("auth import reads piped input to EOF without interactive prompts", async () => {
  const child = Bun.spawn([join(bin, "swkr"), "auth", "import"], {
    stdin: new Blob(["curl 'https://example.invalid'\n\n--data-raw 'token=xoxc-private'"]),
    stderr: "pipe",
  });
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
  const err = await new Response(child.stderr).text();
  expect(err).toContain("Could not find d=xoxd-");
  expect(err).not.toContain("xoxc-private");
  expect(err).not.toContain("Paste");
});

test("compiled CLI scopes help and rejects unknown commands and invalid options before mutations", async () => {
  const h = await harness();
  try {
    const help = await h.run("--help");
    for (const section of ["Authentication", "Development", "Workers", "Runtime"])
      expect(help).toContain("\n" + section + "\n");
    for (const [command, args] of [
      ["dev", "[dir|file]"],
      ["install", "[dir|file] [--name <name>] [--start]"],
      ["uninstall", "[name] [--purge]"],
      ["auth remove", "<account>"],
      ["secret delete", "<key> [--worker <name>]"],
    ] as const) {
      const usage = `swkr ${command} ${args}`;
      expect(help).toContain(usage);
      expect(await h.run(...command.split(" "), "--help")).toContain("Usage: " + usage);
    }
    const logs = await h.run("logs", "--help");
    expect(logs).toContain("-f|--follow");
    expect(logs).not.toContain("swkr install");
    expect(help).not.toMatch(
      /Maintenance|--offline|--skip|--dry-run|swkr (deploy|remove|results|replay|storage|timers|rollback)/,
    );
    expect(await h.run("secret", "list", "--help")).toContain("--worker");
    for (const args of [
      ["dev", "--offline"],
      ["dev", "--offline", "-"],
      ["dev", h.src, "--offline", "events.json"],
      ["deploy", h.src],
      ["remove", "w"],
      ["list"],
      ["workers"],
      ["tail"],
      ["types"],
      ["rollback", "w"],
      ["timers", "list"],
      ["timers", "cancel", "w", "key"],
      ["logs", "--once"],
      ["logs", "--worker", "w"],
      ["start", "--foreground"],
      ["restart", "--foreground"],
      ["install", h.src, "--dryrun"],
      ["replay", "w", "1", "--dryrun"],
      ["uninstall", "w", "--pruge"],
    ]) {
      const result = await h.cli(...args);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Unknown");
    }
    expect(existsSync(join(h.home, "workers"))).toBe(false);
    expect(h.mock.requests).toEqual([]);
  } finally {
    await h.close();
  }
});

function presenceFrames(h: Awaited<ReturnType<typeof harness>>): string[][] {
  return h.mock.frames.flatMap((frame) => {
    const { type, ids } = frame as { type: string; ids: string[] };
    return type === "presence_sub" ? [ids] : [];
  });
}

test("presence follows the active instance across failed init, replacement, reconnect, disable and uninstall", async () => {
  const h = await harness();
  const install = (name: string, user: string, fail = false) => {
    writeFileSync(
      h.entry,
      `export default {
      async init(env) {
        await env.slack.watchPresence("shared");
        await env.slack.watchPresence("${user}");
        await env.slack.watchPresence("${user}");
        if (${fail}) {
          await env.slack.unwatchPresence("old");
          throw new Error("init rejected");
        }
      },
      async slack(ev, env) {
        if (env.workerName !== "watcher") return;
        await env.slack.watchPresence("dynamic");
        await env.kv.set("seen", await env.slack.listWatchedPresence());
      },
      async shutdown(env) {
        await env.slack.unwatchPresence("shared");
        await env.slack.watchPresence("retired");
      }
    }`,
    );
    return h.run("install", h.src, "--name", name);
  };
  const expectLatest = async (ids: string[]) => {
    await until(() => JSON.stringify(presenceFrames(h).at(-1)) === JSON.stringify(ids));
  };
  try {
    await install("watcher", "old");
    await install("peer", "peer");
    await h.start();
    await expectLatest(["old", "peer", "shared"]);
    await expect(install("watcher", "failed", true)).rejects.toThrow("init rejected");
    h.mock.send({ type: "message", channel: "C", text: "check" });
    await until(() => h.repo.kv.get("watcher", "seen") !== null);
    expect(h.repo.kv.get("watcher", "seen")).toEqual(
      ["dynamic", "old", "shared"].map((user) => ({ accountId: "work", user })),
    );
    await expectLatest(["dynamic", "old", "peer", "shared"]);
    await install("watcher", "new");
    await expectLatest(["new", "peer", "shared"]);
    await h.run("uninstall", "peer");
    await expectLatest(["new", "shared"]);
    const prior = presenceFrames(h).length;
    h.mock.send({ type: "goodbye" });
    await until(() => presenceFrames(h).length > prior);
    expect(presenceFrames(h).at(-1)).toEqual(["new", "shared"]);
    await h.run("disable", "watcher");
    await expectLatest([]);
    await h.run("enable", "watcher");
    await expectLatest(["new", "shared"]);
    await h.run("uninstall", "watcher");
    await expectLatest([]);
    const ids = presenceFrames(h).flat();
    expect(ids).not.toContain("failed");
    expect(ids).not.toContain("retired");
  } finally {
    await h.close();
  }
}, 15000);

test("dev attaches to daemon via IPC, supports concurrent dev sessions on one Slack WS, and refreshes declarations without double reload", async () => {
  const h = await harness();
  const config = join(h.src, "swkr.jsonc");
  const dts = join(h.src, "swkr.d.ts");
  writeFileSync(
    h.entry,
    `export default {
      async init(env) {
        await env.slack.watchPresence(env.vars.FIRST ? "before" : "after");
      },
      async slack(ev, env, ctx) {
        if (ev.user === ctx.selfUserId) return;
        env.log.info("dev-got", { text: ev.text });
        await env.slack.chat.postMessage({ channel: ev.channel, text: "echo:" + ev.text });
      },
    };`,
  );
  writeFileSync(config, JSON.stringify({ name: "live", vars: { FIRST: "1" } }));

  // Without a running daemon, live `swkr dev` fails fast with a clear hint.
  const noDaemon = await h.cli("dev", h.src);
  expect(noDaemon.code).toBe(1);
  expect(noDaemon.err).toContain("swkr start");
  expect(noDaemon.err).not.toContain("--offline");

  await h.start();
  const src2 = join(h.home, "src2");
  mkdirSync(src2, { recursive: true });
  writeFileSync(
    join(src2, "main.ts"),
    `export default {
      async init(env) { await env.slack.watchPresence("peer"); },
      async slack(ev, env) {
        env.log.info("peer-got:" + ev.text);
      },
    };`,
  );

  const child1 = h.launch("dev", h.src);
  const child2 = h.launch("dev", src2);
  try {
    await until(() => existsSync(dts) && readFileSync(dts, "utf8").includes("FIRST: string"));
    await until(() => presenceFrames(h).at(-1)?.join() === "before,peer");
    await Bun.sleep(250);
    // Both concurrent dev sessions share the daemon's single Slack WS connection (no extra sockets, no dev.db).
    expect(h.mock.sockets.size).toBe(1);
    expect(existsSync(join(h.home, "data", "dev.db"))).toBe(false);

    h.mock.send({ type: "message", channel: "C", user: "Alice", ts: "1", text: "hi-dev" });
    await until(() => h.mock.requests.some((r) => r.method === "chat.postMessage"));
    // The replying Worker filters its own account. Its peer still receives the exact post.
    h.mock.send({ type: "message", channel: "C", user: "U", ts: "1.000001", text: "echo:hi-dev" });
    await Bun.sleep(300);

    writeFileSync(config, JSON.stringify({ name: "live", vars: { SECOND: "2" } }));
    await until(() => readFileSync(dts, "utf8").includes("SECOND: string"));
    expect(readFileSync(dts, "utf8")).not.toContain("FIRST: string");
    await until(() => presenceFrames(h).at(-1)?.join() === "after,peer");
    await Bun.sleep(650);

    child1.kill("SIGTERM");
    expect(await child1.exited).toBe(0);
    await until(() => presenceFrames(h).at(-1)?.join() === "peer");
    child2.kill("SIGTERM");
    expect(await child2.exited).toBe(0);
    await until(() => presenceFrames(h).at(-1)?.length === 0);

    const out1 = await new Response(child1.stdout).text();
    const out2 = await new Response(child2.stdout).text();
    expect(out1.match(/loaded "live"/g)).toHaveLength(2);
    expect(out1).toContain("dev-got");
    expect(out2).toContain("peer-got:hi-dev");
    expect(out2).toContain("peer-got:echo:hi-dev");
    const posts = h.mock.requests.filter((r) => r.method === "chat.postMessage");
    expect(posts.map((p) => p.params.get("text"))).toEqual(["echo:hi-dev"]);
  } finally {
    if (child1.exitCode === null) child1.kill("SIGTERM");
    if (child2.exitCode === null) child2.kill("SIGTERM");
    await Promise.all([child1.exited, child2.exited]);
    await h.close();
  }
}, 15000);

test("install only updates generated declarations and preserves custom files and links", async () => {
  const h = await harness();
  const dts = join(h.src, "swkr.d.ts");
  try {
    await h.run("new", h.src, "--name", "project");
    const initial = statSync(dts);
    await h.run("install", h.src);
    expect(statSync(dts).mtimeMs).toBe(initial.mtimeMs);
    writeFileSync(dts, "// Auto-generated by swkr. Do not edit by hand.\n");
    await h.run("install", h.src);
    expect(readFileSync(dts, "utf8")).toContain("ENV_LABEL: string");
    writeFileSync(dts, "custom");
    await h.run("install", h.src);
    expect(readFileSync(dts, "utf8")).toBe("custom");
    rmSync(dts);
    const target = join(h.home, "outside");
    writeFileSync(target, "// Auto-generated by swkr. Do not edit by hand.");
    symlinkSync(target, dts);
    await h.run("install", h.src);
    expect(readFileSync(target, "utf8")).toBe("// Auto-generated by swkr. Do not edit by hand.");
  } finally {
    await h.close();
  }
}, 10000);

test("echo and lyrics-status run together through a shared daemon", async () => {
  const h = await harness((req) => {
    if (req.method === "users.profile.get") {
      return Response.json({
        ok: true,
        profile: {
          status_text: "Focus time",
          status_emoji: ":headphones:",
          status_expiration: 0,
        },
      });
    }
  });
  try {
    for (const name of ["echo", "lyrics-status"]) {
      const project = join(h.home, name);
      cpSync(join(root, "examples", name), project, { recursive: true });
      if (name === "echo") {
        const path = join(project, "swkr.jsonc");
        const config = Bun.JSONC.parse(readFileSync(path, "utf8")) as {
          vars: Record<string, string>;
        };
        expect(config.vars).toEqual({ ACCOUNT: "", CHANNEL: "" });
        config.vars = { ACCOUNT: "work", CHANNEL: "C1" };
        writeFileSync(path, JSON.stringify(config));
      }
      await h.run("install", project);
    }
    await h.start();

    const posts = () => h.mock.requests.filter((r) => r.method === "chat.postMessage");
    const profileGets = () => h.mock.requests.filter((r) => r.method === "users.profile.get");
    const profileSets = () => h.mock.requests.filter((r) => r.method === "users.profile.set");

    const ts = (Date.now() / 1000).toFixed(6);
    // Self message is ignored; other user's message on the same channel is echoed after it.
    h.mock.send({ type: "message", channel: "C1", user: "U", ts, text: "Self note" });
    h.mock.send({
      type: "message",
      channel: "C1",
      user: "U1",
      ts: (Number(ts) + 1).toFixed(6),
      text: "Can we ship?",
    });

    await until(() => posts().length > 0 && h.repo.kv.get("lyrics-status", "idx") === 1);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.params.get("text")).toBe("🔊 Can we ship?");
    expect(profileGets()).toHaveLength(1);
    expect(h.repo.kv.get("lyrics-status", "saved_status")).toEqual({
      text: "Focus time",
      emoji: ":headphones:",
      expiration: 0,
    });
    expect(profileSets()).toHaveLength(1);
    const firstProfile = JSON.parse(profileSets()[0]!.params.get("profile")!) as {
      status_text: string;
      status_emoji: string;
      status_expiration: number;
    };
    expect(firstProfile.status_text).toContain("窗台电台");
    expect(firstProfile.status_emoji).toBe(":radio:");
    expect(firstProfile.status_expiration).toBeGreaterThan(0);

    await h.stop();
    expect(profileSets()).toHaveLength(2);
    const restoredProfile = JSON.parse(profileSets()[1]!.params.get("profile")!) as {
      status_text: string;
      status_emoji: string;
      status_expiration: number;
    };
    expect(restoredProfile).toEqual({
      status_text: "Focus time",
      status_emoji: ":headphones:",
      status_expiration: 0,
    });
    expect(h.repo.kv.get("lyrics-status", "saved_status")).toBeNull();
  } finally {
    await h.close();
  }
});

test("dev reports the original init error even when loading an installed Worker", async () => {
  const h = await harness();
  try {
    writeFileSync(h.entry, 'export default { init() { throw new Error("broken init") } }');
    await h.run("install", h.src, "--name", "broken");
    await h.start();
    const failure = await h.cli("dev", join(h.home, "workers", "broken"));
    expect(failure.code).toBe(1);
    expect(failure.err).toContain("broken init");
    expect(failure.err).not.toContain("No Slack Worker entry");
    expect((await h.ipc.health())?.state).toBe("ready");
  } finally {
    await h.close();
  }
});

test("status identifies invalid Workers when installed metadata is incomplete", async () => {
  const h = await harness();
  try {
    const dir = join(h.home, "workers", "broken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.js"), "export default {}");
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({ entryFile: "main.ts", sourceDir: h.src, config: {} }),
    );
    writeFileSync(h.entry, "export default {}");
    await h.run("install", h.src, "--name", "healthy");
    await h.start();
    const status = JSON.parse(await h.run("status", "--json"));
    expect(status.workers).toContainEqual(
      expect.objectContaining({ name: "healthy", state: "running" }),
    );
    expect(status.invalidWorkers).toEqual([
      { name: "broken", error: expect.stringContaining("meta.json") },
    ]);
  } finally {
    await h.close();
  }
});

test("compiled reload applies batched secrets once and disabled Workers keep timers visible until uninstall", async () => {
  const h = await harness();
  try {
    writeFileSync(
      join(h.src, "swkr.jsonc"),
      JSON.stringify({ name: "state", triggers: { crons: ["@daily"] } }),
    );
    const install = (version: number) => {
      writeFileSync(
        h.entry,
        `export default {
        async init(env) {
          await env.kv.set("version", ${version});
          await env.kv.set("starts", ((await env.kv.get("starts")) ?? 0) + 1);
          await env.kv.set("removed", env.vars.OLD ?? "unset");
          await env.kv.set("secret", env.vars.SECRET ?? "unset");
          await env.timers.set("pending", { delayMs: 60000 });
        },
        async slack(ev, env) { await env.kv.set(ev.text, true); },
        timer() {}, scheduled() {}
      }`,
      );
      return h.run("install", h.src);
    };
    await h.start();
    await h.putSecret("state", "OLD", "old");
    await install(1);
    expect(h.repo.kv.get("state", "version")).toBe(1);
    await install(2);
    expect(h.repo.kv.get("state", "version")).toBe(2);
    await h.putSecret("state", "SECRET", "first");
    await h.putSecret("state", "SECRET", "updated");
    await h.run("secret", "delete", "OLD", "--worker", "state");
    await Bun.sleep(450);
    expect(h.repo.kv.get("state", "starts")).toBe(2);
    expect(h.repo.kv.get("state", "secret")).toBe("unset");
    expect(h.repo.kv.get("state", "removed")).toBe("old");
    await h.run("reload", "state");
    expect(h.repo.kv.get("state", "secret")).toBe("updated");
    expect(h.repo.kv.get("state", "removed")).toBe("unset");
    expect(h.repo.kv.get("state", "starts")).toBe(3);
    await h.run("disable", "state");
    const status = JSON.parse(await h.run("status", "--json", "--verbose"));
    expect(status.workers[0]).toMatchObject({
      state: "disabled",
      scheduledCrons: ["@daily"],
      pendingTimers: 1,
    });
    expect(status.workers[0]).not.toHaveProperty("blockedTimers");
    expect(status.socketPath).toBe(join(h.home, "run", "swkr.sock"));
    expect(status.timers).toHaveLength(1);
    expect(status.accounts[0].connected).toBe(true);
    h.mock.send({ type: "message", channel: "C", text: "paused" });
    await Bun.sleep(50);
    await h.run("enable", "state");
    h.mock.send({ type: "message", channel: "C", text: "live" });
    await until(() => h.repo.kv.get("state", "live") === true);
    expect(h.repo.kv.get("state", "paused")).toBeNull();
    expect(status.timers[0]).toEqual({
      workerName: "state",
      key: "pending",
      fireAt: expect.any(Number),
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
    const text = await h.run("status", "--verbose");
    expect(text).toContain("state/pending");
    expect(text).not.toContain("blocked");
    const uninstalled = await h.run("uninstall", "state");
    expect(uninstalled).toContain('Uninstalled Worker "state"');
    expect(uninstalled).toContain("swkr uninstall state --purge");
    expect((await h.cli("uninstall", "state")).err).toContain("not installed");
    expect(h.repo.timers.list("state")).toEqual([]);
    expect(h.repo.kv.get("state", "live")).toBe(true);
    expect(await h.run("uninstall", "state", "--purge")).toContain("Purged retained data");
    expect(h.repo.hasWorkerState("state")).toBe(false);
  } finally {
    await h.close();
  }
}, 15000);

test("compiled standalone binary runs AI Worker with bundled skills after deleting sourceDir and checks bundleSha256 & ai-v1 capability", async () => {
  const h = await harness();
  const mockLlm = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      return Response.json({
        id: "cmpl-bin",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "mock",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify({
                ok: true,
                hasPinnedRule: sys.includes("BIN-SKILL-RULE"),
              }),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      });
    },
  });

  try {
    mkdirSync(join(h.src, "skills", "bin-skill"), { recursive: true });
    writeFileSync(
      join(h.src, "skills", "bin-skill", "SKILL.md"),
      `---\nname: bin-skill\ndescription: Binary skill test\n---\nBIN-SKILL-RULE\n`,
    );
    writeFileSync(
      join(h.src, "swkr.jsonc"),
      JSON.stringify({
        name: "bin-ai",
        main: "main.ts",
        ai: {
          model: "local/mock",
          skills: ["./skills"],
          providers: {
            local: {
              provider: "openai-compatible",
              baseUrl: `http://127.0.0.1:${mockLlm.port}/v1`,
              supportsStructuredOutputs: true,
            },
          },
        },
      }),
    );
    writeFileSync(
      h.entry,
      `export default {
        async slack(ev, env, ctx) {
          await env.db.exec("CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, text TEXT)");
          await env.db.prepare("INSERT INTO runs (text) VALUES (?)").bind(ev.text ?? "hi").run();
          const saved = await env.db.prepare("SELECT text FROM runs ORDER BY id DESC").first<{ text: string }>();
          const out = await env.ai.run({
            prompt: saved?.text ?? "hi",
            skills: { pin: ["bin-skill"] },
            signal: ctx.signal,
          });
          await env.kv.set("ai_out", JSON.parse(out.text));
        },
      };`,
    );

    await h.start();
    const health = await h.ipc.health();
    expect(health?.capabilities).toContain("ai-v1");
    expect(health?.capabilities).toContain("db-v1");

    await h.run("install", h.src);
    // Delete source directory completely — installed binary Worker must stay independent!
    rmSync(h.src, { recursive: true, force: true });
    expect(existsSync(h.src)).toBe(false);

    h.mock.send({ type: "message", channel: "C", user: "Alice", ts: "1", text: "run ai" });
    await until(() => h.repo.kv.get("bin-ai", "ai_out") !== null, 8_000);
    expect(h.repo.kv.get("bin-ai", "ai_out")).toEqual({ ok: true, hasPinnedRule: true });
    expect(existsSync(join(h.home, "data", "worker-dbs", "bin-ai", "db.sqlite"))).toBe(true);

    // Tamper with installed main.js to simulate main/meta mismatch -> reload must fail and preserve running Worker!
    const installedMain = join(h.home, "workers", "bin-ai", "main.js");
    writeFileSync(installedMain, "export default { slack() {} };");
    const reloadFailed = await h.cli("reload", "bin-ai");
    expect(reloadFailed.code).not.toBe(0);
    expect(reloadFailed.err).toContain("digest mismatch");

    await h.stop();

    // Verify older daemon missing ai-v1 capability rejects AI Worker install before mutating disk!
    const fakeSock = join(h.home, "run", "swkr.sock");
    mkdirSync(join(h.home, "run"), { recursive: true });
    const oldDaemon = Bun.serve({
      unix: fakeSock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/health") {
          return Response.json({
            ok: true,
            pid: process.pid,
            state: "ready",
            protocolVersion: 1,
            version: health!.version,
            buildId: health!.buildId,
          });
        }
        return Response.json({
          homeDir: h.home,
          dbPath: join(h.home, "data", "swkr.db"),
          workersDir: join(h.home, "workers"),
          accounts: [],
          workers: [],
          state: "ready",
          pid: process.pid,
          startedAt: Date.now(),
          uptimeMs: 1,
          protocolVersion: 1,
          version: health!.version,
          buildId: health!.buildId,
        });
      },
    });
    try {
      const freshSrc = join(h.home, "fresh-ai");
      mkdirSync(freshSrc, { recursive: true });
      writeFileSync(
        join(freshSrc, "swkr.jsonc"),
        JSON.stringify({ name: "needs-ai-cap", main: "main.ts", ai: { model: "openai/gpt-4.1" } }),
      );
      writeFileSync(join(freshSrc, "main.ts"), "export default { slack() {} };");
      const rejected = await h.cli("install", freshSrc);
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain("ai-v1");
      expect(rejected.err).toContain("swkr restart");
      expect(existsSync(join(h.home, "workers", "needs-ai-cap"))).toBe(false);
    } finally {
      await oldDaemon.stop(true);
    }
  } finally {
    await mockLlm.stop(true);
    await h.close();
  }
}, 25000);
