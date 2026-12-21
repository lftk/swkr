// Compiled by typecheck. Private RTM extensions must preserve the official discriminated union.
import { z } from "zod";
import type { AiJsonSchema, AiToolDefinition, SlackWorker } from "../src/sdk/index.ts";

export default {
  async init(_env, ctx) {
    const accountId: string = ctx.accountId;
    const selfUserId: string = ctx.selfUserId;
    void [accountId, selfUserId];
    // @ts-expect-error init context metadata is read-only
    ctx.selfUserId = "U1";
  },
  async slack(event, env, ctx) {
    const eventAccountId: string = ctx.accountId;
    const eventSelfUserId: string = ctx.selfUserId;
    void [eventAccountId, eventSelfUserId];
    if (event.type === "private_rtm") {
      await env.kv.set("id", event.private_id);
    } else if (event.type === "presence_change") {
      await env.kv.set("users", event.users ?? [event.user]);
    } else if (event.type === "message" && event.subtype === "message_changed") {
      const ts: string = event.message.ts;
      ctx.waitUntil(env.kv.set("edited", ts));
    } else if (event.type === "message" && !event.subtype && event.user !== ctx.selfUserId) {
      const counts = await env.slack.client.counts({ thread_count_by_last_read: true });
      const accountCounts = await env.slack.account(ctx.accountId).client.counts();
      const firstChannelId: string | undefined = counts.channels?.[0]?.id;
      const dmCount: number | undefined = accountCounts.ims?.[0]?.dm_count;
      void firstChannelId;
      void dmCount;
      await env.slack.conversations.mark({ channel: event.channel, ts: event.ts });
      await env.slack.chat.postMessage({
        channel: event.channel,
        thread_ts: event.thread_ts,
        text: event.text ?? "ok",
      });
      const aiRes = await env.ai.run({
        prompt: "Summarize",
        skills: { pin: ["demo"], discover: false },
        slackTools: { channels: [event.channel] },
        mcpServers: false,
        tools: {
          lookup: env.ai.tool({
            description: "Lookup",
            input: (s) => ({
              q: s.string().min(1).describe("query"),
              limit: s.int().min(1).max(20).optional().describe("max results"),
              mode: s.enum(["fast", "deep"]),
              tags: s.array(s.string()).optional(),
              meta: s.object({ source: s.string() }).optional(),
            }),
            execute: async (args, toolCtx) => {
              const q: string = args.q;
              const limit: number | undefined = args.limit;
              const mode: "fast" | "deep" = args.mode;
              const tags: string[] | undefined = args.tags;
              const source: string | undefined = args.meta?.source;
              return { q, limit, mode, tags, source, aborted: toolCtx.signal.aborted };
            },
          }),
          zodTool: env.ai.tool({
            description: "Zod Standard Schema tool",
            input: z.object({ count: z.number(), label: z.string().optional() }),
            execute: async ({ count, label }) => {
              const n: number = count;
              const l: string | undefined = label;
              return { n, l };
            },
          }),
          noInput: env.ai.tool({
            description: "Zero-arg tool",
            execute: async () => ({ ok: true }),
          }),
          objectBuilder: env.ai.tool({
            description: "Explicit s.object builder",
            input: (s) => s.object({ k: s.string(), mode: s.enum(["foo", "bar"]) }),
            execute: (x) => {
              // @ts-expect-error k is string, not number
              const badK: number = x.k;
              // @ts-expect-error mode is "foo" | "bar", not "other"
              const badMode: "other" = x.mode;
              void badK;
              void badMode;
              return x.k;
            },
          }),
          negativeProbe: env.ai.tool({
            description: "Shorthand builder must infer concrete types, not any",
            input: (s) => ({
              k: s.string(),
              mode: s.enum(["foo", "bar"]),
              opt: s.int().optional(),
            }),
            execute: (x) => {
              const okK: string = x.k.toUpperCase();
              const okMode: "foo" | "bar" = x.mode;
              // @ts-expect-error k is string, not number
              const badK: number = x.k;
              // @ts-expect-error mode is "foo" | "bar", not "other"
              const badMode: "other" = x.mode;
              // @ts-expect-error opt is number | undefined, not number
              const badOpt: number = x.opt;
              // @ts-expect-error nonexistent method on string
              x.k.nonexistent();
              // @ts-expect-error unknown property must fail
              const missing = x.missing;
              void okMode;
              void badK;
              void badMode;
              void badOpt;
              void missing;
              return okK;
            },
          }),
          reversedValueOrder: env.ai.tool({
            description: "execute before direct env.ai.schema value infers concrete types",
            execute: ({ k, mode }) => {
              const okK: string = k.toUpperCase();
              const okMode: "foo" | "bar" = mode;
              // @ts-expect-error k is string, not number
              const badK: number = k;
              // @ts-expect-error mode is "foo" | "bar", not "other"
              const badMode: "other" = mode;
              void okMode;
              void badK;
              void badMode;
              return okK;
            },
            input: env.ai.schema.object({
              k: env.ai.schema.string(),
              mode: env.ai.schema.enum(["foo", "bar"]),
            }),
          }),
          reversedShapeOrder: env.ai.tool({
            description: "execute before direct shape value infers concrete types",
            execute: ({ k }) => {
              const okK: string = k.toUpperCase();
              // @ts-expect-error k is string, not number
              const badK: number = k;
              void badK;
              return okK;
            },
            input: { k: env.ai.schema.string() },
          }),
          reversedCallbackSafeFallback: env.ai.tool({
            description: "execute before callback falls back to unknown (never any or never)",
            execute: ({ k }) => {
              // @ts-expect-error k is unknown (not never / not any), assigning to number must fail
              const badK: number = k;
              return badK;
            },
            input: (s) => ({ k: s.string() }),
          }),
          rawJsonSchemaTool: env.ai.tool({
            description: "Raw JSON Schema remains supported",
            input: {
              type: "object",
              additionalProperties: false,
              required: ["id"],
              properties: { id: { type: "string" } },
            },
            execute: async (input) => input.id,
          }),
        },
        signal: ctx.signal,
      });
      const rawInput = {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      };
      const rawOne: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
        description: "explicit 1-arg JSON Schema generic",
        input: rawInput,
        execute: (x) => x.id.toUpperCase(),
      });
      const rawTwo: AiToolDefinition<{ id: string }, string> = env.ai.tool<{ id: string }, string>({
        description: "explicit 2-arg JSON Schema generic",
        input: rawInput,
        execute: (x) => x.id.toUpperCase(),
      });
      const typedJsonSchema: AiJsonSchema = {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      };
      const getSharedSchema = (): AiJsonSchema => typedJsonSchema;
      const localRefSchema = {
        $ref: "#/definitions/item",
        definitions: { item: typedJsonSchema },
      };
      const typedZero: AiToolDefinition<{ id: string }, string> = env.ai.tool({
        description: "pre-annotated AiJsonSchema",
        input: typedJsonSchema,
        execute: (x: { id: string }) => x.id.toUpperCase(),
      });
      const typedOne: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
        description: "pre-annotated AiJsonSchema with 1-arg generic",
        input: typedJsonSchema,
        execute: (x) => x.id.toUpperCase(),
      });
      const typedTwo: AiToolDefinition<{ id: string }, string> = env.ai.tool<
        { id: string },
        string
      >({
        description: "pre-annotated AiJsonSchema with 2-arg generic",
        input: typedJsonSchema,
        execute: (x) => x.id.toUpperCase(),
      });
      const fnSchemaZero: AiToolDefinition<{ id: string }, string> = env.ai.tool({
        description: "function returning AiJsonSchema",
        input: getSharedSchema(),
        execute: (x: { id: string }) => x.id.toUpperCase(),
      });
      const fnSchemaOne: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
        description: "function returning AiJsonSchema with 1-arg generic",
        input: getSharedSchema(),
        execute: (x) => x.id.toUpperCase(),
      });
      const fnSchemaTwo: AiToolDefinition<{ id: string }, string> = env.ai.tool<
        { id: string },
        string
      >({
        description: "function returning AiJsonSchema with 2-arg generic",
        input: getSharedSchema(),
        execute: (x) => x.id.toUpperCase(),
      });
      const refZero: AiToolDefinition<{ id: string }, string> = env.ai.tool({
        description: "local $ref root schema",
        input: localRefSchema,
        execute: (x: { id: string }) => x.id.toUpperCase(),
      });
      const refOne: AiToolDefinition<{ id: string }, unknown> = env.ai.tool<{ id: string }>({
        description: "local $ref root schema with 1-arg generic",
        input: localRefSchema,
        execute: (x) => x.id.toUpperCase(),
      });
      const refTwo: AiToolDefinition<{ id: string }, string> = env.ai.tool<{ id: string }, string>({
        description: "local $ref root schema with 2-arg generic",
        input: localRefSchema,
        execute: (x) => x.id.toUpperCase(),
      });
      const constSchemaTool: AiToolDefinition<{ id: string }, string> = env.ai.tool({
        description: "as const JSON Schema",
        input: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        } as const,
        execute: (x: { id: string }) => x.id.toUpperCase(),
      });
      void [
        rawOne,
        rawTwo,
        typedZero,
        typedOne,
        typedTwo,
        fnSchemaZero,
        fnSchemaOne,
        fnSchemaTwo,
        refZero,
        refOne,
        refTwo,
        constSchemaTool,
      ];
      const wrongExec = (x: { k: number }) => x.k.toFixed();
      // @ts-expect-error direct schema shape must NOT fall through to AiJsonSchema overload when execute contradicts it
      void env.ai.tool({ description: "contradictory shape execute-first", execute: (x: { k: number }) => x.k.toFixed(), input: { k: env.ai.schema.string() } });
      // @ts-expect-error direct schema shape must NOT fall through to AiJsonSchema overload (input-first)
      void env.ai.tool({ description: "contradictory shape input-first", input: { k: env.ai.schema.string() }, execute: wrongExec });
      // @ts-expect-error direct s.object must NOT fall through to AiJsonSchema overload
      void env.ai.tool({ description: "contradictory s.object", input: env.ai.schema.object({ k: env.ai.schema.string() }), execute: (x: { k: number }) => x.k.toFixed() });
      // @ts-expect-error explicit generic with contradictory direct schema shape must also fail
      void env.ai.tool<{ k: number }>({ description: "contradictory explicit generic", input: { k: env.ai.schema.string() }, execute: (x) => x.k.toFixed() });
      // @ts-expect-error wrong output generic with AiJsonSchema must fail
      void env.ai.tool<{ id: string }, number>({ description: "wrong output generic", input: typedJsonSchema, execute: (x) => x.id.toUpperCase() });
      const aiText: string = aiRes.text;
      void aiText;
      await env.ai.run({ prompt: "x", slackTools: true });
      await env.db.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT)");
      const insertStmt = env.db.prepare("INSERT INTO items (name) VALUES (?)");
      const runRes = await insertStmt.bind("hello").run();
      const changes: number = runRes.changes;
      const lastId: number | bigint = runRes.lastInsertRowid;
      const batchRes = await env.db.batch([
        insertStmt.bind("a"),
        env.db.prepare("INSERT INTO items (id, name) VALUES (?, ?)").bind(9007199254740993n, null),
      ]);
      const firstChanges: number | undefined = batchRes[0]?.changes;
      const allRows = await env.db
        .prepare("SELECT id, name FROM items WHERE name = ?")
        .bind("hello")
        .all<{ id: number; name: string }>();
      const firstRow = await env.db
        .prepare("SELECT id, name FROM items WHERE id = ?")
        .bind(1, true, null, new Uint8Array([1, 2]))
        .first<{ id: number; name: string }>();
      const firstName: string | undefined = firstRow?.name;
      const allCount: number = allRows.length;
      void [changes, lastId, firstChanges, firstName, allCount];
      // @ts-expect-error objects are not valid DbParam values
      insertStmt.bind({ bad: true });
      // @ts-expect-error undefined is not a valid DbParam value
      insertStmt.bind(undefined);
    }
    // @ts-expect-error event metadata is read-only
    ctx.accountId = "other";
    // @ts-expect-error the event has no runtime metadata
    void event.accountId;
    // @ts-expect-error there is no local message store
    void env.slack.queryCachedMessages;
    // @ts-expect-error generateObject is not part of AiBinding
    void env.ai.generateObject;
  },
  async timer(_timer, _env, ctx) {
    const accountId: string = ctx.accountId;
    const selfUserId: string = ctx.selfUserId;
    void [accountId, selfUserId];
    // @ts-expect-error timer context metadata is read-only
    ctx.accountId = "other";
  },
  async scheduled(_controller, _env, ctx) {
    const accountId: string = ctx.accountId;
    const selfUserId: string = ctx.selfUserId;
    void accountId;
    void selfUserId;
    // @ts-expect-error scheduled context metadata is read-only
    ctx.selfUserId = "U1";
  },
  async fetch(request, env, ctx) {
    const method: string = request.method;
    const accountId: string = ctx.accountId;
    const selfUserId: string = ctx.selfUserId;
    const aborted: boolean = ctx.signal.aborted;
    ctx.waitUntil(env.kv.set("last_fetch", { method, accountId, selfUserId, aborted }));
    // @ts-expect-error fetch context metadata is read-only
    ctx.accountId = "other";
    return Response.json({ ok: true });
  },
} satisfies SlackWorker<{ type: "private_rtm"; private_id: string }>;
