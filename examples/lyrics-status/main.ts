/**
 * Rotate song lyrics in your Slack status on a schedule, with matching emojis.
 *
 * Replace `SONGS` with any songs or quotes you like.
 * The cron schedule is configured in `swkr.jsonc` (`triggers.crons`).
 */
interface SavedStatus {
  text: string;
  emoji: string;
  expiration: number;
}

const SONGS = [
  {
    title: "窗台电台",
    emojis: [":radio:", ":sunrise:", ":coffee:", ":musical_note:"],
    lines: [
      "窗台上有一台收音机",
      "每天早晨准时播送鸟鸣",
      "我把咖啡搅了三圈",
      "刚好赶上麻雀的和声",
    ],
  },
  {
    title: "末班渡船",
    emojis: [":ferry:", ":city_sunset:", ":crescent_moon:", ":ocean:"],
    lines: [
      "渡船把两岸缝在一起",
      "晚霞从针脚里漏下来",
      "月亮买了一张单程票",
      "坐在船尾看浪花散开",
    ],
  },
];

// Flatten all songs into a single list of { text, emoji } status items.
const PLAYLIST = SONGS.flatMap((song) =>
  song.lines.map((line, i) => ({
    text: `${line} — ${song.title}`,
    emoji: song.emojis[i % song.emojis.length]!,
  })),
);

async function setStatus(env: SlackWorkerEnv, status: SavedStatus) {
  await env.slack.users.profile.set({
    profile: {
      status_text: status.text,
      status_emoji: status.emoji,
      status_expiration: status.expiration,
    },
  });
}

export default {
  // Runs on each cron tick defined in `swkr.jsonc` (every minute by default).
  async scheduled(_controller, env) {
    // Snapshot the original status once before we start overwriting it.
    if (!(await env.kv.get<SavedStatus>("saved_status"))) {
      const { profile } = await env.slack.users.profile.get({});
      await env.kv.set("saved_status", {
        text: profile?.status_text ?? "",
        emoji: profile?.status_emoji ?? "",
        expiration: profile?.status_expiration ?? 0,
      });
    }

    // Read the current index from KV so rotation continues across restarts.
    const index = ((await env.kv.get<number>("idx")) ?? 0) % PLAYLIST.length;
    const { text, emoji } = PLAYLIST[index]!;

    await setStatus(env, {
      text,
      emoji,
      // Auto-expire in 2 minutes so the status clears itself if the daemon stops unexpectedly.
      expiration: Math.floor(Date.now() / 1000) + 120,
    });
    await env.kv.set("idx", (index + 1) % PLAYLIST.length);
  },

  async shutdown(env, ctx) {
    // Keep the lyric status and saved snapshot during hot reloads and reinstalls.
    if (ctx.reason === "reload") return;

    // Restore the original status when the Worker is stopped, disabled, or uninstalled.
    const saved = await env.kv.get<SavedStatus>("saved_status");
    if (!saved) return;

    const expired = saved.expiration > 0 && saved.expiration <= Math.floor(Date.now() / 1000);
    const status = expired ? { text: "", emoji: "", expiration: 0 } : saved;

    await setStatus(env, status).catch(() => {});
    await env.kv.delete("saved_status").catch(() => {});
  },
} satisfies SlackWorker;
