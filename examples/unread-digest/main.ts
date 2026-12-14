import systemPrompt from "./prompt.md" with { type: "text" };

export default {
  async scheduled(_controller, env, ctx) {
    if (!ctx.selfUserId) return;

    const markAsRead = env.vars.MARK_AS_READ === "true";
    const maxChannels = Number.parseInt(env.vars.MAX_CHANNELS ?? "", 10);
    const dm = await env.slack.conversations.open({ users: ctx.selfUserId });
    const selfDmChannel = (dm.channel as { id?: string } | undefined)?.id;
    if (!selfDmChannel) throw new Error("Failed to open Self-DM channel");

    const result = await env.ai.run({
      system: systemPrompt,
      prompt: [
        `Summarize my unread Slack messages (self user: ${ctx.selfUserId}, Self-DM: ${selfDmChannel}).`,
        ...(Number.isInteger(maxChannels) && maxChannels > 0
          ? [`Inspect at most ${maxChannels} unread conversation(s) this run.`]
          : []),
        markAsRead
          ? "After send_self_dm succeeds, mark summarized conversations as read."
          : "Do NOT mark any conversations as read.",
      ].join("\n"),
      slackTools: true,
      tools: {
        send_self_dm: env.ai.tool({
          description: "Post the Markdown unread digest to the user's own Self-DM channel.",
          input: (s) => ({
            markdown_text: s.string().min(1).max(12000).describe("Standard Markdown digest"),
          }),
          execute: async ({ markdown_text }) => {
            const res = await env.slack.chat.postMessage({
              channel: selfDmChannel,
              markdown_text,
              unfurl_links: false,
              unfurl_media: false,
            });
            return { ok: Boolean(res.ok), ts: res.ts };
          },
        }),
      },
      signal: ctx.signal,
    });

    env.log.info("unread-digest finished", {
      markAsRead,
      steps: result.steps,
      toolCalls: result.toolCalls.length,
      usage: result.usage,
    });
  },
} satisfies SlackWorker;
