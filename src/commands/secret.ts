import type { SwkrConfig } from "../config.ts";
import { DaemonIpcClient } from "../daemon/ipc-client.ts";
import type { SlackWorkersRepository } from "../storage/repository.ts";
import { loadWorkerConfig } from "../worker-config.ts";
import type { CommandArgs } from "./args.ts";
import { readSecret } from "./auth-input.ts";
import { assertDaemonMatchesLocal } from "./daemon.ts";

export async function runSecretCommand(
  { name, args: [key], flags }: CommandArgs,
  config: SwkrConfig,
  withRepo: <T>(fn: (repo: SlackWorkersRepository) => Promise<T> | T) => Promise<T>,
): Promise<void> {
  const workerName = flags.get("--worker") ?? loadWorkerConfig(process.cwd())?.name;
  if (!workerName) throw new Error("Specify --worker <name> or run inside a named Worker project.");

  if (name === "secret put" || name === "secret delete") {
    await assertDaemonMatchesLocal(new DaemonIpcClient(config.socketPath), config);
  }

  await withRepo(async (repo) => {
    if (name === "secret list") {
      const keys = repo.secrets.listKeys(workerName);
      if (keys.length === 0) {
        console.log(`No secrets configured for Worker "${workerName}".`);
        return;
      }
      console.log(`Secrets for Worker "${workerName}":`);
      for (const item of keys) {
        console.log(`  - ${item.key} (updated ${new Date(item.updatedAt).toISOString()})`);
      }
      return;
    }

    if (!key) throw new Error("Missing secret key");
    if (name === "secret put") {
      const input = await readSecret(workerName, key);
      if (input === null) {
        console.error("Secret entry cancelled.");
        process.exitCode = 130;
        return;
      }
      const value = input.replace(/\r?\n$/, "");
      if (!value) {
        console.error("Secret value cannot be empty.");
        process.exit(1);
      }
      repo.secrets.set(workerName, key, value);
      console.log(`Saved secret "${key}" for Worker "${workerName}".`);
      return;
    }

    if (name === "secret delete") {
      if (!repo.secrets.delete(workerName, key)) {
        console.error(`Secret "${key}" not found for Worker "${workerName}".`);
        process.exit(1);
      }
      console.log(`Deleted secret "${key}" for Worker "${workerName}".`);
      return;
    }

    throw new Error("Unknown command: " + name);
  });
  if (!process.exitCode && (name === "secret put" || name === "secret delete")) {
    console.log(
      `Running Workers pick up secret changes via "swkr reload ${workerName}", reinstallation, or daemon restart.`,
    );
  }
}
