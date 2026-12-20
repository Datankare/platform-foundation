/**
 * __tests__/outside-next-loaders.test.ts — every place that loads the platform's own TypeScript
 * outside the Next build is known, and its whole import graph is loaded by a test (TASK-240 R2, the
 * class of REVIEW-B H1)
 *
 * @guard a script, harness or page that loads repository TypeScript without Next — a module hook, a
 * transpiler call, Node's type stripping — that no test loads with its whole import graph
 *
 * TASK-240 added `@/platform/kernel/identity` to every module that marks a class, and the
 * browser-audio gate's page (e2e/audio/serve.mjs) resolved only the three voice modules' imports:
 * the page never became ready, and the Browser audio workflow would have failed on its first push.
 * Next resolves imports for the app; anything else that loads the code resolves them itself, so
 * each such loader is listed here with the test that loads its whole graph (a new import breaks
 * that test, not a workflow or an operator's command), and a loader that loads one file without
 * resolving imports names a file that imports nothing. Found by text in scripts/, e2e/, e2e-live/,
 * k6/, infra/, .github/workflows/, package.json and Dockerfile:
 *
 *   - `transpileModule(` — a transpiler call;
 *   - `run-ts.mjs` or `ts-paths-hook` — the repository's module hooks;
 *   - `--experimental-transform-types` / `--experimental-strip-types` — Node's own TypeScript;
 *   - `node … x.ts` (or `.mts`, `.cts`) — Node's own TypeScript with no flag: Node 24, which CI
 *     runs, strips types by default (R3, REVIEW-R2-B L3).
 *
 * Runs in every repository that takes the platform's tests: a loader listed here that the
 * repository does not have is skipped; a loader it has that is not listed fails.
 *
 * @jest-environment node
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";

const ROOT = join(__dirname, "..");
const PLACES = [
  "scripts",
  "e2e",
  "e2e-live",
  "k6",
  "infra",
  ".github/workflows",
  "package.json",
  "Dockerfile",
];
const LOADS =
  /transpileModule\(|run-ts\.mjs|ts-paths-hook|--experimental-(?:transform|strip)-types|\bnode\b[^\n]*?\s\S+\.[cm]?ts\b/;
/** Files that only test or describe the loaders, and load nothing themselves. */
const NOT_LOADERS = /(?:^|\/)__tests__\/|\.test\.|\.md$/;

type Loader =
  | { readonly graph: { readonly test: string; readonly name: string } }
  | { readonly single: readonly string[] };

/**
 * Every loader: the test that loads its whole graph (each import resolved as the loader resolves
 * it), or, for a loader that loads one file without resolving imports, the files it loads.
 */
const LOADERS: Readonly<Record<string, Loader>> = {
  "package.json": {
    graph: {
      test: "__tests__/build-settings-check.test.ts",
      name: "nothing set: passes (exit 0)",
    },
  },
  "scripts/run-ts.mjs": {
    graph: {
      test: "__tests__/build-settings-check.test.ts",
      name: "nothing set: passes (exit 0)",
    },
  },
  "scripts/check-build-settings.ts": {
    graph: {
      test: "__tests__/build-settings-check.test.ts",
      name: "nothing set: passes (exit 0)",
    },
  },
  "scripts/ts-paths-hook.mjs": {
    graph: {
      test: "__tests__/relink-identity-script.test.ts",
      name: "--help: the usage, exit 0 (the command's TypeScript loaded through the hook)",
    },
  },
  "scripts/relink-identity.mjs": {
    graph: {
      test: "__tests__/relink-identity-script.test.ts",
      name: "--help: the usage, exit 0 (the command's TypeScript loaded through the hook)",
    },
  },
  "e2e/audio/serve.mjs": {
    graph: {
      test: "e2e/audio/__tests__/browser-audio-gate.test.ts",
      name: "(TASK-240 R2, REVIEW-B H1) every import of every served module is in the page's import map and served",
    },
  },
  // sessionCookieName(): session-cookie.ts transpiled to CommonJS and required on its own.
  "scripts/canary-build-check.mjs": { single: ["platform/auth/session-cookie.ts"] },
};

/** Every file under the places, repository-relative with `/`. */
function placeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    if (!existsSync(abs)) return;
    if (statSync(abs).isFile()) {
      out.push(relative(root, abs).split(sep).join("/"));
      return;
    }
    for (const n of readdirSync(abs)) {
      if (n === "node_modules" || n === ".next") continue;
      walk(join(abs, n));
    }
  };
  for (const p of PLACES) walk(join(root, p));
  return out.sort();
}

/** The loaders in `root`, by the text that makes them one. */
export function loadersIn(root: string): string[] {
  return placeFiles(root).filter(
    (f) => !NOT_LOADERS.test(f) && LOADS.test(readFileSync(join(root, f), "utf8"))
  );
}

