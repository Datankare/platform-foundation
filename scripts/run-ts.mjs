/**
 * scripts/run-ts.mjs — run the repository's own TypeScript in plain Node, as a build step does
 * (TASK-235; DESIGN-56f2 §4.5)
 *
 *   node --import ./scripts/run-ts.mjs scripts/check-build-settings.ts
 *
 * Module customization hooks (Node.js documentation, "Module customization hooks" — OpenJS
 * Foundation): `resolve` maps the `@/` alias (the repository root, as tsconfig.json) and
 * extensionless relative imports to `.ts`/`.tsx` files; `load` transpiles each with the
 * repository's own `typescript` (`transpileModule`, which also drops type-only imports);
 * `server-only` resolves to an empty module (a script is a server; TASK-241). No type
 * check and no bundling: what runs is exactly the source. Any Node the repository supports
 * (package.json engines) — it relies on no type stripping of Node's own.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Imported with --import, this file registers itself; loaded again as the hooks module, it does
// not.
if (isMainThread) register(import.meta.url);

function file(base) {
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") {
    return {
      url: "data:text/javascript,export%20%7B%7D%3B",
      shortCircuit: true,
      format: "module",
    };
  }
  let base = null;
  if (specifier.startsWith("@/")) base = join(ROOT, specifier.slice(2));
  else if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith("file:")) {
    base = join(dirname(fileURLToPath(context.parentURL)), specifier);
  }
  const found = base ? file(base) : null;
  if (found) return { url: pathToFileURL(found).href, shortCircuit: true };
  return nextResolve(specifier, context);
}

let ts;
export async function load(url, context, nextLoad) {
  if (!/\.tsx?$/.test(url) || !url.startsWith("file:")) return nextLoad(url, context);
  ts ??= (await import("typescript")).default;
  const out = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
    fileName: fileURLToPath(url),
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
  });
  return { format: "module", source: out.outputText, shortCircuit: true };
}
