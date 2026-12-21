import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TimerScheduler } from "../src/runtime/timers.ts";
import { BunWorkerHost } from "../src/runtime/worker-host.ts";
import { SlackPersonalClient } from "../src/slack/client.ts";
import { SlackHub } from "../src/slack/hub.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { localSlack, type RequestLog } from "./local-slack.ts";

const exampleDir = resolve(import.meta.dir, "../examples/unread-digest");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function cloneUnreadDigestExample(
  aiBaseUrl: string,
  varsOverride?: Record<string, string>,
): string {
  const dir = mkdtempSync("/tmp/swkr-digest-test-");
  tempDirs.push(dir);
  cpSync(exampleDir, dir, { recursive: true });
  const rawCfg = Bun.JSONC.parse(readFileSync(join(dir, "swkr.jsonc"), "utf8")) as Record<
    string,
    unknown
  >;
  writeFileSync(
    join(dir, "swkr.jsonc"),
    JSON.stringify(
      {
        ...rawCfg,
        vars: {
          ...((rawCfg.vars as Record<string, string> | undefined) ?? {}),
          ...(varsOverride ?? {}),
        },
        ai: {
          model: "mock/digest",
          maxSteps: 10,
          providers: {
            mock: {
              provider: "openai-compatible",
              baseUrl: aiBaseUrl,
            },
          },
        },
      },
      null,
      2,
    ),
  );
  return dir;
}

interface MockLlmRequest {
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: Array<{ type: string; function: { name: string } }>;
}

interface MockLlmStep {
  delayMs?: number;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  content?: string;
}

function startAgentLlmServer(steps: MockLlmStep[]) {
  const seenRequests: MockLlmRequest[] = [];
  let stepIndex = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as MockLlmRequest;
      seenRequests.push(body);
      const step = steps[stepIndex++] ?? { content: "Done." };
      if (step.delayMs) await Bun.sleep(step.delayMs);
      if (step.toolCalls && step.toolCalls.length > 0) {
        return Response.json({
          id: `cmpl-${crypto.randomUUID()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "digest",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: step.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: {
                    name: tc.name,
                    arguments: JSON.stringify(tc.arguments),
                  },
                })),
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
        });
      }
      return Response.json({
        id: `cmpl-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "digest",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: step.content ?? "Digest complete.",
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 25, completion_tokens: 20, total_tokens: 45 },
      });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    seenRequests,
    stop: () => server.stop(true),
  };
}

function digestSlack(
  handler: (request: RequestLog) => Response | undefined | Promise<Response | undefined>,
) {
  return localSlack(async (req) => {
    const custom = await handler(req);
    if (custom) return custom;
    if (req.method === "chat.postMessage") {
      return Response.json({
        ok: true,
        channel: req.params.get("channel") ?? "",
        ts: "999.000001",
      });
    }
    return undefined;
  });
}

async function runDigestCron(dir: string, slack: ReturnType<typeof localSlack>) {
  const db = openDatabase(":memory:");
  const repo = new SlackWorkersRepository(db);
  const hub = new SlackHub(repo);
  hub.registerAccount(new SlackPersonalClient(slack.credentials));
  await hub.startAll();
  const timers = new TimerScheduler(repo);
  const host = await BunWorkerHost.spawn(join(dir, "main.ts"), {
    hub,
    repo,
    timers,
    homeDir: dir,
  });
  try {
    await host.dispatchCron("0 9,14,18 * * 1-5");
  } finally {
    await host.shutdown();
    await hub.stopAll();
    db.close();
  }
}