/** What a file imports at run time (type-only imports are gone once transpiled). */
function runtimeImports(source: string): string[] {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const sf = ts.createSourceFile(
    "m.js",
    js,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS
  );
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    )
      out.push(n.moduleSpecifier.text);
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    )
      out.push(n.arguments[0].text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Everything wrong with `root`'s loaders against `loaders`. */
export function loaderProblems(
  root: string,
  loaders: Readonly<Record<string, Loader>> = LOADERS
): string[] {
  const problems: string[] = [];
  for (const f of loadersIn(root)) {
    const entry = loaders[f];
    if (!entry) {
      problems.push(
        `${f} loads repository TypeScript outside the Next build: list it in __tests__/outside-next-loaders.test.ts with the test that loads its whole import graph`
      );
      continue;
    }
    if ("graph" in entry) {
      const test = join(root, entry.graph.test);
      if (!existsSync(test) || !readFileSync(test, "utf8").includes(entry.graph.name))
        problems.push(
          `${f}: its graph test "${entry.graph.name}" is not in ${entry.graph.test}`
        );
    } else {
      for (const one of entry.single) {
        const p = join(root, one);
        if (!existsSync(p)) {
          problems.push(`${f} loads ${one}, which is not there`);
          continue;
        }
        const imports = runtimeImports(readFileSync(p, "utf8"));
        if (imports.length > 0)
          problems.push(
            `${f} loads ${one} on its own, without resolving imports, but it imports ${imports.join(", ")}: resolve them there, or keep ${one} free of imports`
          );
      }
    }
  }
  return problems;
}

describe("loaders outside the Next build (TASK-240 R2)", () => {
  it("every loader is listed, its graph test exists, and a single-file load imports nothing", () => {
    expect(loaderProblems(ROOT)).toEqual([]);
  });

  it("the loaders this repository has are the ones found", () => {
    const found = loadersIn(ROOT);
    for (const f of Object.keys(LOADERS))
      if (existsSync(join(ROOT, f))) expect([f, found.includes(f)]).toEqual([f, true]);
  });

  describe("[self-test] each planted violation is reported", () => {
    let root: string;
    const plant = (files: Record<string, string>) => {
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
    };
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "loaders-"));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("[self-test] an unlisted loader, by each of the four signs", () => {
      plant({
        "scripts/a.mjs": "ts.transpileModule(src, {});\n",
        "e2e/b.mjs": 'import "./scripts/run-ts.mjs";\n',
        ".github/workflows/c.yml": "run: node --experimental-strip-types x.ts\n",
        "scripts/__tests__/d.test.ts": "ts.transpileModule(x)\n",
        ".github/workflows/e.yml": "run: node scripts/x.ts\n",
        "package.json": '{ "scripts": { "f": "node ./scripts/f.mts --flag" } }\n',
        "infra/g.sh": "node scripts/g.tsx\nnodemon x.ts\n",
      });
      const text = loaderProblems(root, {}).join("\n");
      // BECAUSE: before R2 nothing listed the loaders; serve.mjs's page broke unseen.
      expect(text).toMatch(
        /scripts\/a\.mjs loads repository TypeScript outside the Next build/
      );
      expect(text).toMatch(/e2e\/b\.mjs loads repository TypeScript/);
      expect(text).toMatch(/\.github\/workflows\/c\.yml loads repository TypeScript/);
      expect(text).not.toMatch(/d\.test\.ts/);
      // BECAUSE (REVIEW-R2-B L3): R2 read Node's TypeScript by its flags only; Node 24 needs none.
      expect(text).toMatch(/\.github\/workflows\/e\.yml loads repository TypeScript/);
      expect(text).toMatch(/package\.json loads repository TypeScript/);
      // A .tsx file Node does not strip, and a command other than node: not a loader by this sign.
      expect(text).not.toMatch(/infra\/g\.sh/);
    });

    it("[self-test] a graph test that is not there, and a single file that imports something", () => {
      plant({
        "scripts/a.mjs": "ts.transpileModule(src, {});\n",
        "scripts/b.mjs": "ts.transpileModule(src, {});\n",
        "platform/x/one.ts":
          'import { y } from "@/platform/kernel/identity";\nimport type { T } from "z";\nexport const x: T = y;\n',
        "platform/x/clean.ts":
          'import type { T } from "z";\nexport const x = 1 as unknown as T;\n',
        "__tests__/g.test.ts": 'it("loads it", () => {});\n',
      });
      const text = loaderProblems(root, {
        "scripts/a.mjs": { graph: { test: "__tests__/g.test.ts", name: "loads it all" } },
        "scripts/b.mjs": { single: ["platform/x/one.ts", "platform/x/clean.ts"] },
      }).join("\n");
      expect(text).toMatch(
        /scripts\/a\.mjs: its graph test "loads it all" is not in __tests__\/g\.test\.ts/
      );
      expect(text).toMatch(
        /scripts\/b\.mjs loads platform\/x\/one\.ts on its own, without resolving imports, but it imports @\/platform\/kernel\/identity/
      );
      // A type-only import is gone at run time.
      expect(text).not.toMatch(/clean\.ts/);
    });
  });
});
