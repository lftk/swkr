# Architecture

The `swkr` executable bundles the CLI, daemon, Worker entry point and SDK types. The CLI controls the daemon over a Unix socket. The daemon owns Slack connections and SQLite state. Each Worker runs in a Bun thread with the process’s filesystem and network permissions.

```mermaid
flowchart TD
  Slack["Slack RTM"] --> Client["SlackPersonalClient per account"]
  Client --> Hub["SlackHub"]
  Hub -->|live event| Dispatcher["EventDispatcher"]
  Hub -->|live event| IPC["DaemonIpcServer"]
  IPC -->|NDJSON| Dev["swkr dev with local Worker threads"]
  Dev -->|Web API calls| IPC
  IPC --> Hub
  CLI["swkr CLI"] <--> IPC
  Dispatcher -->|slack| Threads["Bun Worker threads"]
  Schedulers["TimerScheduler and CronScheduler"] --> Threads
  Threads -->|env RPC| Host["BunWorkerHost"]
  Host --> Hub
  Hub -->|HTTP| API["Slack Web API"]
  Host <--> DB[("SQLite")]
  Schedulers <--> DB
  Dispatcher -->|terminal errors| DB
```

## Event delivery

1. [SlackPersonalClient](../src/slack/client.ts) calls `rtm.connect`, checks the account identity when available and opens one WebSocket per account. A disconnect, heartbeat failure or `goodbye` triggers reconnection with backoff.
2. [SlackHub](../src/slack/hub.ts) forwards valid events immediately to the dispatcher and dev sessions. The transport drops connection controls, heartbeats and `reply_to` acknowledgements. Batched presence updates and nested message edits stay intact. Self messages arrive independently of Web API responses.
3. [EventDispatcher](../src/runtime/dispatcher.ts) broadcasts to active Workers with a `slack` handler. Each Worker processes a given account, channel and thread serially through retries. Events without a channel queue by account and event type. Independent queues run concurrently.
4. [BunWorkerHost](../src/runtime/worker-host.ts) sends a structured clone to the thread. The handler receives the native payload as `ev`, host bindings as `env` and read-only account metadata in `ctx`. Async local storage tracks the account and RPC call ID across concurrent handlers.

Queues live in memory. Duplicate frames can trigger duplicate calls. The runtime does not replay missed events.

### Retries and cancellation

Slack handlers default to two retries with exponential backoff starting at 500 ms. HTTP 429 responses have a separate allowance of three retries. Each waits at least one second and honors `Retry-After` up to five minutes. A longer delay ends the attempt. A blocked operation, confirmed write or uncertain write outcome prevents automatic repetition of the handler.

The default handler timeout is 60 seconds and can be customized per Worker via `timeoutMs` in `swkr.jsonc`. A timeout aborts `ctx.signal` and invalidates host bindings. `ctx.waitUntil` keeps bindings available to registered background tasks after a successful return without holding the queue. Unloading cancels queued work and retry sleeps. Shutdown allows five seconds for background tasks and the shutdown hook.

## Slack access

- **Routing** follows explicit `env.slack.account(id)`, then the current call's resolved account (`ctx.accountId`: the event account for `slack()`, or `defaultAccount` / the first valid registered account with verified `selfUserId` and non-invalid auth for `init`/`timer`/`scheduled`/`fetch`). Explicit empty/invalid account IDs, invalid/unregistered `defaultAccount`, or missing valid accounts fail fast before `init`, and a call stays pinned to its resolved account for its entire lifetime (including abort handlers and `env.ai` `slackTools`). Unscoped `listWatchedPresence()` outside `slack()` intentionally lists all accounts watched by the Worker instance. All accounts contribute incoming events.
- **Web API** calls use `@slack/web-api` types and travel through host RPC. Invalid method names are rejected by the host.
- **Reads** share an in-flight request for identical account, method and parameters. Later calls fetch fresh data. Rate limits apply per account and method.
- **Writes** use a [queue](../src/slack/rate-limit.ts) per account with 250 ms default spacing. The queue retries HTTP 429 responses up to three times within the call’s wait budget.
- **Presence** watches belong to individual Worker instances. [PresenceSubscriptions](../src/slack/presence.ts) combines and deduplicates users per account across active instances and dev sessions. The hub sends `presence_sub` on changes and reconnects. An empty list clears the subscription.

## Worker lifecycle

