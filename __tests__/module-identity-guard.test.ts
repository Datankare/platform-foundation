/**
 * __tests__/module-identity-guard.test.ts — one spelling, one file, for the compiler and the
 * bundler alike (platform TASK-235 R6, reviews R5-A H-1 / M-1 / M-4)
 *
 * The import guards key every module by the file the compiler resolves; that is the file the
 * production bundle loads only when Turbopack resolves the spelling the same way. Over every
 * tracked file: no source twins (a `.tsx` beside a `.ts`, an `x/index.*` beside an `x.*`), no
 * tracked symbolic links, no import or export named by a string, no wildcard ambient module — and
 * for every production module, Turbopack's extension order and the compiler resolve its spelling to
 * the same file, and a directory index's directory spelling too (R7B). See
 * __tests__/helpers/module-identity.ts.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nonSourceTwinFindings,
  packageJsonFindings,
  sourceBase,
  sourceTwinFindings,
  stringNameFindings,
  symlinkFindings,
  trackedEntries,
  trackedText,
  turbopackResolve,
  wildcardModuleFindings,
} from "./helpers/module-identity";
import { compilerResolve } from "./helpers/specifier";

const ROOT = join(__dirname, "..");
/**
 * Declared `x.js` + `x.d.ts` pairs (R6): a vendored package's index and the declaration it ships.
 * The compiler reads the declaration and the bundler the `.js`; both are tracked and the guards'
 * content scans read the `.js` (every tracked source is in scope).
 */
const DECLARED_PAIRS: Readonly<Record<string, string>> = {
  "vendor/deepmerge/index":
    "deepmerge, vendored (vendor/deepmerge/package.json, license.txt): its index.js and the index.d.ts it ships",
};
const ENTRIES = trackedEntries(ROOT);
const FILES = ENTRIES.filter((e) => e.mode !== "120000").map((e) => e.path);
const text = trackedText(ROOT);
const isTest = (f: string) =>
  f.includes("__tests__/") || f.includes("__mocks__/") || /\.test\.[cm]?[jt]sx?$/.test(f);
const SOURCES = FILES.filter((f) => sourceBase(f) !== null);
/** Production modules: what the app, its scripts and its configuration load, not tests or e2e. */
const PRODUCTION = SOURCES.filter((f) => !isTest(f) && !f.startsWith("e2e/"));

describe("one spelling, one file (R6, reviews R5-A H-1 / M-1 / M-4)", () => {
  it("finds the tracked sources (self-test)", () => {
    expect(SOURCES.length).toBeGreaterThan(100);
    expect(PRODUCTION).toContain("platform/security/client-plain.ts");
  });

  it("no two tracked files share a path but for a resolvable extension, and no x.* beside x/index.*", () => {
    expect(sourceTwinFindings(FILES, Object.keys(DECLARED_PAIRS))).toEqual([]);
  });

  it("no .json (or other non-source file) shares a module's or a directory index's spelling (R7, R6-A M-1)", () => {
    // Tests and their fixtures are not bundled; every other tracked file is in scope.
    expect(nonSourceTwinFindings(FILES.filter((f) => !isTest(f)))).toEqual([]);
  });

  it("no package.json inside the source tree names different files in its entry fields (R7, R6-A M-1)", () => {
    const packages = FILES.filter((f) => f.endsWith("package.json"));
    expect(packages).toContain("package.json");
    expect(packages.flatMap((f) => packageJsonFindings(f, text(f)))).toEqual([]);
  });

  it("no tracked file is a symbolic link", () => {
    expect(symlinkFindings(ENTRIES)).toEqual([]);
  });

  it("no production source names an import or export by a string", () => {
    expect(PRODUCTION.flatMap((f) => stringNameFindings(f, text(f)))).toEqual([]);
  });

  it("no tracked source declares a wildcard ambient module", () => {
    expect(SOURCES.flatMap((f) => wildcardModuleFindings(f, text(f)))).toEqual([]);
  });

  it("Turbopack's extension order and the compiler resolve every production module's spelling, and every directory index's directory spelling, to the same file", () => {
    const modules = PRODUCTION.filter(
      (f) => /\.[jt]sx?$/.test(f) && !f.endsWith(".d.ts")
    );
    expect(modules.length).toBeGreaterThan(100);
    // Each module's own spelling, and a directory index's directory spelling too (R7B, review R6-A
    // M-1: `@/lib/x` for lib/x/index.ts, where a package.json or a twin could differ).
    const differ = modules.flatMap((f) => {
      const base = sourceBase(f) ?? "";
      const specs = [
        `@/${base}`,
        ...(base.endsWith("/index") ? [`@/${base.slice(0, -6)}`] : []),
      ];
      return specs.flatMap((spec) => {
        const compiler = compilerResolve("app/page.tsx", spec, ROOT);
        const turbopack = turbopackResolve("app/page.tsx", spec, ROOT);
        // A declared pair's `.d.ts` is its `.js`'s declaration: the same module to both.
        const declared = DECLARED_PAIRS[base] !== undefined;
        const same =
          compiler === turbopack ||
          (declared && compiler === `${base}.d.ts` && turbopack === `${base}.js`);
        return same ? [] : [`${spec}: compiler ${compiler}, Turbopack ${turbopack}`];
      });
    });
    expect(differ).toEqual([]);
  });
});

