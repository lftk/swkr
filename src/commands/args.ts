import {
  Command as CommanderCommand,
  CommanderError,
  InvalidArgumentError,
  Option,
} from "commander";
import { isValidWorkerName, WORKER_NAME_HINT } from "../sdk/index.ts";
import { curlInstructions } from "./auth-input.ts";

const options = {
  "--account": ["<id>", "Select an account for this command."],
  "--worker": ["<name>", "Override the Worker name from the current project."],
  "--name": ["<name>", "Set the Worker name."],
  "--start": ["", "Start the daemon if needed and verify activation."],
  "--purge": ["", "Also delete retained KV, database, secrets and logs."],
  "--verbose": ["", "Include installation details, account errors and timers."],
  "--limit": ["<N>", "Show up to N recent logs (default 20)."],
  "--follow": ["", "Stream new logs after the initial results."],
  "--port": ["<port>", "Override the local HTTP server port (0 for ephemeral)."],
  "--json": ["", "Output machine-readable JSON."],
} as const;

type Flag = keyof typeof options;

interface CommandSpec {
  name: string;
  description: string;
  args?: string[];
  flags?: Flag[];
  help?: string;
}

const groups: Record<string, CommandSpec[]> = {
  Authentication: [
    {
      name: "auth import",
      description: "Import a Slack account from a browser cURL request.",
      flags: ["--account"],
      help: [
        curlInstructions,
        "Run swkr auth import, then paste the command at the prompt and press Enter.",
        "",
        "  swkr auth import --account work",
        "  swkr auth import --account work < request.curl",
      ].join("\n"),
    },
    {
      name: "auth status",
      description: "Verify configured credentials with Slack.",
      flags: ["--json"],
    },
    {
      name: "auth remove",
      description: "Remove a configured Slack account from local credentials.",
      args: ["<account>"],
    },
  ],
  "ChatGPT subscription": [
    { name: "openai login", description: "Sign in with ChatGPT in a browser.", flags: ["--account"] },
    { name: "openai status", description: "List local ChatGPT sessions.", flags: ["--json"] },
    { name: "openai models", description: "List available ChatGPT models.", flags: ["--account"] },
    { name: "openai logout", description: "Sign out of ChatGPT.", flags: ["--account"] },
  ],
  Development: [
    { name: "new", description: "Create a Worker project.", args: ["<dir>"], flags: ["--name"] },
    {
      name: "dev",
      description: "Run with hot reload using the daemon's live Slack connections.",
      args: ["[dir|file]"],
      flags: ["--port"],
    },
    {
      name: "install",
      description: "Bundle and install a Worker, replacing any existing copy.",
      args: ["[dir|file]"],
      flags: ["--name", "--start"],
    },
  ],
  Workers: [
    {
      name: "enable",
      description: "Resume a Worker for future events.",
      args: ["[name]"],
    },
    {
      name: "disable",
      description: "Pause a Worker, retaining its timers.",
      args: ["[name]"],
    },
    {
      name: "reload",
      description: "Reload an installed Worker in the running daemon (picks up secret updates).",
      args: ["[name]"],
    },
    {
      name: "uninstall",
      description: "Uninstall a Worker, keeping KV, secrets and logs by default.",
      args: ["[name]"],
      flags: ["--purge"],
    },
    {
      name: "secret put",
      description: "Save a secret from stdin.",
      args: ["<key>"],
      flags: ["--worker"],
    },
    { name: "secret list", description: "List secret keys.", flags: ["--worker"] },
    {
      name: "secret delete",
      description: "Delete a secret.",
      args: ["<key>"],
      flags: ["--worker"],
    },
  ],
  Runtime: [
    { name: "start", description: "Start the daemon in the background." },
    {
      name: "restart",
      description: "Restart in the background.",
    },
    { name: "stop", description: "Gracefully stop the daemon." },
    {
      name: "status",
      description: "Show daemon, accounts and all installed Workers.",
      flags: ["--verbose", "--json"],
    },
    {
      name: "logs",
      description: "Show or stream Worker logs.",
      args: ["[worker]"],
      flags: ["--limit", "--follow"],
    },
    {
      name: "daemon",
      description: "Run in the foreground. Fail if already running.",
    },
  ],
};

const allCommands = Object.values(groups).flat();

function flagUsage(flag: Flag): string {
  if (flag === "--follow") return "-f|--follow";
  return [flag, options[flag][0]].filter(Boolean).join(" ");
}

function formatUsage(spec: CommandSpec): string {
  const flags = spec.flags?.map((flag) => "[" + flagUsage(flag) + "]");
  return ["swkr", spec.name, ...(spec.args ?? []), ...(flags ?? [])].join(" ");
}

function formatGroupedHelp(list: CommandSpec[]): string {
  if (list.length === 1) {
    const spec = list[0]!;
    const flags = spec.flags?.map((flag) => "  " + flagUsage(flag).padEnd(22) + options[flag][1]);
    return [
      "Usage: " + formatUsage(spec),
      spec.description,
      ...(flags?.length ? ["", ...flags] : []),
      ...(spec.help ? ["", spec.help] : []),
    ].join("\n");
  }
  const lines = ["swkr — Slack Workers CLI"];
  for (const [group, entries] of Object.entries(groups)) {
    const visible = entries.filter((c) => list.includes(c));
    if (!visible.length) continue;
    lines.push("", group);
    for (const cmd of visible)
      lines.push("  " + formatUsage(cmd).padEnd(61) + "  " + cmd.description);
  }
  if (list === allCommands) {
    lines.push(
      "",
      "  -h, --help     Show help for a command (e.g. swkr logs --help).",
      "  -v, --version  Show CLI version and build.",
      "  SWKR_HOME      Override the home directory (default ~/.swkr).",
    );
  }
  return lines.join("\n");
}

