#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const { optionalDependencies } = require("../package.json");

const platform = process.platform + "-" + process.arch;
const pkg = "@lftk/swkr-" + platform;
if (!optionalDependencies[pkg]) {
  console.error(`swkr does not support ${platform}. Use macOS or Linux on x64 or arm64.`);
  process.exit(1);
}

let binary;
try {
  binary = require.resolve(pkg + "/bin/swkr");
} catch {
  console.error(
    `Missing ${pkg}. Reinstall @lftk/swkr with optional dependencies enabled (remove --omit=optional or use --include=optional).`,
  );
  process.exit(1);
}

const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });
const interrupt = () => child.kill("SIGINT");
const terminate = () => child.kill("SIGTERM");
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);

child.on("error", (error) => {
  console.error(`Cannot run ${binary}: ${error.message}`);
  process.exitCode = 1;
});
child.on("close", (code, signal) => {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
  if (signal) process.kill(process.pid, signal);
  else if (process.exitCode === undefined) process.exitCode = code ?? 1;
});
