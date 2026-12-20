/**
 * __tests__/helpers/specifier.ts — the one way every import guard reads an import specifier
 * (platform TASK-235 R2, review B-H2)
 *
 * TypeScript and Next resolve `@/x` by substituting the tsconfig path and then normalising it, so
 * `@/platform/voice/../voice/canonical-wav`, `@/platform//voice/./canonical-wav.js` and
 * `@/platform/voice/canonical-wav/index` all name one module. A guard that compared the text after
 * `@/` (or normalised only relative specifiers) was blind to every such spelling: a route could
 * import a provider or a mint "only the registry may import" and stay green. Every guard that asks
 * "who imports X" therefore reads specifiers through this file, and
 * __tests__/import-specifier-oracle.test.ts holds its answer equal to the compiler's own
 * (`ts.resolveModuleName`) for every spelling (R3):
 *
 *   specifierPath(from, spec)   the repository-relative path a specifier names, normalised
 *                               (`..`, `.`, doubled slashes, slashes right after `@/`), or null
 *                               for a package; a path that leaves the repository keeps its
 *                               leading `../` and an absolute one its `/` (outsideRepository
 *                               says so; the guards refuse both)
 *   moduleKey(path)             that path without its extension (.ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/
 *                               .cts) and without a trailing `/index` — every spelling of one
 *                               module compares equal
 *   resolveFile(from, spec, exists)
 *                               the file it names, as the compiler maps extensions (a `.js`
 *                               spelling names the `.ts` source, `.mjs` the `.mts`; none tries
 *                               .ts/.tsx/.js/.jsx), then index files; null when nothing exists
 */

import { existsSync } from "fs";
import { join, posix, relative, sep } from "path";
import ts from "typescript";

/** This repository's root (the helpers live in __tests__/helpers/). */
export const REPO_ROOT =
  typeof __dirname === "string" ? join(__dirname, "..", "..") : process.cwd();

const resolvers = new Map<
  string,
  { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache }
>();

/** The compiler's options and a resolution cache for a repository root (its tsconfig.json). */
function resolverFor(root: string) {
  let r = resolvers.get(root);
  if (!r) {
    const file = join(root, "tsconfig.json");
    const options = existsSync(file)
      ? ts.parseJsonConfigFileContent(
          ts.readConfigFile(file, ts.sys.readFile).config,
          ts.sys,
          root
        ).options
      : {};
    r = { options, cache: ts.createModuleResolutionCache(root, (f) => f, options) };
    resolvers.set(root, r);
  }
  return r;
}

/**
 * The file the compiler itself resolves `spec` to from `from` (R4, review R3-A M-3: the guards key
 * modules by `ts.resolveModuleName`'s own answer, not a re-implementation of it): a
 * repository-relative path, "outside" when it lies outside `root`, or null when the compiler
 * resolves nothing there (or a package).
 */
export function compilerResolve(
  from: string,
  spec: string,
  root: string = REPO_ROOT
): string | "outside" | null {
  const { options, cache } = resolverFor(root);
  const r = ts.resolveModuleName(
    spec,
    join(root, from),
    options,
    ts.sys,
    cache
  ).resolvedModule;
  if (!r || r.isExternalLibraryImport) return null;
  const rel = relative(root, r.resolvedFileName).split(sep).join("/");
  return rel.startsWith("../") || rel.startsWith("/") ? "outside" : rel;
}

const EXT = /\.[cm]?[jt]sx?$/;

/** True when a normalised path leaves the repository. */
export const outsideRepository = (p: string): boolean =>
  p === ".." || p.startsWith("../") || p.startsWith("/") || /^[a-z]:/i.test(p);

/**
 * The repository-relative, normalised path a specifier names; null for a package. An absolute
 * specifier keeps its `/` (outsideRepository: refused by E6 and G12, R4).
 */
export function specifierPath(from: string, spec: string): string | null {
  let p: string;
  if (spec.startsWith("/")) return posix.normalize(spec.split("\\").join("/"));
  // `@//x`, `@///x`, `@/\\x`: the compiler substitutes the path and normalises, so every slash
  // after the alias is dropped (R3, reviews R2-A NF-2 / R2-B H1).
  if (spec.startsWith("@/")) p = spec.slice(2).replace(/^[\\/]+/, "");
  else if (
    spec === "." ||
    spec === ".." ||
    spec.startsWith("./") ||
    spec.startsWith("../")
  )
    p = posix.join(posix.dirname(from.split("\\").join("/")), spec);
  else return null;
  p = posix.normalize(
    p
      .split("\\")
      .join("/")
      .replace(/\/{2,}/g, "/")
  );
  if (p.startsWith("./")) p = p.slice(2);
  return p.replace(/\/$/, "");
}

/** A path without its extension or a trailing /index: one key per module. */
export const moduleKey = (path: string): string =>
  path.replace(EXT, "").replace(/\/index$/, "");

/** The files an extension (or none) may name, in the compiler's order. */
const EXTENSIONS_FOR: Readonly<Record<string, readonly string[]>> = {
  "": [".ts", ".tsx", ".js", ".jsx"],
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
  ".ts": [".ts"],
  ".tsx": [".tsx"],
  ".mts": [".mts"],
  ".cts": [".cts"],
};

/**
 * The repository file a specifier names (or null). The compiler's own resolution first (R4); only
 * when it resolves nothing — a file planted in a self-test, a JSON or style file the compiler does
 * not read — the textual rule below, against `exists`.
 */
export function resolveFile(
  from: string,
  spec: string,
  exists: (path: string) => boolean,
  root: string = REPO_ROOT
): string | null {
  const p = specifierPath(from, spec);
  if (p === null) return null;
  const c = compilerResolve(from, spec, root);
  if (c === "outside") return null;
  if (c !== null) return c;
  if (outsideRepository(p)) return null;
  const ext = EXT.exec(p)?.[0] ?? "";
  const bare = ext ? p.slice(0, -ext.length) : p;
  // As the compiler maps them: a `.js` spelling names the `.ts` source, `.mjs` the `.mts`, and so
  // on; no extension tries the source extensions. A trailing slash names a directory: only its
  // index.
  const files = /[\\/]$/.test(spec)
    ? []
    : (EXTENSIONS_FOR[ext] ?? []).map((e) => bare + e);
  const indexes = ["index.ts", "index.tsx", "index.js"].map((i) => `${p}/${i}`);
  for (const candidate of [...files, ...indexes]) {
    if (exists(candidate)) return candidate;
  }
  return null;
}
