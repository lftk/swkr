import { createOpenAI } from "@ai-sdk/openai";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { chatgptRequest, RESOURCE } from "./chatgpt-session.ts";
import { LocalAiConfigError } from "./config-merge.ts";

function planError(code: unknown, fallback: string) {
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return new LocalAiConfigError("ChatGPT plan usage limit reached. Check usage in ChatGPT settings.");
    case "subscription_sharing_usage_unavailable":
      return new LocalAiConfigError("ChatGPT plan usage is unavailable. Check swkr access in ChatGPT settings.");
    default:
      return new LocalAiConfigError("ChatGPT request failed: " + fallback);
  }
}

// Plan access requires SSE. Feed only a completed response to the SDK's normal
// generate loop, so a partial stream can never trigger a Worker write tool.
async function completedResponse(response: Response) {
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
    throw planError(data?.error?.code, "HTTP " + response.status);
  }
  if (!response.body) throw new LocalAiConfigError("Empty ChatGPT response.");
  const events = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: 16 * 1024 * 1024 }));
  const items: unknown[] = [];
  for await (const event of events) {
    if (event.data === "[DONE]") break;
    const data = JSON.parse(event.data);
    switch (data.type) {
      case "response.output_item.done":
        items.push(data.item);
        break;
      case "response.completed":
        if (!data.response.output?.length && items.length) data.response.output = items;
        return Response.json(data.response);
      case "response.failed":
      case "response.incomplete":
      case "error":
        throw planError(data.response?.error?.code ?? data.error?.code ?? data.code, data.type);
    }
  }
  throw new LocalAiConfigError("ChatGPT stream ended without response.completed.");
}

export function chatgptModel(home: string, name: string, modelId: string) {
  return createOpenAI({
    baseURL: RESOURCE,
    // Authentication happens inside the transport. Never pass a real token to
    // the SDK, or forward any SDK / environment-supplied headers.
    apiKey: "unused",
    fetch: Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url) !== RESOURCE + "/responses" || typeof init?.body !== "string") {
          throw new LocalAiConfigError("Unexpected ChatGPT request.");
        }
        const body = JSON.parse(init.body);
        body.stream = true;
        body.store = false;
        const signal = init.signal ?? AbortSignal.timeout(60_000);
        return completedResponse(await chatgptRequest(home, name, signal, JSON.stringify(body)));
      },
      { preconnect: fetch.preconnect },
    ),
  }).responses(modelId);
}
