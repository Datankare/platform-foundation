/**
 * __tests__/import-specifier-oracle.test.ts — the import guards resolve a specifier exactly as the
 * compiler does (platform TASK-235 R3; reviews R2-A NF-2 / R2-B H1)
 *
 * @not-guard: checks the guards' shared resolver against the compiler over fixed spellings; it
 * reads the repository only to see which files exist, and scans no source for a violation
 *
 * Every import guard reads specifiers through __tests__/helpers/specifier.ts. Twice a spelling the
 * compiler resolves to a guarded module slipped past it (`@/a/../b` in round 1, `@//b` in round 2),
 * each time because the normaliser was checked against the spellings its author thought of. This
 * test checks it against the compiler itself: for every spelling below — the alias with one, two or
 * three slashes, `./` and `..` segments, doubled slashes, a backslash, every extension, a
 * directory's index, relative paths, and paths that leave the repository — the file
 * `ts.resolveModuleName` (with this repository's tsconfig) resolves to equals the file the shared
 * resolver gives, and the module key every guard compares equals that file's key. A specifier the
 * compiler resolves outside the repository, or not at all, is outside or unresolved for the guards
 * too (E6 refuses one that leaves the repository).
 */

import { existsSync, statSync } from "fs";
import { join, relative, sep } from "path";
import ts from "typescript";
import {
  moduleKey,
  outsideRepository,
  resolveFile,
  specifierPath,
} from "./helpers/specifier";
import { resolveSpecifier as scanKey } from "./helpers/audio-path-scan";
import { resolveSpecifier as graphFile } from "./helpers/import-graph";

const ROOT = join(__dirname, "..");
const cfg = ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile);
const OPTIONS = ts.parseJsonConfigFileContent(cfg.config, ts.sys, ROOT).options;

const exists = (rel: string) => {
  const abs = join(ROOT, rel);
  return existsSync(abs) && statSync(abs).isFile();
};

/** What the compiler resolves `spec` to from `from`: a repository path, "outside", or null. */
function compiler(from: string, spec: string): string | "outside" | null {
  const r = ts.resolveModuleName(spec, join(ROOT, from), OPTIONS, ts.sys);
  const file = r.resolvedModule?.resolvedFileName;
  if (!file) return null;
  const rel = relative(ROOT, file).split(sep).join("/");
  return rel.startsWith("../") || rel.startsWith("/") ? "outside" : rel;
}

const CANONICAL = "platform/voice/canonical-wav";
const FEATURES = "platform/features";

const ALIAS_SPELLINGS = [
  `@/${CANONICAL}`,
  `@//${CANONICAL}`,
  `@///${CANONICAL}`,
  `@///${CANONICAL}.js`,
  `@//platform//voice//canonical-wav`,
  `@/./${CANONICAL}`,
  `@/.//${CANONICAL}`,
  `@/a/../${CANONICAL}`,
  `@/platform/../${CANONICAL}`,
  `@/platform/voice/../voice/canonical-wav`,
  `@/platform/voice/./canonical-wav`,
  `@/${CANONICAL}.ts`,
  `@/${CANONICAL}.js`,
  `@/${CANONICAL}.mjs`,
  // R4 (review R3-A M-3): spellings the compiler also maps to a .ts source.
  `@/${CANONICAL}.jsx`,
  `@/${CANONICAL}.tsx`,
  `@/${FEATURES}/index.tsx`,
  `@/${FEATURES}/index.jsx`,
  // An absolute path into this repository (the compiler resolves it; G12 refuses the spelling).
  `${ROOT}/${CANONICAL}`,
  `${ROOT}/${FEATURES}/index.ts`,
  `@/${CANONICAL}/`,
  "@/\\" + CANONICAL,
  `@/${FEATURES}`,
  `@/${FEATURES}/`,
  `@/${FEATURES}/index`,
  `@/${FEATURES}/index.js`,
  `@//${FEATURES}/index.ts`,
  `@/../outside/${CANONICAL}`,
  `@//../outside/x`,
  `@/platform/voice/no-such-module`,
];

const FROM = ["app/api/x/route.ts", "lib/deep/x.ts", "platform/voice/x.ts"];

const relativeSpellings = (from: string): string[] => {
  const up = "../".repeat(from.split("/").length - 1);
  return [
    `${up}${CANONICAL}`,
    `${up}${CANONICAL}.js`,
    `${up}/${CANONICAL}`,
    `./${up}platform//voice/./canonical-wav`,
    `${up}platform/voice/../voice/canonical-wav`,
    `${up}${FEATURES}`,
    `${up}${FEATURES}/index`,
    `${up}../outside/x`,
  ];
};

describe("the import guards resolve every spelling as the compiler does (R3)", () => {
  const cases = FROM.flatMap((from) =>
    [...ALIAS_SPELLINGS, ...relativeSpellings(from)].map((spec) => [from, spec] as const)
  );

  it.each(cases)("from %s: %s", (from, spec) => {
    const want = compiler(from, spec);
    const ours = resolveFile(from, spec, exists);
    const path = specifierPath(from, spec);
    if (want === "outside") {
      // The compiler leaves the repository: the guards say so (and E6 refuses it).
      expect([spec, path !== null && outsideRepository(path)]).toEqual([spec, true]);
      expect(ours).toBeNull();
      return;
    }
    expect([spec, ours]).toEqual([spec, want]);
    if (want !== null) {
      // The key every "who imports X" guard compares, and the import graph's file.
      expect([spec, scanKey(from, spec)]).toEqual([spec, moduleKey(want)]);
      expect([spec, graphFile(from, spec)]).toEqual([spec, want]);
    }
  });

  it("what the compiler cannot place (a file planted in a self-test) is normalised the same way", () => {
    // No such file on disk: the compiler resolves nothing, and the guards' textual rule decides.
    const planted = "planted/voice/x.ts";
    const exists = (p: string) => p === planted;
    for (const spec of [
      "@/planted/voice/x",
      "@//planted/voice/x",
      "@///planted/voice/x.js",
      "@/./planted//voice/x",
      "@/planted/other/../voice/x",
      "../../planted/voice/./x",
    ])
      expect([spec, resolveFile("app/api/route.ts", spec, exists)]).toEqual([
        spec,
        planted,
      ]);
  });

  it("a path that is absolute once normalised is outside the repository (refused, never matched)", () => {
    for (const p of [
      "/platform/voice/canonical-wav",
      "C:/platform/x",
      "c:\\platform\\x",
      "..",
      "../x",
    ])
      expect([p, outsideRepository(p)]).toEqual([p, true]);
    for (const p of ["platform/voice/canonical-wav", "app/page.tsx", "a..b/c"])
      expect([p, outsideRepository(p)]).toEqual([p, false]);
  });

  it("the list covers the spellings that slipped past before (a regression list, not the oracle)", () => {
    const resolved = ALIAS_SPELLINGS.filter(
      (s) => compiler("app/api/x/route.ts", s) === `${CANONICAL}.ts`
    );
    for (const s of [
      `@//${CANONICAL}`,
      `@///${CANONICAL}.js`,
      `@/a/../${CANONICAL}`,
      `@/./${CANONICAL}`,
    ])
      expect(resolved).toContain(s);
  });
});
