import { SlackPersonalClient, type SlackClientOptions } from "../src/slack/client.ts";

export type RequestLog = { method: string; params: URLSearchParams };
export interface LocalSlackOptions {
  /** Automatically send Slack's initial `{ type: "hello" }` frame on WS open (default true). */
  autoHello?: boolean;
  clientOptions?: SlackClientOptions;
}
export function localSlack(
  handler?: (request: RequestLog) => Response | undefined | Promise<Response | undefined>,
  options?: LocalSlackOptions,
) {
  const autoHello = options?.autoHello ?? true;
  const requests: RequestLog[] = [];
  const userAgents: (string | null)[] = [];
  const frames: unknown[] = [];
  const sockets = new Set<Bun.ServerWebSocket<unknown>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, server) {
      userAgents.push(req.headers.get("user-agent"));
      if (server.upgrade(req)) return;
      const method = new URL(req.url).pathname.slice(1);
      const params = new URLSearchParams(await req.text());
      const request = { method, params };
      requests.push(request);
      const response = await handler?.(request);
      if (response) return response;
      if (method === "rtm.connect") {
        return Response.json({
          ok: true,
          self: { id: "U" },
          team: { id: "T" },
          url: "ws://127.0.0.1:" + server.port + "/ws",
        });
      }
      return Response.json({ ok: true, ts: "1.000001" });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        if (autoHello) ws.send(JSON.stringify({ type: "hello" }));
      },
      close(ws) {
        sockets.delete(ws);
      },
      message(_ws, data) {
        frames.push(JSON.parse(String(data)));
      },
    },
  });
  const credentials = {
    accountId: "work",
    teamId: "T",
    userId: "U",
    token: "mock",
    cookieD: "mock",
    apiBaseUrl: "http://127.0.0.1:" + server.port,
  };
  return {
    requests,
    userAgents,
    frames,
    credentials,
    sockets,
    client: new SlackPersonalClient(credentials, options?.clientOptions),
    send(frame: unknown) {
      for (const ws of sockets) ws.send(JSON.stringify(frame));
    },
    stop() {
      return server.stop(true);
    },
  };
}

export async function until(check: () => boolean, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timeout waiting for " + String(check));
    await Bun.sleep(10);
  }
}
