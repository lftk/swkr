// Compiled by typecheck. Private RTM extensions must preserve the official discriminated union.
import type { SlackWorker } from "../src/sdk/index.ts";

export default {
  async slack(event, env, ctx) {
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
    }
    // @ts-expect-error event metadata is read-only
    ctx.accountId = "other";
    // @ts-expect-error the event has no runtime metadata
    void event.accountId;
    // @ts-expect-error there is no local message store
    void env.slack.queryCachedMessages;
  },
} satisfies SlackWorker<{ type: "private_rtm"; private_id: string }>;
