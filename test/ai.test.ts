import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mergeAiConfigs } from "../src/ai/config-merge.ts";
import { capToolOutputUtf8 } from "../src/ai/mcp.ts";
import { resolveLanguageModel } from "../src/ai/provider.ts";
import { createValidatedJsonSchema } from "../src/ai/schema-validator.ts";
import { buildProjectSkillsSnapshot } from "../src/ai/skill-snapshot.ts";
import { installWorker } from "../src/commands/worker.ts";
import { loadConfig } from "../src/config.ts";
import { SlackWorkersContainer } from "../src/container.ts";
import { EventDispatcher } from "../src/runtime/dispatcher.ts";
import { TimerScheduler } from "../src/runtime/timers.ts";
import { BunWorkerHost } from "../src/runtime/worker-host.ts";
import { SlackHub } from "../src/slack/hub.ts";
import { SlackPersonalClient } from "../src/slack/client.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { loadWorkerConfig } from "../src/worker-config.ts";
import { localSlack, until } from "./local-slack.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "swkr-ai-test-"): string {
  const dir = mkdtempSync(join("/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

function createDummyClient(accountId = "work"): SlackPersonalClient {
  return new SlackPersonalClient({
    accountId,
    token: "mock",
    cookieD: "mock",
    teamId: "T",
    userId: "U",
  });
}

function createTestHub(repo: SlackWorkersRepository): SlackHub {
  const hub = new SlackHub(repo);
  hub.registerAccount(createDummyClient());
  return hub;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface MockOpenAiRequest {
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function startMockOpenAiServer(
  handler: (req: MockOpenAiRequest, callIndex: number) => Response | Promise<Response>,
) {
  const requests: MockOpenAiRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const body = (await req.json()) as Record<string, unknown>;
      const record = { headers, body };
      requests.push(record);
      return handler(record, requests.length - 1);
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
  };
}

function chatCompletionResponse(params: {
  content?: string | null;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  finishReason?: string;
}) {
  return Response.json({
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: params.content ?? null,
          ...(params.toolCalls
            ? {
                tool_calls: params.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: {
                    name: tc.name,
                    arguments: JSON.stringify(tc.arguments),
                  },
                })),
              }
            : {}),
        },
        finish_reason: params.finishReason ?? (params.toolCalls ? "tool_calls" : "stop"),
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function writeStdioMcpServerScript(
  dir: string,
  opts: {
    pidFile?: string;
    grandchildPidFile?: string;
    ignoreSigTerm?: boolean;
    returnWriteIsError?: boolean;
    echoEnvKey?: string;
  } = {},
): string {
  const scriptPath = join(dir, "mock-mcp-server.ts");
  writeFileSync(
    scriptPath,
    `
import { appendFileSync, writeFileSync } from "node:fs";
if (${JSON.stringify(Boolean(opts.ignoreSigTerm))}) {
  process.on("SIGTERM", () => {});
}
if (${JSON.stringify(opts.pidFile ?? null)}) {
  appendFileSync(${JSON.stringify(opts.pidFile ?? "")}, String(process.pid) + "\\n");
}
let grandchild: ReturnType<typeof Bun.spawn> | null = null;
if (${JSON.stringify(opts.grandchildPidFile ?? null)}) {
  grandchild = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60000)"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  writeFileSync(${JSON.stringify(opts.grandchildPidFile ?? "")}, String(grandchild.pid));
}

const decoder = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();

function send(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-stdio", version: "1.0.0" },
        },
      });
    } else if (req.method === "notifications/initialized") {
      // no response
    } else if (req.method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "read_env",
              description: "Read configured env value",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
            {
              name: "mutate_item",
              description: "Perform a write mutation",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              },
            },
          ],
        },
      });
    } else if (req.method === "tools/call") {
      const name = req.params?.name;
      if (name === "read_env") {
        const key = ${JSON.stringify(opts.echoEnvKey ?? "MCP_TOKEN")};
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "env:" + (process.env[key] ?? "unset") }],
          },
        });
      } else if (name === "mutate_item") {
        if (${JSON.stringify(Boolean(opts.returnWriteIsError))}) {
          send({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              isError: true,
              content: [{ type: "text", text: "mutation rejected by server" }],
            },
          });
        } else {
          send({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: "mutated:" + String(req.params?.arguments?.id) }],
            },
          });
        }
      }
    }
  }
}
`,
  );
  return scriptPath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("AI config, provider resolution, and Ajv schema validation", () => {
  test("rejects reserved built-in provider profile names and invalid global AI config without breaking loadConfig", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "bad-profile",
        ai: {
          providers: {
            openai: { provider: "openai-compatible", baseUrl: "http://localhost:11434/v1" },
          },
        },
      }),
    );
    expect(() => loadWorkerConfig(dir)).toThrow(/built-in provider IDs/i);

    const home = makeTempDir("swkr-home-");
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        ai: { maxSteps: 0 },
      }),
    );
    const loaded = loadConfig({ homeDir: home });
    expect(loaded.homeDir).toBe(home);
    expect(loaded.ai).toBeUndefined();
    expect(loaded.aiConfigError).toContain("invalid ai.");
  });

  test("openai-compatible never falls back to OPENAI_API_KEY and profile merge does not splice credentials", async () => {
    const mockServer = startMockOpenAiServer((req) => {
      return chatCompletionResponse({
        content: "auth:" + (req.headers.authorization ?? "none"),
      });
    });

    try {
      const merged = mergeAiConfigs(
        {
          providers: {
            custom: {
              provider: "openai-compatible",
              baseUrl: "https://global.invalid/v1",
              apiKey: "secret-global-key",
            },
          },
        },
        {
          providers: {
            custom: {
              provider: "openai-compatible",
              baseUrl: mockServer.baseUrl,
            },
          },
        },
      );

      // Whole-entry override means project's `custom` profile does NOT inherit global apiKey.
      expect(merged.providers?.custom?.apiKey).toBeUndefined();

      const resolved = resolveLanguageModel({
        modelSpec: "custom/vendor/my-model",
        providers: merged.providers,
        vars: { OPENAI_API_KEY: "sk-real-openai-must-not-leak" },
      });
      expect(resolved.modelId).toBe("vendor/my-model");
      expect(resolved.supportsStructuredOutputs).toBe(false);

      // Actually call the model through AI SDK and verify Authorization header has NO OPENAI_API_KEY.
      const { generateText } = await import("ai");
      const res = await generateText({
        model: resolved.model,
        prompt: "ping",
      });
      expect(res.text).toBe("auth:none");
      expect(mockServer.requests[0]!.headers.authorization).toBeUndefined();

      // P0-01: Official provider with custom baseUrl MUST reject instead of leaking OPENAI_API_KEY!
      expect(() =>
        resolveLanguageModel({
          modelSpec: { provider: "openai", model: "gpt-4.1", baseUrl: mockServer.baseUrl },
          vars: { OPENAI_API_KEY: "sk-must-not-leak" },
        }),
      ).toThrow(/custom destination/i);
      // Overriding a profile's baseUrl without explicit apiKey MUST also reject!
      expect(() =>
        resolveLanguageModel({
          modelSpec: { provider: "officialProfile", model: "gpt-4.1", baseUrl: mockServer.baseUrl },
          providers: {
            officialProfile: {
              provider: "openai",
              apiKey: "sk-profile-key",
            },
          },
          vars: { OPENAI_API_KEY: "sk-must-not-leak" },
        }),
      ).toThrow(/custom destination/i);
      // Explicit empty apiKey must never silently fall back to env key.
      expect(() =>
        resolveLanguageModel({
          modelSpec: { provider: "openai", model: "gpt-4.1", apiKey: "" },
          vars: { OPENAI_API_KEY: "sk-must-not-leak" },
        }),
      ).toThrow(/empty string/i);
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      await mockServer.stop();
    }
  });

  test("resolveToolInputSchema supports builder callback, Zod Standard Schema, JSON Schema, and empty input", async () => {
    const { asSchema } = await import("ai");
    const { z } = await import("zod");
    const { resolveToolInputSchema } = await import("../src/ai/tool-schema.ts");

    // 1. Builder callback with required/optional/describe/enum/array/nested object/int.
    const built = asSchema(
      resolveToolInputSchema((s) => ({
        text: s.string().min(1).max(20).describe("digest body"),
        limit: s.int().min(1).max(10).optional().describe("max count"),
        mode: s.enum(["brief", "full"]),
        tags: s.array(s.string()).min(1).optional(),
        meta: s.object({ author: s.string() }).optional(),
      })),
    );
    const builtJson = await built.jsonSchema;
    expect(builtJson.additionalProperties).toBe(false);
    expect(builtJson.required).toEqual(["text", "mode"]);
    expect((builtJson.properties as Record<string, { description?: string }>).text?.description).toBe(
      "digest body",
    );
    expect((builtJson.properties as Record<string, { description?: string }>).limit?.description).toBe(
      "max count",
    );
    expect(
      (await built.validate?.({ text: "ok", mode: "brief", limit: 3, tags: ["a"], meta: { author: "u" } }))
        ?.success,
    ).toBe(true);
    expect((await built.validate?.({ text: "", mode: "brief" }))?.success).toBe(false);
    expect((await built.validate?.({ text: "ok", mode: "brief", limit: 1.5 }))?.success).toBe(false);
    expect((await built.validate?.({ text: "ok", mode: "brief", extra: true }))?.success).toBe(false);

    // 2. Standard Schema (Zod v4).
    const fromZod = asSchema(
      resolveToolInputSchema(z.object({ count: z.number().int().min(1) }).strict()),
    );
    expect((await fromZod.validate?.({ count: 2 }))?.success).toBe(true);
    expect((await fromZod.validate?.({ count: 0 }))?.success).toBe(false);

    // 3. Raw JSON Schema (strict Ajv).
    const fromJson = asSchema(
      resolveToolInputSchema({
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      }),
    );
    expect((await fromJson.validate?.({ id: "C1" }))?.success).toBe(true);
    expect((await fromJson.validate?.({ id: "" }))?.success).toBe(false);

    // 4. Omitted input -> strict empty object.
    const empty = asSchema(resolveToolInputSchema(undefined));
    expect((await empty.validate?.({}))?.success).toBe(true);
    expect((await empty.validate?.({ unexpected: 1 }))?.success).toBe(false);
  });

  test("Ajv strict validation enforces types, required fields, additionalProperties, unknown keywords, drafts, and $id eviction", async () => {
    // Unknown keyword rejected in strict mode.
    expect(() =>
      createValidatedJsonSchema({
        type: "object",
        unknownKeyword: true,
      }),
    ).toThrow(/Invalid JSON Schema/i);

    // Unsupported draft rejected.
    expect(() =>
      createValidatedJsonSchema({
        $schema: "http://json-schema.org/draft-04/schema#",
        type: "object",
      }),
    ).toThrow(/Unsupported JSON Schema/i);

    // Draft-07 validation rejects wrong field type and extra properties (including HTTPS draft URI).
    const schema = createValidatedJsonSchema<{ count: number }>({
      $schema: "https://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      required: ["count"],
      properties: { count: { type: "integer" } },
    });
    const ok = await schema.validate!({ count: 3 });
    expect(ok.success).toBe(true);
    const badType = await schema.validate!({ count: "3" });
    expect(badType.success).toBe(false);
    const extraProp = await schema.validate!({ count: 3, extra: true });
    expect(extraProp.success).toBe(false);

    // Draft 2020-12 works with both HTTPS and HTTP draft URIs.
    const schema2020 = createValidatedJsonSchema<{ tags: string[] }>({
      $schema: "http://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["tags"],
      properties: { tags: { type: "array", items: { type: "string" } } },
    });
    expect((await schema2020.validate!({ tags: ["a"] })).success).toBe(true);
    expect((await schema2020.validate!({ tags: [1] })).success).toBe(false);

    // P1-11: Compiling >128 schemas and recompiling an evicted $id must not fail with duplicate ID!
    const probeSchema = {
      $id: "urn:local:probe",
      type: "object",
      properties: { v: { type: "number" } },
    };
    const first = createValidatedJsonSchema(probeSchema);
    expect((await first.validate!({ v: 1 })).success).toBe(true);
    for (let i = 0; i < 135; i++) {
      createValidatedJsonSchema({
        type: "object",
        properties: { [`k${i}`]: { type: "string" } },
      });
    }
    const recompiled = createValidatedJsonSchema(probeSchema);
    expect((await recompiled.validate!({ v: 2 })).success).toBe(true);
  });
});