describe("[self-test] one spelling, one file", () => {
  it("[self-test] the reviewer's twin: client-plain.tsx beside client-plain.ts, exported by a string", () => {
    const twin =
      'const f = <T,>(v: T, _k: readonly string[]): T => v;\nexport { f as "toClientPlain" };\n';
    expect(
      sourceTwinFindings([
        "platform/security/client-plain.ts",
        "platform/security/client-plain.tsx",
        "lib/a.ts",
      ])
    ).toEqual([
      "platform/security/client-plain.ts and platform/security/client-plain.tsx share platform/security/client-plain: the compiler and the bundler pick different ones",
    ]);
    expect(stringNameFindings("platform/security/client-plain.tsx", twin)).toEqual([
      'platform/security/client-plain.tsx: an export named by a string ("toClientPlain")',
    ]);
  });

  it("[self-test] every resolvable extension pairs, and a directory's index beside a file", () => {
    for (const e of [".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"])
      expect(sourceTwinFindings(["lib/x.ts", `lib/x${e}`])).toHaveLength(1);
    expect(sourceTwinFindings(["lib/x.ts", "lib/x/index.tsx"])).toEqual([
      "lib/x.ts beside lib/x/index.tsx: one spelling, two files",
    ]);
    expect(
      sourceTwinFindings(["lib/x.ts", "lib/y.ts", "lib/x.test.ts", "lib/x.json"])
    ).toEqual([]);
    // A declaration beside a `.js`: a twin, unless that pair is declared.
    expect(sourceTwinFindings(["lib/v.js", "lib/v.d.ts"])).toHaveLength(1);
    expect(sourceTwinFindings(["lib/v.js", "lib/v.d.ts"], ["lib/v"])).toEqual([]);
    expect(
      sourceTwinFindings(["lib/v.js", "lib/v.d.ts", "lib/v.ts"], ["lib/v"])
    ).toHaveLength(1);
  });

  it("[self-test] a tracked symbolic link, a string import, a wildcard module", () => {
    expect(
      symlinkFindings([
        { path: "lib/zlink.ts", mode: "120000" },
        { path: "lib/a.ts", mode: "100644" },
      ])
    ).toEqual(["lib/zlink.ts is a tracked symbolic link"]);
    expect(
      stringNameFindings("lib/b.ts", 'import { "x" as y } from "./a";\nexport { y };\n')
    ).toEqual(['lib/b.ts: an import named by a string ("x")']);
    expect(stringNameFindings("lib/c.ts", 'export * as "ns" from "./a";\n')).toEqual([
      'lib/c.ts: an export named by a string ("ns")',
    ]);
    expect(
      stringNameFindings(
        "lib/d.ts",
        "export { a as b };\nimport { c as d } from './c';\n"
      )
    ).toEqual([]);
    expect(wildcardModuleFindings("types/q.d.ts", 'declare module "*?x";\n')).toEqual([
      'types/q.d.ts: declare module "*?x" (a wildcard module)',
    ]);
    expect(wildcardModuleFindings("types/p.d.ts", 'declare module "pkg";\n')).toEqual([]);
  });

  it("[self-test] (R7, R6-A M-1) a .json beside a directory index, a package.json naming two files", () => {
    expect(
      nonSourceTwinFindings(["lib/zjson.json", "lib/zjson/index.ts", "lib/a.ts"])
    ).toEqual([
      "lib/zjson.json shares lib/zjson with a module: Turbopack can load it for that spelling while the compiler reads the module",
    ]);
    expect(nonSourceTwinFindings(["lib/b.json", "lib/b.ts"])).toHaveLength(1);
    expect(
      nonSourceTwinFindings([
        "lib/c.css",
        "lib/c/index.tsx",
        "lib/d.json",
        "app/page.module.css",
      ])
    ).toHaveLength(1);
    expect(nonSourceTwinFindings(["lib/e.json", "lib/f.ts", "README.md"])).toEqual([]);
    expect(
      packageJsonFindings(
        "lib/zpkg/package.json",
        JSON.stringify({
          types: "./typed.ts",
          main: "./shipped.js",
          browser: "./shipped.js",
        })
      )
    ).toEqual([
      "lib/zpkg/package.json names lib/zpkg/shipped, lib/zpkg/typed in its entry fields: the compiler and the bundler load different files",
    ]);
    expect(
      packageJsonFindings(
        "lib/zexp/package.json",
        JSON.stringify({ exports: { import: "./a.js", require: "./b.js" } })
      )
    ).toHaveLength(1);
    expect(
      packageJsonFindings(
        "vendor/v/package.json",
        JSON.stringify({ main: "index.js", types: "index.d.ts" })
      )
    ).toEqual([]);
    expect(
      packageJsonFindings("package.json", JSON.stringify({ main: "a", types: "b" }))
    ).toEqual([]);
  });

  it("[self-test] the oracle tells Turbopack's .tsx-first order from the compiler's .ts-first one", () => {
    const root = mkdtempSync(join(tmpdir(), "module-identity-"));
    try {
      mkdirSync(join(root, "lib"));
      mkdirSync(join(root, "app"));
      writeFileSync(
        join(root, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            module: "esnext",
            moduleResolution: "bundler",
            jsx: "react-jsx",
            allowJs: true,
            paths: { "@/*": ["./*"] },
          },
        })
      );
      writeFileSync(join(root, "app/page.tsx"), "export {};\n");
      writeFileSync(join(root, "lib/which.ts"), "export const which = 'ts';\n");
      writeFileSync(join(root, "lib/which.tsx"), "export const which = 'tsx';\n");
      expect(compilerResolve("app/page.tsx", "@/lib/which", root)).toBe("lib/which.ts");
      expect(turbopackResolve("app/page.tsx", "@/lib/which", root)).toBe("lib/which.tsx");
      expect(turbopackResolve("app/page.tsx", "@/lib/which?x", root)).toBeNull();
      // R7 (R6-A M-1): a directory's package.json entry, and a .json before a directory index.
      mkdirSync(join(root, "lib/zpkg"));
      writeFileSync(
        join(root, "lib/zpkg/package.json"),
        JSON.stringify({ types: "./typed.ts", main: "./shipped.js" })
      );
      writeFileSync(join(root, "lib/zpkg/typed.ts"), "export const m = 1;\n");
      writeFileSync(join(root, "lib/zpkg/shipped.js"), "export const m = 1;\n");
      expect(compilerResolve("app/page.tsx", "@/lib/zpkg", root)).toBe(
        "lib/zpkg/typed.ts"
      );
      expect(turbopackResolve("app/page.tsx", "@/lib/zpkg", root)).toBe(
        "lib/zpkg/shipped.js"
      );
      mkdirSync(join(root, "lib/zjson"));
      writeFileSync(join(root, "lib/zjson.json"), "{}\n");
      writeFileSync(join(root, "lib/zjson/index.ts"), "export default {};\n");
      expect(turbopackResolve("app/page.tsx", "@/lib/zjson", root)).toBe(
        "lib/zjson.json"
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
