import { tool } from "ai";
import { z } from "zod";
import type {
  AiSlackToolsScope,
  SlackAccountClient,
  SlackBinding,
} from "../sdk/index.ts";
import { isNonEmptyString, selectExecutionAccount } from "../slack/account-selection.ts";

export interface BuiltinSlackToolEntry {
  modelToolName: string;
  effect: "read" | "write";
  isSlackWrite: boolean;
  tool: Record<string, unknown>;
}

const MAX_ITEMS = 50;
const MAX_TEXT_CHARS = 2_000;

function trimText(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) + "…[truncated]" : text;
}

function assertChannelAllowed(channel: string, allowedChannels: Set<string> | null): void {
  if (allowedChannels && !allowedChannels.has(channel)) {
    throw new Error(`Channel "${channel}" is not in the authorized slackTools.channels allowlist.`);
  }
}

function trimMessage(msg: Record<string, unknown>): Record<string, unknown> {
  return {
    ts: msg.ts,
    user: msg.user,
    bot_id: msg.bot_id,
    subtype: msg.subtype,
    thread_ts: msg.thread_ts,
    reply_count: msg.reply_count,
    text: trimText(msg.text),
  };
}

async function resolveFixedAccountId(
  slack: SlackBinding,
  explicitAccountId: string | undefined,
  eventAccountId: string | undefined,
  defaultAccount: string | undefined,
  resolveAccount?: (requested?: string) => Promise<string>,
): Promise<string> {
  if (explicitAccountId !== undefined) {
    if (!isNonEmptyString(explicitAccountId)) {
      throw new Error("Invalid slackTools.accountId: expected a non-empty string.");
    }
    if (resolveAccount) {
      return await resolveAccount(explicitAccountId);
    }
    const accounts = await slack.listAccounts();
    return selectExecutionAccount(accounts, { requested: explicitAccountId }).accountId;
  }
  if (eventAccountId !== undefined) {
    if (resolveAccount) {
      return await resolveAccount(eventAccountId);
    }
    const accounts = await slack.listAccounts();
    return selectExecutionAccount(accounts, { requested: eventAccountId }).accountId;
  }
  if (resolveAccount) {
    return await resolveAccount(defaultAccount);
  }
  const accounts = await slack.listAccounts();
  return selectExecutionAccount(accounts, { fallback: defaultAccount }).accountId;
}

