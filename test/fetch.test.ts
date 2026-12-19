import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installWorker } from "../src/commands/worker.ts";
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, loadConfig, type SwkrConfigOverrides } from "../src/config.ts";
import { SlackWorkersContainer } from "../src/container.ts";
import { DaemonIpcClient } from "../src/daemon/ipc-client.ts";
import { DaemonIpcServer } from "../src/daemon/ipc-server.ts";
import {
  validateCsrfHeaders,
  validateHostHeader,
  WorkerHttpServer,
} from "../src/runtime/http-server.ts";
import { extractManifest } from "../src/sdk/index.ts";
import { localSlack, until } from "./local-slack.ts";

function makeWorkspace(httpOverride: SwkrConfigOverrides["http"] = { enabled: true, port: 0 }) {
  const homeDir = mkdtempSync(join(tmpdir(), "swkr-fetch-"));
  const config = loadConfig({ homeDir, http: httpOverride });
  function add(name: string, source: string, options: Record<string, unknown> = {}) {
    const dir = join(config.workersDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.ts"), source);
    writeFileSync(join(dir, "swkr.jsonc"), JSON.stringify({ name, ...options }));
    return dir;
  }
  return {
    homeDir,
    config,
    add,
    cleanup: () => rmSync(homeDir, { recursive: true, force: true }),
  };
}

async function untilAsync(check: () => Promise<boolean>, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(30);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function rawHttpRequest(
  port: number,
  opts: {
    method?: string;
    path?: string;
    host: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
): Promise<Response> {
  const headers = new Headers(opts.headers);
  headers.set("Host", opts.host);
  return fetch(`http://127.0.0.1:${port}${opts.path ?? "/"}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body,
    signal: opts.signal,
  });
}

describe("HTTP config resolution", () => {
  test("defaults to 127.0.0.1:8787 and supports config.json, env overrides, and disabling", () => {
    const dir = mkdtempSync(join(tmpdir(), "swkr-http-cfg-"));
    const savedHttp = process.env.SWKR_HTTP;
    const savedPort = process.env.SWKR_HTTP_PORT;
    try {
      delete process.env.SWKR_HTTP;
      delete process.env.SWKR_HTTP_PORT;

      expect(loadConfig({ homeDir: dir }).http).toEqual({
        enabled: true,
        hostname: DEFAULT_HTTP_HOST,
        port: DEFAULT_HTTP_PORT,
      });

      writeFileSync(join(dir, "config.json"), JSON.stringify({ http: { port: 9123 } }));
      expect(loadConfig({ homeDir: dir }).http).toEqual({
        enabled: true,
        hostname: "127.0.0.1",
        port: 9123,
      });

      writeFileSync(join(dir, "config.json"), JSON.stringify({ http: false }));
      expect(loadConfig({ homeDir: dir }).http).toEqual({
        enabled: false,
        hostname: "127.0.0.1",
        port: DEFAULT_HTTP_PORT,
      });

      process.env.SWKR_HTTP = "true";
      process.env.SWKR_HTTP_PORT = "9456";
      expect(loadConfig({ homeDir: dir }).http).toEqual({
        enabled: true,
        hostname: "127.0.0.1",
        port: 9456,
      });

      process.env.SWKR_HTTP_PORT = "off";
      expect(loadConfig({ homeDir: dir }).http.enabled).toBe(false);

      delete process.env.SWKR_HTTP_PORT;
      process.env.SWKR_HTTP = "0";
      expect(loadConfig({ homeDir: dir }).http.enabled).toBe(false);

      // Programmatic override takes precedence over env & file.
      expect(loadConfig({ homeDir: dir, http: { enabled: true, port: 0 } }).http).toEqual({
        enabled: true,
        hostname: "127.0.0.1",
        port: 0,
      });

      // Rejects invalid env values, non-loopback hostname, and unknown config.json keys.
      process.env.SWKR_HTTP = "maybe";
      expect(() => loadConfig({ homeDir: dir })).toThrow(/SWKR_HTTP/);
      delete process.env.SWKR_HTTP;

      process.env.SWKR_HTTP_PORT = "70000";
      expect(() => loadConfig({ homeDir: dir })).toThrow(/SWKR_HTTP_PORT/);
      delete process.env.SWKR_HTTP_PORT;

      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ http: { hostname: "0.0.0.0", port: 8787 } }),
      );
      expect(() => loadConfig({ homeDir: dir })).toThrow(/invalid http/);

      writeFileSync(join(dir, "config.json"), JSON.stringify({ http: { port: -1 } }));
      expect(() => loadConfig({ homeDir: dir })).toThrow(/invalid http/);

      writeFileSync(join(dir, "config.json"), JSON.stringify({}));
      expect(() =>
        loadConfig({
          homeDir: dir,
          http: { hostname: "0.0.0.0" as unknown as "127.0.0.1" },
        }),
      ).toThrow(/127\.0\.0\.1/);
    } finally {
      if (savedHttp === undefined) delete process.env.SWKR_HTTP;
      else process.env.SWKR_HTTP = savedHttp;
      if (savedPort === undefined) delete process.env.SWKR_HTTP_PORT;
      else process.env.SWKR_HTTP_PORT = savedPort;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Host and CSRF security guards", () => {
  test("validateHostHeader strictly enforces localhost, *.localhost, and 127.0.0.1 with matching port", () => {
    expect(validateHostHeader("localhost:8787", 8787)).toEqual({
      ok: true,
      kind: "root",
      hostname: "localhost",
      canonicalHost: "localhost:8787",
      origin: "http://localhost:8787",
    });
    expect(validateHostHeader("LOCALHOST:8787", 8787)).toMatchObject({
      ok: true,
      kind: "root",
      hostname: "localhost",
      origin: "http://localhost:8787",
    });
    expect(validateHostHeader("127.0.0.1:8787", 8787)).toEqual({
      ok: true,
      kind: "root",
      hostname: "127.0.0.1",
      canonicalHost: "127.0.0.1:8787",
      origin: "http://127.0.0.1:8787",
    });
    expect(validateHostHeader("unread-triage.localhost:8787", 8787)).toEqual({
      ok: true,
      kind: "worker",
      workerName: "unread-triage",
      hostname: "unread-triage.localhost",
      canonicalHost: "unread-triage.localhost:8787",
      origin: "http://unread-triage.localhost:8787",
    });
    expect(validateHostHeader("V1.My_Bot.LOCALHOST:8787", 8787)).toEqual({
      ok: true,
      kind: "worker",
      workerName: "v1.my_bot",
      hostname: "v1.my_bot.localhost",
      canonicalHost: "v1.my_bot.localhost:8787",
      origin: "http://v1.my_bot.localhost:8787",
    });
    // Port 80 allows omitted port or explicit :80.
    expect(validateHostHeader("demo.localhost", 80)).toMatchObject({
      ok: true,
      kind: "worker",
      workerName: "demo",
      canonicalHost: "demo.localhost",
      origin: "http://demo.localhost",
    });
    expect(validateHostHeader("demo.localhost:80", 80)).toMatchObject({
      ok: true,
      kind: "worker",
      workerName: "demo",
      origin: "http://demo.localhost",
    });

    for (const badHost of [
      null,
      "",
      "localhost",
      "127.0.0.1",
      "demo.localhost",
      "localhost:9999",
      "demo.localhost:9999",
      "localhost:08787",
      "localhost:",
      "evil.com:8787",
      "localhost.evil.com:8787",
      "127.0.0.1.evil.com:8787",
      "127.0.0.2:8787",
      "0.0.0.0:8787",
      "[::1]:8787",
      ".localhost:8787",
      "..localhost:8787",
      "a..b.localhost:8787",
      "-bad.localhost:8787",
      "localhost.:8787",
      "foo@localhost:8787",
      "localhost:8787,evil.com:8787",
      "localhost:8787/path",
      " localhost:8787",
    ]) {
      expect(validateHostHeader(badHost, 8787).ok).toBe(false);
    }
  });

  test("validateCsrfHeaders protects write methods against cross-origin and cross-site calls", () => {
    const expected = "http://demo.localhost:8787";

    // Safe methods are allowed even with cross-site navigation headers.
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const headers = new Headers({
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "cross-site",
      });
      expect(validateCsrfHeaders(method, headers, expected).ok).toBe(true);
    }

    // Unsafe methods without Origin or Sec-Fetch-Site (CLI curl) are allowed.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(validateCsrfHeaders(method, new Headers(), expected).ok).toBe(true);
      expect(
        validateCsrfHeaders(
          method,
          new Headers({
            Origin: "http://demo.localhost:8787",
            "Sec-Fetch-Site": "same-origin",
          }),
          expected,
        ).ok,
      ).toBe(true);
    }

    // Cross-origin, cross-worker, null origin, wrong scheme/port, and non-same-origin Sec-Fetch-Site are blocked.
    const blockedHeaders: Record<string, string>[] = [
      { Origin: "https://evil.example" },
      { Origin: "http://other.localhost:8787" },
      { Origin: "http://localhost:8787" },
      { Origin: "http://127.0.0.1:8787" },
      { Origin: "https://demo.localhost:8787" },
      { Origin: "http://demo.localhost:9999" },
      { Origin: "null" },
      { Origin: "" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Site": "" },
      { Origin: "http://demo.localhost:8787", "Sec-Fetch-Site": "cross-site" },
      { Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin" },
    ];
    for (const hdrs of blockedHeaders) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect(validateCsrfHeaders(method, new Headers(hdrs), expected).ok).toBe(false);
      }
    }
  });
});

describe("Worker fetch integration", () => {
  test("routes <worker>.localhost, renders root index page, enforces Host/CSRF, and bridges env + ctx", async () => {
    const ws = makeWorkspace();
    const local = localSlack(({ method }) => {
      if (method === "users.info") {
        return Response.json({ ok: true, user: { id: "U_TARGET", name: "alice" } });
      }
    });

    ws.add(
      "alpha",
      `export default {
        async fetch(request, env, ctx) {
          const url = new URL(request.url);
          if (url.pathname === "/api/echo" && request.method === "POST") {
            const payload = await request.json();
            const user = await env.slack.users.info({ user: "U_TARGET" });
            await env.kv.set("last_echo", payload.msg);
            ctx.waitUntil(Bun.sleep(30).then(() => env.kv.set("bg_done", payload.msg)));
            env.log.info("echoed", { msg: payload.msg });
            const headers = new Headers({ "content-type": "application/json" });
            headers.append("set-cookie", "a=1; Path=/");
            headers.append("set-cookie", "b=2; HttpOnly");
            return new Response(
              JSON.stringify({
                url: request.url,
                pathname: url.pathname,
                query: url.searchParams.get("q"),
                msg: payload.msg,
                secret: env.vars.API_KEY,
                accountId: ctx.accountId,
                selfUserId: ctx.selfUserId,
                slackUser: user.user?.name,
              }),
              { status: 201, headers },
            );
          }
          if (url.pathname === "/empty") {
            return new Response(null, { status: 204 });
          }
          if (url.pathname === "/mutate") {
            await env.kv.set("mutated", true);
            return Response.json({ mutated: true });
          }
          return new Response("hello from alpha:" + url.pathname, {
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      };`,
      { vars: { API_KEY: "public" } },
    );

    ws.add(
      "beta",
      `export default {
        fetch() {
          return new Response("beta-ok");
        },
      };`,
    );

    ws.add(
      "slack-only",
      `export default {
        slack() {},
      };`,
    );

    const container = new SlackWorkersContainer({ config: ws.config, clients: [local.client] });
    container.repo.secrets.set("alpha", "API_KEY", "top-secret");

    try {
      await container.start();
      const port = container.http!.port!;
      expect(port).toBeGreaterThan(0);

      // 1. Root index page lists only running fetch Workers sorted alphabetically.
      const indexRes = await rawHttpRequest(port, { host: `localhost:${port}`, path: "/" });
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("content-type")).toContain("text/html");
      expect(indexRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(indexRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      const indexHtml = await indexRes.text();
      expect(indexHtml).toContain(`http://alpha.localhost:${port}/`);
      expect(indexHtml).toContain(`http://beta.localhost:${port}/`);
      expect(indexHtml).not.toContain("slack-only");
      expect(indexHtml.indexOf("alpha")).toBeLessThan(indexHtml.indexOf("beta"));

      // 127.0.0.1 root also works; HEAD works; non-root paths 404; POST / is 405.
      const ipIndex = await rawHttpRequest(port, { host: `127.0.0.1:${port}`, path: "/" });
      expect(ipIndex.status).toBe(200);
      const headIndex = await rawHttpRequest(port, {
        method: "HEAD",
        host: `localhost:${port}`,
        path: "/",
      });
      expect(headIndex.status).toBe(200);
      expect(await headIndex.text()).toBe("");
      expect((await rawHttpRequest(port, { host: `localhost:${port}`, path: "/nope" })).status).toBe(
        404,
      );
      expect(
        (await rawHttpRequest(port, { method: "POST", host: `localhost:${port}`, path: "/" }))
          .status,
      ).toBe(405);

      // 2. Subdomain routing with zero path prefix rewrite + env/ctx/Slack/KV/Set-Cookie/waitUntil.
      const echoRes = await rawHttpRequest(port, {
        method: "POST",
        host: `alpha.localhost:${port}`,
        path: "/api/echo?q=hello",
        headers: {
          "content-type": "application/json",
          Origin: `http://alpha.localhost:${port}`,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ msg: "ping" }),
      });
      expect(echoRes.status).toBe(201);
      expect(echoRes.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; HttpOnly"]);
      expect(await echoRes.json()).toEqual({
        url: `http://alpha.localhost:${port}/api/echo?q=hello`,
        pathname: "/api/echo",
        query: "hello",
        msg: "ping",
        secret: "top-secret",
        accountId: "work",
        selfUserId: "U",
        slackUser: "alice",
      });
      expect(container.repo.kv.get("alpha", "last_echo")).toBe("ping");
      // ctx.waitUntil runs past response completion.
      await until(() => container.repo.kv.get("alpha", "bg_done") === "ping");
      expect(
        container.repo.logs.list({ workerName: "alpha" }).some((r) => r.message === "echoed"),
      ).toBe(true);

      // 204 No Content & HEAD work cleanly.
      const emptyRes = await rawHttpRequest(port, {
        host: `alpha.localhost:${port}`,
        path: "/empty",
      });
      expect(emptyRes.status).toBe(204);
      expect(await emptyRes.text()).toBe("");

      const headWorker = await rawHttpRequest(port, {
        method: "HEAD",
        host: `alpha.localhost:${port}`,
        path: "/hello",
      });
      expect(headWorker.status).toBe(200);
      expect(await headWorker.text()).toBe("");

      // 3. Unknown Worker returns 404; running Worker without fetch returns 501.
      expect((await rawHttpRequest(port, { host: `missing.localhost:${port}` })).status).toBe(404);
      expect((await rawHttpRequest(port, { host: `slack-only.localhost:${port}` })).status).toBe(
        501,
      );

      // 4. Live DNS Rebinding and CSRF blocking — Worker handler must never execute.
      expect((await rawHttpRequest(port, { host: `evil.com:${port}` })).status).toBe(403);
      expect((await rawHttpRequest(port, { host: `alpha.localhost:${port + 1}` })).status).toBe(
        403,
      );
      expect(
        (
          await rawHttpRequest(port, {
            method: "POST",
            host: `alpha.localhost:${port}`,
            path: "/mutate",
            headers: { Origin: "https://evil.example" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await rawHttpRequest(port, {
            method: "DELETE",
            host: `alpha.localhost:${port}`,
            path: "/mutate",
            headers: { Origin: `http://beta.localhost:${port}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await rawHttpRequest(port, {
            method: "PUT",
            host: `alpha.localhost:${port}`,
            path: "/mutate",
            headers: { "Sec-Fetch-Site": "same-site" },
          })
        ).status,
      ).toBe(403);
      expect(container.repo.kv.get("alpha", "mutated")).toBeNull();

      // Local non-browser POST without Origin/Sec-Fetch-Site succeeds.
      expect(
        (
          await rawHttpRequest(port, {
            method: "POST",
            host: `alpha.localhost:${port}`,
            path: "/mutate",
          })
        ).status,
      ).toBe(200);
      expect(container.repo.kv.get("alpha", "mutated")).toBe(true);
    } finally {
      await container.stop();
      await local.stop();
      ws.cleanup();
    }
  });

  test("enforces timeoutMs with ctx.signal, logs handler errors without leaking internals, and supports streaming SSE + disconnect", async () => {
    const ws = makeWorkspace();
    const local = localSlack();

    ws.add(
      "edge",
      `export default {
        async fetch(request, env, ctx) {
          const { pathname } = new URL(request.url);
          if (pathname === "/slow") {
            await new Promise((resolve) => {
              ctx.signal.addEventListener("abort", () => resolve(undefined), { once: true });
            });
            await env.kv.set("slow_aborted", ctx.signal.aborted);
            return new Response("too late");
          }
          if (pathname === "/boom") {
            throw new Error("secret-stack-boom");
          }
          if (pathname === "/bad-return") {
            return "not-a-response";
          }
          if (pathname === "/echo-stream") {
            return new Response(request.body, {
              headers: { "content-type": "text/plain" },
            });
          }
          if (pathname === "/sse") {
            const encoder = new TextEncoder();
            let timer;
            const stream = new ReadableStream({
              start(controller) {
                let n = 0;
                controller.enqueue(encoder.encode("data: first\\n\\n"));
                timer = setInterval(() => {
                  n++;
                  try {
                    controller.enqueue(encoder.encode("data: tick-" + n + "\\n\\n"));
                  } catch {
                    clearInterval(timer);
                  }
                }, 40);
              },
              cancel() {
                clearInterval(timer);
                ctx.waitUntil(env.kv.set("sse_cancelled", true));
              },
            });
            return new Response(stream, {
              headers: { "content-type": "text/event-stream; charset=utf-8" },
            });
          }
          return new Response("ok");
        },
      };`,
      { timeoutMs: 120 },
    );

    const container = new SlackWorkersContainer({ config: ws.config, clients: [local.client] });
    try {
      await container.start();
      const port = container.http!.port!;

      // Timeout returns 504 and aborts ctx.signal.
      const slowRes = await rawHttpRequest(port, {
        host: `edge.localhost:${port}`,
        path: "/slow",
      });
      expect(slowRes.status).toBe(504);
      await until(() =>
        container.repo.logs
          .list({ workerName: "edge" })
          .some((r) => r.source === "fetch" && r.message.includes("timed out after 120ms")),
      );

      // Thrown error returns generic 500 and logs details.
      const boomRes = await rawHttpRequest(port, {
        host: `edge.localhost:${port}`,
        path: "/boom",
      });
      expect(boomRes.status).toBe(500);
      const boomBody = await boomRes.text();
      expect(boomBody).toBe("Internal Server Error");
      expect(boomBody).not.toContain("secret-stack-boom");
      expect(
        container.repo.logs
          .list({ workerName: "edge" })
          .some((r) => r.source === "fetch" && r.message.includes("secret-stack-boom")),
      ).toBe(true);

      // Non-Response return value returns 500.
      const badReturnRes = await rawHttpRequest(port, {
        host: `edge.localhost:${port}`,
        path: "/bad-return",
      });
      expect(badReturnRes.status).toBe(500);

      // Streaming request body passed straight through to Response body works without premature cancel.
      const streamEcho = await rawHttpRequest(port, {
        method: "POST",
        host: `edge.localhost:${port}`,
        path: "/echo-stream",
        body: "streamed-payload-12345",
      });
      expect(streamEcho.status).toBe(200);
      expect(await streamEcho.text()).toBe("streamed-payload-12345");

      // Streaming SSE delivers chunks past timeoutMs (120ms) and cleans up on client abort.
      const sseAbort = new AbortController();
      const sseRes = await rawHttpRequest(port, {
        host: `edge.localhost:${port}`,
        path: "/sse",
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (!received.includes("tick-3")) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      expect(received).toContain("data: first");
      expect(received).toContain("data: tick-3");
      sseAbort.abort();
      await reader.cancel().catch(() => {});
      await until(() => container.repo.kv.get("edge", "sse_cancelled") === true);
    } finally {
      await container.stop();
      await local.stop();
      ws.cleanup();
    }
  });

  test("supports *.html text imports in both source runtime and installed bundle", async () => {
    const ws = makeWorkspace();
    const local = localSlack();
    const srcDir = join(ws.homeDir, "src-ui");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "index.html"), "<!doctype html><h1>Hello UI v1</h1>");
    writeFileSync(
      join(srcDir, "main.ts"),
      `import html from "./index.html";
      export default {
        fetch() {
          return new Response(html, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      };`,
    );
    writeFileSync(join(srcDir, "swkr.jsonc"), JSON.stringify({ name: "ui-app" }));

    // 1. Source mode (via container loading source directory).
    const sourceConfig = loadConfig({
      homeDir: ws.homeDir,
      workersDir: srcDir,
      dbPath: ":memory:",
      http: { enabled: true, port: 0 },
    });
    const sourceContainer = new SlackWorkersContainer({
      config: sourceConfig,
      clients: [local.client],
    });
    try {
      await sourceContainer.start();
      const srcPort = sourceContainer.http!.port!;
      const res = await rawHttpRequest(srcPort, { host: `ui-app.localhost:${srcPort}` });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<!doctype html><h1>Hello UI v1</h1>");
    } finally {
      await sourceContainer.stop();
    }

    // 2. Installed bundle mode (`swkr install` uses Bun.build with `.html: "text"`).
    const installed = await installWorker(srcDir, ws.config.workersDir);
    expect(installed.manifest.hasFetch).toBe(true);
    // Delete source directory to prove HTML was inlined into main.js.
    rmSync(srcDir, { recursive: true, force: true });

    const installedContainer = new SlackWorkersContainer({
      config: ws.config,
      clients: [local.client],
    });
    try {
      await installedContainer.start();
      const port = installedContainer.http!.port!;
      const res = await rawHttpRequest(port, { host: `ui-app.localhost:${port}` });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<!doctype html><h1>Hello UI v1</h1>");
    } finally {
      await installedContainer.stop();
      await local.stop();
      ws.cleanup();
    }
  });

  test("disabling HTTP leaves container.http null and EADDRINUSE rolls back container start", async () => {
    const ws = makeWorkspace({ enabled: false });
    const local = localSlack();
    const disabledContainer = new SlackWorkersContainer({
      config: ws.config,
      clients: [local.client],
    });
    try {
      await disabledContainer.start();
      expect(disabledContainer.http).toBeNull();
      expect(disabledContainer.getStatusSnapshot().http).toBeNull();
    } finally {
      await disabledContainer.stop();
    }

    // Hold a loopback port and confirm container.start() fails cleanly on EADDRINUSE
    // BEFORE running any Worker init() side effects.
    const blocker = new WorkerHttpServer({ port: 0 });
    const blocked = blocker.start();
    const conflictWs = makeWorkspace({ enabled: true, port: blocked.port });
    conflictWs.add(
      "init-side-effect",
      `export default {
        async init(env) {
          await env.kv.set("init_ran", true);
        },
        fetch() {
          return new Response("ok");
        },
      };`,
    );
    const conflictContainer = new SlackWorkersContainer({
      config: conflictWs.config,
      clients: [local.client],
    });
    try {
      await expect(conflictContainer.start()).rejects.toThrow(/port already in use/);
      expect(conflictContainer.http?.port).toBeNull();
      expect(conflictContainer.repo.kv.get("init-side-effect", "init_ran")).toBeNull();
    } finally {
      await conflictContainer.stop();
      conflictWs.cleanup();
      blocker.stop();
      await local.stop();
      ws.cleanup();
    }
  });

  test("Codex review regressions: Response.error, backpressure, upload abort, waitUntil body, string chunks, implicit Content-Type, fetch name validation, offline status", async () => {
    // 1. Fetch Worker name validation aligns with .localhost subdomain rules without restricting non-fetch Workers.
    for (const badName of ["a.-b", "a..b", "demo.", "xn--a", "a".repeat(64)]) {
      expect(() =>
        extractManifest({ fetch: () => new Response("ok") }, { name: badName }),
      ).toThrow(/\.localhost subdomain/);
      expect(extractManifest({ slack() {} }, { name: badName }).hasFetch).toBe(false);
    }

    const gzipUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(Bun.gzipSync("hello-from-gzip-upstream"), {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "gzip",
          },
        });
      },
    });

    const ws = makeWorkspace();
    const local = localSlack();
    ws.add(
      "regressions",
      `let uploadFinally = false;
      let uploadCaught = "";
      export default {
        async fetch(request, env, ctx) {
          const { pathname } = new URL(request.url);
          if (pathname === "/response-error") {
            return Response.error();
          }
          if (pathname === "/consumed-body") {
            const r = new Response("already-read");
            await r.text();
            return r;
          }
          if (pathname === "/locked-body") {
            const r = new Response(new ReadableStream({ start(c) { c.enqueue("x"); c.close(); } }));
            r.body.getReader();
            return r;
          }
          if (pathname === "/implicit-text") {
            return new Response("<b>not-html</b>");
          }
          if (pathname === "/implicit-clone") {
            return new Response("cloned-text").clone();
          }
          if (pathname === "/implicit-bytes") {
            return new Response(new Uint8Array([1, 2, 3]));
          }
          if (pathname === "/implicit-binary-blob") {
            return new Response(new Blob([new Uint8Array([0, 1, 2, 3])]));
          }
          if (pathname === "/proxy-gzip") {
            return fetch(${JSON.stringify(gzipUpstream.url.toString())});
          }
          if (pathname === "/manual-gzip") {
            return new Response(Bun.gzipSync("manual-gzip-body"), {
              headers: { "content-encoding": "gzip", "content-type": "text/plain" },
            });
          }
          if (pathname === "/string-stream") {
            const rs = new ReadableStream({
              start(c) {
                c.enqueue("one");
                c.enqueue("two");
                c.close();
              },
            });
            return new Response(rs);
          }
          if (pathname === "/abort-listener") {
            request.signal.addEventListener("abort", () => {
              ctx.waitUntil(env.kv.set("abort_ctx_ok", true));
            }, { once: true });
            const rs = new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode("ready\\n"));
              },
            });
            return new Response(rs, { headers: { "content-type": "text/event-stream" } });
          }
          if (pathname === "/interruptible-stream") {
            let chunkCount = 0;
            const rs = new ReadableStream({
              async pull(c) {
                chunkCount++;
                if (chunkCount === 1) {
                  c.enqueue(new TextEncoder().encode("chunk-1"));
                  return;
                }
                await new Promise(() => {});
              },
            }, { highWaterMark: 0 });
            return new Response(rs);
          }
          if (pathname === "/backpressure") {
            let produced = 0;
            const rs = new ReadableStream({
              async pull(c) {
                produced++;
                await env.kv.set("bp_produced", produced);
                if (produced <= 20) {
                  c.enqueue(new TextEncoder().encode("c" + produced + ","));
                } else {
                  c.close();
                }
              },
            }, { highWaterMark: 0 });
            return new Response(rs);
          }
          if (pathname === "/slow-upload") {
            try {
              await request.text();
              return new Response("read-ok");
            } catch (err) {
              uploadCaught = String(err);
              throw err;
            } finally {
              uploadFinally = true;
            }
          }
          if (pathname === "/upload-state") {
            return Response.json({ uploadFinally, uploadCaught });
          }
          if (pathname === "/waituntil-body") {
            ctx.waitUntil(
              request.text().then((body) => env.kv.set("wu_body", body)),
            );
            return new Response("accepted", { status: 202 });
          }
          return new Response("ok");
        },
      };`,
      { timeoutMs: 150 },
    );

    const container = new SlackWorkersContainer({ config: ws.config, clients: [local.client] });
    try {
      await container.start();
      const port = container.http!.port!;
      const worker = container.loader.listWorkers()[0]!;

      // 2. Response.error(), consumed Response, and locked Response settle cleanly with HTTP 500.
      for (const badPath of ["/response-error", "/consumed-body", "/locked-body"]) {
        const res = await rawHttpRequest(port, {
          host: `regressions.localhost:${port}`,
          path: badPath,
        });
        expect(res.status).toBe(500);
      }

      // 3. Implicit Content-Type preserved for text, cloned text, binary bytes, and untyped binary Blobs.
      const textRes = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/implicit-text",
      });
      expect(textRes.status).toBe(200);
      expect(textRes.headers.get("content-type")).toBe("text/plain;charset=utf-8");
      expect(await textRes.text()).toBe("<b>not-html</b>");

      const cloneRes = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/implicit-clone",
      });
      expect(cloneRes.headers.get("content-type")).toBe("text/plain;charset=utf-8");
      expect(await cloneRes.text()).toBe("cloned-text");

      const bytesRes = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/implicit-bytes",
      });
      expect(bytesRes.headers.get("content-type")).toBe("application/octet-stream");
      expect(new Uint8Array(await bytesRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

      const binBlobRes = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/implicit-binary-blob",
      });
      expect(binBlobRes.headers.get("content-type")).toBe("application/octet-stream");
      expect(new Uint8Array(await binBlobRes.arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 3]));

      // 4. Proxied auto-decoded gzip fetch() does not corrupt response; manual gzip stays intact.
      const proxiedGzip = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/proxy-gzip",
      });
      expect(proxiedGzip.status).toBe(200);
      expect(proxiedGzip.headers.get("content-encoding")).toBeNull();
      expect(await proxiedGzip.text()).toBe("hello-from-gzip-upstream");

      const manualGzip = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/manual-gzip",
      });
      expect(manualGzip.status).toBe(200);
      expect(await manualGzip.text()).toBe("manual-gzip-body");

      // 5. String chunks in Bun ReadableStream are UTF-8 encoded and preserved.
      const strStreamRes = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/string-stream",
      });
      expect(strStreamRes.status).toBe(200);
      expect(await strStreamRes.text()).toBe("onetwo");

      // 6. Client disconnect preserves Worker callContext in request.signal abort listeners.
      const abortCtrl = new AbortController();
      const abortStreamRes = await rawHttpRequest(port, {
        host: `regressions.localhost:${port}`,
        path: "/abort-listener",
        signal: abortCtrl.signal,
      });
      const abortReader = abortStreamRes.body!.getReader();
      await abortReader.read();
      abortCtrl.abort();
      await abortReader.cancel().catch(() => {});
      await until(() => container.repo.kv.get("regressions", "abort_ctx_ok") === true);

      // 7. Response stream backpressure: producer does NOT drain all 20 chunks before caller reads!
      const bpRes = await worker.dispatchFetch(
        new Request(`http://regressions.localhost:${port}/backpressure`),
      );
      await Bun.sleep(60);
      expect((container.repo.kv.get("regressions", "bp_produced") as number | null) ?? 0).toBeLessThanOrEqual(
        1,
      );
      const bpBody = await bpRes.text();
      expect(bpBody).toContain("c1,");
      expect(bpBody).toContain("c20,");

      // 8. Aborting/timing out a stalled upload rejects request.text() and runs finally!
      let stallController!: ReadableStreamDefaultController<Uint8Array>;
      const stalledReq = new Request(`http://regressions.localhost:${port}/slow-upload`, {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          start(c) {
            stallController = c;
          },
        }),
      });
      await expect(worker.dispatchFetch(stalledReq, 120)).rejects.toThrow(/timed out/);
      let uploadState: { uploadFinally: boolean; uploadCaught: string } = {
        uploadFinally: false,
        uploadCaught: "",
      };
      await untilAsync(async () => {
        const res = await rawHttpRequest(port, {
          host: `regressions.localhost:${port}`,
          path: "/upload-state",
        });
        uploadState = (await res.json()) as { uploadFinally: boolean; uploadCaught: string };
        return uploadState.uploadFinally;
      });
      expect(uploadState.uploadCaught).toMatch(/timed out|aborted/i);
      void stallController;

      // 9. Live split-write HTTP POST + early 202 response keeps upload readable for ctx.waitUntil(request.text())!
      let rawResp = "";
      await new Promise<void>((resolve, reject) => {
        const sock = connect(port, "127.0.0.1", () => {
          sock.write(
            `POST /waituntil-body HTTP/1.1\r\nHost: regressions.localhost:${port}\r\nContent-Length: 10\r\nConnection: close\r\n\r\npart1`,
          );
          setTimeout(() => {
            sock.write("part2");
          }, 50);
        });
        sock.on("data", (chunk) => {
          rawResp += chunk.toString();
        });
        sock.on("end", () => resolve());
        sock.on("error", reject);
      });
      expect(rawResp).toContain("202");
      expect(rawResp).toContain("accepted");
      await until(() => container.repo.kv.get("regressions", "wu_body") === "part1part2");

      // 10. Reload/shutdown mid-stream reports an error rather than silently truncating as EOF!
      const interruptedRes = await worker.dispatchFetch(
        new Request(`http://regressions.localhost:${port}/interruptible-stream`),
      );
      const intReader = interruptedRes.body!.getReader();
      const firstChunk = await intReader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toBe("chunk-1");
      const secondRead = intReader.read();
      // Trigger Worker shutdown/reload abort while the second chunk is pending.
      worker.abortActiveCalls?.();
      let streamErr: unknown = null;
      try {
        await secondRead;
      } catch (err) {
        streamErr = err;
      }
      expect(streamErr).not.toBeNull();
      expect(String(streamErr)).toMatch(/interrupted|aborted|shut down/i);

      // 11. Offline swkr status --json reports persisted hasFetch: true from installation meta.json.
      const installSrc = join(ws.homeDir, "status-fetch-src");
      mkdirSync(installSrc, { recursive: true });
      writeFileSync(
        join(installSrc, "main.ts"),
        `export default { fetch() { return new Response("ok"); } };`,
      );
      const offlineHome = mkdtempSync(join(tmpdir(), "swkr-status-offline-"));
      try {
        const offlineCfg = loadConfig({ homeDir: offlineHome, http: { enabled: true, port: 0 } });
        await installWorker(installSrc, offlineCfg.workersDir, { nameOverride: "offline-web" });
        const cliEntry = join(import.meta.dir, "../src/cli.ts");
        const proc = Bun.spawn([process.execPath, cliEntry, "status", "--json"], {
          env: { ...process.env, SWKR_HOME: offlineHome, SWKR_HTTP_PORT: "0" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
        expect(code).toBe(0);
        const parsed = JSON.parse(out) as {
          workers: Array<{ name: string; hasFetch: boolean | null; fetchUrl: string | null }>;
        };
        expect(parsed.workers).toEqual([
          expect.objectContaining({
            name: "offline-web",
            hasFetch: true,
            fetchUrl: null,
          }),
        ]);
      } finally {
        rmSync(offlineHome, { recursive: true, force: true });
      }
    } finally {
      gzipUpstream.stop(true);
      await container.stop();
      await local.stop();
      ws.cleanup();
    }
  });

  test("Codex Round 3 regressions: pipeTo callContext, proxied wrapper & Bun.fetch gzip, partial-read/delayed-waitUntil/stalled uploads, HEAD Content-Length, disconnect reason, crashed Worker liveness", async () => {
    const gzipUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(Bun.gzipSync("proxied-gzip-ok"), {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "gzip",
          },
        });
      },
    });

    const ws = makeWorkspace();
    const local = localSlack();
    ws.add(
      "r3",
      `let abortReason = "";
      export default {
        async fetch(request, env, ctx) {
          const { pathname } = new URL(request.url);
          if (pathname === "/pipe") {
            let total = 0;
            await request.body.pipeTo(
              new WritableStream({
                async write(chunk) {
                  total += chunk.byteLength;
                  await env.kv.set("piped_bytes", total);
                },
              }),
            );
            return Response.json({ total });
          }
          if (pathname === "/proxy-wrapped") {
            const upstream = await fetch(${JSON.stringify(gzipUpstream.url.toString())});
            return new Response(upstream.body, upstream);
          }
          if (pathname === "/proxy-bun-fetch") {
            return Bun.fetch(${JSON.stringify(gzipUpstream.url.toString())});
          }
          if (pathname === "/head-hello") {
            return new Response("hello");
          }
          if (pathname === "/partial-read") {
            const reader = request.body.getReader();
            await reader.read();
            reader.releaseLock();
            ctx.waitUntil(Bun.sleep(400).then(() => env.kv.set("unrelated_done", true)));
            return new Response("quick-202", { status: 202 });
          }
          if (pathname === "/delayed-waituntil-body") {
            ctx.waitUntil(
              Bun.sleep(70).then(() => request.text()).then((t) => env.kv.set("delayed_wu", t)),
            );
            return new Response("accepted", { status: 202 });
          }
          if (pathname === "/stalled-null-202") {
            ctx.waitUntil(request.text().catch(() => {}));
            return new Response(null, { status: 202 });
          }
          if (pathname === "/disconnect-reason") {
            await new Promise((resolve) => {
              ctx.signal.addEventListener(
                "abort",
                () => {
                  abortReason = String(ctx.signal.reason);
                  resolve(undefined);
                },
                { once: true },
              );
            });
            return new Response("done");
          }
          if (pathname === "/get-abort-reason") {
            return Response.json({ abortReason });
          }
          if (pathname === "/crash") {
            setTimeout(() => self.close(), 10);
            await new Promise(() => {});
          }
          return new Response("ok");
        },
      };`,
      { timeoutMs: 250 },
    );

    const container = new SlackWorkersContainer({ config: ws.config, clients: [local.client] });
    try {
      await container.start();
      const port = container.http!.port!;
      const worker = container.loader.listWorkers()[0]!;

      // 1. request.body.pipeTo WritableStream retains Worker callContext for env.kv RPCs.
      const pipeRes = await rawHttpRequest(port, {
        method: "POST",
        host: `r3.localhost:${port}`,
        path: "/pipe",
        body: "0123456789",
      });
      expect(pipeRes.status).toBe(200);
      expect(await pipeRes.json()).toEqual({ total: 10 });
      expect(container.repo.kv.get("r3", "piped_bytes")).toBe(10);

      // 2. new Response(upstream.body, upstream) and Bun.fetch(url) both avoid double-decompression errors.
      for (const path of ["/proxy-wrapped", "/proxy-bun-fetch"]) {
        const res = await rawHttpRequest(port, { host: `r3.localhost:${port}`, path });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-encoding")).toBeNull();
        expect(await res.text()).toBe("proxied-gzip-ok");
      }

      // 3. HEAD preserves known Content-Length on both Worker responses and root index.
      const headWorker = await rawHttpRequest(port, {
        method: "HEAD",
        host: `r3.localhost:${port}`,
        path: "/head-hello",
      });
      expect(headWorker.status).toBe(200);
      expect(headWorker.headers.get("content-length")).toBe("5");
      expect(await headWorker.text()).toBe("");

      const getIndex = await rawHttpRequest(port, { host: `localhost:${port}`, path: "/" });
      const getIndexBytes = Buffer.byteLength(await getIndex.text(), "utf8");
      const headIndex = await rawHttpRequest(port, {
        method: "HEAD",
        host: `localhost:${port}`,
        path: "/",
      });
      expect(headIndex.status).toBe(200);
      expect(Number(headIndex.headers.get("content-length"))).toBe(getIndexBytes);

      // 4. Partial request-body read + unrelated 400ms waitUntil does NOT hold 202 response for 400ms.
      const t0 = Date.now();
      const partialRes = await rawHttpRequest(port, {
        method: "POST",
        host: `r3.localhost:${port}`,
        path: "/partial-read",
        body: "hello",
      });
      expect(partialRes.status).toBe(202);
      expect(await partialRes.text()).toBe("quick-202");
      expect(Date.now() - t0).toBeLessThan(200);
      await until(() => container.repo.kv.get("r3", "unrelated_done") === true);

      // 5. Delayed ctx.waitUntil(sleep(70).then(() => request.text())) reads split HTTP POST intact.
      let delayedResp = "";
      await new Promise<void>((resolve, reject) => {
        const sock = connect(port, "127.0.0.1", () => {
          sock.write(
            `POST /delayed-waituntil-body HTTP/1.1\r\nHost: r3.localhost:${port}\r\nContent-Length: 10\r\nConnection: close\r\n\r\nhello`,
          );
          setTimeout(() => sock.write("world"), 40);
        });
        sock.on("data", (d) => {
          delayedResp += d.toString();
        });
        sock.on("end", () => resolve());
        sock.on("error", reject);
      });
      expect(delayedResp).toContain("202");
      await until(() => container.repo.kv.get("r3", "delayed_wu") === "helloworld");

      // 6. Stalled upload with deferred null-body 202 times out cleanly instead of hanging forever.
      const stalledNullReq = new Request(`http://r3.localhost:${port}/stalled-null-202`, {
        method: "POST",
        body: new ReadableStream<Uint8Array>({ start() {} }),
      });
      await expect(worker.dispatchFetch(stalledNullReq, 120)).rejects.toThrow(/timed out/i);

      // 7. Pre-head client disconnect reports "client_disconnect" (not "timeout").
      const discAbort = new AbortController();
      const discPromise = rawHttpRequest(port, {
        host: `r3.localhost:${port}`,
        path: "/disconnect-reason",
        signal: discAbort.signal,
      }).catch(() => null);
      await Bun.sleep(30);
      discAbort.abort();
      await discPromise;
      let reason = "";
      await untilAsync(async () => {
        const r = await rawHttpRequest(port, {
          host: `r3.localhost:${port}`,
          path: "/get-abort-reason",
        });
        reason = ((await r.json()) as { abortReason: string }).abortReason;
        return reason.length > 0;
      });
      expect(reason).toBe("client_disconnect");

      // 8. Crashed Worker thread stops being advertised in index page and status snapshot marks alive: false.
      const crashRes = await rawHttpRequest(port, {
        host: `r3.localhost:${port}`,
        path: "/crash",
      });
      expect(crashRes.status).toBe(503);
      const afterCrashIndex = await rawHttpRequest(port, { host: `localhost:${port}`, path: "/" });
      expect(await afterCrashIndex.text()).not.toContain(`http://r3.localhost:${port}/`);
      expect(container.getStatusSnapshot().workers).toEqual([
        expect.objectContaining({ name: "r3", alive: false }),
      ]);
    } finally {
      gzipUpstream.stop(true);
      await container.stop();
      await local.stop();
      ws.cleanup();
    }
  }, 10_000);

  test("Codex Round 4 regressions: deferred timeout expiry, cancel-before-req-error, exact 1MiB & 2MiB background uploads, FormData/URLSearchParams headers, raw Bun.fetch & cloned gzip, JSON HEAD length", async () => {
    const gzipUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(Bun.gzipSync("round4-gzip-ok"), {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "gzip",
          },
        });
      },
    });

    const ws = makeWorkspace();
    const local = localSlack();
    ws.add(
      "r4",
      `let stallAbortFired = false;
      export default {
        async fetch(request, env, ctx) {
          const { pathname } = new URL(request.url);
          if (pathname === "/deferred-timeout-side-effect") {
            ctx.waitUntil(request.text().catch(() => {}));
            ctx.waitUntil(Bun.sleep(180).then(() => env.kv.set("should_not_write", true)));
            return new Response(null, { status: 202 });
          }
          if (pathname === "/stall-abort-order") {
            ctx.signal.addEventListener("abort", () => {
              stallAbortFired = true;
            }, { once: true });
            await request.text();
            return new Response("ok");
          }
          if (pathname === "/stall-abort-state") {
            return Response.json({ stallAbortFired });
          }
          if (pathname === "/exact-1mib") {
            ctx.waitUntil(Bun.sleep(400).then(() => env.kv.set("exact_1mib_bg", true)));
            return new Response(null, { status: 202 });
          }
          if (pathname === "/active-2mib") {
            ctx.waitUntil(
              request.arrayBuffer().then((buf) => env.kv.set("active_2mib_len", buf.byteLength)),
            );
            return new Response("accepted", { status: 202 });
          }
          if (pathname === "/raw-bun-fetch") {
            return Bun.fetch(${JSON.stringify(gzipUpstream.url.toString())}, { decompress: false });
          }
          if (pathname === "/cloned-gzip-wrap") {
            const up = await fetch(${JSON.stringify(gzipUpstream.url.toString())});
            const copy = up.clone();
            return new Response(copy.body, { headers: copy.headers });
          }
          if (pathname === "/cloned-orig-gzip-wrap") {
            const up = await fetch(${JSON.stringify(gzipUpstream.url.toString())});
            up.clone();
            return new Response(up.body, { headers: up.headers });
          }
          if (pathname === "/partial-2mib") {
            const r = request.body.getReader();
            await r.read();
            r.releaseLock();
            ctx.waitUntil(Bun.sleep(300).then(() => env.kv.set("partial_2mib_bg", true)));
            return new Response("ok-202", { status: 202 });
          }
          if (pathname === "/json-once") {
            let calls = 0;
            const obj = { get value() { calls++; return "v" + calls; } };
            const r = Response.json(obj);
            await env.kv.set("json_getter_calls", calls);
            return r;
          }
          if (pathname === "/stream-head") {
            return new Response(new ReadableStream({ start(c) { c.enqueue("abc"); c.close(); } }));
          }
          if (pathname === "/form-data") {
            const fd = new FormData();
            fd.set("k", "v");
            return new Response(fd);
          }
          if (pathname === "/url-params") {
            return new Response(new URLSearchParams({ a: "1" }));
          }
          if (pathname === "/json-head") {
            return Response.json({ value: "abc" });
          }
          return new Response("ok");
        },
      };`,
      { timeoutMs: 120 },
    );

    const container = new SlackWorkersContainer({ config: ws.config, clients: [local.client] });
    try {
      await container.start();
      const port = container.http!.port!;
      const worker = container.loader.listWorkers()[0]!;

      // 1. Deferred upload timeout expires call so late waitUntil KV writes fail after 504.
      const stalledDeferred = new Request(`http://r4.localhost:${port}/deferred-timeout-side-effect`, {
        method: "POST",
        body: new ReadableStream<Uint8Array>({ start() {} }),
      });
      await expect(worker.dispatchFetch(stalledDeferred, 100)).rejects.toThrow(/timed out/i);
      await Bun.sleep(240);
      expect(container.repo.kv.get("r4", "should_not_write")).toBeNull();

      // 2. Cancel arrives BEFORE fetch_req_error so abort listener fires when request.text() rejects.
      const stalledAbortReq = new Request(`http://r4.localhost:${port}/stall-abort-order`, {
        method: "POST",
        body: new ReadableStream<Uint8Array>({ start() {} }),
      });
      await expect(worker.dispatchFetch(stalledAbortReq, 100)).rejects.toThrow(/timed out/i);
      const abortStateRes = await rawHttpRequest(port, {
        host: `r4.localhost:${port}`,
        path: "/stall-abort-state",
      });
      expect(await abortStateRes.json()).toEqual({ stallAbortFired: true });

      // 3. Exact 1 MiB (1,048,576 bytes) upload detects EOF and returns 202 without timing out.
      const oneMiB = new Uint8Array(1024 * 1024);
      const exactRes = await fetch(`http://127.0.0.1:${port}/exact-1mib`, {
        method: "POST",
        headers: { Host: `r4.localhost:${port}` },
        body: oneMiB,
      });
      expect(exactRes.status).toBe(202);

      // 4. Active 2 MiB background upload succeeds via backpressure instead of dropping at 1 MiB.
      const twoMiB = new Uint8Array(2 * 1024 * 1024);
      const activeRes = await fetch(`http://127.0.0.1:${port}/active-2mib`, {
        method: "POST",
        headers: { Host: `r4.localhost:${port}` },
        body: twoMiB,
      });
      expect(activeRes.status).toBe(202);
      expect(await activeRes.text()).toBe("accepted");
      await until(() => container.repo.kv.get("r4", "active_2mib_len") === 2 * 1024 * 1024);

      // 5. Raw Bun.fetch(..., { decompress: false }) preserves Content-Encoding: gzip and raw bytes.
      const rawGzipRes = await fetch(`http://127.0.0.1:${port}/raw-bun-fetch`, {
        headers: { Host: `r4.localhost:${port}` },
        decompress: false,
      });
      expect(rawGzipRes.status).toBe(200);
      expect(rawGzipRes.headers.get("content-encoding")).toBe("gzip");
      const rawBytes = new Uint8Array(await rawGzipRes.arrayBuffer());
      expect(rawBytes[0]).toBe(0x1f);
      expect(rawBytes[1]).toBe(0x8b);
      expect(new TextDecoder().decode(Bun.gunzipSync(rawBytes))).toBe("round4-gzip-ok");

      // 6. Cloned gzip upstream wrapped via either copy.body OR original up.body decodes cleanly.
      for (const path of ["/cloned-gzip-wrap", "/cloned-orig-gzip-wrap"]) {
        const clonedGzipRes = await rawHttpRequest(port, {
          host: `r4.localhost:${port}`,
          path,
        });
        expect(clonedGzipRes.status).toBe(200);
        expect(clonedGzipRes.headers.get("content-encoding")).toBeNull();
        expect(await clonedGzipRes.text()).toBe("round4-gzip-ok");
      }

      // 6b. Partial 1-chunk read + releaseLock() + 2 MiB POST + unrelated waitUntil returns 202 promptly.
      const partial2MiBRes = await fetch(`http://127.0.0.1:${port}/partial-2mib`, {
        method: "POST",
        headers: { Host: `r4.localhost:${port}` },
        body: twoMiB,
      });
      expect(partial2MiBRes.status).toBe(202);
      expect(await partial2MiBRes.text()).toBe("ok-202");
      await until(() => container.repo.kv.get("r4", "partial_2mib_bg") === true);

      // 7. FormData and URLSearchParams responses preserve Bun's generated Content-Type and HEAD lengths.
      const fdRes = await rawHttpRequest(port, {
        host: `r4.localhost:${port}`,
        path: "/form-data",
      });
      expect(fdRes.status).toBe(200);
      expect(fdRes.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/i);

      const fdHead = await rawHttpRequest(port, {
        method: "HEAD",
        host: `r4.localhost:${port}`,
        path: "/form-data",
      });
      expect(fdHead.status).toBe(200);
      expect(Number(fdHead.headers.get("content-length"))).toBeGreaterThan(20);

      const paramsRes = await rawHttpRequest(port, {
        host: `r4.localhost:${port}`,
        path: "/url-params",
      });
      expect(paramsRes.status).toBe(200);
      expect(paramsRes.headers.get("content-type")).toContain("application/x-www-form-urlencoded");
      expect(await paramsRes.text()).toBe("a=1");

      const paramsHead = await rawHttpRequest(port, {
        method: "HEAD",
        host: `r4.localhost:${port}`,
        path: "/url-params",
      });
      expect(paramsHead.status).toBe(200);
      expect(paramsHead.headers.get("content-length")).toBe("3");

      // Streamed HEAD omits bogus Content-Length: 0.
      const streamHead = await rawHttpRequest(port, {
        method: "HEAD",
        host: `r4.localhost:${port}`,
        path: "/stream-head",
      });
      expect(streamHead.status).toBe(200);
      expect(streamHead.headers.get("content-length")).toBeNull();

      // 8. HEAD on Response.json({ value: "abc" }) preserves Content-Length: 15, and getters run only once.
      const jsonHead = await rawHttpRequest(port, {
        method: "HEAD",
        host: `r4.localhost:${port}`,
        path: "/json-head",
      });
      expect(jsonHead.status).toBe(200);
      expect(jsonHead.headers.get("content-length")).toBe("15");

      const jsonOnceRes = await rawHttpRequest(port, {
        host: `r4.localhost:${port}`,
        path: "/json-once",
      });
      expect(await jsonOnceRes.json()).toEqual({ value: "v1" });
      expect(container.repo.kv.get("r4", "json_getter_calls")).toBe(1);
    } finally {
      gzipUpstream.stop(true);
      await container.stop();
      await local.stop();
      ws.cleanup();
    }
  }, 10_000);

  test("swkr dev serves fetch Workers and hot reloads on main.ts and index.html edits", async () => {
    const ws = makeWorkspace();
    const local = localSlack();
    const container = new SlackWorkersContainer({ config: ws.config, clients: [local.client] });
    const ipcServer = new DaemonIpcServer({ socketPath: ws.config.socketPath, container });
    const devDir = join(ws.homeDir, "dev-app");
    mkdirSync(devDir, { recursive: true });
    writeFileSync(join(devDir, "index.html"), "<h1>Dev HTML v1</h1>");
    writeFileSync(
      join(devDir, "main.ts"),
      `import page from "./index.html";
      export default {
        fetch(req) {
          const { pathname } = new URL(req.url);
          if (pathname === "/ver") return new Response("v1");
          return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
        },
      };`,
    );
    writeFileSync(join(devDir, "swkr.jsonc"), JSON.stringify({ name: "dev-ui" }));

    const cliEntry = join(import.meta.dir, "../src/cli.ts");
    let devProc: ReturnType<typeof Bun.spawn> | null = null;
    try {
      await container.start();
      await ipcServer.start();

      // Verify daemon IPC status reports HTTP info.
      const ipcClient = new DaemonIpcClient(ws.config.socketPath);
      const status = await ipcClient.getStatus(true);
      expect(status?.http?.port).toBe(container.http!.port!);

      devProc = Bun.spawn([process.execPath, cliEntry, "dev", devDir, "--port", "0"], {
        env: { ...process.env, SWKR_HOME: ws.homeDir, SWKR_HTTP: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });

      let stdout = "";
      const reader = (devProc.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            stdout += decoder.decode(value, { stream: true });
          }
        } catch {
          // process exited
        }
      })();

      await until(() => stdout.includes("[swkr dev] ready."), 10_000);
      const portMatch = stdout.match(/http:\/\/localhost:(\d+)/);
      expect(portMatch).not.toBeNull();
      const devPort = Number(portMatch![1]);
      expect(stdout).toContain(`http://dev-ui.localhost:${devPort}/`);

      // Initial HTML & route.
      const r1 = await rawHttpRequest(devPort, { host: `dev-ui.localhost:${devPort}`, path: "/" });
      expect(r1.status).toBe(200);
      expect(await r1.text()).toBe("<h1>Dev HTML v1</h1>");

      // Edit index.html -> triggers hot reload!
      writeFileSync(join(devDir, "index.html"), "<h1>Dev HTML v2</h1>");
      await untilAsync(async () => {
        const r = await rawHttpRequest(devPort, {
          host: `dev-ui.localhost:${devPort}`,
          path: "/",
        }).catch(() => null);
        return r !== null && (await r.text()) === "<h1>Dev HTML v2</h1>";
      }, 6_000);

      // Edit main.ts -> triggers hot reload!
      writeFileSync(
        join(devDir, "main.ts"),
        `import page from "./index.html";
        export default {
          fetch(req) {
            const { pathname } = new URL(req.url);
            if (pathname === "/ver") return new Response("v2");
            return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
          },
        };`,
      );
      await untilAsync(async () => {
        const r = await rawHttpRequest(devPort, {
          host: `dev-ui.localhost:${devPort}`,
          path: "/ver",
        }).catch(() => null);
        return r !== null && (await r.text()) === "v2";
      }, 6_000);

      // Root index page on dev HTTP server lists dev-ui.
      const devIndex = await rawHttpRequest(devPort, { host: `localhost:${devPort}`, path: "/" });
      expect(devIndex.status).toBe(200);
      expect(await devIndex.text()).toContain(`http://dev-ui.localhost:${devPort}/`);
    } finally {
      if (devProc && devProc.exitCode === null) {
        devProc.kill("SIGTERM");
        await devProc.exited;
      }
      ipcServer.stop();
      await container.stop();
      await local.stop();
      ws.cleanup();
    }
  }, 15_000);
});
