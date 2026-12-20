import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT } from "../config.ts";
import { isValidFetchWorkerName } from "../sdk/index.ts";
import {
  WorkerClosedError,
  WorkerFetchTimeoutError,
  type WorkerInstance,
} from "./worker-host.ts";

export interface RuntimeHttpStatus {
  hostname: typeof DEFAULT_HTTP_HOST;
  port: number;
  url: string;
}

export type HostValidationResult =
  | {
      ok: true;
      kind: "root";
      hostname: "localhost" | "127.0.0.1";
      canonicalHost: string;
      origin: string;
    }
  | {
      ok: true;
      kind: "worker";
      workerName: string;
      hostname: string;
      canonicalHost: string;
      origin: string;
    }
  | { ok: false; reason: string };

export type CsrfValidationResult = { ok: true } | { ok: false; reason: string };

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const VALID_HOST_CHARS = /^[A-Za-z0-9._:-]+$/;
const VALID_PORT_STR = /^(0|[1-9]\d*)$/;

export function validateHostHeader(
  rawHost: string | null,
  expectedPort: number,
): HostValidationResult {
  if (!rawHost) {
    return { ok: false, reason: "Missing Host header" };
  }
  if (!VALID_HOST_CHARS.test(rawHost)) {
    return { ok: false, reason: "Invalid Host header" };
  }

  const colonIndex = rawHost.indexOf(":");
  if (colonIndex !== -1 && rawHost.indexOf(":", colonIndex + 1) !== -1) {
    return { ok: false, reason: "Invalid Host header" };
  }

  const rawHostname = colonIndex === -1 ? rawHost : rawHost.slice(0, colonIndex);
  const rawPort = colonIndex === -1 ? undefined : rawHost.slice(colonIndex + 1);

  if (rawPort !== undefined) {
    if (!VALID_PORT_STR.test(rawPort)) {
      return { ok: false, reason: "Invalid Host port" };
    }
    if (Number(rawPort) !== expectedPort) {
      return { ok: false, reason: "Host port mismatch" };
    }
  } else if (expectedPort !== 80) {
    return { ok: false, reason: "Missing Host port" };
  }

  const hostname = rawHostname.toLowerCase();
  const canonicalHost = expectedPort === 80 ? hostname : `${hostname}:${expectedPort}`;
  const origin = `http://${canonicalHost}`;

  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return { ok: true, kind: "root", hostname, canonicalHost, origin };
  }

  if (hostname.endsWith(".localhost")) {
    const subdomain = hostname.slice(0, -".localhost".length);
    if (!isValidFetchWorkerName(subdomain)) {
      return { ok: false, reason: "Invalid .localhost subdomain" };
    }
    return {
      ok: true,
      kind: "worker",
      workerName: subdomain,
      hostname,
      canonicalHost,
      origin,
    };
  }

  return { ok: false, reason: "Forbidden Host header" };
}

