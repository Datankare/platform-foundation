/**
 * __tests__/helpers/module-identity.ts — one spelling, one file, for the compiler and the bundler
 * alike (platform TASK-235 R6, reviews R5-A H-1 / M-1 / M-4)
 *
 * Every import guard keys a module by the file the compiler (`ts.resolveModuleName`) resolves a
 * specifier to. That is only the file the production bundle loads if the bundler resolves the same
 * spelling to the same file. Turbopack, `next build`'s default, tries `.tsx` before `.ts` (its
 * default resolveExtensions: .tsx, .ts, .jsx, .js, .mjs, .json); webpack tries `.js` first. A
 * `client-plain.tsx` beside `client-plain.ts` was therefore the compiler's `.ts` and the bundle's
 * `.tsx` — every guard green while the bundle shipped the twin (R5-A H-1). The rules here make the
 * two agree by construction, over every tracked file (`git ls-files`):
 *
 *   twins       no two tracked files share a path but for a resolvable source extension (.ts, .tsx,
 *               .js, .jsx, .mjs, .cjs, .mts, .cts; `x.d.ts` is a declaration, not a twin), and no
 *               `x.*` beside an `x/index.*`;
 *   symlinks    no tracked symbolic link (the compiler answers the link, a bundler the target);
 *   names       no string-literal name in an import or export (`export { f as "toClientPlain" }`):
 *               every guard reads names as identifiers;
 *   wildcards   no wildcard ambient module (`declare module "*?x"`), which would let a query or
 *               fragment spelling type-check (R5-A M-4; G12 refuses the spelling itself).
 *
 *   non-TS      no `.json` (or other file) whose path less its extension is a module's spelling
 *               or a directory index's (R7, R6-A M-1);
 *   packages    no package.json inside the source tree whose entry fields name different files
 *               (R7, R6-A M-1).
 *
 * `turbopackResolve` is Turbopack's order (extensions, then a directory's package.json entry, then
 * its index), so the oracle test can hold it equal to the compiler's answer for every guarded
 * module; __tests__/canary-build.outcome.test.ts holds the model itself to a real Turbopack build.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT, specifierPath } from "./specifier";

/** The extensions a bundler or the compiler resolves an extensionless spelling to. */
export const RESOLVABLE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
] as const;

/** Turbopack's default resolveExtensions, in its order (Next 16's turbopack.md). */
export const TURBOPACK_EXTENSIONS = [
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".json",
] as const;

export interface TrackedEntry {
  readonly path: string;
  /** git's mode: 100644 / 100755 a file, 120000 a symbolic link. */
  readonly mode: string;
}

/** Every tracked path and its mode (`git ls-files -s`). */
export function trackedEntries(root: string = REPO_ROOT): TrackedEntry[] {
  return execFileSync("git", ["ls-files", "-s", "-z"], { cwd: root, maxBuffer: 64 << 20 })
    .toString("utf8")
    .split("\0")
    .filter((l) => l !== "")
    .map((l) => {
      const [meta, path] = l.split("\t");
      return { mode: meta.split(" ")[0], path };
    });
}

/**
 * A path without its resolvable extension, or null when it has none. A `.d.ts` is stripped too: a
 * declaration beside a `.js` is what the compiler resolves (and the guards read) while the bundler
 * loads the `.js` — a twin unless the pair is declared (a vendored package's own declaration).
 */
export function sourceBase(path: string): string | null {
  for (const e of [".d.ts", ...RESOLVABLE_EXTENSIONS].sort(
    (a, b) => b.length - a.length
  )) {
    if (path.endsWith(e)) return path.slice(0, -e.length);
  }
  return null;
}

/**
 * Files that differ only in a resolvable extension, and an `x.*` beside an `x/index.*`. `declared`
 * names the bases whose `x.js` + `x.d.ts` pair is a vendored package's own declaration (each with
 * its reason, in the guard test): those two, and only those two, pass.
 */