describe("examples/unread-digest agentic Worker", () => {
  test("AI timeout after opening Self-DM retains the cause and sends no message", async () => {
    const slack = digestSlack((req) => {
      if (req.method === "conversations.open") {
        return Response.json({ ok: true, channel: { id: "D_SELF" } });
      }
    });
    const llm = startAgentLlmServer([{ delayMs: 1000, content: "Too late" }]);
    try {
      const dir = cloneUnreadDigestExample(llm.baseUrl);
      const path = join(dir, "swkr.jsonc");
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      cfg.ai.timeoutMs = 200;
      writeFileSync(path, JSON.stringify(cfg));
      await expect(runDigestCron(dir, slack)).rejects.toThrow(
        "[BLOCKED] Check Slack write outcome. Error: env.ai.run timed out after 200ms",
      );
      expect(slack.requests.some((r) => r.method === "chat.postMessage")).toBe(false);
    } finally {
      llm.stop();
      await slack.stop();
    }
  });

  test("defaults MARK_AS_READ=false: posts digest to Self-DM and instructs not to mark read", async () => {
    const posted: Array<{ channel: string | null; markdown_text: string | null }> = [];
    const slack = digestSlack((req) => {
      if (req.method === "conversations.open") {
        return Response.json({ ok: true, channel: { id: "D_SELF" } });
      }
      if (req.method === "client.counts") {
        return Response.json({
          ok: true,
          channels: [{ id: "C_PROJ", has_unreads: true, last_read: "200.0", latest: "205.0" }],
          mpims: [],
          ims: [],
        });
      }
      if (req.method === "conversations.history") {
        return Response.json({
          ok: true,
          has_more: false,
          messages: [{ ts: "205.0", user: "U_BOB", text: "Can you review PR #42?" }],
        });
      }
      if (req.method === "chat.postMessage") {
        posted.push({
          channel: req.params.get("channel"),
          markdown_text: req.params.get("markdown_text"),
        });
        return Response.json({ ok: true, channel: "D_SELF", ts: "600.1" });
      }
      return undefined;
    });

    const llm = startAgentLlmServer([
      { toolCalls: [{ id: "tc1", name: "slack_get_unread_counts", arguments: {} }] },
      {
        toolCalls: [
          {
            id: "tc2",
            name: "slack_get_channel_history",
            arguments: { channel: "C_PROJ", oldest: "200.0" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "tc3",
            name: "send_self_dm",
            arguments: { markdown_text: "### #proj (1 unread)\n- **Urgent**: Review PR #42." },
          },
        ],
      },
      { content: "Digest sent without marking read." },
    ]);

    try {
      const dir = cloneUnreadDigestExample(llm.baseUrl);
      await runDigestCron(dir, slack);

      const userMsg = llm.seenRequests[0]!.messages.find((m) => m.role === "user");
      expect(String(userMsg?.content ?? "")).toContain("Inspect at most 10 unread conversation(s) this run.");
      expect(String(userMsg?.content ?? "")).toContain("Do NOT mark any conversations as read.");
      expect(posted).toEqual([
        { channel: "D_SELF", markdown_text: "### #proj (1 unread)\n- **Urgent**: Review PR #42." },
      ]);
      expect(slack.requests.some((r) => r.method === "conversations.mark")).toBe(false);
    } finally {
      llm.stop();
      await slack.stop();
    }
  });

  test("MARK_AS_READ=true summarizes unread messages, sends digest to Self-DM via send_self_dm, and marks summarized channel as read", async () => {
    const posted: Array<{ channel: string | null; markdown_text: string | null }> = [];
    const marked: Array<{ channel: string | null; ts: string | null }> = [];
    const slack = digestSlack((req) => {
      if (req.method === "conversations.open") {
        return Response.json({ ok: true, channel: { id: "D_SELF" } });
      }
      if (req.method === "client.counts") {
        return Response.json({
          ok: true,
          channels: [{ id: "C_PROJ", has_unreads: true, last_read: "200.0", latest: "205.0" }],
          mpims: [],
          ims: [],
        });
      }
      if (req.method === "conversations.history") {
        return Response.json({
          ok: true,
          has_more: false,
          messages: [{ ts: "205.0", user: "U_BOB", text: "Can you review PR #42?" }],
        });
      }
      if (req.method === "chat.postMessage") {
        posted.push({
          channel: req.params.get("channel"),
          markdown_text: req.params.get("markdown_text"),
        });
        return Response.json({ ok: true, channel: "D_SELF", ts: "600.1" });
      }
      if (req.method === "conversations.mark") {
        marked.push({ channel: req.params.get("channel"), ts: req.params.get("ts") });
        return Response.json({ ok: true });
      }
      return undefined;
    });

    const llm = startAgentLlmServer([
      { toolCalls: [{ id: "tc1", name: "slack_get_unread_counts", arguments: {} }] },
      {
        toolCalls: [
          {
            id: "tc2",
            name: "slack_get_channel_history",
            arguments: { channel: "C_PROJ", oldest: "200.0" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "tc3",
            name: "send_self_dm",
            arguments: { markdown_text: "### #proj (1 unread)\n- **Urgent**: Review PR #42." },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "tc4",
            name: "slack_mark_read",
            arguments: { channel: "C_PROJ", ts: "205.0" },
          },
        ],
      },
      { content: "Digest sent and marked read." },
    ]);

    try {
      const dir = cloneUnreadDigestExample(llm.baseUrl, { MARK_AS_READ: "true", MAX_CHANNELS: "2" });
      await runDigestCron(dir, slack);

      expect(llm.seenRequests.length).toBe(5);
      const userMsg = llm.seenRequests[0]!.messages.find((m) => m.role === "user");
      expect(String(userMsg?.content ?? "")).toContain("Inspect at most 2 unread conversation(s) this run.");
      expect(String(userMsg?.content ?? "")).toContain("mark summarized conversations as read");
      const systemMsg = llm.seenRequests[0]!.messages.find((m) => m.role === "system");
      expect(String(systemMsg?.content ?? "")).toContain("Summarize the user's unread Slack messages.");

      const exposedTools = (llm.seenRequests[0]!.tools ?? []).map((t) => t.function.name);
      expect(exposedTools).toContain("slack_get_unread_counts");
      expect(exposedTools).toContain("slack_get_channel_history");
      expect(exposedTools).toContain("slack_get_thread_replies");
      expect(exposedTools).toContain("slack_get_channel_info");
      expect(exposedTools).toContain("slack_get_user_info");
      expect(exposedTools).toContain("slack_search_messages");
      expect(exposedTools).toContain("slack_post_message");
      expect(exposedTools).toContain("slack_mark_read");
      expect(exposedTools).toContain("send_self_dm");

      expect(posted).toEqual([
        { channel: "D_SELF", markdown_text: "### #proj (1 unread)\n- **Urgent**: Review PR #42." },
      ]);
      expect(marked).toEqual([{ channel: "C_PROJ", ts: "205.0" }]);
    } finally {
      llm.stop();
      await slack.stop();
    }
  });

  test("stops cleanly without posting or marking when there are no unread messages", async () => {
    const slack = digestSlack((req) => {
      if (req.method === "conversations.open") {
        return Response.json({ ok: true, channel: { id: "D_SELF" } });
      }
      if (req.method === "client.counts") {
        return Response.json({ ok: true, channels: [], mpims: [], ims: [] });
      }
      return undefined;
    });

    const llm = startAgentLlmServer([
      { toolCalls: [{ id: "tc1", name: "slack_get_unread_counts", arguments: {} }] },
      { content: "No unread messages." },
    ]);

    try {
      const dir = cloneUnreadDigestExample(llm.baseUrl);
      await runDigestCron(dir, slack);

      expect(slack.requests.some((r) => r.method === "chat.postMessage")).toBe(false);
      expect(slack.requests.some((r) => r.method === "conversations.mark")).toBe(false);
    } finally {
      llm.stop();
      await slack.stop();
    }
  });

  test("scheduled and timer ctx resolve defaultAccount and fall back to the first account when unset", async () => {
    let slackAPort = 0;
    const slackA = localSlack((req) =>
      req.method === "rtm.connect"
        ? Response.json({
            ok: true,
            self: { id: "U_ALPHA" },
            team: { id: "T_A" },
            url: `ws://127.0.0.1:${slackAPort}/ws`,
          })
        : undefined,
    );
    slackAPort = Number(new URL(slackA.credentials.apiBaseUrl).port);

    let slackBPort = 0;
    const slackB = localSlack((req) =>
      req.method === "rtm.connect"
        ? Response.json({
            ok: true,
            self: { id: "U_BETA" },
            team: { id: "T_B" },
            url: `ws://127.0.0.1:${slackBPort}/ws`,
          })
        : undefined,
    );
    slackBPort = Number(new URL(slackB.credentials.apiBaseUrl).port);

    const dirWithDefault = mkdtempSync("/tmp/swkr-ctx-test-");
    const dirAmbiguous = mkdtempSync("/tmp/swkr-ctx-test-");
    tempDirs.push(dirWithDefault, dirAmbiguous);

    const workerCode = `
      export default {
        async scheduled(_ctrl, env, ctx) {
          await env.kv.set("cron_ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId });
          await env.slack.chat.postMessage({ channel: "C_CRON", text: ctx.accountId });
        },
        async timer(_ev, env, ctx) {
          await env.kv.set("timer_ctx", { accountId: ctx.accountId, selfUserId: ctx.selfUserId });
        },
      };
    `;
    writeFileSync(join(dirWithDefault, "main.ts"), workerCode);
    writeFileSync(
      join(dirWithDefault, "swkr.jsonc"),
      JSON.stringify({
        name: "ctx-default",
        main: "main.ts",
        defaultAccount: "beta",
        triggers: { crons: ["* * * * *"] },
      }),
    );

    writeFileSync(join(dirAmbiguous, "main.ts"), workerCode);
    writeFileSync(
      join(dirAmbiguous, "swkr.jsonc"),
      JSON.stringify({
        name: "ctx-ambiguous",
        main: "main.ts",
        triggers: { crons: ["* * * * *"] },
      }),
    );

    const db = openDatabase(":memory:");
    const repo = new SlackWorkersRepository(db);
    const hub = new SlackHub(repo);
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackA.credentials,
        accountId: "alpha",
        teamId: "T_A",
        userId: "U_ALPHA",
      }),
    );
    hub.registerAccount(
      new SlackPersonalClient({
        ...slackB.credentials,
        accountId: "beta",
        teamId: "T_B",
        userId: "U_BETA",
      }),
    );
    await hub.startAll();
    const timers = new TimerScheduler(repo);

    const hostDefault = await BunWorkerHost.spawn(join(dirWithDefault, "main.ts"), {
      hub,
      repo,
      timers,
      homeDir: dirWithDefault,
    });
    const hostAmbiguous = await BunWorkerHost.spawn(join(dirAmbiguous, "main.ts"), {
      hub,
      repo,
      timers,
      homeDir: dirAmbiguous,
    });

    try {
      await hostDefault.dispatchCron("* * * * *");
      await hostDefault.dispatchTimer({
        key: "t1",
        fireAt: Date.now(),
        createdAt: Date.now(),
        payload: null,
      });
      expect(repo.kv.get("ctx-default", "cron_ctx")).toEqual({
        accountId: "beta",
        selfUserId: "U_BETA",
      });
      expect(repo.kv.get("ctx-default", "timer_ctx")).toEqual({
        accountId: "beta",
        selfUserId: "U_BETA",
      });

      await hostAmbiguous.dispatchCron("* * * * *");
      await hostAmbiguous.dispatchTimer({
        key: "t2",
        fireAt: Date.now(),
        createdAt: Date.now(),
        payload: null,
      });
      expect(repo.kv.get("ctx-ambiguous", "cron_ctx")).toEqual({
        accountId: "alpha",
        selfUserId: "U_ALPHA",
      });
      expect(repo.kv.get("ctx-ambiguous", "timer_ctx")).toEqual({
        accountId: "alpha",
        selfUserId: "U_ALPHA",
      });
      expect(
        slackB.requests
          .filter((r) => r.method === "chat.postMessage")
          .map((r) => r.params.get("text")),
      ).toEqual(["beta"]);
      expect(
        slackA.requests
          .filter((r) => r.method === "chat.postMessage")
          .map((r) => r.params.get("text")),
      ).toEqual(["alpha"]);
    } finally {
      await hostDefault.shutdown();
      await hostAmbiguous.shutdown();
      await hub.stopAll();
      await slackA.stop();
      await slackB.stop();
      db.close();
    }
  });
});