export function validateCsrfHeaders(
  method: string,
  headers: Headers,
  expectedOrigin: string,
): CsrfValidationResult {
  if (SAFE_HTTP_METHODS.has(method.toUpperCase())) {
    return { ok: true };
  }

  const origin = headers.get("origin");
  if (origin !== null) {
    if (origin.trim().toLowerCase() !== expectedOrigin) {
      return { ok: false, reason: "Cross-origin write request blocked" };
    }
  }

  const secFetchSite = headers.get("sec-fetch-site");
  if (secFetchSite !== null) {
    if (secFetchSite.trim().toLowerCase() !== "same-origin") {
      return { ok: false, reason: "Cross-site write request blocked" };
    }
  }

  return { ok: true };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatWorkerFetchUrl(workerName: string, port: number): string {
  return port === 80
    ? `http://${workerName}.localhost/`
    : `http://${workerName}.localhost:${port}/`;
}

export function formatRootHttpUrl(port: number): string {
  return port === 80 ? "http://localhost/" : `http://localhost:${port}/`;
}

export function renderIndexHtml(
  workers: WorkerInstance[],
  port: number,
  mode: "daemon" | "dev" = "daemon",
): string {
  const httpWorkers = workers
    .filter((w) => w.manifest.hasFetch && !w.isClosed)
    .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));

  const title = mode === "dev" ? "swkr dev" : "swkr";
  const rootUrl = formatRootHttpUrl(port);

  const listItems = httpWorkers
    .map((w) => {
      const name = w.manifest.name;
      const url = formatWorkerFetchUrl(name, port);
      const tags: string[] = ["fetch"];
      if (w.manifest.hasSlack) tags.push("slack");
      if (w.manifest.scheduledCrons.length > 0) tags.push(`crons:${w.manifest.scheduledCrons.length}`);
      const badges = tags
        .map((tag) => `<span class="badge">${escapeHtml(tag)}</span>`)
        .join("");
      return `      <li>
        <a class="card" href="${escapeHtml(url)}">
          <div class="row">
            <span class="name">${escapeHtml(name)}</span>
            <span class="status">running</span>
          </div>
          <div class="url">${escapeHtml(url)}</div>
          <div class="badges">${badges}</div>
        </a>
      </li>`;
    })
    .join("\n");

  const bodyContent =
    httpWorkers.length > 0
      ? `    <ul class="list">\n${listItems}\n    </ul>`
      : `    <div class="empty">
      <p>No running Workers implement <code>fetch(request, env, ctx)</code>.</p>
      <p class="hint">Export a <code>fetch</code> handler from your Worker to expose a local web app at <code>http://&lt;worker&gt;.localhost:${port}/</code>.</p>
    </div>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Local Workers</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
      background: Canvas;
      color: CanvasText;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
      padding: 40px 20px;
    }
    header {
      margin-bottom: 24px;
      border-bottom: 1px solid color-mix(in srgb, CanvasText 14%, transparent);
      padding-bottom: 16px;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 22px;
      font-weight: 600;
    }
    .meta {
      margin: 0;
      font-size: 13px;
      opacity: 0.72;
    }
    .list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: 12px;
    }
    .card {
      display: block;
      padding: 14px 16px;
      border-radius: 10px;
      border: 1px solid color-mix(in srgb, CanvasText 16%, transparent);
      text-decoration: none;
      color: inherit;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .card:hover {
      border-color: LinkText;
      background: color-mix(in srgb, CanvasText 4%, transparent);
    }
    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .name {
      font-size: 16px;
      font-weight: 600;
    }
    .status {
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      background: color-mix(in srgb, #16a34a 18%, transparent);
      color: #16a34a;
      font-weight: 500;
    }
    .url {
      margin-top: 4px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      color: LinkText;
      word-break: break-all;
    }
    .badges {
      margin-top: 8px;
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .badge {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 6px;
      background: color-mix(in srgb, CanvasText 9%, transparent);
      opacity: 0.85;
    }
    .empty {
      padding: 24px;
      border-radius: 10px;
      border: 1px dashed color-mix(in srgb, CanvasText 20%, transparent);
    }
    .empty p { margin: 0 0 8px; }
    .empty p:last-child { margin-bottom: 0; }
    .hint { font-size: 13px; opacity: 0.78; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.92em;
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapeHtml(title)}</h1>
      <p class="meta">${escapeHtml(rootUrl)} &middot; ${httpWorkers.length} HTTP Worker${httpWorkers.length === 1 ? "" : "s"} running</p>
    </header>
${bodyContent}
  </main>
</body>
</html>
`;
}

export interface WorkerHttpServerOptions {
  port?: number;
  mode?: "daemon" | "dev";
  /** When true, fall back across consecutive ports then ephemeral 0 on EADDRINUSE. */
  allowPortFallback?: boolean;
}

const PORT_FALLBACK_ATTEMPTS = 10;

function isAddrInUseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  if (code === "EADDRINUSE") return true;
  const message = (err as { message?: string }).message ?? "";
  return message.includes("EADDRINUSE") || message.includes("port") && message.includes("in use");
}