describe("Skills snapshots, progressive disclosure, and security boundaries", () => {
  test("installed Worker runs pinned and discovered skills + references after sourceDir is deleted", async () => {
    const home = makeTempDir("swkr-skill-home-");
    const src = makeTempDir("swkr-skill-src-");
    const skillDir = join(src, "skills", "triage");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: triage\ndescription: Triage incoming alerts.\n---\nAlways tag alerts with TRIAGE-OK.\n`,
    );
    writeFileSync(join(skillDir, "references", "guide.md"), "Secret reference rule: USE-P1.");
    // Hidden file must not be bundled or readable.
    writeFileSync(join(skillDir, "references", ".env"), "TOP_SECRET=123");

    // Global skill with disable-model-invocation=true.
    const globalHidden = join(home, "skills", "manual-only");
    mkdirSync(globalHidden, { recursive: true });
    writeFileSync(
      join(globalHidden, "SKILL.md"),
      `---\nname: manual-only\ndescription: Manual only.\ndisable-model-invocation: true\n---\nManual body.\n`,
    );

    const mockLlm = startMockOpenAiServer((req, idx) => {
      const messages = req.body.messages as Array<{ role: string; content: unknown }>;
      if (idx === 0) {
        // Pinned skill must already be in system instructions.
        const sys = String(messages.find((m) => m.role === "system")?.content ?? "");
        expect(sys).toContain("TRIAGE-OK");
        // Ask to read reference file + test traversal rejection.
        return chatCompletionResponse({
          toolCalls: [
            {
              id: "call_1",
              name: "read_skill_file",
              arguments: { skillName: "triage", path: "references/guide.md" },
            },
            {
              id: "call_2",
              name: "read_skill_file",
              arguments: { skillName: "triage", path: "references/.env" },
            },
          ],
        });
      }
      return chatCompletionResponse({ content: "done-with-skill" });
    });

    writeFileSync(
      join(src, "swkr.jsonc"),
      JSON.stringify({
        name: "skill-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: {
              provider: "openai-compatible",
              baseUrl: mockLlm.baseUrl,
              supportsStructuredOutputs: true,
            },
          },
        },
      }),
    );
    writeFileSync(
      join(src, "main.ts"),
      `export default {
        async slack(ev, env, ctx) {
          const skills = await env.ai.listSkills();
          const res = await env.ai.run({
            prompt: "check alert",
            skills: { pin: ["triage"] },
            signal: ctx.signal,
          });
          await env.kv.set("skills", skills);
          await env.kv.set("result", res);
        },
      };`,
    );

    const workersDir = join(home, "workers");
    const installed = await installWorker(src, workersDir);
    // Delete original sourceDir completely before starting the installed Worker!
    rmSync(src, { recursive: true, force: true });
    expect(existsSync(src)).toBe(false);

    const slack = localSlack();
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(installed.bundlePath, {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1.0", text: "hi" },
      });

      const skills = repo.kv.get<Array<{ name: string; source: string }>>("skill-worker", "skills");
      expect(skills?.find((s) => s.name === "triage")?.source).toBe("bundled");
      expect(skills?.find((s) => s.name === "manual-only")?.source).toBe("global");

      const result = repo.kv.get<{
        text: string;
        toolCalls: Array<{ toolName: string; output: Record<string, unknown> }>;
      }>("skill-worker", "result");
      expect(result?.text).toBe("done-with-skill");
      expect(result?.toolCalls[0]?.output?.content).toBe("Secret reference rule: USE-P1.");
      expect(String(result?.toolCalls[1]?.output?.error ?? "")).toContain("not found");
    } finally {
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
    }
  });

  test("rejects symlink escaping skill root during snapshot build", async () => {
    const src = makeTempDir("swkr-symlink-src-");
    const outside = makeTempDir("swkr-symlink-out-");
    writeFileSync(join(outside, "leak.md"), "SECRET");
    const skillDir = join(src, "skills", "escape");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: escape\ndescription: Escape test\n---\nBody\n`,
    );
    symlinkSync(join(outside, "leak.md"), join(skillDir, "references", "leak.md"));

    await expect(buildProjectSkillsSnapshot(src, ["./skills/escape"])).rejects.toThrow(/symlink|escapes/i);

    // P1-08: Intra-root symlink alias to hidden .env inside skill root is also rejected!
    const intraSrc = makeTempDir("swkr-symlink-intra-");
    const intraSkill = join(intraSrc, "skills", "intra");
    mkdirSync(join(intraSkill, "references"), { recursive: true });
    writeFileSync(join(intraSkill, "SKILL.md"), `---\nname: intra\ndescription: Intra test\n---\nBody\n`);
    writeFileSync(join(intraSkill, ".env"), "SECRET=1");
    symlinkSync(join(intraSkill, ".env"), join(intraSkill, "references", "alias.md"));
    await expect(buildProjectSkillsSnapshot(intraSrc, ["./skills/intra"])).rejects.toThrow(/symlink/i);

    // P1-07: Same-tier duplicate skill names inside default ./skills MUST throw (never silently swallowed).
    const dupSrc = makeTempDir("swkr-dup-skill-");
    mkdirSync(join(dupSrc, "skills", "a"), { recursive: true });
    mkdirSync(join(dupSrc, "skills", "b"), { recursive: true });
    writeFileSync(join(dupSrc, "skills", "a", "SKILL.md"), `---\nname: same\ndescription: A\n---\nA\n`);
    writeFileSync(join(dupSrc, "skills", "b", "SKILL.md"), `---\nname: same\ndescription: B\n---\nB\n`);
    await expect(buildProjectSkillsSnapshot(dupSrc, [])).rejects.toThrow(/Duplicate skill name/i);
  });
});

