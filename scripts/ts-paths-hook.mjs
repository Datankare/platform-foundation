/**
 * scripts/ts-paths-hook.mjs — lets an operator script run the platform's own TypeScript in Node
 * (TASK-174), with no build step and no dependency
 *
 * Node runs TypeScript with --experimental-transform-types (Node ≥ 22.7); this resolve hook adds
 * what the code base's imports need beyond it: the `@/` alias (the repository root, as in
 * tsconfig.json) and extensionless relative imports (`./x` → `./x.ts`, or `./x/index.ts`).
 * `server-only` (Next's marker that a module never reaches a browser bundle; TASK-241,
 * platform/providers/secrets.ts) resolves to an empty module: plain Node is a server, and the
 * package is Next's compiled copy, not a top-level one. Everything else resolves as Node resolves
 * it. Registered by scripts/relink-identity.mjs.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let root = "";

/** Told the repository root by the script that registers the hook. */
export function initialize(data) {
  root = data.root;
}

function file(base) {
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** An empty ES module, for `server-only`. */
export const SERVER_ONLY_URL = "data:text/javascript,export%20%7B%7D%3B";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") {
    return { url: SERVER_ONLY_URL, shortCircuit: true, format: "module" };
  }
  let base = null;
  if (specifier.startsWith("@/")) base = join(root, specifier.slice(2));
  else if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    context.parentURL?.startsWith("file:")
  )
    base = join(dirname(fileURLToPath(context.parentURL)), specifier);
  if (base) {
    const found = file(base);
    if (found) {
      return {
        url: pathToFileURL(found).href,
        shortCircuit: true,
        ...(found.endsWith(".ts") ? { format: "module-typescript" } : {}),
      };
    }
  }
  return nextResolve(specifier, context);
}