export async function buildScopedSlackTools(params: {
  slack: SlackBinding;
  scope: AiSlackToolsScope;
  eventAccountId?: string;
  defaultAccount?: string;
  resolveAccount?: (requested?: string) => Promise<string>;
}): Promise<BuiltinSlackToolEntry[]> {
  const { slack, scope, eventAccountId, defaultAccount, resolveAccount } = params;

  const accountId = await resolveFixedAccountId(
    slack,
    scope.accountId,
    eventAccountId,
    defaultAccount,
    resolveAccount,
  );
  const client: SlackAccountClient = slack.account(accountId);
  // Explicit empty array (`channels: []`) means ZERO channels authorized; only `undefined` is unrestricted.
  const allowedChannels = scope.channels !== undefined ? new Set(scope.channels) : null;

  const entries: BuiltinSlackToolEntry[] = [];

  entries.push({
      modelToolName: "slack_get_unread_counts",
      effect: "read",
      isSlackWrite: false,
      tool: tool({
        description: "Fetch unread conversation counts for the authorized Slack account.",
        inputSchema: z.object({
          thread_count_by_last_read: z.boolean().optional(),
        }),
        execute: async ({ thread_count_by_last_read }) => {
          if (allowedChannels && allowedChannels.size === 0) {
            return {
              channels: [],
              mpims: [],
              ims: [],
              threads: { mention_count_by_channel: {} },
            };
          }
          const res = await client.client.counts({
            thread_count_by_last_read: thread_count_by_last_read ?? true,
          });
          const filterList = <T extends { id: string }>(items?: T[]) =>
            (items ?? [])
              .filter((i) => !allowedChannels || allowedChannels.has(i.id))
              .map((i) => ({
                id: i.id,
                has_unreads: (i as Record<string, unknown>).has_unreads,
                mention_count: (i as Record<string, unknown>).mention_count,
                dm_count: (i as Record<string, unknown>).dm_count,
                last_read: (i as Record<string, unknown>).last_read,
                latest: (i as Record<string, unknown>).latest,
              }));
          return {
            channels: filterList(res.channels),
            mpims: filterList(res.mpims),
            ims: filterList(res.ims),
            threads: allowedChannels
              ? {
                  // Do not leak global threads.has_unreads when scoped to an allowlist.
                  mention_count_by_channel: Object.fromEntries(
                    Object.entries(res.threads?.mention_count_by_channel ?? {}).filter(([ch]) =>
                      allowedChannels.has(ch),
                    ),
                  ),
                }
              : {
                  has_unreads: res.threads?.has_unreads,
                  mention_count: res.threads?.mention_count,
                },
          };
        },
      }) as unknown as Record<string, unknown>,
    });

  entries.push({
    modelToolName: "slack_get_channel_history",
      effect: "read",
      isSlackWrite: false,
      tool: tool({
        description: "Read recent messages in an authorized Slack channel or DM.",
        inputSchema: z.object({
          channel: z.string().min(1),
          oldest: z.string().optional(),
          latest: z.string().optional(),
          limit: z.number().int().min(1).max(MAX_ITEMS).optional(),
        }),
        execute: async ({ channel, oldest, latest, limit }) => {
          assertChannelAllowed(channel, allowedChannels);
          const res = await client.conversations.history({
            channel,
            ...(oldest ? { oldest } : {}),
            ...(latest ? { latest } : {}),
            limit: limit ?? 25,
          });
          const messages = ((res.messages ?? []) as Record<string, unknown>[]).map(trimMessage);
          return {
            channel,
            has_more: Boolean(res.has_more),
            messages,
          };
        },
      }) as unknown as Record<string, unknown>,
    });

  entries.push({
    modelToolName: "slack_get_thread_replies",
      effect: "read",
      isSlackWrite: false,
      tool: tool({
        description: "Read replies in a Slack thread within an authorized channel.",
        inputSchema: z.object({
          channel: z.string().min(1),
          ts: z.string().min(1).describe("Parent thread_ts"),
          oldest: z.string().optional(),
          latest: z.string().optional(),
          limit: z.number().int().min(1).max(MAX_ITEMS).optional(),
        }),
        execute: async ({ channel, ts, oldest, latest, limit }) => {
          assertChannelAllowed(channel, allowedChannels);
          const res = await client.conversations.replies({
            channel,
            ts,
            ...(oldest ? { oldest } : {}),
            ...(latest ? { latest } : {}),
            limit: limit ?? 25,
          });
          const messages = ((res.messages ?? []) as Record<string, unknown>[]).map(trimMessage);
          return {
            channel,
            thread_ts: ts,
            has_more: Boolean(res.has_more),
            messages,
          };
        },
      }) as unknown as Record<string, unknown>,
    });

  entries.push({
    modelToolName: "slack_get_channel_info",
      effect: "read",
      isSlackWrite: false,
      tool: tool({
        description: "Fetch metadata (name, topic, purpose, type) for an authorized Slack channel.",
        inputSchema: z.object({
          channel: z.string().min(1),
        }),
        execute: async ({ channel }) => {
          assertChannelAllowed(channel, allowedChannels);
          const res = await client.conversations.info({ channel });
          const ch = (res.channel ?? {}) as Record<string, unknown>;
          return {
            id: ch.id,
            name: ch.name,
            is_im: ch.is_im,
            is_mpim: ch.is_mpim,
            is_private: ch.is_private,
            user: ch.user,
            topic: trimText((ch.topic as { value?: string } | undefined)?.value),
            purpose: trimText((ch.purpose as { value?: string } | undefined)?.value),
          };
        },
      }) as unknown as Record<string, unknown>,
    });

  entries.push({
    modelToolName: "slack_get_user_info",
      effect: "read",
      isSlackWrite: false,
      tool: tool({
        description: "Look up a Slack user's display name and real name by user ID.",
        inputSchema: z.object({
          user: z.string().min(1),
        }),
        execute: async ({ user }) => {
          const res = await client.users.info({ user });
          const u = (res.user ?? {}) as Record<string, unknown>;
          const profile = (u.profile ?? {}) as Record<string, unknown>;
          return {
            id: u.id,
            name: u.name,
            real_name: u.real_name ?? profile.real_name,
            display_name: profile.display_name,
            is_bot: u.is_bot,
          };
        },
      }) as unknown as Record<string, unknown>,
    });

  entries.push({
    modelToolName: "slack_search_messages",
      effect: "read",
      isSlackWrite: false,
      tool: tool({
        description: "Search Slack messages in the authorized account (filtered to allowed channels when configured).",
        inputSchema: z.object({
          query: z.string().min(1),
          count: z.number().int().min(1).max(20).optional(),
        }),
        execute: async ({ query, count }) => {
          if (allowedChannels && allowedChannels.size === 0) {
            return { total: 0, matches: [] };
          }
          const res = await client.search.messages({ query, count: count ?? 10 });
          const matches = ((res.messages?.matches ?? []) as Array<Record<string, unknown>>)
            .filter((m) => {
              if (!allowedChannels) return true;
              const ch = (m.channel as { id?: string } | undefined)?.id;
              return typeof ch === "string" && allowedChannels.has(ch);
            })
            .map((m) => ({
              ts: m.ts,
              channel: (m.channel as { id?: string; name?: string } | undefined)?.id,
              channel_name: (m.channel as { name?: string } | undefined)?.name,
              username: m.username,
              text: trimText(m.text),
              permalink: m.permalink,
            }));
          return { total: matches.length, matches };
        },
      }) as unknown as Record<string, unknown>,
    });

  entries.push({
    modelToolName: "slack_post_message",
    effect: "write",
    isSlackWrite: true,
    tool: tool({
      description:
        "Post a message to an authorized Slack channel or thread. Pass either `markdown_text` (standard Markdown, up to 12,000 chars) or `text`.",
      inputSchema: z.object({
        channel: z.string().min(1),
        markdown_text: z.string().min(1).max(12_000).optional(),
        text: z.string().min(1).optional(),
        thread_ts: z.string().optional(),
      }),
      execute: async ({ channel, markdown_text, text, thread_ts }) => {
        assertChannelAllowed(channel, allowedChannels);
        if (Boolean(markdown_text) === Boolean(text)) {
          throw new Error("Specify exactly one of `markdown_text` or `text`.");
        }
        const res = await client.chat.postMessage({
          channel,
          ...(markdown_text ? { markdown_text } : { text: text! }),
          ...(thread_ts ? { thread_ts } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
        return {
          ok: Boolean(res.ok),
          channel: res.channel,
          ts: res.ts,
        };
      },
    }) as unknown as Record<string, unknown>,
  });

  entries.push({
    modelToolName: "slack_mark_read",
      effect: "write",
      isSlackWrite: true,
      tool: tool({
        description: "Advance the read cursor for an authorized Slack channel to the given ts.",
        inputSchema: z.object({
          channel: z.string().min(1),
          ts: z.string().min(1),
        }),
        execute: async ({ channel, ts }) => {
          assertChannelAllowed(channel, allowedChannels);
          const res = await client.conversations.mark({ channel, ts });
          return { ok: Boolean(res.ok), channel, ts };
        },
      }) as unknown as Record<string, unknown>,
    });

  return entries;
}
