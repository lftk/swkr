import { on } from "node:events";
import { emitKeypressEvents } from "node:readline";

export const curlInstructions = [
  "  1. Open Slack in your browser and sign in to your workspace.",
  "     https://app.slack.com/client",
  "  2. Open Developer Tools → Network, reload Slack and filter by /api/.",
  "  3. Right-click a request such as client.counts → Copy → Copy as cURL (bash).",
  "",
  "Keep the cURL private. It contains your Slack session credentials.",
].join("\n");

export function readSlackCurl(accountId: string): Promise<string | null> {
  return readHiddenInput(
    `Import Slack account "${accountId}"\n\n${curlInstructions}\nPaste the full command here and press Enter.`,
    "curl",
  );
}

export function readSecret(worker: string, key: string): Promise<string | null> {
  return readHiddenInput(`Enter secret value for ${worker}/${key}, then press Ctrl+D.`, "secret");
}

async function readHiddenInput(prompt: string, kind: "curl" | "secret"): Promise<string | null> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) return Bun.stdin.text();

  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  try {
    // Bracketed paste distinguishes newlines within the request from the submit key.
    if (stderr.isTTY) stderr.write("\x1b[?2004h");
    console.error(prompt + " Input is hidden. Ctrl+C cancels.");
    emitKeypressEvents(stdin);
    let pasting = false;
    let input = "";
    for await (const [char, key] of on(stdin, "keypress", { close: ["end"] })) {
      if (char === "\x03") return null;
      if (char === "\x04") break;
      if (key.name === "paste-start") {
        pasting = true;
      } else if (key.name === "paste-end") {
        pasting = false;
        if (kind === "curl") console.error("Paste received. Press Enter to verify.");
      } else if (key.name === "backspace") {
        input = input.replace(/.$/su, "");
      } else if (char === "\r" || char === "\n") {
        if (kind === "secret") {
          input += char;
          continue;
        }
        // Terminals without bracketed paste send cURL's line continuations as Enter.
        if (!pasting && char === "\n" && input.endsWith("\\\r")) continue;
        if (!pasting && !input.endsWith("\\")) break;
        input += char;
      } else if (char) {
        input += char;
      }
    }
    return kind === "secret" ? input.replace(/\r\n?/g, "\n") : input;
  } finally {
    stdin.pause();
    stdin.setRawMode(wasRaw);
    if (stderr.isTTY) stderr.write("\x1b[?2004l");
  }
}