export function sourceTwinFindings(
  paths: readonly string[],
  declared: readonly string[] = []
): string[] {
  const byBase = new Map<string, string[]>();
  for (const p of paths) {
    const base = sourceBase(p);
    if (base === null) continue;
    byBase.set(base, [...(byBase.get(base) ?? []), p]);
  }
  const out: string[] = [];
  for (const [base, files] of [...byBase].sort(([a], [b]) => a.localeCompare(b))) {
    const declaredPair =
      declared.includes(base) &&
      files.length === 2 &&
      files.includes(`${base}.d.ts`) &&
      files.includes(`${base}.js`);
    if (files.length > 1 && !declaredPair)
      out.push(
        `${files.sort().join(" and ")} share ${base}: the compiler and the bundler pick different ones`
      );
    if (base.endsWith("/index")) {
      const beside = byBase.get(base.slice(0, -"/index".length));
      if (beside)
        out.push(
          `${beside.sort().join(", ")} beside ${files.sort().join(", ")}: one spelling, two files`
        );
    }
  }
  return out;
}

/**
 * Files that are not TypeScript or JavaScript sources (a `.json`, or any other extension) whose
 * path less its extension is a source module's spelling or a directory index's (R7, review R6-A
 * M-1): Turbopack resolves an extensionless spelling to `x.json` (its extension list ends with
 * `.json`) before `x/index.ts`, which the compiler picks — `lib/zjson.json` beside
 * `lib/zjson/index.ts` ships the JSON while every guard reads the index.
 */
export function nonSourceTwinFindings(paths: readonly string[]): string[] {
  const modules = new Set<string>();
  for (const p of paths) {
    const base = sourceBase(p);
    if (base === null) continue;
    modules.add(base);
    if (base.endsWith("/index")) modules.add(base.slice(0, -"/index".length));
  }
  const out: string[] = [];
  for (const p of paths) {
    if (sourceBase(p) !== null) continue;
    const name = p.slice(p.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    if (dot <= 0) continue;
    const base = p.slice(0, p.length - (name.length - dot));
    if (modules.has(base))
      out.push(
        `${p} shares ${base} with a module: Turbopack can load it for that spelling while the compiler reads the module`
      );
  }
  return out.sort();
}

/** The fields of a package.json that name the file a directory spelling resolves to. */
const ENTRY_FIELDS = [
  "types",
  "typings",
  "main",
  "module",
  "browser",
  "exports",
] as const;

/** Every file a package.json entry field names (strings, nested `exports` conditions included). */
function entryFiles(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object")
    return Object.values(value as Record<string, unknown>).flatMap(entryFiles);
  return [];
}

/**
 * A package.json inside the source tree (not the repository's own, not node_modules) whose entry
 * fields name different modules (R7, review R6-A M-1): the compiler follows `types`, Turbopack
 * `browser`/`module`/`main` — `{"types":"./typed.ts","main":"./shipped.js"}` ships shipped.js while
 * every guard reads typed.ts. A `.js` and its own `.d.ts` are one module.
 */
export function packageJsonFindings(file: string, text: string): string[] {
  if (
    file === "package.json" ||
    !file.endsWith("/package.json") ||
    file.includes("node_modules/")
  )
    return [];
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return [`${file} does not parse`];
  }
  const dir = file.slice(0, -"package.json".length);
  const named = new Set(
    ENTRY_FIELDS.flatMap((f) => entryFiles(pkg[f])).map((f) => {
      const rel = `${dir}${f.replace(/^\.\//, "")}`;
      return sourceBase(rel) ?? rel;
    })
  );
  return named.size > 1
    ? [
        `${file} names ${[...named].sort().join(", ")} in its entry fields: the compiler and the bundler load different files`,
      ]
    : [];
}

/** Tracked symbolic links (the compiler answers the link's path, a bundler its target). */
export const symlinkFindings = (entries: readonly TrackedEntry[]): string[] =>
  entries
    .filter((e) => e.mode === "120000")
    .map((e) => `${e.path} is a tracked symbolic link`);

