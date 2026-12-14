import { createHash, randomBytes } from "node:crypto";
import {
  chatgptRequest,
  chatgptStatus,
  completeLogin,
  ISSUER,
  logoutChatGPT,
  NEW_CLIENT,
  PLAN_SCOPE,
  registration,
  RESOURCE,
  validateAccountName,
} from "../ai/chatgpt-session.ts";
import type { CommandArgs } from "./args.ts";

function randomSecret() {
  return randomBytes(32).toString("base64url");
}

function openBrowser(url: string) {
  console.log("Continue with ChatGPT in your browser. If it doesn't open, visit " + url);
  const opener = Bun.which(process.platform === "darwin" ? "open" : "xdg-open");
  if (opener) {
    Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" }).unref();
  }
}

export async function loginChatGPT(home: string, name: string, open = openBrowser) {
  const saved = await registration(home, name);
  const state = randomSecret();
  const nonce = randomSecret();
  const verifier = randomSecret();
  // Only expose a short-lived local link to the terminal and browser launcher.
  const start = "/start/" + randomSecret();
  const callback = "/auth/callback";
  const done = Promise.withResolvers<void>();
  let pending = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
      if (!pending || req.method !== "GET" || req.headers.get("host") !== origin.host) {
        return new Response("Not found", { status: 404 });
      }
      if (url.pathname === start) {
        return new Response(null, {
          status: 302,
          headers: { ...headers, Location: authorize.href },
        });
      }
      const query = url.searchParams;
      if (url.pathname !== callback || query.get("state") !== state) {
        return new Response("Invalid callback", { status: 400, headers });
      }
      pending = false;
      clearTimeout(timer);
      try {
        if (query.has("error")) throw new Error("ChatGPT sign-in was denied or cancelled.");
        const clientId = query.get("client_id") ?? saved.clientId;
        const code = query.get("code");
        if (
          !code ||
          !clientId ||
          clientId === NEW_CLIENT ||
          (saved.clientId && saved.clientId !== clientId)
        ) {
          throw new Error("Invalid ChatGPT authorization code or client ID.");
        }
        await completeLogin(home, name, { code, clientId, redirect, nonce, verifier });
        done.resolve();
        return new Response("Signed in to swkr. You can close this tab.", { headers });
      } catch (err) {
        done.reject(err);
        return new Response("Sign-in failed. Check the swkr terminal.", { status: 400, headers });
      }
    },
  });
  const origin = new URL("http://127.0.0.1:" + server.port);
  const redirect = origin.origin + callback;
  const authorize = new URL(ISSUER + "/api/accounts/authorize");
  authorize.search = new URLSearchParams({
    client_id: saved.clientId ?? NEW_CLIENT,
    ...(!saved.clientId && { agent_name_hint: "swkr" }),
    ...(saved.hint && { id_token_hint: saved.hint }),
    ext_agent_host_id: saved.hostId,
    response_type: "code",
    redirect_uri: redirect,
    resource: RESOURCE,
    scope: "openid profile email offline_access resource.invoke " + PLAN_SCOPE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  const timer = setTimeout(() => {
    pending = false;
    done.reject(new Error("ChatGPT sign-in timed out. Run swkr openai login again."));
  }, 300_000);
  try {
    open(origin.origin + start);
    await done.promise;
  } finally {
    clearTimeout(timer);
    await server.stop(false);
  }
}

export async function runOpenAICommand(cmd: CommandArgs, home: string) {
  const name = cmd.flags.get("--account") ?? "default";
  validateAccountName(name);
  switch (cmd.name) {
    case "openai login":
      await loginChatGPT(home, name);
      console.log(`Signed in to ChatGPT (${name}). Run "swkr openai models --account ${name}".`);
      break;
    case "openai status": {
      const accounts = await chatgptStatus(home);
      if (cmd.flags.has("--json")) return console.log(JSON.stringify({ accounts }));
      if (!accounts.length) console.log("Not signed in. Run swkr openai login.");
      for (const account of accounts) {
        const status = account.signedIn ? "signed in" : "signed out";
        console.log(`${account.name}  ${account.email ?? ""}  ${status}`);
      }
      break;
    }
    case "openai logout":
      if (!(await logoutChatGPT(home, name))) {
        console.warn("Remote revocation was not confirmed. Disconnect swkr in ChatGPT settings.");
      }
      console.log(`Signed out locally (${name}).`);
      break;
    case "openai models": {
      const res = await chatgptRequest(home, name, AbortSignal.timeout(30_000));
      if (!res.ok) throw new Error(`ChatGPT model list failed (HTTP ${res.status}).`);
      const { models } = (await res.json()) as {
        models: { slug: string; display_name: string; visibility: string }[];
      };
      const visible = models.filter((m) => m.visibility === "list");
      if (!visible.length) console.log("No models available for this ChatGPT account.");
      for (const m of visible) console.log(`chatgpt/${m.slug}  ${m.display_name}`);
      break;
    }
  }
}
