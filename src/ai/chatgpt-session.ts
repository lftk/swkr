import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { LocalAiConfigError } from "./config-merge.ts";

// Public Sign in with ChatGPT endpoints. Never honor API key provider URL overrides here.
export const ISSUER = "https://auth.openai.com";
export const RESOURCE = "https://api.openai.com/v1";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const NEW_CLIENT = "dynamic_agent_client";

// OpenAI refresh error codes that indicate the saved refresh token cannot be reused.
const TERMINAL_REFRESH_ERROR_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "invalid_token",
  "access_denied",
]);

// Client configuration error codes (RFC 6749 §5.2 / OpenAI) that must preserve saved user tokens
// even if the authorization server responds with HTTP 401.
const CLIENT_CONFIG_OAUTH_ERROR_CODES = new Set(["invalid_client", "unauthorized_client"]);

export function validateAccountName(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name)) {
    throw new LocalAiConfigError(
      "Invalid ChatGPT account alias. Use 1-64 letters, digits, dots, underscores or hyphens, starting with a letter or digit.",
    );
  }
}

interface Tokens {
  access: string;
  refresh: string;
  id: string;
  expiresAt: number;
  scope: string;
}

interface Account {
  name: string;
  clientId: string;
  subject: string;
  email?: string;
  tokens?: Tokens;
}

interface State {
  hostId: string;
  accounts: Account[];
}

class OAuthTokenError extends LocalAiConfigError {
  constructor(
    message: string,
    readonly terminal: boolean,
  ) {
    super(message);
  }
}

function loginHint(name: string): string {
  return name === "default"
    ? 'Run "swkr openai login" again.'
    : `Run "swkr openai login --account ${name}" again.`;
}

function hasPlanScope(scope: string): boolean {
  return scope.split(/\s+/).includes(PLAN_SCOPE);
}

/**
 * Extract ONLY a strictly allowlisted OAuth error code from either top-level `error`
 * or nested `error.code`. Raw upstream error text is NEVER returned or echoed into logs.
 */
function extractKnownOAuthError(
  body: unknown,
): { kind: "terminal" | "client_config"; code: string } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as { error?: unknown; code?: unknown };
  const candidates: unknown[] = [record.error, record.code];
  if (record.error && typeof record.error === "object") {
    const nested = record.error as { code?: unknown; type?: unknown };
    candidates.push(nested.code, nested.type);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = candidate.trim().toLowerCase();
    if (CLIENT_CONFIG_OAUTH_ERROR_CODES.has(normalized)) {
      return { kind: "client_config", code: normalized };
    }
    if (TERMINAL_REFRESH_ERROR_CODES.has(normalized)) {
      return { kind: "terminal", code: normalized };
    }
  }
  return undefined;
}

// A separate, owner-only database keeps refreshes serialized across CLI processes
// and Worker threads without blocking Slack storage. SQLite releases locks on exit.
async function withState<T>(
  home: string,
  fn: (state: State) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, "chatgpt.db");
  const db = new Database(path, { create: true });
  try {
    chmodSync(path, 0o600);
    db.run("PRAGMA secure_delete=ON");
    const deadline = Date.now() + 25_000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        db.run("BEGIN IMMEDIATE");
        break;
      } catch (err) {
        if ((err as { code?: string }).code !== "SQLITE_BUSY" || Date.now() >= deadline) throw err;
        await Bun.sleep(50);
      }
    }
    db.run("CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
    const row = db.query<{ data: string }, []>("SELECT data FROM session WHERE id=1").get();
    const state: State = row
      ? JSON.parse(row.data)
      : {
          hostId: "urn:uuid:" + crypto.randomUUID(),
          accounts: [],
        };
    const result = await fn(state);
    const data = JSON.stringify(state);
    if (data !== row?.data) db.run("INSERT OR REPLACE INTO session VALUES (1, ?)", [data]);
    db.run("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

export function chatgptStatus(home: string) {
  return withState(home, ({ accounts }) =>
    accounts.map(({ name, email, tokens }) => ({
      name,
      email,
      signedIn: !!tokens,
      expiresAt: tokens?.expiresAt,
    })),
  );
}

export function registration(home: string, name: string) {
  return withState(home, ({ hostId, accounts }) => {
    const saved = accounts.find((a) => a.name === name);
    return { hostId, clientId: saved?.clientId, hint: saved?.tokens?.id };
  });
}

function authFetch(path: string, form?: Record<string, string>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return fetch(ISSUER + path, {
    redirect: "error",
    signal: combined,
    ...(form && { method: "POST", body: new URLSearchParams(form) }),
  });
}

async function fetchTokenEndpoint(
  fields: Record<string, string>,
  accountName: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await authFetch(
    "/api/accounts/oauth/token",
    { ...fields, resource: RESOURCE },
    signal,
  );
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const known = extractKnownOAuthError(body);
    if (known?.kind === "client_config") {
      // Preserve saved user session on client configuration errors (including HTTP 401 per RFC 6749 §5.2).
      throw new OAuthTokenError(
        `ChatGPT client configuration error (HTTP ${res.status} ${known.code}). Check swkr OpenAI registration.`,
        false,
      );
    }
    const isTerminal =
      res.status === 401 ||
      ((res.status === 400 || res.status === 403) && known?.kind === "terminal");
    // NEVER echo raw upstream `body.error` text — only emit an allowlisted constant or HTTP status.
    const codeNote = known ? ` (${known.code})` : "";
    throw new OAuthTokenError(
      `ChatGPT token request failed (HTTP ${res.status}${codeNote}). ${loginHint(accountName)}`,
      isTerminal,
    );
  }
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new OAuthTokenError("Invalid ChatGPT token response.", false);
  }
  return data as Record<string, unknown>;
}

