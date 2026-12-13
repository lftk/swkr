import { readFileSync } from "node:fs";
import { join } from "node:path";
import runtime from "../package.json";

const root = join(import.meta.dir, "..");

export function thirdPartyNotices(): string {
  if (runtime.packageManager !== "bun@" + Bun.version) {
    throw new Error("Build with " + runtime.packageManager + " to match the bundled Bun notices.");
  }
  const sections = [
    "# Third-party notices",
    "## Bun " + Bun.version,
    "Source and upstream license information: https://github.com/oven-sh/bun/blob/" +
      Bun.revision +
      "/LICENSE.md",
    readFileSync(join(root, "docs/licenses", "bun-" + Bun.version + ".md"), "utf8").trim(),
  ];

  for (const name of Object.keys(runtime.dependencies).sort()) {
    const dir = join(root, "node_modules", name);
    const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const license = readFileSync(join(dir, name === "valibot" ? "LICENSE.md" : "LICENSE"), "utf8");
    sections.push("## " + name + " " + version, license.trim().replaceAll("\r\n", "\n"));
  }
  return sections.join("\n\n") + "\n";
}
