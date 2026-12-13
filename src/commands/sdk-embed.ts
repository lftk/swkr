import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Evaluated at bundle/compile time via Bun import attribute `{ type: "macro" }`,
 * inlining the exact Worker SDK type definitions into the standalone binary.
 */
export function getEmbeddedSdkTypesSource(): string {
  return readFileSync(resolve(import.meta.dir, "../sdk/types.ts"), "utf8");
}