`swkr install` stages files under `$SWKR_HOME/workers/` and atomically renames each into `<name>/`, first `main.js`, then `meta.json`. When a project defines local Agent Skills (`./skills` or relative `ai.skills`), `swkr install` validates and snapshots them into `meta.json`'s `bundledSkills` field alongside `bundleSha256` (verified before activation by reading `main.js` once and importing an immutable copy staged under `$SWKR_HOME/run/loads/` so concurrent renames cannot swap bytes mid-load while `$SWKR_HOME/workers/<name>/` strictly preserves the two-file `main.js` + `meta.json` contract), without runtime dependence on `sourceDir`. Global skills (`~/.swkr/skills`) and explicit `~/` or absolute paths remain external runtime resources refreshed on reload. Daemon `health` advertises capabilities (`ai-v1`) so installing an AI Worker against an older running daemon fails fast before modifying files (Workers relying solely on global AI config should declare `ai: {}` in `swkr.jsonc` so capability preflight detects them).

## AI runtime (`env.ai`)

- **Lazy loading** — `worker-entry.ts` dynamically imports `src/ai/runtime.ts` on first `env.ai` call so non-AI Workers pay zero AI module initialization, skill scanning, or MCP overhead. Invalid `ai` schema fields inside valid global `config.json` are isolated so management commands and non-AI Workers continue operating (note: malformed JSON syntax in `config.json` still fails `loadConfig`).
- **ChatGPT plan access** — `swkr openai login` registers swkr through OpenAI’s public OAuth flow with PKCE and verifies the signed ID token. `chatgpt/<model>` uses a separate session database under `SWKR_HOME`. SQLite serializes token rotation across Workers. The Responses adapter pins the endpoint, sends stateless streaming requests and waits for `response.completed` before returning a step to the AI SDK tool loop.
- **Least-privilege execution** — `slackTools`, `mcpServers`, and `skills` default to `false` per call. Passing `slackTools: true` enables all built-in Slack tools on the Worker's fixed account (`{ accountId?, channels? }` optionally scopes account or channel access, with `channels: []` authorizing zero channels). `skills` distinguishes deterministic `pin` injection (supporting `source: "project" | "global" | "any"`) from progressive `discover` (`load_skill` / `read_skill_file`).
- **Runtime schema validation** — Custom tool `input` supports the zero-dependency `(s) => ({ ... })` builder (backed by Zod v4), Standard Schema (e.g. Zod), or raw JSON Schema (validated locally with strict Ajv, Draft-07 default / Draft 2020-12 optional) before tool execution.
- **Write-tool side-effect protection** — Custom tools and MCP tools (unless classified read-only via `readOnlyTools` or opted-in `trustReadOnlyAnnotations`, with `writeTools` taking highest precedence) run serially (`toolCallConcurrency: 1`), await a Host `runtime.markExternalEffect` ACK before executing non-Slack writes to block automatic handler retries, and abort the generation on thrown errors or MCP `isError: true`. Setting `abortOnWriteToolError: false` only suppresses immediate `AbortController.abort()` for in-flight work; subsequent writes are still locked out and the call still rejects. Cancelling an AI sub-call propagates `cancel_rpc` so queued Slack RPCs abort before leaving `SlackHub`.
- **Host-managed stdio MCP** — HTTP/SSE MCP clients run inside the Worker thread; stdio MCP child processes are spawned in isolated process groups by `BunWorkerHost` (`HostStdioMcpManager`) and bridged over dedicated `postMessage` frames to `@ai-sdk/mcp`'s `createMCPClient`. All Host exit paths invoke bounded, idempotent process-group cleanup within the caller deadline (note: `SIGKILL` of the daemon itself or child processes creating detached sessions cannot be intercepted by Host callbacks).
- **Unread-digest example** — `examples/unread-digest` demonstrates a concise `env.ai.run()` cron Worker using `slackTools: true` and a custom `send_self_dm` write tool bound to the user's Self-DM channel.

### Installation activation & hot reload

[WorkerLoader](../src/runtime/worker-loader.ts) serializes IPC and file watcher requests. The inode and modification time of `meta.json` identify each installation so both paths share one activation result. `swkr reload` forces activation with current secrets and re-reads global AI configuration from `config.json`.

The running thread serves events while the candidate initializes. The loader stages candidate timer changes and presence watches. On success it commits timer changes, switches subscriptions and dispatch, then calls `shutdown` on the outgoing thread. Failed initialization preserves the running instance and its watches. The installed files remain on disk. External writes during `init` take effect immediately.

The daemon reports invalid installation metadata and continues loading other Workers. Replacement and removal require a valid matching installation with exactly two regular files, `main.js` and `meta.json`. Uninstall removes these files individually and only removes the directory if empty.

