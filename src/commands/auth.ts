import {
  loadConfig,
  loadCredentials,
  removeAccountCredentials,
  saveAccountCredentials,
} from "../config.ts";
import { parseSlackCurl, SlackPersonalClient, type SlackCredentials } from "../slack/index.ts";
import { openDatabase } from "../storage/db.ts";
import { SlackWorkersRepository } from "../storage/repository.ts";
import { readSlackCurl } from "./auth-input.ts";

export async function runAuthImport(accountId = "default"): Promise<void> {
  const input = await readSlackCurl(accountId);
  if (input === null) {
    console.error("Import cancelled.");
    process.exitCode = 130;
    return;
  }
  if (!input.trim()) {
    throw new Error("No cURL received. Run swkr auth import --help for instructions.");
  }
  const parsed = parseSlackCurl(input);

  const credentials: SlackCredentials = {
    accountId,
    token: parsed.token,
    cookieD: parsed.cookieD,
    apiBaseUrl: parsed.apiBaseUrl,
  };

  const client = new SlackPersonalClient(credentials);
  if (process.stdin.isTTY) console.error("Verifying credentials with Slack…");
  const authInfo = await client.apiCall<{
    team?: string;
    team_id?: string;
    user?: string;
    user_id?: string;
  }>("auth.test");

  const config = loadConfig();
  if (!authInfo.team_id || !authInfo.user_id)
    throw new Error("Slack did not return an account identity");
  credentials.teamId = authInfo.team_id;
  credentials.userId = authInfo.user_id;
  const db = openDatabase(config.dbPath);
  try {
    db.transaction(() => {
      new SlackWorkersRepository(db).bindIdentity(accountId, authInfo.team_id!, authInfo.user_id!);
      saveAccountCredentials(config.credentialsPath, credentials);
    }).immediate();
  } finally {
    db.close();
  }

  console.log(
    `Saved Slack account "${accountId}" (${authInfo.team ?? authInfo.team_id} / @${authInfo.user ?? authInfo.user_id}) to ${config.credentialsPath}`,
  );
  console.log("Restart the daemon (swkr restart) if it is running to apply credential changes.");
}

export async function runAuthStatus(asJson = false): Promise<void> {
  const config = loadConfig();
  const credentials = loadCredentials(config.credentialsPath);
  if (credentials.accounts.length === 0) {
    if (asJson) {
      console.log(JSON.stringify({ accounts: [] }));
    } else {
      console.log(
        `No Slack accounts configured in ${config.credentialsPath}. Run "swkr auth import" first.`,
      );
    }
    return;
  }

  const results: Array<{
    accountId: string;
    ok: boolean;
    team?: string;
    user?: string;
    userId?: string;
    error?: string;
  }> = [];
  let hasFailure = false;

  for (const account of credentials.accounts) {
    const client = new SlackPersonalClient(account);
    try {
      const res = await client.apiCall<{ team?: string; user?: string; user_id?: string }>(
        "auth.test",
      );
      results.push({
        accountId: account.accountId,
        ok: true,
        team: res.team,
        user: res.user,
        userId: res.user_id,
      });
      if (!asJson) {
        console.log(`OK ${account.accountId}: team=${res.team} user=${res.user} (${res.user_id})`);
      }
    } catch (err) {
      hasFailure = true;
      const error = err instanceof Error ? err.message : String(err);
      results.push({ accountId: account.accountId, ok: false, error });
      if (!asJson) {
        console.log(`FAIL ${account.accountId}: ${error}`);
      }
    }
  }

  if (asJson) {
    console.log(JSON.stringify({ accounts: results }));
  }
  if (hasFailure) {
    process.exitCode = 1;
  }
}

export function runAuthRemove(accountId: string): void {
  const config = loadConfig();
  if (!removeAccountCredentials(config.credentialsPath, accountId)) {
    throw new Error(`Slack account "${accountId}" is not configured in ${config.credentialsPath}`);
  }
  console.log(`Removed Slack account "${accountId}" from ${config.credentialsPath}`);
  const remaining = loadCredentials(config.credentialsPath).accounts.length;
  if (remaining === 0) {
    console.log(
      'No Slack accounts remain. Run "swkr stop" to stop a running daemon, or import an account before restarting.',
    );
  } else {
    console.log("Restart the daemon (swkr restart) if it is running to disconnect this account.");
  }
}