function isPositiveSafeInt(value: string): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function isValidPort(value: string): boolean {
  if (!/^\d+$/.test(value)) return false;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= 65535;
}

function buildCommanderOption(flag: Flag): Option {
  const [valuePlaceholder, description] = options[flag];
  const spec =
    flag === "--follow" ? "-f, --follow" : valuePlaceholder ? `${flag} ${valuePlaceholder}` : flag;
  const opt = new Option(spec, description);
  if (valuePlaceholder) {
    opt.argParser((value: string, prev: string | undefined) => {
      if (prev !== undefined) throw new InvalidArgumentError("Duplicate option: " + flag);
      if (!value.trim() || value.startsWith("-")) {
        throw new InvalidArgumentError("Missing " + flag + " value");
      }
      if (flag === "--limit" && !isPositiveSafeInt(value)) {
        throw new InvalidArgumentError("Expected a positive --limit");
      }
      if (flag === "--port" && !isValidPort(value)) {
        throw new InvalidArgumentError("Expected --port between 0 and 65535");
      }
      return value;
    });
  }
  return opt;
}

export interface CommandArgs {
  name: string;
  args: string[];
  flags: Map<Flag, string>;
}

export function parseCommand(argv: string[]): CommandArgs | { help: string } {
  if (argv.length === 0) return { help: formatGroupedHelp(allCommands) };

  let helpOut = "";
  let matched: CommandArgs | null = null;

  const program = new CommanderCommand("swkr")
    .exitOverride()
    .helpCommand(false)
    .allowExcessArguments(false)
    .configureOutput({
      writeOut: (str) => {
        helpOut += str;
      },
      writeErr: () => {},
    })
    .configureHelp({
      formatHelp: () => formatGroupedHelp(allCommands) + "\n",
    });

  const parentCommands = new Map<string, { cmd: CommanderCommand; specs: CommandSpec[] }>();

  for (const spec of allCommands) {
    const parts = spec.name.split(" ");
    let targetParent = program;
    let leafName = spec.name;

    if (parts.length === 2) {
      const [groupName, subName] = parts as [string, string];
      leafName = subName;
      let entry = parentCommands.get(groupName);
      if (!entry) {
        const specs: CommandSpec[] = [];
        const groupCmd = program
          .command(groupName)
          .exitOverride()
          .helpCommand(false)
          .allowExcessArguments(false)
          .configureOutput({
            writeOut: (str) => {
              helpOut += str;
            },
            writeErr: () => {},
          })
          .configureHelp({
            formatHelp: () => formatGroupedHelp(specs) + "\n",
          });
        entry = { cmd: groupCmd, specs };
        parentCommands.set(groupName, entry);
      }
      entry.specs.push(spec);
      targetParent = entry.cmd;
    }

    const cmd = targetParent
      .command(leafName)
      .description(spec.description)
      .exitOverride()
      .allowExcessArguments(false)
      .configureOutput({
        writeOut: (str) => {
          helpOut += str;
        },
        writeErr: () => {},
      })
      .configureHelp({
        formatHelp: () => formatGroupedHelp([spec]) + "\n",
      });

    for (const argSpec of spec.args ?? []) {
      cmd.argument(argSpec);
    }

    const seenFlags = new Set<Flag>();
    const optKeyToFlag = new Map<string, Flag>();

    for (const flag of spec.flags ?? []) {
      const opt = buildCommanderOption(flag);
      cmd.addOption(opt);
      const attrName = opt.attributeName();
      optKeyToFlag.set(attrName, flag);
      // Detect duplicate boolean options (e.g. `swkr logs -f --follow`).
      if (!options[flag][0]) {
        cmd.on("option:" + opt.name(), () => {
          if (seenFlags.has(flag)) {
            throw new Error("Duplicate option: " + flag);
          }
          seenFlags.add(flag);
        });
      }
    }

    cmd.action((...actionArgs: unknown[]) => {
      const cmdObj = actionArgs[actionArgs.length - 1] as CommanderCommand;
      const optsObj = cmdObj.opts<Record<string, unknown>>();
      const positionalCount = spec.args?.length ?? 0;
      const args: string[] = [];
      for (let i = 0; i < positionalCount; i++) {
        const val = actionArgs[i];
        if (typeof val === "string") {
          if (!val.trim()) throw new Error("Empty argument\nUsage: " + formatUsage(spec));
          args.push(val);
        }
      }

      const flags = new Map<Flag, string>();
      for (const [attrName, flag] of optKeyToFlag) {
        const val = optsObj[attrName];
        if (val === undefined || val === false) continue;
        flags.set(flag, typeof val === "string" ? val : "");
      }

      const params = spec.args ?? [];
      const worker =
        flags.get("--name") ??
        flags.get("--worker") ??
        (params[0] === "[name]" || params[0] === "[worker]" ? args[0] : undefined);
      if (worker !== undefined && !isValidWorkerName(worker)) {
        throw new Error(
          `Invalid Worker name: ${worker}. ${WORKER_NAME_HINT}\nUsage: ${formatUsage(spec)}`,
        );
      }
      matched = { name: spec.name, args, flags };
    });
  }

  try {
    program.parse(argv, { from: "user" });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === "commander.helpDisplayed") {
        return { help: helpOut.trimEnd() };
      }
      if (err.code === "commander.help") {
        // Group command invoked without a subcommand (e.g. `swkr secret`).
        throw new Error("Expected a subcommand.\n" + helpOut.trimEnd());
      }
      const message = err.message.replace(/^error:\s*/i, "").replace(/^unknown\b/, "Unknown");
      throw new Error(message);
    }
    throw err;
  }

  if (matched) return matched;
  return { help: (helpOut || formatGroupedHelp(allCommands)).trimEnd() };
}
