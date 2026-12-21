# Slack Workers

`swkr` runs TypeScript Workers on your Slack accounts. Workers can respond to live events, call the Slack Web API, set timers and run on a schedule.

**Compatibility.** This unofficial alpha uses a signed-in Slack browser session and Slack’s [legacy RTM interface](https://docs.slack.dev/legacy/legacy-app-migration/migrating-classic-apps/). Session expiry, workspace policies or Slack changes can break connectivity. Use only accounts you are authorized to automate. Read the [security guide](https://github.com/lftk/swkr/blob/main/SECURITY.md) before importing credentials.

The daemon shares one WebSocket per account. Events missed during a disconnect, restart or pause are lost. **Development sessions and installed Workers can both write to Slack**, including during startup and shutdown.

## Install swkr

The **alpha preview** supports macOS and Linux (glibc) on x64 and arm64. Install with npm and Node.js.

```sh
npm install -g @lftk/swkr@next
swkr --version
swkr --help
```

The platform binary includes Bun. If npm skips optional dependencies, reinstall with `npm install -g @lftk/swkr@next --include=optional`.

## Create a Worker

```sh
swkr new ./my-worker
cd my-worker
npm install  # or bun install
```

The project includes Slack types and a generated `swkr.d.ts` for editor completion. Both `swkr dev` and `swkr install` refresh generated declarations and preserve custom files.

Replace `main.ts` with this example to reply to plain messages in one channel and preserve the original thread.

```ts
// main.ts
export default {
  async slack(ev, env, ctx) {
    if (ev.type !== "message" || ev.subtype || ev.bot_id) return;
    if (!ev.user || ev.user === ctx.selfUserId) return;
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
```

**Prevent reply loops.** A single message can arrive through multiple connected accounts. The example accepts one account, checks its identity and ignores its own posts. `defaultAccount` selects a fallback for API calls and does not filter incoming events.

Set `ACCOUNT` to the alias you will import and `CHANNEL` to a Slack channel ID in `swkr.jsonc`.

```jsonc
{
  "name": "my-worker",
  "main": "main.ts",
  "defaultAccount": "work",
  "vars": { "ACCOUNT": "work", "CHANNEL": "C123" },
  "retry": { "maxRetries": 2, "backoffMs": 500 },
  "timeoutMs": 60000
}
```

Worker names use lowercase ASCII letters, digits, underscores, dots and hyphens. Start with a letter, digit or underscore. The name `node_modules` is reserved.

A standalone file can run without configuration. By default, `main.ts` and `index.ts` use the directory name. Other scripts use the filename without its extension.

| Optional method | When it runs |
| --- | --- |
| `slack(ev, env, ctx)` | Each live Slack event from any connected account. |
| `timer(ev, env, ctx)` | A durable one-shot timer reaches its deadline. Read `ev.key`, `ev.fireAt`, `ev.createdAt` and `ev.payload`. |
| `scheduled(controller, env, ctx)` | A schedule matches. Read the expression from `controller.cron` and the Unix time in milliseconds from `controller.scheduledTime`. |
| `init(env, ctx)` | When a Worker instance loads, including during replacement. |
| `shutdown(env, ctx)` | On replacement (`ctx.reason === "reload"`) or shutdown, disable and uninstall (`"shutdown"`). |

For scheduled work, add `"triggers": { "crons": ["0 8 * * 1-5", "@daily"] }` and implement one `scheduled` method. Cron uses the daemon's local time.

### Events and context

`ev` retains the native Slack payload. Check `ev.message` and `ev.previous_message` for edits, and `ev.user` or `ev.users` for presence changes. The SDK includes `@slack/types` events and RTM `presence_change`. To type an additional event, use `SlackWorker<{ type: "user_typing"; channel: string; user: string }>`.

`ctx.accountId` and `ctx.selfUserId` identify the resolved account and user (the event account for Slack events, or `defaultAccount` / the first valid registered account with a verified `selfUserId` for `init`, `timer`, `scheduled`, and `fetch`). Worker activation fails before `init` if `defaultAccount` is unregistered/invalid or if no valid account is available. Each handler call pins its resolved account across `env.slack`, presence writes, and `env.ai` `slackTools`. Slack, init, timer, scheduled and fetch handlers receive an abort `signal` and `waitUntil(promise)` for background work. Use a timer for work that must survive restarts.

### Bindings

- **Slack** — Call typed methods on `env.slack` (including `env.slack.client.counts()` for unread counts) or use `apiCall(method, params)`. Calls default to the current call's resolved account (`ctx.accountId`: the event account in `slack()`, or `defaultAccount` / the first valid registered account otherwise). Use `env.slack.account("work")` to target another account explicitly, and `listAccounts()` to inspect connections.
- **Presence** — Call `env.slack.watchPresence("U123")` in `init` to subscribe on each activation. Use `unwatchPresence` and `listWatchedPresence` to manage this instance’s watches (`listWatchedPresence()` scopes to the event account inside `slack()` and lists all watched accounts when called unscoped outside `slack()`). All active Slack handlers receive presence events.
- **KV** — Store JSON with `env.kv.set(key, value, { ttlMs: 60000 })`. Omit `ttlMs` for no expiry. Use `get<T>(key)`, `delete(key)` and `list(prefix)` within the Worker’s namespace. Include `ctx.accountId` in keys to separate accounts.
- **Database** — Each Worker gets an isolated SQLite database at `env.db` (stored lazily at `$SWKR_HOME/data/worker-dbs/<name>/db.sqlite` with WAL, `busy_timeout = 5000`, `foreign_keys = ON`, and `ATTACH DATABASE` disabled). Use `exec(sql)` for schema DDL, `prepare(sql).bind(...).all<T>() / first<T>() / run()` for parameterized queries, and `batch(statements)` for atomic transactions. `swkr uninstall --purge` removes the database files (`-wal` and `-shm` included).
- **Timers** — `env.timers.set("remind", { delayMs: 60000, payload: { channel } })` creates or replaces a timer. Use `fireAt` for an absolute Unix millisecond deadline. Manage pending timers with `cancel(key)` and `list(prefix)`.
- **Settings and logs** — `env.workerName` identifies the Worker. Secrets override project variables in `env.vars`. Use `env.log.info`, `warn`, `error` or `console.log`. Keep credentials and sensitive messages out of logs.
- **AI** — Run multi-step agents via `env.ai.run(...)` and define typed custom tools with `env.ai.tool({ description, input, execute })` (backed by Vercel AI SDK, `@ai-sdk/mcp`, Zod, Ajv, and `@4meta5/skill-loader`). Configure defaults under `ai` in `~/.swkr/config.json` or `swkr.jsonc` (`anthropic`, `chatgpt`, `openai`, `google`, `openai-compatible`, named provider profiles, `skills`, and `mcpServers`). `slackTools`, `mcpServers`, and `skills` default to `false` per call and can be enabled as needed (for example `slackTools: true`, `skills: { pin: ["my-skill"] }`, or `mcpServers: ["docs"]`). Project-local skills are snapshotted into `meta.json` at `swkr install` time. Custom tools and MCP write tools are serialized with Host side-effect guards.

### Sign in with ChatGPT

Use [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) to authorize eligible requests against your ChatGPT plan. Run these commands on the computer running swkr. The first command opens your browser and waits up to five minutes for a local callback.

```sh
swkr openai login
swkr openai status
swkr openai models
```

Copy a model identifier from the first column of `swkr openai models` into your Worker's `swkr.jsonc`. For example, if your account lists `chatgpt/gpt-6.1-sol`, set the following field.

```jsonc
{
  "ai": { "model": "chatgpt/gpt-6.1-sol" }
}
```

Restart an older daemon with the updated binary and reinstall the Worker after changing its project configuration. Existing `env.ai.run()` calls use this model unless they specify their own. swkr omits `maxOutputTokens` and `temperature` because the [plan API](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) currently rejects them. Plan errors never fall back to a paid API key. The `openai/<model>` provider continues to use an API key.

The default account alias is `default`. To add another, use `swkr openai login --account work` and `swkr openai models --account work`. Select it with `"ai": { "model": { "model": "chatgpt/<slug>", "chatgptAccount": "work" } }`. Aliases are independent of Slack accounts. Check local registrations with `swkr openai status --json` or sign out with `swkr openai logout [--account work]`.

Only use trusted Workers. Any Worker in the same swkr home can use a saved session. Prompts and tool results, including Slack messages, go to OpenAI when you select a ChatGPT model.

## Connect and install a Worker

Only run Workers you trust. Worker threads can access the filesystem and network. Use accounts and sessions you are authorized to automate.

```sh
swkr auth import --account work
swkr auth status
swkr start
swkr status
swkr dev
```

To import a Slack account, open [Slack in your browser](https://app.slack.com/client) and sign in to your workspace.

1. Open Developer Tools → Network, reload Slack and filter by `/api/`.
2. Right-click a request such as `client.counts` and select **Copy → Copy as cURL (bash)**.
3. Paste the full command at the import prompt and press Enter once. Input is hidden. The command contains session credentials, so keep it private.

You can also pipe the request into `swkr auth import --account work`. Each alias identifies one team and user. Restart the daemon after credential changes.

`swkr dev` watches the source and uses the running daemon’s Slack connections and secrets. Its KV, database (`env.db`), timers, logs and presence watches live in memory. Stop it with Ctrl+C before installing the Worker to avoid running two copies.

```sh
swkr secret put API_KEY
swkr install --start
swkr status --verbose
swkr logs my-worker -f
```

Keep source projects outside `$SWKR_HOME/workers`. Reinstall and uninstall only modify directories containing a managed `main.js` and matching `meta.json`. If other files are present, move them to a safe location first.

Reinstalling a Worker replaces its bundle. If initialization fails during a hot update, the running thread stays active. Fix the code and reinstall before restarting the daemon.

`swkr secret put` hides terminal input. Press Ctrl+D to save or Ctrl+C to cancel. Piped input is read to EOF. Secrets are stored in the local SQLite database without encryption.

Secret changes take effect at startup or reload. After a batch of changes, run `swkr reload my-worker` once.

## Operate the daemon

`SWKR_HOME` defaults to `~/.swkr`. The daemon uses `run/swkr.sock` and writes to `logs/swkr.log`. SQLite retains the latest 10,000 log entries across all Workers.

| Command | Purpose |
| --- | --- |
| `swkr start`, `restart`, `stop` | Manage the background daemon. Run `swkr daemon` in the foreground under a service manager. |
| `swkr auth status [--json]`, `swkr auth remove <account>` | Check credentials or remove an alias. |
| `swkr dev [dir\|file]` | Run a Worker in the foreground with hot reload and live Slack access through the daemon. |
| `swkr install [dir\|file] [--name <name>] [--start]` | Bundle and install a Worker from a directory or file. A running daemon activates it unless disabled. Use `--start` to start the daemon if needed. |
| `swkr disable [name]`, `swkr enable [name]` | Pause or resume. Timers persist. Slack events during a pause are lost. |
| `swkr reload [name]` | Start a fresh thread with the installed code and current secrets. Omit the name inside a named project. |
| `swkr status [--verbose] [--json]` | Inspect connections, Worker states and schedules. Use `--verbose` for individual pending timers. |
| `swkr logs [worker] [--limit N] [-f]` | Inspect or follow Worker logs including terminal handler failures. |
| `swkr secret put <key>`, `list`, `delete <key>` | Supply `--worker <name>` outside a named project. Reload after changes. |
| `swkr uninstall [name] [--purge]` | Unload the Worker and release its watches. Delete the installed files, timers, cron state and pause state. Add `--purge` to also delete KV, database, secrets and logs. |

## Examples and development

- [Echo](https://github.com/lftk/swkr/blob/main/examples/echo/main.ts) replies to plain messages in one channel. Set both `ACCOUNT` and `CHANNEL` in the example’s `swkr.jsonc` to enable replies.
- [Lyrics status](https://github.com/lftk/swkr/blob/main/examples/lyrics-status/main.ts) rotates original verses in a personal Slack status on a cron schedule.
- [Unread digest](https://github.com/lftk/swkr/blob/main/examples/unread-digest/main.ts) runs an `env.ai.run()` agent on a cron schedule with `slackTools: true` and a custom `send_self_dm` tool to summarize unread Slack messages into your Self-DM (`MARK_AS_READ` defaults to `"false"`; set `"true"` to mark summarized conversations as read. Workers using only global `ai` config should include `"ai": {}` in `swkr.jsonc` for daemon capability preflight checks.)

Each example has its own TypeScript project so its global Worker types stay local. Run `bun run typecheck` from the repository root to check the packages and all examples. If you copy an example outside the repository, run `bun add -d @slack/types @slack/web-api` in the copied directory for editor support.

See [Architecture](https://github.com/lftk/swkr/blob/main/docs/architecture.md) for event delivery, retries, Worker isolation and storage.

### Build from source

Use [Bun](https://bun.sh) 1.4.5 (pinned in `package.json`) to build a standalone executable for the current OS and architecture. The packaging tests also require Node.js on your PATH.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
export PATH="$PWD/dist:$PATH"
swkr --help
```

### Test npm packages locally

```sh
bun run build:npm --local  # Host binary and launcher
bun run build:npm          # All four binaries and launcher
bun run publish:npm --dry-run
```

Each npm build replaces `dist/npm`. The publish script defaults to a dry run and requires registry access. It checks the build, packs all five packages, compares their integrity with published versions and simulates publishing the platform packages before `@lftk/swkr`. Prereleases default to `next`.

Only `--publish` enables uploads. To resume an interrupted release, keep the original `dist/npm` and rerun the dry run with the same tag. Matching versions are skipped. A mismatch stops the entire plan before any upload. Reuse the original artifacts or bump the version. Skipping a package leaves its registry tags unchanged.

The standalone build and each platform package include `THIRD_PARTY_NOTICES.md` with dependency licenses and Bun’s upstream notices. When updating Bun, refresh the matching file in [docs/licenses](https://github.com/lftk/swkr/tree/main/docs/licenses) from that release’s `LICENSE.md` and review the bundled components.

[MIT license](https://github.com/lftk/swkr/blob/main/LICENSE)