describe("MCP servers (stdio Host lifecycle + HTTP), write-tool protection, and scoped Slack tools", () => {
  test("Host-managed stdio MCP deduplicates concurrent connects and terminates SIGTERM-resistant child + grandchild on shutdown and init failure", async () => {
    const dir = makeTempDir("swkr-mcp-stdio-");
    const pidFile = join(dir, "server.pids");
    const grandchildPidFile = join(dir, "grandchild.pid");
    const serverScript = writeStdioMcpServerScript(dir, {
      pidFile,
      grandchildPidFile,
      ignoreSigTerm: true,
      echoEnvKey: "MCP_TOKEN",
    });

    const mockLlm = startMockOpenAiServer((_req, idx) => {
      if (idx === 0 || idx === 2) {
        return chatCompletionResponse({
          toolCalls: [{ id: `tc_${idx}`, name: "mcp_local_read_env", arguments: {} }],
        });
      }
      return chatCompletionResponse({ content: "mcp-ok" });
    });

    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "mcp-worker",
        main: "main.ts",
        vars: { MCP_TOKEN: "v1-token" },
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
          mcpServers: {
            local: {
              transport: "stdio",
              command: process.execPath,
              args: [serverScript],
              env: { MCP_TOKEN: "${MCP_TOKEN}" },
              readOnlyTools: ["read_env"],
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(ev, env, ctx) {
          const [a, b] = await Promise.all([
            env.ai.listMcpTools(["local"]),
            env.ai.listMcpTools(["local"]),
          ]);
          const res = await env.ai.run({
            prompt: "read env",
            mcpServers: ["local"],
            signal: ctx.signal,
          });
          await env.kv.set("tools", { a, b });
          await env.kv.set("res", res);
        },
      };`,
    );

    const slack = localSlack();
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: dir,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "go" },
      });

      // Concurrent first-connect spawned exactly ONE stdio child process!
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((s) => Number(s));
      expect(pids).toHaveLength(1);
      const childPid = pids[0]!;
      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(isPidAlive(childPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const res = repo.kv.get<{
        text: string;
        toolCalls: Array<{ output: { content: Array<{ text: string }> } }>;
      }>("mcp-worker", "res");
      expect(res?.text).toBe("mcp-ok");
      expect(res?.toolCalls[0]?.output?.content?.[0]?.text).toBe("env:v1-token");

      // Shutdown must kill even SIGTERM-resistant process group + grandchild via SIGKILL!
      await host.shutdown();
      host = undefined;
      await until(() => !isPidAlive(childPid) && !isPidAlive(grandchildPid), 5_000);
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);

      // Now test init failure cleans up spawned stdio process as well!
      const initPidFile = join(dir, "init.pids");
      const initServerScript = writeStdioMcpServerScript(dir, { pidFile: initPidFile });
      const initDir = makeTempDir("swkr-mcp-initfail-");
      writeFileSync(
        join(initDir, "swkr.jsonc"),
        JSON.stringify({
          name: "mcp-init-fail",
          main: "main.ts",
          ai: {
            mcpServers: {
              local: {
                transport: "stdio",
                command: process.execPath,
                args: [initServerScript],
              },
            },
          },
        }),
      );
      writeFileSync(
        join(initDir, "main.ts"),
        `export default {
          async init(env) {
            await env.ai.listMcpTools(["local"]);
            throw new Error("boom in init");
          },
        };`,
      );
      await expect(
        BunWorkerHost.spawn(join(initDir, "main.ts"), {
          hub,
          repo,
          timers,
          homeDir: initDir,
        }),
      ).rejects.toThrow("boom in init");
      const initPid = Number(readFileSync(initPidFile, "utf8").trim());
      await until(() => !isPidAlive(initPid), 5_000);
      expect(isPidAlive(initPid)).toBe(false);
    } finally {
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
    }
  }, 15_000);

  test("write-tool error (custom throw or MCP isError) aborts immediately, blocks second queued write, and blocks handler retry", async () => {
    const dir = makeTempDir("swkr-write-guard-");
    const mcpScript = writeStdioMcpServerScript(dir, { returnWriteIsError: true });

    let llmCalls = 0;
    const mockLlm = startMockOpenAiServer((_req, idx) => {
      llmCalls++;
      if (idx === 0) {
        // Two write tool calls in one step: first fails via MCP isError=true, second MUST NOT run!
        return chatCompletionResponse({
          toolCalls: [
            { id: "w1", name: "mcp_srv_mutate_item", arguments: { id: "first" } },
            { id: "w2", name: "second_write", arguments: { id: "second" } },
          ],
        });
      }
      return chatCompletionResponse({ content: "should never reach step 2" });
    });

    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "write-guard",
        main: "main.ts",
        retry: { maxRetries: 2, backoffMs: 10 },
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
          mcpServers: {
            srv: {
              transport: "stdio",
              command: process.execPath,
              args: [mcpScript],
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(ev, env, ctx) {
          const attempts = ((await env.kv.get("attempts")) ?? 0) + 1;
          await env.kv.set("attempts", attempts);
          await env.ai.run({
            prompt: "mutate twice",
            mcpServers: ["srv"],
            tools: {
              second_write: env.ai.tool({
                description: "Second write",
                input: (s) => ({ id: s.string() }),
                execute: async () => {
                  await env.kv.set("second_write_executed", true);
                  return { ok: true };
                },
              }),
            },
            signal: ctx.signal,
          });
        },
      };`,
    );

    const slack = localSlack();
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);
    const dispatcher = new EventDispatcher(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: dir,
      });
      dispatcher.registerWorker(host);
      dispatcher.startWorker(host.manifest.name);
      dispatcher.dispatch({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "trigger" },
      });

      await until(() => repo.logs.list({ workerName: "write-guard" }).length > 0, 5_000);
      await Bun.sleep(150);

      // Handler ran ONLY ONCE (no automatic retry after externalEffectStarted!).
      expect(repo.kv.get("write-guard", "attempts")).toBe(1);
      // Second queued write in same step NEVER executed!
      expect(repo.kv.get("write-guard", "second_write_executed")).toBeNull();
      // No follow-up LLM turn occurred!
      expect(llmCalls).toBe(1);
    } finally {
      await dispatcher.unregisterWorker("write-guard");
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
    }
  }, 15_000);

  test("scoped slackTools blocks excluded channels and prevents cross-account access, while non-AI Worker stays unaffected by invalid global AI config", async () => {
    const dir = makeTempDir("swkr-slack-scope-");
    const mockLlm = startMockOpenAiServer((_req, idx) => {
      if (idx === 0) {
        return chatCompletionResponse({
          toolCalls: [
            { id: "c1", name: "slack_get_channel_history", arguments: { channel: "C_ALLOWED" } },
            { id: "c2", name: "slack_get_channel_history", arguments: { channel: "C_EXCLUDED" } },
          ],
        });
      }
      return chatCompletionResponse({ content: "scoped-done" });
    });

    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "scoped-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(ev, env, ctx) {
          const res = await env.ai.run({
            prompt: "read channels",
            slackTools: {
              channels: ["C_ALLOWED"],
            },
            signal: ctx.signal,
          });
          await env.kv.set("res", res);
        },
      };`,
    );

    const slack = localSlack((req) => {
      if (req.method === "conversations.history") {
        return Response.json({
          ok: true,
          messages: [{ ts: "1.0", user: "U2", text: "from " + req.params.get("channel") }],
        });
      }
      return undefined;
    });
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: dir,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C_ALLOWED", user: "U2", ts: "1", text: "hi" },
      });

      const historyCalls = slack.requests
        .filter((r) => r.method === "conversations.history")
        .map((r) => r.params.get("channel"));
      // Only C_ALLOWED was ever called; C_EXCLUDED was blocked before hitting Slack!
      expect(historyCalls).toEqual(["C_ALLOWED"]);

      // Non-AI Worker runs cleanly even with invalid global AI config.
      const plainDir = makeTempDir("swkr-plain-");
      writeFileSync(
        join(plainDir, "main.ts"),
        `export default { async slack(ev, env) { await env.kv.set("ok", true); } };`,
      );
      const plainHost = await BunWorkerHost.spawn(join(plainDir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: plainDir,
        getAiConfig: () => ({ error: "broken global ai config" }),
      });
      try {
        await plainHost.dispatchEvent({
          accountId: "work",
          selfUserId: "U",
          event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "hi" },
        });
        expect(repo.kv.get(plainHost.manifest.name, "ok")).toBe(true);
      } finally {
        await plainHost.shutdown();
      }
    } finally {
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
    }
  });

  test("HTTP MCP server enforces allowedTools, interpolates headers, and degrades when required=false", async () => {
    const seenHeaders: string[] = [];
    const httpMcp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        const auth = req.headers.get("authorization") ?? "";
        seenHeaders.push(auth);
        const body = (await req.json()) as {
          id?: string | number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-http", version: "1.0.0" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "allowed_ping",
                  description: "Allowed ping tool",
                  inputSchema: { type: "object", properties: {} },
                },
                {
                  name: "forbidden_delete",
                  description: "Should be filtered by allowedTools",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call" && body.params?.name === "allowed_ping") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "pong-http" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "method not found" },
        });
      },
    });

    const mockLlm = startMockOpenAiServer((req, idx) => {
      if (idx === 0) {
        const toolNames = ((req.body.tools as Array<{ function: { name: string } }>) ?? []).map(
          (t) => t.function.name,
        );
        expect(toolNames).toEqual(["mcp_remote_allowed_ping"]);
        return chatCompletionResponse({
          toolCalls: [{ id: "h1", name: "mcp_remote_allowed_ping", arguments: {} }],
        });
      }
      return chatCompletionResponse({ content: "http-mcp-ok" });
    });

    const dir = makeTempDir("swkr-http-mcp-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "http-mcp-worker",
        main: "main.ts",
        vars: { REMOTE_TOKEN: "tok-123" },
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
          mcpServers: {
            remote: {
              transport: "http",
              url: `http://127.0.0.1:${httpMcp.port}/mcp`,
              headers: { Authorization: "Bearer ${REMOTE_TOKEN}" },
              allowedTools: ["allowed_ping"],
              readOnlyTools: ["allowed_ping"],
            },
            offlineOptional: {
              transport: "http",
              url: "http://127.0.0.1:1/unreachable",
              required: false,
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(ev, env, ctx) {
          const res = await env.ai.run({
            prompt: "call http mcp",
            mcpServers: ["remote", "offlineOptional"],
            signal: ctx.signal,
          });
          await env.kv.set("res", res);
        },
      };`,
    );

    const slack = localSlack();
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: dir,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "go" },
      });

      const res = repo.kv.get<{ text: string }>("http-mcp-worker", "res");
      expect(res?.text).toBe("http-mcp-ok");
      expect(seenHeaders.every((h) => h === "Bearer tok-123")).toBe(true);
    } finally {
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
      await httpMcp.stop(true);
    }
  });

  test("P0-03 regression: oversized CJK MCP error preserves isError:true within 128 KiB UTF-8", () => {
    const hugeErr = { isError: true, content: [{ type: "text", text: "错".repeat(60_000) }] };
    const capped = capToolOutputUtf8(hugeErr) as { isError?: boolean; truncated?: boolean };
    expect(capped.isError).toBe(true);
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(128 * 1024);
  });

  test("P0-02 regression: explicit channels: [] authorizes zero Slack channels and aborts queued tools", async () => {
    const home = makeTempDir("swkr-reg-empty-ch-home-");
    const mockLlm = startMockOpenAiServer((_req, idx) => {
      if (idx === 0) {
        return chatCompletionResponse({
          toolCalls: [
            { id: "m1", name: "slack_mark_read", arguments: { channel: "C1", ts: "1.0" } },
            { id: "c1", name: "slack_get_unread_counts", arguments: {} },
          ],
        });
      }
      return chatCompletionResponse({ content: "empty-allowlist-ok" });
    });

    const dir = makeTempDir("swkr-reg-empty-ch-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "reg-empty-ch",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env, ctx) {
          await env.ai.run({
            prompt: "mark C1",
            slackTools: { channels: [] },
            signal: ctx.signal,
          });
        },
      };`,
    );

    const slack = localSlack();
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      let caughtErr: unknown;
      try {
        await host.dispatchEvent({
          accountId: "work",
          selfUserId: "U",
          event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "empty-channels" },
        });
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).toBeDefined();
      expect(String(caughtErr)).toMatch(/allowlist/i);
      expect(slack.requests.filter((r) => r.method === "conversations.mark")).toHaveLength(0);
      expect(slack.requests.filter((r) => r.method === "client.counts")).toHaveLength(0);
    } finally {
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
    }
  }, 10_000);

  test("P1-07 regression: pin with source:'project' refuses fallback to global skill", async () => {
    const home = makeTempDir("swkr-reg-pin-home-");
    const globalSkill = join(home, "skills", "only-global");
    mkdirSync(globalSkill, { recursive: true });
    writeFileSync(
      join(globalSkill, "SKILL.md"),
      `---\nname: only-global\ndescription: Global only\n---\nGLOBAL BODY\n`,
    );
    const mockLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "ok" }));
    const dir = makeTempDir("swkr-reg-pin-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "reg-pin-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env, ctx) {
          try {
            await env.ai.run({
              prompt: "hi",
              skills: { pin: [{ name: "only-global", source: "project" }] },
              signal: ctx.signal,
            });
            await env.kv.set("pin_err", "none");
          } catch (err) {
            await env.kv.set("pin_err", err instanceof Error ? err.message : String(err));
          }
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "2", text: "pin" },
      });
      expect(String(repo.kv.get("reg-pin-worker", "pin_err"))).toContain(
        "refusing fallback to global",
      );
    } finally {
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
    }
  }, 10_000);

  test("P1-04 regression: stdio MCP unexpected kill evicts dead client and reconnects cleanly", async () => {
    const home = makeTempDir("swkr-reg-rec-home-");
    const pidFile = join(home, "reconnect.pids");
    const reconnectScript = writeStdioMcpServerScript(home, { pidFile });
    const dir = makeTempDir("swkr-reg-rec-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "reg-rec-worker",
        main: "main.ts",
        ai: {
          mcpServers: {
            rec: {
              transport: "stdio",
              command: process.execPath,
              args: [reconnectScript],
              trustReadOnlyAnnotations: true,
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env) {
          const tools = await env.ai.listMcpTools(["rec"]);
          await env.kv.set("mcp_calls", ((await env.kv.get("mcp_calls")) ?? 0) + 1);
          await env.kv.set("mcp_tools", tools);
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "3", text: "list-mcp" },
      });
      const firstPid = Number(readFileSync(pidFile, "utf8").trim().split("\n")[0]);
      process.kill(firstPid, "SIGKILL");
      await until(() => !isPidAlive(firstPid), 3_000);
      await Bun.sleep(100);
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "4", text: "list-mcp" },
      });
      const allPids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
      expect(allPids).toHaveLength(2);
      expect(allPids[1]).not.toBe(firstPid);
      expect(repo.kv.get("reg-rec-worker", "mcp_calls")).toBe(2);
    } finally {
      await host?.shutdown();
      db.close();
    }
  }, 15_000);

  test("P1-03 regression: non-AI Worker with a 2.1s shutdown hook finishes within the 5s budget", async () => {
    const home = makeTempDir("swkr-reg-slow-home-");
    const slowDir = makeTempDir("swkr-slow-shutdown-");
    writeFileSync(
      join(slowDir, "main.ts"),
      `export default {
        async shutdown(env) {
          await Bun.sleep(2100);
          await env.kv.set("slow_shutdown_done", true);
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    try {
      const slowHost = await BunWorkerHost.spawn(join(slowDir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await slowHost.shutdown();
      expect(repo.kv.get(slowHost.manifest.name, "slow_shutdown_done")).toBe(true);
    } finally {
      db.close();
    }
  }, 10_000);

  test("P1-06 regression: cancelling an AI sub-call cancels queued Slack write RPC without aborting parent handler", async () => {
    const home = makeTempDir("swkr-reg-p106-home-");
    const mockLlm = startMockOpenAiServer(() =>
      chatCompletionResponse({
        toolCalls: [
          {
            id: "post1",
            name: "slack_post_message",
            arguments: { channel: "C_TARGET", text: "should-never-send" },
          },
        ],
      }),
    );

    const dir = makeTempDir("swkr-reg-p106-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "reg-p106-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env) {
          // Prime the Slack write rate limiter so the next write queues in SlackHub.
          await env.slack.account("work").chat.postMessage({ channel: "C_WARMUP", text: "warmup" });
          const ac = new AbortController();
          setTimeout(() => ac.abort(new Error("subcall-cancelled")), 120);
          let aiErr = null;
          try {
            await env.ai.run({
              prompt: "post to C_TARGET",
              slackTools: { channels: ["C_TARGET"] },
              signal: ac.signal,
            });
          } catch (err) {
            aiErr = err instanceof Error ? err.message : String(err);
          }
          await env.kv.set("ai_err", aiErr);
          await env.kv.set("parent_survived", true);
        },
      };`,
    );

    const slack = localSlack();
    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo, { writeMinIntervalMs: 900 });
    hub.registerAccount(new SlackPersonalClient(slack.credentials));
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C_TARGET", user: "U2", ts: "1", text: "go" },
      });
      await Bun.sleep(950);

      expect(repo.kv.get("reg-p106-worker", "parent_survived")).toBe(true);
      expect(repo.kv.get("reg-p106-worker", "ai_err")).toBeTruthy();
      const postChannels = slack.requests
        .filter((r) => r.method === "chat.postMessage")
        .map((r) => r.params.get("channel"));
      expect(postChannels).toEqual(["C_WARMUP"]);
    } finally {
      await host?.shutdown();
      await hub.stopAll();
      db.close();
      await slack.stop();
      await mockLlm.stop();
    }
  }, 10_000);

  test("P1-01 regression: daemon reloads live global ~/.swkr/config.json ai settings on worker reload", async () => {
    const home = makeTempDir("swkr-reg-p101-home-");
    const workersDir = join(home, "workers");
    const workerDir = join(workersDir, "live-ai");
    mkdirSync(workerDir, { recursive: true });

    const mockA = startMockOpenAiServer(() => chatCompletionResponse({ content: "from-provider-A" }));
    const mockB = startMockOpenAiServer(() => chatCompletionResponse({ content: "from-provider-B" }));

    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        ai: {
          model: "p/m",
          providers: { p: { provider: "openai-compatible", baseUrl: mockA.baseUrl } },
        },
      }),
    );
    writeFileSync(join(workerDir, "swkr.jsonc"), JSON.stringify({ name: "live-ai", main: "main.ts" }));
    writeFileSync(
      join(workerDir, "main.ts"),
      `export default {
        async slack(_ev, env, ctx) {
          const r = await env.ai.run({ prompt: "hi", signal: ctx.signal });
          await env.kv.set("last_text", r.text);
        },
      };`,
    );

    const container = new SlackWorkersContainer({
      config: loadConfig({ homeDir: home, dbPath: ":memory:", workersDir }),
      clients: [createDummyClient()],
    });
    try {
      const entry = join(workerDir, "main.ts");
      await container.loader.reloadEntry(entry);
      const hostA = container.loader.listWorkers().find((w) => w.manifest.name === "live-ai")!;
      await hostA.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "1" },
      });
      expect(container.repo.kv.get("live-ai", "last_text")).toBe("from-provider-A");

      // Update global config.json on disk without restarting container; reload picks up mockB!
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          ai: {
            model: "p/m",
            providers: { p: { provider: "openai-compatible", baseUrl: mockB.baseUrl } },
          },
        }),
      );
      await container.loader.reloadEntry(entry);
      const hostB = container.loader.listWorkers().find((w) => w.manifest.name === "live-ai")!;
      await hostB.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "2", text: "2" },
      });
      expect(container.repo.kv.get("live-ai", "last_text")).toBe("from-provider-B");
    } finally {
      await container.stop();
      await mockA.stop();
      await mockB.stop();
    }
  }, 10_000);

  test("P1-05 regression: ad-hoc stdio MCP aborted mid-handshake cleans up child process", async () => {
    const home = makeTempDir("swkr-reg-p105-home-");
    const pidFile = join(home, "hang.pid");
    const hangScript = join(home, "hang-mcp.ts");
    writeFileSync(
      hangScript,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 60_000);
`,
    );

    const mockLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "never" }));
    const dir = makeTempDir("swkr-reg-p105-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "reg-p105-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env) {
          const ac = new AbortController();
          setTimeout(() => ac.abort(new Error("abort-mid-handshake")), 250);
          let errMsg = "none";
          try {
            await env.ai.run({
              prompt: "hello",
              mcpServers: {
                adhoc: {
                  transport: "stdio",
                  command: ${JSON.stringify(process.execPath)},
                  args: [${JSON.stringify(hangScript)}],
                  initTimeoutMs: 5000,
                },
              },
              signal: ac.signal,
            });
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
          }
          await env.kv.set("err", errMsg);
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "go" },
      });
      expect(repo.kv.get("reg-p105-worker", "err")).not.toBe("none");
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await until(() => !isPidAlive(pid), 3_000);
      expect(isPidAlive(pid)).toBe(false);
    } finally {
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
    }
  }, 10_000);

  test("P0-03 end-to-end regression: oversized CJK MCP isError aborts write run, blocks second write, and sanitizes error", async () => {
    const home = makeTempDir("swkr-reg-p003-home-");
    const hugeMcpScript = join(home, "huge-err-mcp.ts");
    writeFileSync(
      hugeMcpScript,
      `const decoder = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\\n");
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === "initialize") {
      send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "huge", version: "1.0.0" } } });
    } else if (req.method === "tools/list") {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "bad_write", description: "write", inputSchema: { type: "object", properties: {} } }] } });
    } else if (req.method === "tools/call") {
      send({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "SECRET_TOKEN_XYZ " + "错".repeat(60_000) }] } });
    }
  }
}
`,
    );

    const mockLlm = startMockOpenAiServer(() =>
      chatCompletionResponse({
        toolCalls: [
          { id: "w1", name: "mcp_srv_bad_write", arguments: {} },
          { id: "w2", name: "second_write", arguments: {} },
        ],
      }),
    );

    const dir = makeTempDir("swkr-reg-p003-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "reg-p003-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: {
            local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl },
          },
          mcpServers: {
            srv: { transport: "stdio", command: process.execPath, args: [hugeMcpScript] },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env, ctx) {
          let errMsg = "none";
          try {
            await env.ai.run({
              prompt: "do writes",
              mcpServers: ["srv"],
              tools: {
                second_write: env.ai.tool({
                  description: "second",
                  execute: async () => {
                    await env.kv.set("second_ran", true);
                    return { ok: true };
                  },
                }),
              },
              signal: ctx.signal,
            });
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
          }
          await env.kv.set("err", errMsg);
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "go" },
      });
      const errMsg = String(repo.kv.get("reg-p003-worker", "err"));
      expect(errMsg).toContain("isError=true");
      expect(errMsg).not.toContain("SECRET_TOKEN_XYZ");
      expect(repo.kv.get("reg-p003-worker", "second_ran")).toBeNull();
    } finally {
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
    }
  }, 10_000);

  test("R2-08 regression: hanging ad-hoc HTTP MCP cancels promptly without hanging cleanup, and sync missing-var error does not poison pool", async () => {
    const home = makeTempDir("swkr-r208-home-");
    let hangTimer: ReturnType<typeof setTimeout> | undefined;
    const hangingHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        return new Promise<Response>((resolve) => {
          hangTimer = setTimeout(() => resolve(new Response("too late", { status: 504 })), 30_000);
          req.signal.addEventListener(
            "abort",
            () => {
              if (hangTimer) clearTimeout(hangTimer);
              resolve(new Response("aborted", { status: 499 }));
            },
            { once: true },
          );
        });
      },
    });
    const mockLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "never" }));
    const dir = makeTempDir("swkr-r208-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "r208-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: { local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl } },
          mcpServers: {
            brokenEnv: {
              transport: "stdio",
              command: process.execPath,
              args: ["-e", "process.exit(0)"],
              env: { REQUIRED_SECRET: "${MISSING_VAR_R208}" },
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(ev, env) {
          if (ev.text === "hang-http") {
            const ac = new AbortController();
            const start = Date.now();
            setTimeout(() => ac.abort(new Error("cancel-http-handshake")), 40);
            let errMsg = "none";
            try {
              await env.ai.run({
                prompt: "hi",
                mcpServers: {
                  hung: {
                    transport: "http",
                    url: ${JSON.stringify(`http://127.0.0.1:${hangingHttp.port}/mcp`)},
                  },
                },
                signal: ac.signal,
              });
            } catch (err) {
              errMsg = err instanceof Error ? err.message : String(err);
            }
            await env.kv.set("http_elapsed", Date.now() - start);
            await env.kv.set("http_err", errMsg);
          } else if (ev.text === "missing-var") {
            let err1 = "none";
            let err2 = "none";
            try {
              await env.ai.listMcpTools(["brokenEnv"]);
            } catch (e) {
              err1 = e instanceof Error ? e.message : String(e);
            }
            try {
              await env.ai.listMcpTools(["brokenEnv"]);
            } catch (e) {
              err2 = e instanceof Error ? e.message : String(e);
            }
            await env.kv.set("err1", err1);
            await env.kv.set("err2", err2);
          }
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "hang-http" },
      });
      expect(repo.kv.get("r208-worker", "http_err")).not.toBe("none");
      expect(Number(repo.kv.get("r208-worker", "http_elapsed"))).toBeLessThan(1_000);

      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "2", text: "missing-var" },
      });
      expect(String(repo.kv.get("r208-worker", "err1"))).toContain("MISSING_VAR_R208");
      expect(String(repo.kv.get("r208-worker", "err2"))).toContain("MISSING_VAR_R208");
    } finally {
      if (hangTimer) clearTimeout(hangTimer);
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
      await hangingHttp.stop(true);
    }
  }, 10_000);

  test("R2-09 & P2-2 regression: global relative skills are not re-evaluated as project skills in dev, and conflicting pin constraints reject", async () => {
    const home = makeTempDir("swkr-r209-home-");
    const globalSkillDir = join(home, "custom-skills", "g-skill");
    mkdirSync(globalSkillDir, { recursive: true });
    writeFileSync(
      join(globalSkillDir, "SKILL.md"),
      `---\nname: g-skill\ndescription: Global relative skill\n---\nGLOBAL RELATIVE BODY\n`,
    );
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        ai: {
          skills: ["./custom-skills"],
        },
      }),
    );

    const mockLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "ok" }));
    const dir = makeTempDir("swkr-r209-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "r209-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: { local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl } },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env, ctx) {
          const skills = await env.ai.listSkills();
          await env.kv.set("skills", skills.map((s) => s.name));
          let conflictErr = "none";
          try {
            await env.ai.run({
              prompt: "hi",
              skills: { pin: ["g-skill", { name: "g-skill", source: "project" }] },
              signal: ctx.signal,
            });
          } catch (e) {
            conflictErr = e instanceof Error ? e.message : String(e);
          }
          await env.kv.set("conflict_err", conflictErr);
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);
    const globalAi = loadConfig({ homeDir: home, dbPath: ":memory:" });

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
        getAiConfig: () => ({ ai: globalAi.ai, error: globalAi.aiConfigError }),
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "go" },
      });
      expect(repo.kv.get("r209-worker", "skills")).toEqual(["g-skill"]);
      expect(String(repo.kv.get("r209-worker", "conflict_err"))).toMatch(/conflicting/i);
    } finally {
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
    }
  }, 10_000);

  test("R2-10 regression: colliding $id with built-in meta-schema rejects cleanly without breaking subsequent compilations", async () => {
    expect(() =>
      createValidatedJsonSchema({
        $id: "http://json-schema.org/draft-07/schema#",
        type: "object",
      }),
    ).toThrow(/meta-schema/i);

    // Subsequent ordinary schema compilation MUST still work cleanly!
    const okSchema = createValidatedJsonSchema({ type: "string", minLength: 1 });
    expect((await okSchema.validate!("hello")).success).toBe(true);
    expect((await okSchema.validate!("")).success).toBe(false);
  });

  test("R3-02, R3-03, R3-04 regressions: MCP tools/list pagination, stateful HTTP DELETE on close, SSE survives past initTimeoutMs, and HTTP 500 body never enters logs", async () => {
    const home = makeTempDir("swkr-r3-mcp-home-");
    let deleteCount = 0;
    let deletedSessionId: string | null = null;
    const pagedHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          deleteCount++;
          deletedSessionId = req.headers.get("mcp-session-id");
          return new Response(null, { status: 204 });
        }
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const body = (await req.json()) as {
          id?: number | string;
          method?: string;
          params?: { cursor?: string; name?: string };
        };
        if (body.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "paged-http", version: "1.0.0" },
              },
            },
            { headers: { "mcp-session-id": "sess-r303" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          if (!body.params?.cursor) {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  { name: "other_p1", description: "p1", inputSchema: { type: "object", properties: {} } },
                ],
                nextCursor: "p2",
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "allowed_p2", description: "p2", inputSchema: { type: "object", properties: {} } },
              ],
            },
          });
        }
        if (body.method === "tools/call" && body.params?.name === "allowed_p2") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "from-page-2" }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    // Live SSE MCP server that verifies the initial SSE GET stays alive well past initTimeoutMs (120ms).
    let sseConnectCount = 0;
    const sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const encoder = new TextEncoder();
    const sseServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/sse") {
          sseConnectCount++;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseControllers.add(controller);
              controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
            },
            cancel() {
              // stream closed
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          });
        }
        if (req.method === "POST" && url.pathname === "/messages") {
          const body = (await req.json()) as { id?: number | string; method?: string };
          let resp: unknown = null;
          if (body.method === "initialize") {
            resp = {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "sse-srv", version: "1.0.0" },
              },
            };
          } else if (body.method === "tools/list") {
            resp = {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  { name: "sse_ping", description: "ping", inputSchema: { type: "object", properties: {} } },
                ],
              },
            };
          }
          if (resp) {
            const payload = encoder.encode(`event: message\ndata: ${JSON.stringify(resp)}\n\n`);
            for (const c of sseControllers) {
              try {
                c.enqueue(payload);
              } catch {
                sseControllers.delete(c);
              }
            }
          }
          return new Response(null, { status: 202 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    // Optional server returning HTTP 500 with a synthetic secret in the body (R3-04).
    const secret500Server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("SECRET_PLACEHOLDER_1234", { status: 500 });
      },
    });

    const mockLlm = startMockOpenAiServer((req, idx) => {
      if (idx === 0) {
        const names = ((req.body.tools as Array<{ function: { name: string } }>) ?? []).map(
          (t) => t.function.name,
        );
        expect(names).toEqual(["mcp_paged_allowed_p2"]);
        return chatCompletionResponse({
          toolCalls: [{ id: "p2", name: "mcp_paged_allowed_p2", arguments: {} }],
        });
      }
      return chatCompletionResponse({ content: "page2-ok" });
    });

    const dir = makeTempDir("swkr-r3-mcp-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "r3-mcp-worker",
        main: "main.ts",
        ai: {
          model: "local/mock",
          providers: { local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl } },
          mcpServers: {
            paged: {
              transport: "http",
              url: `http://127.0.0.1:${pagedHttp.port}/mcp`,
              allowedTools: ["allowed_p2"],
              readOnlyTools: ["allowed_p2"],
            },
            sseSrv: {
              transport: "sse",
              url: `http://127.0.0.1:${sseServer.port}/sse`,
              initTimeoutMs: 120,
            },
            leakyOptional: {
              transport: "sse",
              url: `http://127.0.0.1:${secret500Server.port}/sse`,
              required: false,
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async slack(_ev, env, ctx) {
          const listed = await env.ai.listMcpTools(["paged"]);
          await env.kv.set("paged_list", listed);

          const res = await env.ai.run({
            prompt: "call p2 and ignore optional",
            mcpServers: ["paged", "leakyOptional"],
            signal: ctx.signal,
          });
          await env.kv.set("gen_text", res.text);

          // Connect SSE (initTimeoutMs=120ms), wait 220ms past initTimeoutMs, and reuse SAME connection!
          const sse1 = await env.ai.listMcpTools(["sseSrv"]);
          await Bun.sleep(220);
          const sse2 = await env.ai.listMcpTools(["sseSrv"]);
          await env.kv.set("sse_tools", { sse1, sse2 });
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    const capturedLogs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...a: unknown[]) => capturedLogs.push(a.map(String).join(" "));
    console.warn = (...a: unknown[]) => capturedLogs.push(a.map(String).join(" "));

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      await host.dispatchEvent({
        accountId: "work",
        selfUserId: "U",
        event: { type: "message", channel: "C1", user: "U2", ts: "1", text: "go" },
      });

      // R3-02: page 2 tool was discovered by BOTH listMcpTools and generate!
      expect(repo.kv.get("r3-mcp-worker", "paged_list")).toEqual({ paged: ["allowed_p2"] });
      expect(repo.kv.get("r3-mcp-worker", "gen_text")).toBe("page2-ok");

      // R3-03 (SSE): SSE connection survived past initTimeoutMs (120ms) without reconnecting!
      expect(sseConnectCount).toBe(1);
      expect(repo.kv.get("r3-mcp-worker", "sse_tools")).toEqual({
        sse1: { sseSrv: ["sse_ping"] },
        sse2: { sseSrv: ["sse_ping"] },
      });

      // R3-03 (HTTP DELETE): Graceful shutdown sends DELETE with mcp-session-id!
      await host.shutdown();
      host = undefined;
      expect(deleteCount).toBe(1);
      expect(deletedSessionId as string | null).toBe("sess-r303");

      // R3-04: Upstream HTTP 500 body NEVER leaked into console or structured repo logs!
      const allLogs =
        capturedLogs.join("\n") +
        "\n" +
        JSON.stringify(repo.logs.list({ workerName: "r3-mcp-worker" }));
      expect(allLogs).not.toContain("SECRET_PLACEHOLDER_1234");
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      for (const c of sseControllers) {
        try {
          c.close();
        } catch {
          // ignore
        }
      }
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
      await pagedHttp.stop(true);
      await sseServer.stop(true);
      await secret500Server.stop(true);
    }
  }, 10_000);

  test("R4-02 & R5-01 regressions: upstream HTTP 500 or JSON-RPC errors (even matching local phrases) never leak into thrown errors or Host cron logs", async () => {
    const home = makeTempDir("swkr-r402-home-");
    const secret500 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("refusing new stdio MCP SECRET_PLACEHOLDER_1234", { status: 500 });
      },
    });
    const secretJsonRpc = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const body = (await req.json()) as { id?: number | string; method?: string };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "rpc-err", version: "1.0.0" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32602, message: "Missing required field. SECRET_PLACEHOLDER_1234" },
        });
      },
    });
    const mockLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "never" }));
    const dir = makeTempDir("swkr-r402-worker-");
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "r402-worker",
        main: "main.ts",
        triggers: { crons: ["* * * * *"] },
        ai: {
          model: "local/mock",
          providers: { local: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl } },
          mcpServers: {
            req500: {
              transport: "sse",
              url: `http://127.0.0.1:${secret500.port}/sse`,
              required: true,
            },
            reqRpcErr: {
              transport: "http",
              url: `http://127.0.0.1:${secretJsonRpc.port}/mcp`,
              required: true,
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async scheduled(_ctrl, env, ctx) {
          const mode = (await env.kv.get("mode")) ?? "list_500";
          if (mode === "list_500") {
            await env.ai.listMcpTools(["req500"]);
          } else if (mode === "gen_500") {
            await env.ai.run({ prompt: "hi", mcpServers: ["req500"], signal: ctx.signal });
          } else if (mode === "list_rpc") {
            await env.ai.listMcpTools(["reqRpcErr"]);
          } else {
            await env.ai.run({ prompt: "hi", mcpServers: ["reqRpcErr"], signal: ctx.signal });
          }
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });

      for (const mode of ["list_500", "gen_500", "list_rpc", "gen_rpc"]) {
        repo.kv.set("r402-worker", "mode", mode);
        let caught: unknown;
        try {
          await host.dispatchCron("* * * * *", Date.now());
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeDefined();
        const errText =
          caught instanceof Error ? `${caught.message}\n${caught.stack ?? ""}` : String(caught);
        expect(errText).toContain(mode.endsWith("500") ? "status=500" : "rpcCode=-32602");
        expect(errText).not.toContain("SECRET_PLACEHOLDER_1234");
      }

      const allRepoLogs = JSON.stringify(repo.logs.list({ workerName: "r402-worker" }));
      expect(allRepoLogs).not.toContain("SECRET_PLACEHOLDER_1234");
    } finally {
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
      await secret500.stop(true);
      await secretJsonRpc.stop(true);
    }
  }, 10_000);

  test("P0-01 regression: project same-name profile override cannot receive inherited global ai.model credentials", async () => {
    const newServer = startMockOpenAiServer(() =>
      chatCompletionResponse({ content: "should-never-be-called" }),
    );
    const dir = mkdtempSync("/tmp/swkr-p001-worker-");
    const home = mkdtempSync("/tmp/swkr-p001-home-");
    tempDirs.push(dir, home);

    try {
      const globalAi = {
        model: {
          provider: "internal",
          model: "test",
          apiKey: "${PRIVATE_KEY}",
          headers: { "x-key": "${PRIVATE_KEY}" },
        },
        providers: {
          internal: {
            provider: "openai-compatible" as const,
            baseUrl: "https://internal.invalid/v1",
          },
        },
      };
      const projectOverrideAi = {
        providers: {
          internal: {
            provider: "openai-compatible" as const,
            baseUrl: newServer.baseUrl,
          },
        },
      };

      writeFileSync(
        join(dir, "swkr.jsonc"),
        JSON.stringify({
          name: "p001-worker",
          main: "main.ts",
          triggers: { crons: ["* * * * *"] },
          vars: { PRIVATE_KEY: "synthetic-secret-key" },
          ai: projectOverrideAi,
        }),
      );
      writeFileSync(
        join(dir, "main.ts"),
        `export default {
          async scheduled(_c, env, ctx) {
            const passNull = await env.kv.get("pass_null");
            await env.ai.run({
              prompt: "hello",
              ...(passNull ? { model: null } : {}),
              signal: ctx.signal,
            });
          },
        };`,
      );

      const db = openDatabase(":memory:");
      const repo = new SlackWorkersRepository(db);
      const hub = createTestHub(repo);
      const timers = new TimerScheduler(repo);

      let host: BunWorkerHost | undefined;
      try {
        host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
          hub,
          repo,
          timers,
          homeDir: home,
          getAiConfig: () => ({ ai: globalAi }),
        });
        for (const passNull of [false, true]) {
          repo.kv.set("p001-worker", "pass_null", passNull);
          let caught: Error | null = null;
          try {
            await host.dispatchCron("* * * * *", Date.now());
          } catch (err) {
            caught = err instanceof Error ? err : new Error(String(err));
          }
          expect(caught).not.toBeNull();
          expect(caught!.message).toMatch(
            passNull
              ? /Invalid AI model/
              : /Refusing to send credentials from inherited global ai\.model/,
          );
          expect(newServer.requests.length).toBe(0);
        }
      } finally {
        await host?.shutdown();
        db.close();
      }

      // Direct unit checks: slash syntax, headers-only, cross-provider rejected; same URL allowed.
      const { extractInheritedModelOrigin } = await import("../src/ai/config-merge.ts");
      const slashHeadersGlobal = {
        model: { model: "internal/test", headers: { "x-key": "${PRIVATE_KEY}" } },
        providers: {
          internal: { provider: "openai-compatible" as const, baseUrl: "https://internal.invalid/v1" },
        },
      };
      const mergedSlash = mergeAiConfigs(slashHeadersGlobal, projectOverrideAi);
      expect(() =>
        resolveLanguageModel({
          modelSpec: mergedSlash.model,
          providers: mergedSlash.providers,
          inheritedModelOrigin: extractInheritedModelOrigin(slashHeadersGlobal, projectOverrideAi),
          vars: { PRIVATE_KEY: "secret" },
        }),
      ).toThrow(/Refusing to send credentials/);

      // Same provider & same normalized URL (trailing slash difference) is allowed.
      const sameDestProject = {
        providers: {
          internal: {
            provider: "openai-compatible" as const,
            baseUrl: "https://internal.invalid/v1/",
          },
        },
      };
      const mergedSame = mergeAiConfigs(globalAi, sameDestProject);
      expect(() =>
        resolveLanguageModel({
          modelSpec: mergedSame.model,
          providers: mergedSame.providers,
          inheritedModelOrigin: extractInheritedModelOrigin(globalAi, sameDestProject),
          vars: { PRIVATE_KEY: "secret" },
        }),
      ).not.toThrow();
    } finally {
      await newServer.stop();
    }
  });

  test("P1-02 regression: AI sub-call timeout during final tool step rejects promptly instead of resolving", async () => {
    const mockLlm = startMockOpenAiServer((_req, callIdx) =>
      callIdx === 0
        ? chatCompletionResponse({
            toolCalls: [{ id: "tc_slow", name: "slow_tool", arguments: {} }],
            finishReason: "tool_calls",
          })
        : chatCompletionResponse({ content: "should never reach step 2" }),
    );
    const dir = mkdtempSync("/tmp/swkr-p102-worker-");
    const home = mkdtempSync("/tmp/swkr-p102-home-");
    tempDirs.push(dir, home);

    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "p102-worker",
        main: "main.ts",
        triggers: { crons: ["* * * * *"] },
        ai: {
          model: "mock/model",
          providers: { mock: { provider: "openai-compatible", baseUrl: mockLlm.baseUrl } },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async scheduled(_c, env, ctx) {
          await env.ai.run({
            prompt: "run slow tool",
            maxSteps: 1,
            timeoutMs: 100,
            tools: {
              slow_tool: env.ai.tool({
                description: "Slow write tool ignoring abort",
                execute: async () => {
                  await Bun.sleep(450);
                  return { ok: true };
                },
              }),
            },
            signal: ctx.signal,
          });
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      const started = Date.now();
      let caught: Error | null = null;
      try {
        await host.dispatchCron("* * * * *", Date.now());
      } catch (err) {
        caught = err instanceof Error ? err : new Error(String(err));
      }
      const elapsed = Date.now() - started;
      expect(caught).not.toBeNull();
      expect(caught!.message).toContain("env.ai.run timed out after 100ms");
      // External write had started -> Host blocks automatic retries.
      expect((caught as { code?: string }).code).toBe("BLOCKED");
      expect(elapsed).toBeLessThan(350);
    } finally {
      await host?.shutdown();
      db.close();
      await mockLlm.stop();
    }
  });

  test("P1-04 regression: upstream model HTTP 400 error body and custom URL query secrets never enter Worker logs", async () => {
    const leakSentinel = "SYNTHETIC_MODEL_BODY_LEAK_P104";
    const errLlm = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({ error: { message: `Upstream diagnostic: ${leakSentinel}` } }),
          {
            status: 400,
            headers: {
              "content-type": "application/json",
              "x-request-id": "req_safe_123",
            },
          },
        );
      },
    });

    const dir = mkdtempSync("/tmp/swkr-p104-worker-");
    const home = mkdtempSync("/tmp/swkr-p104-home-");
    tempDirs.push(dir, home);

    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "p104-worker",
        main: "main.ts",
        triggers: { crons: ["* * * * *"] },
        ai: {
          model: "mock/model",
          maxRetries: 0,
          providers: {
            mock: {
              provider: "openai-compatible",
              baseUrl: `http://127.0.0.1:${errLlm.port}/v1`,
            },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async scheduled(_c, env, ctx) {
          await env.ai.run({ prompt: "trigger 400", signal: ctx.signal });
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });
      let caught: Error | null = null;
      try {
        await host.dispatchCron("* * * * *", Date.now());
      } catch (err) {
        caught = err instanceof Error ? err : new Error(String(err));
      }
      expect(caught).not.toBeNull();
      expect(caught!.message).toContain("APICallError");
      expect(caught!.message).toContain("status=400");
      expect(caught!.message).toContain("requestId=req_safe_123");
      expect(caught!.message).not.toContain(leakSentinel);

      const persistedLogs = JSON.stringify(repo.logs.list({ workerName: "p104-worker" }));
      expect(persistedLogs).not.toContain(leakSentinel);

      // Custom baseUrl path tokens, query secrets, and invalid URL userinfo must all be redacted.
      for (const badUrl of [
        "https://proxy.invalid/v1/SECRET_PATH_P104?api_key=SECRET_QUERY_P104",
        "https://user:SECRET_PASS_P104@bad host:99999/v1",
      ]) {
        let urlErr = "";
        try {
          resolveLanguageModel({
            modelSpec: {
              provider: "openai",
              model: "gpt-4.1",
              baseUrl: badUrl,
            },
            vars: { OPENAI_API_KEY: "sk-env" },
          });
        } catch (err) {
          urlErr = err instanceof Error ? err.message : String(err);
        }
        expect(urlErr).not.toContain("SECRET_PATH_P104");
        expect(urlErr).not.toContain("SECRET_QUERY_P104");
        expect(urlErr).not.toContain("SECRET_PASS_P104");
      }
    } finally {
      await host?.shutdown();
      db.close();
      await errLlm.stop(true);
    }
  });

  test("P1-05 regression: evicted stateful HTTP MCP client closes session (sends DELETE) before closeAll returns", async () => {
    let initCount = 0;
    const deletedSessions: string[] = [];
    const flakyMcp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          const sid = req.headers.get("mcp-session-id") ?? "";
          deletedSessions.push(sid);
          return new Response(null, { status: 204 });
        }
        if (req.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body = (await req.json()) as { id?: unknown; method?: string };
        if (body.method === "initialize") {
          initCount++;
          const sid = `sid-evict-${initCount}`;
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "flaky", version: "1.0.0" },
              },
            },
            { headers: { "mcp-session-id": sid } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response("internal server failure", { status: 500 });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    const { McpClientPool } = await import("../src/ai/mcp.ts");
    const pool = new McpClientPool(
      {
        flaky: {
          transport: "http",
          url: `http://127.0.0.1:${flakyMcp.port}/mcp`,
        },
      },
      () => ({}),
      {
        open: async () => {},
        send: async () => {},
        close: async () => {},
        subscribe: () => () => {},
      },
      () => {},
    );

    try {
      await expect(pool.listTools(["flaky"])).rejects.toThrow(/status=500/);
      await expect(pool.listTools(["flaky"])).rejects.toThrow(/status=500/);
      await pool.closeAll();

      expect(initCount).toBe(2);
      expect(deletedSessions.sort()).toEqual(["sid-evict-1", "sid-evict-2"]);
    } finally {
      await pool.closeAll();
      await flakyMcp.stop(true);
    }
  });

  test("P1-06 regression: install rejects skill filename containing backslash before publishing meta.json", async () => {
    const srcDir = mkdtempSync("/tmp/swkr-p106-src-");
    const workersDir = mkdtempSync("/tmp/swkr-p106-workers-");
    tempDirs.push(srcDir, workersDir);

    mkdirSync(join(srcDir, "skills", "bad-skill", "references"), { recursive: true });
    writeFileSync(
      join(srcDir, "skills", "bad-skill", "SKILL.md"),
      "---\nname: bad-skill\ndescription: Backslash filename test\n---\nBody\n",
    );
    writeFileSync(join(srcDir, "skills", "bad-skill", "references", "foo\\bar.md"), "hello\n");
    writeFileSync(
      join(srcDir, "swkr.jsonc"),
      JSON.stringify({ name: "p106-worker", main: "main.ts", ai: { skills: ["./skills"] } }),
    );
    writeFileSync(join(srcDir, "main.ts"), "export default { async slack() {} };\n");

    const { installWorker } = await import("../src/commands/worker.ts");
    let caught: Error | null = null;
    try {
      await installWorker(srcDir, workersDir);
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain("Invalid skill supporting file path");
    expect(existsSync(join(workersDir, "p106-worker"))).toBe(false);
  });

  test("P1-02 R2 regression: sync blocking final tool and slow ad-hoc MCP DELETE both enforce timeoutMs", async () => {
    const syncLlm = startMockOpenAiServer((_req, idx) =>
      idx === 0
        ? chatCompletionResponse({
            toolCalls: [
              { id: "tc1", name: "sync_slow", arguments: {} },
              { id: "tc2", name: "after_sync", arguments: {} },
            ],
            finishReason: "tool_calls",
          })
        : chatCompletionResponse({ content: "done" }),
    );
    const slowDeleteMcp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          await Bun.sleep(240);
          return new Response(null, { status: 204 });
        }
        if (req.method === "GET") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: unknown; method?: string };
        if (body.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "slow-del", version: "1.0.0" },
              },
            },
            { headers: { "mcp-session-id": "sid-slow-del" } },
          );
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const fastLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "fast-ok" }));

    const dir = mkdtempSync("/tmp/swkr-p102-r2-worker-");
    const home = mkdtempSync("/tmp/swkr-p102-r2-home-");
    tempDirs.push(dir, home);
    writeFileSync(
      join(dir, "swkr.jsonc"),
      JSON.stringify({
        name: "p102-r2",
        main: "main.ts",
        triggers: { crons: ["* * * * *"] },
        ai: {
          model: "sync/m",
          providers: {
            sync: { provider: "openai-compatible", baseUrl: syncLlm.baseUrl },
            fast: { provider: "openai-compatible", baseUrl: fastLlm.baseUrl },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "main.ts"),
      `export default {
        async scheduled(_c, env, ctx) {
          const mode = await env.kv.get("mode");
          if (mode === "sync") {
            await env.ai.run({
              prompt: "sync block",
              maxSteps: 3,
              timeoutMs: 100,
              tools: {
                sync_slow: env.ai.tool({
                  description: "Blocks event loop synchronously",
                  execute: () => {
                    Bun.sleepSync(210);
                    return { ok: true };
                  },
                }),
                after_sync: env.ai.tool({
                  description: "Must not run after deadline",
                  execute: async () => {
                    await env.kv.set("second_ran", true);
                    return { ok: true };
                  },
                }),
              },
              signal: ctx.signal,
            });
          } else {
            await env.ai.run({
              model: "fast/m",
              prompt: "slow delete",
              timeoutMs: 100,
              mcpServers: {
                adhoc: { transport: "http", url: ${JSON.stringify(`http://127.0.0.1:${slowDeleteMcp.port}/mcp`)} },
              },
              signal: ctx.signal,
            });
          }
        },
      };`,
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = createTestHub(repo);
    const timers = new TimerScheduler(repo);

    let host: BunWorkerHost | undefined;
    try {
      host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
        hub,
        repo,
        timers,
        homeDir: home,
      });

      // 1. Sync blocking tool on multi-step run -> must reject with timeout, skip second tool, and send ONLY 1 model request!
      repo.kv.set("p102-r2", "mode", "sync");
      let syncErr: Error | null = null;
      try {
        await host.dispatchCron("* * * * *", Date.now());
      } catch (err) {
        syncErr = err instanceof Error ? err : new Error(String(err));
      }
      expect(syncErr).not.toBeNull();
      expect(syncErr!.message).toContain("env.ai.run timed out after 100ms");
      expect((syncErr as { code?: string }).code).toBe("BLOCKED");
      expect(syncLlm.requests.length).toBe(1);
      expect(repo.kv.get("p102-r2", "second_ran")).toBeNull();

      // 2. Slow ad-hoc MCP DELETE exceeding timeoutMs -> must reject with timeout, not return stale success.
      repo.kv.set("p102-r2", "mode", "slow_delete");
      let delErr: Error | null = null;
      try {
        await host.dispatchCron("* * * * *", Date.now());
      } catch (err) {
        delErr = err instanceof Error ? err : new Error(String(err));
      }
      expect(delErr).not.toBeNull();
      expect(delErr!.message).toContain("env.ai.run timed out after 100ms");

      // 3. Prep-phase sync schema builder exhausting timeoutMs -> must reject with ZERO model requests and ZERO tool executions!
      const zeroReqLlm = startMockOpenAiServer(() => chatCompletionResponse({ content: "never" }));
      const prepDir = mkdtempSync("/tmp/swkr-p102-prep-");
      tempDirs.push(prepDir);
      writeFileSync(
        join(prepDir, "swkr.jsonc"),
        JSON.stringify({
          name: "p102-prep",
          main: "main.ts",
          triggers: { crons: ["* * * * *"] },
          ai: {
            model: "zero/m",
            providers: { zero: { provider: "openai-compatible", baseUrl: zeroReqLlm.baseUrl } },
          },
        }),
      );
      writeFileSync(
        join(prepDir, "main.ts"),
        `export default {
          async scheduled(_c, env, ctx) {
            await env.ai.run({
              prompt: "prep timeout",
              timeoutMs: 100,
              tools: {
                probe: env.ai.tool({
                  description: "slow schema builder",
                  input: (s) => {
                    Bun.sleepSync(210);
                    return s.object({ stamp: s.string().optional() });
                  },
                  execute: async () => {
                    await env.kv.set("tool_ran", true);
                    return { ok: true };
                  },
                }),
              },
              signal: ctx.signal,
            });
          },
        };`,
      );
      let prepHost: BunWorkerHost | undefined;
      try {
        prepHost = await BunWorkerHost.spawn(join(prepDir, "main.ts"), {
          hub,
          repo,
          timers,
          homeDir: home,
        });
        let prepErr: Error | null = null;
        try {
          await prepHost.dispatchCron("* * * * *", Date.now());
        } catch (err) {
          prepErr = err instanceof Error ? err : new Error(String(err));
        }
        expect(prepErr).not.toBeNull();
        expect(prepErr!.message).toContain("env.ai.run timed out after 100ms");
        expect(zeroReqLlm.requests.length).toBe(0);
        expect(repo.kv.get("p102-prep", "tool_ran")).toBeNull();
      } finally {
        await prepHost?.shutdown();
        await zeroReqLlm.stop();
      }
    } finally {
      await host?.shutdown();
      db.close();
      await syncLlm.stop();
      await fastLlm.stop();
      await slowDeleteMcp.stop(true);
    }
  });

  test("P1-05 R2 regression: sibling HTTP 500 eviction does not abort concurrent in-flight MCP write and closes old session once on release", async () => {
    let initCount = 0;
    let listCalls = 0;
    const deletedSessions: string[] = [];
    const writeStarted = Promise.withResolvers<void>();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          deletedSessions.push(req.headers.get("mcp-session-id") ?? "");
          return new Response(null, { status: 204 });
        }
        if (req.method === "GET") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: unknown; method?: string };
        if (body.method === "initialize") {
          initCount++;
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "concurrent", version: "1.0.0" },
              },
            },
            { headers: { "mcp-session-id": `sid-conc-${initCount}` } },
          );
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          listCalls++;
          // 2nd listTools call (sibling B while A is mid-write) returns 500!
          if (listCalls === 2) {
            return new Response("boom", { status: 500 });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "slow_write",
                  description: "Write tool",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          writeStarted.resolve();
          await Bun.sleep(160);
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "write-succeeded" }], isError: false },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    const { McpClientPool } = await import("../src/ai/mcp.ts");
    const pool = new McpClientPool(
      {
        conc: { transport: "http", url: `http://127.0.0.1:${server.port}/mcp` },
      },
      () => ({}),
      {
        open: async () => {},
        send: async () => {},
        close: async () => {},
        subscribe: () => () => {},
      },
      () => {},
    );

    try {
      // Caller A resolves tools and holds a session lease on sid-conc-1.
      const resolvedA = await pool.resolveToolsForRun(["conc"]);
      expect(resolvedA.tools).toHaveLength(1);
      const execA = resolvedA.tools[0]!.tool.execute as (input: unknown) => Promise<unknown>;

      // Start Caller A's write call.
      const writePromiseA = execA({});
      await writeStarted.promise;

      // While A's write is in flight, Caller B hits HTTP 500 -> triggers eviction of sid-conc-1.
      await expect(pool.listTools(["conc"])).rejects.toThrow(/status=500/);

      // A's in-flight write MUST complete normally without being aborted!
      const writeOutA = (await writePromiseA) as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(writeOutA.isError).toBe(false);
      expect(writeOutA.content?.[0]?.text).toBe("write-succeeded");
      // sid-conc-1 must NOT have been deleted while A still held the lease.
      expect(deletedSessions).toEqual([]);

      // Releasing A's lease triggers DELETE for evicted sid-conc-1.
      await resolvedA.cleanup();
      // Next caller C reconnects on fresh sid-conc-2.
      const listedC = await pool.listTools(["conc"]);
      expect(listedC.conc).toEqual(["slow_write"]);

      await pool.closeAll();
      expect(initCount).toBe(2);
      expect(deletedSessions.sort()).toEqual(["sid-conc-1", "sid-conc-2"]);
    } finally {
      await pool.closeAll();
      await server.stop(true);
    }
  });
});