Disabling or unloading a Worker releases its watches and closes its `env.db` connection. Uninstalling clears files, timers, cron state and pause state. `--purge` also removes KV, the Worker’s SQLite database (`db.sqlite` plus `-wal`/`-shm`), secrets and logs.

### Scheduling

[TimerScheduler](../src/runtime/timers.ts) leases due timers. Acknowledgements match both version and lease ID to protect same-key replacements. Ordinary failures retry after lease expiry. A `BlockedExecutionError` logs the failure and ends the timer.

[CronScheduler](../src/runtime/cron.ts) checks the local minute every 15 seconds and records each match before execution. It skips overlaps and missed minutes.

## Storage

Paths in `config.json` resolve against `SWKR_HOME` (default `~/.swkr`). Credentials live in `credentials.json`. The control socket is `run/swkr.sock` with mode 0600. The background daemon appends stdout and stderr to `logs/swkr.log`.

SQLite uses WAL and strict tables in `data/swkr.db`. The control socket limits each home directory to one active daemon. Schema definitions live as sequential SQL files under [src/storage/migrations](../src/storage/migrations) (embedded into the compiled binary at build time) and are applied via `PRAGMA user_version`. Opening an existing database applies any pending migrations, rejects newer unsupported versions, and checks the expected table names.

| Schema v1 table | Contents |
| --- | --- |
| `accounts` | Alias and Slack team/user identity |
| `worker_state` | Worker pause state and update timestamps |
| `worker_kv` | JSON values with optional expiry set by `ttlMs` in milliseconds |
| `worker_secrets` | Local secret values merged over configured variables |
| `worker_timers` | One-shot deadlines, payloads, internal versions and leases |
| `worker_crons` | Last claimed minute per Worker and expression |
| `worker_logs` | Latest 10,000 explicit Worker logs and handler errors across all Workers |

Each log insert trims older rows in the same transaction. Successful handlers generate no automatic entries. The database limit is independent of the daemon log file.

### Per-Worker databases (`env.db`)

Each Worker that calls `env.db` receives a dedicated SQLite database lazily opened at `<dirname(dbPath)>/worker-dbs/<workerName>/db.sqlite` (default `~/.swkr/data/worker-dbs/<workerName>/db.sqlite`, mode `0600` inside a `0700` directory). No SQL table-name rewriting is performed.

- **Off-main-thread execution & isolation** — Each file-backed Worker activation runs SQLite on its own lazily-spawned Bun Worker thread (`worker-db-thread.ts`) so slow queries or lock waits never block the daemon event loop, and connection-local settings (such as `PRAGMA foreign_keys`) cannot leak across overlapping activations during reload. Connections open with `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`, `PRAGMA synchronous = NORMAL`, defensive mode enabled, extension loading disabled, `limits.attach = 0`, `readBigInts: true` (losslessly preserving 64-bit integers beyond `Number.MAX_SAFE_INTEGER` as `bigint`), and a SQLite authorizer denying `SQLITE_ATTACH`, `SQLITE_DETACH`, and legacy store-directory PRAGMAs.
- **Transactions & retry safety** — Prepared statements (`all`, `first`, `run`, and `batch`) reject trailing multi-statement SQL. `env.db.batch(statements)` runs statements atomically inside `BEGIN IMMEDIATE ... COMMIT`, denying nested `BEGIN`/`COMMIT`/`ROLLBACK` statements during the batch and rolling back on any failure. Committed or uncertain database mutations (including `exec()` and DML with `RETURNING`) trip the Host side-effect guard so automatic event retries never duplicate database writes, while read-only queries remain retryable.
- **Lifecycle** — Connections close gracefully when their activation exits (reload, unload, disable, uninstall, or daemon shutdown). `swkr uninstall <name>` retains `db.sqlite`; `swkr uninstall <name> --purge` coordinates with the daemon’s activation queue (`POST /workers/purge-db`) before deleting `db.sqlite`, `-wal`, `-shm`, and `-journal` (plus the empty directory). Daemon `health` advertises `db-v1` so installing a DB-using Worker against an older daemon fails fast before modifying disk.

## Development sessions

`swkr dev` runs a local loader, dispatcher, per-Worker in-memory `env.db` connections and schedulers with an in-memory database. The daemon supplies live events, secrets and Slack API access through IPC. Slack writes take effect immediately.

The event stream uses newline-delimited JSON with keepalives. Each session publishes its presence watches after connecting. A full stream buffer closes the session. On disconnect the daemon drops the session’s watches and ignores late updates.
