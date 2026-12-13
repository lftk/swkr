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

- **Routing** follows explicit `env.slack.account(id)`, the event account, then `defaultAccount`. Multi-account writes require a selection. All accounts contribute incoming events.
- **Web API** calls use `@slack/web-api` types and travel through host RPC. Invalid method names are rejected by the host.
- **Reads** share an in-flight request for identical account, method and parameters. Later calls fetch fresh data. Rate limits apply per account and method.
- **Writes** use a [queue](../src/slack/rate-limit.ts) per account with 250 ms default spacing. The queue retries HTTP 429 responses up to three times within the call’s wait budget.
- **Presence** watches belong to individual Worker instances. [PresenceSubscriptions](../src/slack/presence.ts) combines and deduplicates users per account across active instances and dev sessions. The hub sends `presence_sub` on changes and reconnects. An empty list clears the subscription.

## Worker lifecycle

`swkr install` stages files under `$SWKR_HOME/workers/` and atomically renames each into `<name>/`, first `main.js`, then `meta.json`. [WorkerLoader](../src/runtime/worker-loader.ts) serializes IPC and file watcher requests. The inode and modification time of `meta.json` identify each installation so both paths share one activation result. `swkr reload` forces activation with current secrets.

The running thread serves events while the candidate initializes. The loader stages candidate timer changes and presence watches. On success it commits timer changes, switches subscriptions and dispatch, then calls `shutdown` on the outgoing thread. Failed initialization preserves the running instance and its watches. The installed files remain on disk. External writes during `init` take effect immediately.

The daemon reports invalid installation metadata and continues loading other Workers. Replacement and removal require a valid matching installation with exactly two regular files, `main.js` and `meta.json`. Uninstall removes these files individually and only removes the directory if empty.

Disabling or unloading a Worker releases its watches. Uninstalling clears files, timers, cron state and pause state. `--purge` also removes KV, secrets and logs.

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

## Development sessions

`swkr dev` runs a local loader, dispatcher and schedulers with an in-memory database. The daemon supplies live events, secrets and Slack API access through IPC. Slack writes take effect immediately.

The event stream uses newline-delimited JSON with keepalives. Each session publishes its presence watches after connecting. A full stream buffer closes the session. On disconnect the daemon drops the session’s watches and ignores late updates.