function textResponse(status: number, body: string, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

export class WorkerHttpServer {
  private readonly workers = new Map<string, WorkerInstance>();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private boundPort: number | null = null;
  private ready = true;

  constructor(private readonly opts: WorkerHttpServerOptions = {}) {}

  registerWorker(worker: WorkerInstance): void {
    this.workers.set(worker.manifest.name, worker);
  }

  unregisterWorker(workerName: string): void {
    this.workers.delete(workerName);
  }

  listFetchWorkers(): WorkerInstance[] {
    return [...this.workers.values()]
      .filter((w) => w.manifest.hasFetch && !w.isClosed)
      .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  }

  get port(): number | null {
    return this.boundPort;
  }

  get info(): RuntimeHttpStatus | null {
    if (this.boundPort === null) return null;
    return {
      hostname: DEFAULT_HTTP_HOST,
      port: this.boundPort,
      url: formatRootHttpUrl(this.boundPort).replace(/\/$/, ""),
    };
  }

  start(opts: { ready?: boolean } = {}): RuntimeHttpStatus {
    if (this.server && this.boundPort !== null) {
      if (opts.ready !== undefined) this.ready = opts.ready;
      return this.info!;
    }

    this.ready = opts.ready ?? true;
    const requestedPort = this.opts.port ?? DEFAULT_HTTP_PORT;
    const candidates: number[] = [requestedPort];
    if (this.opts.allowPortFallback && requestedPort > 0) {
      for (let i = 1; i <= PORT_FALLBACK_ATTEMPTS; i++) {
        const next = requestedPort + i;
        if (next <= 65535) candidates.push(next);
      }
      candidates.push(0);
    }

    let lastError: unknown;
    for (const candidatePort of candidates) {
      try {
        const server = Bun.serve({
          hostname: DEFAULT_HTTP_HOST,
          port: candidatePort,
          fetch: (req, srv) => {
            // Let swkr's own timeoutMs and ctx.signal govern request & streaming lifetimes.
            srv.timeout(req, 0);
            return this.handleRequest(req, srv.port ?? candidatePort);
          },
        });
        this.server = server;
        this.boundPort = server.port ?? candidatePort;
        return this.info!;
      } catch (err) {
        lastError = err;
        if (!this.opts.allowPortFallback || !isAddrInUseError(err)) {
          break;
        }
      }
    }

    if (isAddrInUseError(lastError)) {
      throw new Error(
        `Failed to start HTTP server on ${DEFAULT_HTTP_HOST}:${requestedPort} (port already in use). Set SWKR_HTTP_PORT, configure "http.port" in ~/.swkr/config.json, or disable with SWKR_HTTP=0.`,
      );
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  markReady(): void {
    this.ready = true;
  }

  stop(): void {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    this.boundPort = null;
    this.ready = false;
  }

  async handleRequest(req: Request, expectedPort = this.boundPort ?? DEFAULT_HTTP_PORT): Promise<Response> {
    const hostCheck = validateHostHeader(req.headers.get("host"), expectedPort);
    if (!hostCheck.ok) {
      return textResponse(403, `Forbidden: ${hostCheck.reason}`);
    }

    const csrfCheck = validateCsrfHeaders(req.method, req.headers, hostCheck.origin);
    if (!csrfCheck.ok) {
      return textResponse(403, `Forbidden: ${csrfCheck.reason}`);
    }

    if (!this.ready) {
      return textResponse(503, "Service Unavailable: Server starting");
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url);
    } catch {
      return textResponse(400, "Bad Request");
    }

    if (hostCheck.kind === "root") {
      if (parsedUrl.pathname !== "/") {
        return textResponse(404, "Not Found");
      }
      const upperMethod = req.method.toUpperCase();
      if (upperMethod !== "GET" && upperMethod !== "HEAD") {
        return textResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
      }
      const html = renderIndexHtml(
        [...this.workers.values()],
        expectedPort,
        this.opts.mode ?? "daemon",
      );
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(html, "utf8")),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        "Cache-Control": "no-store",
      };
      return upperMethod === "HEAD"
        ? new Response(null, { status: 200, headers })
        : new Response(html, { status: 200, headers });
    }

    const worker = this.workers.get(hostCheck.workerName);
    if (!worker) {
      return textResponse(404, `Worker "${hostCheck.workerName}" is not running`);
    }
    if (!worker.manifest.hasFetch) {
      return textResponse(501, `Worker "${hostCheck.workerName}" does not implement fetch()`);
    }

    const canonicalUrl = `${hostCheck.origin}${parsedUrl.pathname}${parsedUrl.search}`;
    try {
      return await worker.dispatchFetch(req, undefined, canonicalUrl);
    } catch (err) {
      if (err instanceof WorkerFetchTimeoutError) {
        return textResponse(504, "Gateway Timeout");
      }
      if (err instanceof WorkerClosedError) {
        return textResponse(503, "Service Unavailable");
      }
      return textResponse(500, "Internal Server Error");
    }
  }
}
