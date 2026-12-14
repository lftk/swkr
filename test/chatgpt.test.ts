import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  chatgptRequest,
  chatgptStatus,
  ISSUER,
  logoutChatGPT,
  NEW_CLIENT,
  PLAN_SCOPE,
  RESOURCE,
} from "../src/ai/chatgpt-session.ts";
import { loginChatGPT } from "../src/commands/openai.ts";
import { WorkerAiRuntime } from "../src/ai/runtime.ts";
import { resolveLanguageModel } from "../src/ai/provider.ts";
import type { SlackBinding } from "../src/sdk/index.ts";
import type { WorkerStdioBridge } from "../src/ai/mcp.ts";

const original = globalThis.fetch;
const keys = await generateKeyPair("RS256");
const jwk = await exportJWK(keys.publicKey);
let home: string;
let authorize: URLSearchParams;
let refreshes: number;
let inference: (req: Request) => Response | Promise<Response>;
let scope: string;
let wrongNonce: boolean;
let subjectClaim: string;
let omitLoginRefreshToken: boolean;
let refreshOverride: (() => Response | Promise<Response>) | null;

beforeEach(() => {
  home = mkdtempSync("/tmp/swkr-chatgpt-");
  refreshes = 0;
  scope = PLAN_SCOPE;
  wrongNonce = false;
  subjectClaim = "user";
  omitLoginRefreshToken = false;
  refreshOverride = null;
  inference = () => {
    throw new Error("Unexpected model request");
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      expect(req.redirect).toBe("error");
      if (req.url === ISSUER + "/.well-known/jwks.json") return Response.json({ keys: [jwk] });
      if (req.url === ISSUER + "/api/accounts/oauth/token") {
        const form = new URLSearchParams(await req.text());
        expect(form.get("client_id")).toBe("issued");
        expect(form.get("resource")).toBe(RESOURCE);
        if (form.get("grant_type") === "refresh_token") {
          expect(form.get("refresh_token")).toBe("refresh" + refreshes);
          refreshes++;
          if (refreshOverride) return refreshOverride();
          await Bun.sleep(60);
          return Response.json({
            access_token: "new" + refreshes,
            token_type: "Bearer",
            refresh_token: "refresh" + refreshes,
            expires_in: 3600,
          });
        }
        expect(form.get("code")).toBe("code");
        expect(form.get("redirect_uri")).toBe(authorize.get("redirect_uri"));
        expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(
          authorize.get("code_challenge")!,
        );
        const jwt = await new SignJWT({
          nonce: wrongNonce ? "wrong" : authorize.get("nonce"),
          email: "demo@example.com",
        })
          .setProtectedHeader({ alg: "RS256" })
          .setIssuer(ISSUER)
          .setAudience("issued")
          .setSubject(subjectClaim)
          .setExpirationTime("1h")
          .sign(keys.privateKey);
        return Response.json({
          access_token: "original",
          ...(omitLoginRefreshToken ? {} : { refresh_token: "refresh0" }),
          id_token: jwt,
          scope,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (req.url === ISSUER + "/api/accounts/oauth/revoke") {
        const form = new URLSearchParams(await req.text());
        expect(form.get("token")).toBe("refresh" + refreshes);
        expect(form.get("client_id")).toBe("issued");
        return new Response(null);
      }
      expect([RESOURCE + "/models", RESOURCE + "/responses"]).toContain(req.url);
      return inference(req);
    },
    { preconnect: original.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = original;
  rmSync(home, { recursive: true, force: true });
});

async function signIn(client: string | null = "issued", error?: string) {
  const link = Promise.withResolvers<string>();
  const login = loginChatGPT(home, "default", link.resolve);
  const started = await original(await link.promise, { redirect: "manual" });
  const url = new URL(started.headers.get("location")!);
  expect(url.origin + url.pathname).toBe(ISSUER + "/api/accounts/authorize");
  authorize = url.searchParams;
  expect(authorize.get("scope")).toContain(PLAN_SCOPE);
  expect(authorize.get("code_challenge_method")).toBe("S256");
  const callback = new URL(authorize.get("redirect_uri")!);
  expect((await original(callback)).status).toBe(400);
  callback.searchParams.set("state", authorize.get("state")!);
  callback.searchParams.set("code", "code");
  if (client) callback.searchParams.set("client_id", client);
  if (error) callback.searchParams.set("error", error);
  const [response] = await Promise.all([original(callback), login]);
  expect(response.status).toBe(200);
}

test("loopback sign-in, redacted status, reauthorization and revocation preserve registration", async () => {
  await signIn();
  const host = authorize.get("ext_agent_host_id");
  expect(host).toStartWith("urn:uuid:");
  expect(authorize.get("client_id")).toBe(NEW_CLIENT);
  expect(authorize.get("agent_name_hint")).toBe("swkr");
  expect(statSync(join(home, "chatgpt.db")).mode & 0o777).toBe(0o600);
  expect(await chatgptStatus(home)).toEqual([
    { name: "default", signedIn: true, email: "demo@example.com", expiresAt: expect.any(Number) },
  ]);
  await signIn(null);
  expect(authorize.get("client_id")).toBe("issued");
  expect(authorize.has("agent_name_hint")).toBe(false);
  expect(authorize.has("id_token_hint")).toBe(true);
  await expect(signIn("replacement")).rejects.toThrow("client ID");
  expect(await logoutChatGPT(home, "default")).toBe(true);
  await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("login");
  await signIn(null);
  expect(authorize.get("ext_agent_host_id")).toBe(host);
  expect(authorize.has("id_token_hint")).toBe(false);
});

test("declined, incomplete, invalid identity and missing scope cannot create sessions", async () => {
  await expect(signIn(null, "access_denied")).rejects.toThrow("denied");
  await expect(signIn(null)).rejects.toThrow("client ID");
  wrongNonce = true;
  await expect(signIn()).rejects.toThrow("nonce");
  wrongNonce = false;
  scope = "openid email";
  await expect(signIn()).rejects.toThrow("not granted");
  // Identity was verified, so client registration is preserved while session stays signed out.
  expect(await chatgptStatus(home)).toEqual([
    { name: "default", email: "demo@example.com", signedIn: false, expiresAt: undefined },
  ]);
  await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("login");
});

test("P1-03 regression: terminal refresh failure and revoked plan scope clear tokens while transient errors preserve them", async () => {
  await signIn();
  let resourceCalls = 0;

  // 1. Transient 503 during refresh preserves existing tokens.
  inference = () => {
    resourceCalls++;
    return new Response(null, { status: 401 });
  };
  refreshOverride = () => new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 });
  await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("HTTP 503");
  expect((await chatgptStatus(home))[0]?.signedIn).toBe(true);
  expect(refreshes).toBe(1);

  // 2. Terminal 400 invalid_grant atomically clears tokens and preserves registration; next call does not refresh again.
  refreshes = 0;
  refreshOverride = () =>
    Response.json({ error: "invalid_grant" }, { status: 400 });
  await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("invalid_grant");
  expect((await chatgptStatus(home))[0]?.signedIn).toBe(false);
  expect(refreshes).toBe(1);
  resourceCalls = 0;
  await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("login");
  expect(refreshes).toBe(1);
  expect(resourceCalls).toBe(0);

  // 3. Re-sign-in reuses preserved clientId; wrong identity cannot overwrite existing account.
  refreshOverride = null;
  scope = PLAN_SCOPE;
  await signIn(null);
  expect(authorize.get("client_id")).toBe("issued");
  expect((await chatgptStatus(home))[0]?.signedIn).toBe(true);

  subjectClaim = "different-user";
  scope = "openid email";
  await expect(signIn(null)).rejects.toThrow("account changed");
  expect((await chatgptStatus(home))[0]?.signedIn).toBe(true);

  // 4. Same-identity re-auth missing PLAN_SCOPE (even WITHOUT refresh_token) revokes stale session tokens.
  subjectClaim = "user";
  scope = "openid email";
  omitLoginRefreshToken = true;
  await expect(signIn(null)).rejects.toThrow("not granted");
  expect((await chatgptStatus(home))[0]?.signedIn).toBe(false);
  resourceCalls = 0;
  await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("login");
  expect(resourceCalls).toBe(0);

  // 5. All OpenAI terminal refresh codes (including nested error.code) clear tokens;
  //    invalid_client and malformed HTTP 200 preserve valid tokens; raw 401 body never leaks.
  omitLoginRefreshToken = false;
  scope = PLAN_SCOPE;
  await signIn(null);

  // Client config errors (400 AND 401 invalid_client / unauthorized_client) must NOT wipe saved tokens.
  for (const [status, body] of [
    [400, { error: "invalid_client" }],
    [401, { error: "invalid_client" }],
    [401, { error: { code: "invalid_client" } }],
    [401, { error: "unauthorized_client" }],
  ] as const) {
    refreshes = 0;
    refreshOverride = () => Response.json(body, { status });
    await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow(
      `HTTP ${status}`,
    );
    expect((await chatgptStatus(home))[0]?.signedIn).toBe(true);
  }

  // Malformed HTTP 200 payloads (scope: [], "", "   ", null; token_type: ["Bearer"]) must NOT wipe or overwrite tokens!
  for (const malformed of [
    { access_token: "bad_new", token_type: "Bearer", refresh_token: "refresh1", expires_in: 3600, scope: [] },
    { access_token: "bad_new", token_type: "Bearer", refresh_token: "refresh1", expires_in: 3600, scope: "" },
    { access_token: "bad_new", token_type: "Bearer", refresh_token: "refresh1", expires_in: 3600, scope: "   " },
    { access_token: "bad_new", token_type: "Bearer", refresh_token: "refresh1", expires_in: 3600, scope: null },
    {
      access_token: "bad_new",
      token_type: ["Bearer"],
      refresh_token: "refresh1",
      expires_in: 3600,
      scope: "openid email",
    },
  ]) {
    refreshes = 0;
    refreshOverride = () => Response.json(malformed);
    await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("Invalid ChatGPT");
    expect((await chatgptStatus(home))[0]?.signedIn).toBe(true);
  }
  // Confirm original access token was NOT overwritten by `scope: null` response above!
  let observedAuth = "";
  inference = (req) => {
    observedAuth = req.headers.get("authorization") ?? "";
    return new Response(null, { status: 200 });
  };
  expect((await chatgptRequest(home, "default", AbortSignal.timeout(1000))).status).toBe(200);
  expect(observedAuth).toBe("Bearer original");

  // Restore 401 trigger for remaining refresh tests.
  inference = () => {
    resourceCalls++;
    return new Response(null, { status: 401 });
  };

  // Raw OAuth 401 error text with mixed-case sentinel + newline MUST NOT leak (case-insensitive check)!
  refreshes = 0;
  refreshOverride = () =>
    Response.json({ error: "SENSITIVE_OAUTH_SENTINEL_99 free text\nsecond line" }, { status: 401 });
  let oauthErr = "";
  try {
    await chatgptRequest(home, "default", AbortSignal.timeout(1000));
  } catch (err) {
    oauthErr = err instanceof Error ? err.message : String(err);
  }
  expect(oauthErr).toContain("HTTP 401");
  expect(oauthErr.toLowerCase()).not.toContain("sensitive_oauth_sentinel_99");
  expect(oauthErr.toLowerCase()).not.toContain("free text");
  expect((await chatgptStatus(home))[0]?.signedIn).toBe(false);

  // Verify every documented OpenAI terminal refresh code (plus nested error.code) clears tokens on first failure.
  for (const payload of [
    { error: "invalid_refresh_token" },
    { error: "token_expired" },
    { error: "refresh_token_expired" },
    { error: "refresh_token_invalidated" },
    { error: "refresh_token_reused" },
    { error: { code: "invalid_grant" } },
  ]) {
    refreshOverride = null;
    await signIn(null);
    refreshes = 0;
    refreshOverride = () => Response.json(payload, { status: 400 });
    await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("HTTP 400");
    expect((await chatgptStatus(home))[0]?.signedIn).toBe(false);
    expect(refreshes).toBe(1);
    await expect(chatgptRequest(home, "default", AbortSignal.timeout(1000))).rejects.toThrow("login");
    expect(refreshes).toBe(1);
  }
});

test("concurrent 401s share a refresh and persist the rotated token", async () => {
  await signIn();
  inference = (req) =>
    new Response(null, {
      status: req.headers.get("authorization") === "Bearer new1" ? 200 : 401,
    });
  const request = () => chatgptRequest(home, "default", AbortSignal.timeout(3000));
  expect((await Promise.all([request(), request()])).map((r) => r.status)).toEqual([200, 200]);
  expect(refreshes).toBe(1);
  inference = () => new Response(null, { status: 401 });
  expect((await request()).status).toBe(401);
  expect(refreshes).toBe(2);
  expect(await logoutChatGPT(home, "default")).toBe(true);
});

function runtime() {
  return new WorkerAiRuntime({
    runtimeConfig: {
      homeDir: home,
      config: { model: "chatgpt/test", maxRetries: 0 },
      isInstalled: false,
    },
    getVars: () => ({ OPENAI_API_KEY: "never-forward" }),
    getActiveCallContext: () => ({ callId: "1", signal: AbortSignal.timeout(3000) }),
    runWithRpcSignal: (_, fn) => fn(),
    markExternalEffect: async () => {},
    slack: {} as SlackBinding,
    stdioBridge: {} as WorkerStdioBridge,
    logWarn: () => {},
  });
}

function stream(event: unknown) {
  return new Response("data: " + JSON.stringify(event) + "\r\n\r\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

test("subscription calls preserve tool loops with non-stored Responses history", async () => {
  await signIn();
  let calls = 0;
  inference = async (req) => {
    expect(req.headers.get("authorization")).toBe("Bearer original");
    const body = JSON.parse(await req.text());
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.input[0].role).toBe("developer");
    expect(body.tools[0].type).toBe("namespace");
    expect(body.tools[0].tools[0].name).toBe("lookup");
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    if (calls++) {
      expect(body.input.at(-1).type).toBe("function_call_output");
      expect(body.input.at(-1).output).toContain("done");
      expect(body.input.at(-2).namespace).toBe("swkr");
    }
    return stream({
      type: "response.completed",
      response: {
        id: "resp_1",
        created_at: 123,
        model: "test",
        status: "completed",
        usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
        output: [
          calls === 1
            ? {
                type: "function_call",
                namespace: "swkr",
                name: "lookup",
                arguments: "{}",
                id: "fc_1",
                call_id: "c1",
              }
            : {
                type: "message",
                role: "assistant",
                id: "msg_1",
                content: [{ type: "output_text", text: "ok", annotations: [] }],
              },
        ],
      },
    });
  };
  const result = await runtime().run({
    prompt: "go",
    system: "help",
    maxOutputTokens: 100,
    temperature: 0.4,
    tools: {
      lookup: {
        description: "test",
        execute: async () => "done",
      },
    },
  });
  expect(result.text).toBe("ok");
  expect(result.steps).toBe(2);
  expect(result.toolCalls[0]?.output).toBe("done");
});

test("reject incomplete, failed and interrupted streams and custom destinations", async () => {
  await signIn();
  for (const [event, error] of [
    [{ type: "response.incomplete" }, "incomplete"],
    [
      {
        type: "response.failed",
        response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
      },
      "usage limit",
    ],
    [{ type: "response.output_text.delta", delta: "partial" }, "without response.completed"],
  ] as const) {
    inference = () => stream(event);
    await expect(runtime().run({ prompt: "hello" })).rejects.toThrow(error);
  }
  for (const opts of [
    { baseUrl: "https://example.com" },
    { headers: {} },
    { apiKey: "key" },
    { apiMode: "chat" as const },
  ]) {
    expect(() =>
      resolveLanguageModel({
        homeDir: home,
        vars: {},
        modelSpec: { model: "chatgpt/test", ...opts },
      }),
    ).toThrow("does not accept");
  }
});