const parse = (file: string, text: string) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** String-literal names in imports and exports (`export { f as "x" }`, `import { "x" as y }`). */
export function stringNameFindings(file: string, text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isExportSpecifier(n) || ts.isImportSpecifier(n)) {
      for (const name of [n.name, n.propertyName]) {
        if (name && ts.isStringLiteral(name))
          out.push(
            `${file}: ${ts.isExportSpecifier(n) ? "an export" : "an import"} named by a string ("${name.text}")`
          );
      }
    } else if (ts.isNamespaceExport(n) && ts.isStringLiteral(n.name)) {
      out.push(`${file}: an export named by a string ("${n.name.text}")`);
    }
    ts.forEachChild(n, visit);
  };
  visit(parse(file, text));
  return out;
}

/** Ambient module declarations whose name is a wildcard pattern (`declare module "*?x"`). */
export function wildcardModuleFindings(file: string, text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isModuleDeclaration(n) &&
      ts.isStringLiteral(n.name) &&
      n.name.text.includes("*")
    )
      out.push(`${file}: declare module "${n.name.text}" (a wildcard module)`);
    ts.forEachChild(n, visit);
  };
  visit(parse(file, text));
  return out;
}

/**
 * The file Turbopack resolves an extensionless relative or `@/` spelling to: the first of
 * `base + ext` in its order, then `base/index + ext`. Null when nothing exists, or for a spelling
 * with an extension, a query or a package (the oracle compares extensionless spellings).
 */
export function turbopackResolve(
  from: string,
  spec: string,
  root: string = REPO_ROOT
): string | null {
  if (/[?#]/.test(spec)) return null;
  const base = specifierPath(from, spec);
  if (base === null || base.startsWith("../") || base.startsWith("/")) return null;
  const isFile = (p: string) =>
    existsSync(join(root, p)) && statSync(join(root, p)).isFile();
  for (const e of TURBOPACK_EXTENSIONS) if (isFile(base + e)) return base + e;
  // A directory with a package.json: its entry field (R7, review R6-A M-1 — Turbopack follows
  // `browser`, `module`, then `main`; the compiler `types`).
  if (isFile(`${base}/package.json`)) {
    const pkg = JSON.parse(
      readFileSync(join(root, base, "package.json"), "utf8")
    ) as Record<string, unknown>;
    for (const field of ["browser", "module", "main"]) {
      const entry = pkg[field];
      if (typeof entry !== "string") continue;
      const target = join(base, entry).replace(/\\/g, "/");
      if (isFile(target)) return target;
      for (const e of TURBOPACK_EXTENSIONS) if (isFile(target + e)) return target + e;
    }
  }
  for (const e of TURBOPACK_EXTENSIONS)
    if (isFile(`${base}/index${e}`)) return `${base}/index${e}`;
  return null;
}

/** A tracked file's text (for the rules above). */
export const trackedText = (root: string) => (rel: string) =>
  readFileSync(join(root, rel), "utf8");

/**
 * The production sources among `paths` (R6, review R5-A M-1): every tracked file with a resolvable
 * extension — any directory, the root and games/ included, JavaScript as well as TypeScript —
 * except tests, Jest mocks, the browser journeys (e2e/) and docs. The client-scope walk and the
 * server-read importer rule read this, so a wrapper in games/, at the root or in a `.js` file is
 * seen.
 */
export function productionSourceScope(paths: readonly string[]): string[] {
  return paths.filter(
    (f) =>
      sourceBase(f) !== null &&
      !f.endsWith(".d.ts") &&
      !f.includes("__tests__/") &&
      !f.includes("__mocks__/") &&
      !/\.test\.[cm]?[jt]sx?$/.test(f) &&
      !f.startsWith("e2e/") &&
      !f.startsWith("e2e-live/") &&
      !f.startsWith("docs/")
  );
}

/** The tracked production sources of a repository (regular files only; symlinks are refused). */
export const trackedProductionSources = (root: string = REPO_ROOT): string[] =>
  productionSourceScope(
    trackedEntries(root)
      .filter((e) => e.mode !== "120000")
      .map((e) => e.path)
  );
