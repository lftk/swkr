// Set ACCOUNT and CHANNEL in swkr.jsonc before enabling replies.
export default {
  async slack(ev, env, ctx) {
    if (ev.type !== "message" || ev.subtype || ev.bot_id) return;
    if (!ctx.selfUserId || !ev.user || ev.user === ctx.selfUserId) return;
    if (!env.vars.ACCOUNT || ctx.accountId !== env.vars.ACCOUNT) return;
    if (!env.vars.CHANNEL || ev.channel !== env.vars.CHANNEL) return;

    const text = (ev.text ?? "").trim();
    if (!text) return;
    await env.slack.chat.postMessage({
      channel: ev.channel,
      thread_ts: ev.thread_ts,
      text: `🔊 ${text}`,
    });
  },
} satisfies SlackWorker;