async function refreshSavedTokens(
  fields: Record<string, string>,
  accountName: string,
  previous: Tokens,
  signal?: AbortSignal,
): Promise<Tokens> {
  const data = await fetchTokenEndpoint(fields, accountName, signal);

  // Distinguish omitted `scope` (inherit previous) from explicit invalid/null/empty `scope` (malformed response).
  let scope: string;
  if (data.scope === undefined) {
    scope = previous.scope;
  } else if (typeof data.scope === "string" && data.scope.trim().length > 0) {
    scope = data.scope;
  } else {
    throw new OAuthTokenError("Invalid ChatGPT token response.", false);
  }

  let refresh: string;
  if (data.refresh_token === undefined) {
    refresh = previous.refresh;
  } else if (typeof data.refresh_token === "string" && data.refresh_token.length > 0) {
    refresh = data.refresh_token;
  } else {
    throw new OAuthTokenError("Invalid ChatGPT token response.", false);
  }

  const id = previous.id;

  // Validate all field types strictly BEFORE deciding whether plan scope was revoked,
  // so malformed HTTP 200 payloads (e.g. scope: [], scope: "", token_type: ["Bearer"])
  // never wipe or overwrite a valid saved session.
  if (
    typeof data.access_token !== "string" ||
    !data.access_token ||
    typeof id !== "string" ||
    !id ||
    typeof data.expires_in !== "number" ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0 ||
    typeof data.token_type !== "string" ||
    data.token_type.toLowerCase() !== "bearer"
  ) {
    throw new OAuthTokenError("Invalid ChatGPT token response.", false);
  }

  if (!hasPlanScope(scope)) {
    throw new OAuthTokenError(
      `ChatGPT plan usage was not granted. Enable it in ChatGPT and ${loginHint(accountName)}`,
      true,
    );
  }

  return {
    scope,
    id,
    refresh,
    access: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
}

export async function completeLogin(
  home: string,
  name: string,
  params: {
    clientId: string;
    code: string;
    verifier: string;
    redirect: string;
    nonce: string;
  },
) {
  const { clientId, code, verifier, redirect, nonce } = params;
  const data = await fetchTokenEndpoint(
    {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
    },
    name,
  );

  // Verify signed identity FIRST (even when `refresh_token` or `PLAN_SCOPE` is omitted)
  // so an authenticated scope downgrade can safely revoke stale tokens while an unverified
  // or mismatched identity can NEVER mutate an existing account.
  const idToken = data.id_token;
  if (typeof idToken !== "string" || !idToken) {
    throw new LocalAiConfigError("Invalid ChatGPT token response.");
  }

  const keys = await authFetch("/.well-known/jwks.json");
  if (!keys.ok) throw new LocalAiConfigError("Could not retrieve OpenAI signing keys.");
  const { payload } = await jwtVerify(
    idToken,
    createLocalJWKSet((await keys.json()) as JSONWebKeySet),
    {
      issuer: ISSUER,
      audience: clientId,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub"],
    },
  );
  const subject = payload.sub;
  if (
    !subject ||
    payload.nonce !== nonce ||
    (payload.azp !== undefined && payload.azp !== clientId) ||
    (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)
  ) {
    throw new LocalAiConfigError("Invalid ChatGPT sign-in identity or nonce.");
  }

  const scope = data.scope;
  if (typeof scope !== "string" || scope.trim().length === 0) {
    throw new LocalAiConfigError("Invalid ChatGPT token response.");
  }

  const grantedPlan = hasPlanScope(scope);
  let tokens: Tokens | undefined;
  if (grantedPlan) {
    if (
      typeof data.access_token !== "string" ||
      !data.access_token ||
      typeof data.refresh_token !== "string" ||
      !data.refresh_token ||
      typeof data.expires_in !== "number" ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 ||
      typeof data.token_type !== "string" ||
      data.token_type.toLowerCase() !== "bearer"
    ) {
      throw new LocalAiConfigError("Invalid ChatGPT token response.");
    }
    tokens = {
      scope,
      id: idToken,
      refresh: data.refresh_token,
      access: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
  }

  const email = typeof payload.email === "string" ? payload.email : undefined;
  const outcome = await withState(home, ({ accounts }): { ok: true } | { ok: false; error: Error } => {
    const saved = accounts.find((a) => a.name === name);
    if (saved && (saved.subject !== subject || saved.clientId !== clientId)) {
      throw new LocalAiConfigError("ChatGPT account changed. Use a different --account name.");
    }
    if (accounts.some((a) => a.name !== name && a.clientId === clientId)) {
      throw new LocalAiConfigError("This ChatGPT registration is already saved under another name.");
    }
    if (!grantedPlan) {
      // Identity and registration are verified, but plan usage was not granted:
      // preserve registration (clientId/subject) and revoke any stale session tokens.
      if (saved) {
        saved.email = email;
        delete saved.tokens;
      } else {
        accounts.push({ name, email, clientId, subject });
      }
      return {
        ok: false,
        error: new LocalAiConfigError(
          `ChatGPT plan usage was not granted. Enable it in ChatGPT and ${loginHint(name)}`,
        ),
      };
    }
    if (saved) Object.assign(saved, { email, tokens });
    else accounts.push({ name, email, clientId, subject, tokens });
    return { ok: true };
  });
  if (!outcome.ok) throw outcome.error;
}

export async function logoutChatGPT(home: string, name: string) {
  return withState(home, async ({ accounts }) => {
    const account = accounts.find((a) => a.name === name);
    if (!account?.tokens) return true;
    const token = account.tokens.refresh;
    delete account.tokens;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await Bun.sleep(500);
      const res = await authFetch("/api/accounts/oauth/revoke", {
        token,
        token_type_hint: "refresh_token",
        client_id: account.clientId,
      }).catch(() => null);
      if (res?.status === 200) return true;
      if (res && res.status < 500) break;
    }
    return false;
  });
}

async function accessToken(
  home: string,
  name: string,
  signal: AbortSignal,
  rejected?: string,
): Promise<string> {
  const outcome = await withState(
    home,
    async ({ accounts }): Promise<{ ok: true; access: string } | { ok: false; error: Error }> => {
      const account = accounts.find((a) => a.name === name);
      signal.throwIfAborted();
      if (!account?.tokens) {
        return {
          ok: false,
          error: new LocalAiConfigError(
            `Sign in with ChatGPT using "swkr openai login --account ${name}".`,
          ),
        };
      }
      const tokens = account.tokens;
      if (tokens.expiresAt <= Date.now() + 60_000 || tokens.access === rejected) {
        try {
          // Do not pass the caller's short signal to an already-started rotating refresh
          // so rotated tokens are never lost mid-commit.
          account.tokens = await refreshSavedTokens(
            {
              grant_type: "refresh_token",
              client_id: account.clientId,
              refresh_token: tokens.refresh,
            },
            name,
            tokens,
          );
        } catch (err) {
          if (err instanceof OAuthTokenError && err.terminal) {
            delete account.tokens;
            return { ok: false, error: err };
          }
          throw err;
        }
      }
      return { ok: true, access: account.tokens.access };
    },
    signal,
  );
  if (!outcome.ok) throw outcome.error;
  signal.throwIfAborted();
  return outcome.access;
}

export async function chatgptRequest(
  home: string,
  name: string,
  signal: AbortSignal,
  body?: string,
) {
  validateAccountName(name);
  const send = (access: string) => {
    signal.throwIfAborted();
    return fetch(RESOURCE + (body ? "/responses" : "/models"), {
      signal,
      redirect: "error",
      headers: {
        Authorization: "Bearer " + access,
        ...(body && { "Content-Type": "application/json", Accept: "text/event-stream" }),
      },
      ...(body && { method: "POST", body }),
    });
  };
  signal.throwIfAborted();
  const token = await accessToken(home, name, signal);
  const response = await send(token);
  if (response.status !== 401) return response;
  await response.body?.cancel();
  return send(await accessToken(home, name, signal, token));
}
