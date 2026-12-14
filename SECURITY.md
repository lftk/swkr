# Security

## Reporting a problem

Use [GitHub private vulnerability reporting](https://github.com/lftk/swkr/security/advisories/new) if available. If the form is unavailable, open a public issue asking for a private contact channel without describing the vulnerability.

Include the output of `swkr --version`, your OS and architecture, the affected command and a minimal example with synthetic data. Remove session tokens, cookies, copied requests, secrets, workspace identifiers and message contents from reports. Never attach your swkr home directory or raw logs.

## Trust boundary

Run only Worker code and dependencies you trust. Installation evaluates the bundle to check its exports. Development and installed Workers run with your local permissions and can read files, use the network and perform real Slack actions. Separate Worker threads and KV namespaces do not provide a security sandbox.

All connected accounts can deliver events to each Worker. Restrict both the account and channel before taking action. A development session can use the daemon's accounts and the secrets of a same-name Worker. Stop the development session before activating a second copy.

## Local storage and removal

Keep `SWKR_HOME` (default `~/.swkr`) private, outside shared directories and source control. Protect custom paths in `config.json` and backups the same way.

- `credentials.json` stores Slack session credentials in plaintext. The import prompt hides your input. Clear the clipboard after importing.
- `chatgpt.db` stores ChatGPT OAuth tokens and registrations without encryption (mode `0600`). Keep login links private. `swkr openai logout` attempts to revoke the refresh token and clears local tokens. It retains the registration for later sign-in. If revocation fails, disconnect the app in ChatGPT settings.
- `data/swkr.db` stores Worker secrets, KV, timers and logs without application-level encryption. File permissions restrict access to the current user. Other processes running as that user can still access the data.
- `run/swkr.sock` grants control of the daemon, including access to secrets and Slack calls. Keep the socket and its parent directory private.
- `logs/swkr.log` and Worker logs can contain anything Workers print. Avoid logging raw events or credentials.

Removing a Slack account deletes the local entry. Restart the daemon, or stop it if no accounts remain. If a session was exposed, revoke it in Slack and rotate any exposed secrets. Removing the local entry alone leaves the Slack session valid.

Uninstalling retains KV, secrets and logs for same-name reuse. Use `swkr uninstall <name> --purge` to remove these records as well. This does not erase backups or the daemon log.
