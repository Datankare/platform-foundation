/**
 * __tests__/secret-one-reader.test.ts — a secret setting is read by one file only, the process
 * environment is reached only by a static name, and no server action exists unreviewed (TASK-241,
 * ADR-063 C2/C3; DESIGN 56g v2 §3.4, §2; round 3 M2, M3, L1)
 *
 * @guard a secret setting's name written as a literal, a setting read by a computed name, the
 * process environment (or `process` itself) used whole, in the app's code outside the environment
 * contract and platform/providers/secrets.ts; a server action ("use server") with no review row
 *
 * The secret settings are the environment contract's `secret: true` declarations and their
 * aliases: a finite list of names, not a pattern. In the app's code — every top-level code root of
 * the repository but those NOT_APP_CODE excludes with a reason (helpers/secret-scan.ts; tests
 * excluded) — parsed with TypeScript, this refuses:
 *
 *   - a string literal that IS one of the names (`"ANTHROPIC_API_KEY"`, `` `CRON_SECRET` ``) — a
 *     message that names a setting inside a longer text is not a read;
 *   - a property named after one (`process.env.X`, `env.X`, `settings.X`, `{ X: … }`), or
 *     destructured by its name (`const { X } = process.env`);
 *   - a read of an `env` by a computed key (`env[name]`);
 *   - `process.env` used other than by one static name (`process.env.NAME`) — passed on, spread,
 *     aliased, handed to `Object.*`, `Reflect.*` or `JSON.stringify`, destructured, read by any
 *     key — and `process` used as a value, reached through `globalThis`, or imported (round 3,
 *     M3); closed in round 4 (R3-L1): any property named `process`, the text `"process"`, the
 *     global object as a value, `eval` and `Function`, every test through casts, parentheses, `!`
 *     and `satisfies` (SCAN_EXCEPTIONS lists the two allowed, by exact count). A module that does
 *     any of these at load, before initProviders seals the store, would copy every secret. The
 *     app's code reaches the environment whole only through `deploymentSettings()` (secrets.ts), a
 *     view without the secrets.
 *
 * The two allowed files are the register (the contract declares the names) and the one reader
 * (secrets.ts). A bypass that slips past this still finds nothing after boot: initProviders empties
 * the environment of every secret (platform/providers/__tests__/secrets.test.ts).
 *
 * Server actions: none exist. One would be a new path from the server to a browser (DESIGN §2), so
 * a file with a `"use server"` directive fails until it has a row in SERVER_ACTIONS_REVIEWED.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import {
  CODE_FILE,
  NOT_APP_CODE,
  READERS,
  REQUIRED_ENTRIES,
  TEST_FILE,
  appCodeFiles,
  appRoots,
  codeRoots,
  hasServerAction,
  oneReaderProblems,
  SCAN_EXCEPTIONS,
  isReference,
  isStrykerSandbox,
  scanSource,
  secretNames,
  skipOuter,
  tsconfigRoots,
  withoutExceptions,
} from "./helpers/secret-scan";
import { withPlantedRoot } from "./helpers/plant-root";

const ROOT = join(__dirname, "..");
/** Files with a "use server" directive, each with its review. None today. */
const SERVER_ACTIONS_REVIEWED: Readonly<Record<string, string>> = {};

const NAMES = new Set(["PLANTED_SECRET", "PLANTED_ALIAS"]);
const lines = (text: string) =>
  scanSource("lib/planted.ts", text, NAMES).map((f) => [f.line, f.what]);
/** The two entries every scanned tree must hold. */
const ENTRIES = { "proxy.ts": "export {};\n", "instrumentation.ts": "export {};\n" };

describe("one reader of the secrets (TASK-241, DESIGN §3.4)", () => {
  it("no file but the contract and secrets.ts names a secret setting or reaches the environment whole", () => {
    expect(oneReaderProblems(ROOT)).toStrictEqual([]);
  });

  it("the readers exist, and do what they are allowed for", () => {
    const names = secretNames();
    expect(names.size).toBeGreaterThanOrEqual(28);
    for (const f of Object.keys(READERS)) {
      const found = scanSource(f, readFileSync(join(ROOT, f), "utf8"), names);
      // The app's seam may declare none (platform-foundation ships it empty).
      if (f.endsWith("app-environment-contract.ts")) continue;
      expect([f, found.length > 0]).toEqual([f, true]);
    }
    expect(appCodeFiles(ROOT).length).toBeGreaterThan(300);
  });

  it("checks every name and alias the contract marks secret, and only those", () => {
    const names = secretNames();
    for (const n of [
      "ANTHROPIC_API_KEY",
      "GUEST_TOKEN_SECRET",
      "SENTRY_DSN",
      "VALKEY_URL",
    ]) {
      expect([n, names.has(n)]).toEqual([n, true]);
    }
    for (const n of ["CACHE_PROVIDER", "VALKEY_CA_CERT", "DATABASE_SSL_CA", "NODE_ENV"]) {
      expect([n, names.has(n)]).toEqual([n, false]);
    }
  });

  it("[self-test] reports every planted read of a secret's name, and no message that names one", () => {
    const planted = [
      "const a = process.env.PLANTED_SECRET;",
      'const b = process.env["PLANTED_SECRET"];',
      "const c = env.PLANTED_ALIAS;",
      "const d = getSetting(`PLANTED_SECRET`);",
      "const e = { PLANTED_SECRET: 1 };",
      "const f = env[name];",
      "const g = options.env[key];",
      "const h = env[`X_${y}`];",
      "const { PLANTED_SECRET } = process.env;",
      "const { PLANTED_ALIAS: renamed } = env;",
      'const k = { "PLANTED_SECRET": 1 };',
      "const l = { PLANTED_ALIAS };",
      "function m({ PLANTED_SECRET }: Settings) {}",
      // Not reads: a name inside a longer text, another setting, a literal key of another name.
      'throw new Error("PLANTED_SECRET is not set");',
      "const i = process.env.PUBLIC_SETTING;",
      'const j = env["PUBLIC_SETTING"];',
      "// process.env.PLANTED_SECRET in a comment",
      "const n = { OTHER: 1, [k]: 2 };",
      "const { OTHER, [k]: v } = settings;",
    ].join("\n");
    expect(lines(planted)).toStrictEqual([
      [1, "reads the secret setting PLANTED_SECRET as a property"],
      [2, "uses the whole process environment (process.env)"],
      [2, "names the secret setting PLANTED_SECRET"],
      [3, "reads the secret setting PLANTED_ALIAS as a property"],
      [4, "names the secret setting PLANTED_SECRET"],
      [5, "names the secret setting PLANTED_SECRET as a key"],
      [6, "reads a setting by a computed name (env[name])"],
      [7, "reads a setting by a computed name (options.env[key])"],
      [8, "reads a setting by a computed name (env[`X_${y}`])"],
      [9, "destructures the secret setting PLANTED_SECRET"],
      [9, "uses the whole process environment (process.env)"],
      [10, "destructures the secret setting PLANTED_ALIAS"],
      [11, "names the secret setting PLANTED_SECRET as a key"],
      [11, "names the secret setting PLANTED_SECRET"],
      [12, "names the secret setting PLANTED_ALIAS as a key"],
      [13, "destructures the secret setting PLANTED_SECRET"],
    ]);
    const all = scanSource("lib/planted.ts", planted, NAMES);
    expect(all).toHaveLength(16);
    expect(all.every((f) => f.file === "lib/planted.ts")).toBe(true);
  });

  it("[self-test] round 3 M3: every whole-environment form the review planted, and more, is reported", () => {
    const planted = [
      'const e = process.env; e["PLANTED" + "_SECRET"];',
      "Object.entries(process.env);",
      "Reflect.get(process.env, k);",
      "const copy = { ...process.env };",
      "JSON.stringify(process.env);",
      "const { env: renamed } = process; renamed[k];",
      '(process as any)["env"][k];',
      "Object.getOwnPropertyDescriptor(process.env, k);",
      "process.env?.[k];",
      "Object.keys(process.env);",
      "const { ...rest } = process.env;",
      "const p = process;",
      "globalThis.process.env.X;",
      'globalThis["process"].env.X;',
      'import { env } from "node:process";',
      'const q = require("process");',
      "function f(env = process.env) {}",
      "use(process);",
      "const { process: proc } = globalThis;",
      "const { [k]: picked } = process.env;",
      "x = process.env;",
      'const v = await import("process");',
      "window.process;",
      'export { env } from "process";',
      "global.process.env.X;",
      "self.process;",
      "f(obj[process.env]);",
      // Round 4 (R3-L1): the rule is closed, so these are refused too.
      'const r2 = process.env["NODE_ENV"];',
      "const { NODE_ENV, CI: ci } = process.env;",
      'log("process");',
      "const r3 = job.process;",
      "class C { process = 1; run() { return this.process; } }",
      // Allowed: one static name, typeof, a member of process, a property named process that is
      // only declared, a type.
      "const ok1 = process.env.NODE_ENV;",
      'if (typeof process !== "undefined") process.exit(0);',
      "const ok4 = { process: 1 };",
      "type T = typeof process;",
      "process.env.PUBLIC = '1';",
      "interface I { process: string; go(): void }",
      "const m = { process() {} };",
      "const ok5 = (process as NodeJS.Process).env.NODE_ENV;",
      "delete process.env.PUBLIC;",
    ].join("\n");
    const found = lines(planted);
    const reported = new Set(found.map(([line]) => line));
    for (let line = 1; line <= 32; line++)
      expect([line, reported.has(line)]).toEqual([line, true]);
    for (let line = 33; line <= 41; line++)
      expect([line, reported.has(line)]).toEqual([line, false]);
    expect(found).toContainEqual([2, "uses the whole process environment (process.env)"]);
    expect(found).toContainEqual([
      6,
      "uses process as a value ({ env: renamed } = process)",
    ]);
    expect(found).toContainEqual([9, "uses the whole process environment (process.env)"]);
    expect(found).toContainEqual([
      13,
      "reads a property named process (globalThis.process)",
    ]);
    expect(found).toContainEqual([14, 'names process in a string ("process")']);
    expect(found).toContainEqual([15, 'names process in a string ("node:process")']);
    expect(found).toContainEqual([19, "destructures process from an object"]);
    expect(found).toContainEqual([19, "uses globalThis as a value"]);
    expect(found).toContainEqual([23, "reads a property named process (window.process)"]);
    expect(found).toContainEqual([31, "reads a property named process (job.process)"]);
    expect(found).toContainEqual([32, "reads a property named process (this.process)"]);
    // A secret destructured from the environment: its name, and the environment used whole.
    expect(lines("const { PLANTED_SECRET } = process.env;")).toStrictEqual([
      [1, "destructures the secret setting PLANTED_SECRET"],
      [1, "uses the whole process environment (process.env)"],
    ]);
  });

  it("[self-test] a whole-environment use inside a reader is still found (READERS are exempted by the caller)", () => {
    expect(lines("export const all = { ...process.env };")).toStrictEqual([
      [1, "uses the whole process environment (process.env)"],
    ]);
    const expr = ts.factory.createParenthesizedExpression(
      ts.factory.createNonNullExpression(ts.factory.createIdentifier("x"))
    );
    expect(ts.isIdentifier(skipOuter(expr))).toBe(true);
  });
});

describe("the closed rule: process, the global object, eval and Function (round 4, R3-L1)", () => {
  it("[self-test] round 4 R3-L1: every form the review planted through the global object, eval and Function is reported", () => {
    // REVIEW-R3 R3-L1 and /tmp/b56g-review3/attacks/zz-attack2.test.ts, each form as planted.
    const planted = [
      "Object.entries((globalThis as unknown as { process: NodeJS.Process }).process.env);",
      "f((globalThis as any).process.env);",
      "f((globalThis).process.env);",
      "f(globalThis!.process.env);",
      "f(globalThis?.process?.env);",
      "f((global as any).process.env);",
      'f(Reflect.get(globalThis, "process").env);',
      "const g = globalThis; f(g.process.env);",
      'f(Object.getOwnPropertyDescriptor(globalThis, "process")!.value.env);',
      'f(Object.entries(globalThis).find(([k]) => k === "process"));',
      "const { ...all } = globalThis as any; f(all.process.env);",
      'f(eval("process.env"));',
      'f(new Function("return process.env")());',
      "f({ ...globalThis }.process);",
      'const e = (0, eval)("pro" + "cess.env");',
      'const e2 = Function("return pro" + "cess")().env;',
      "const { process: { env } } = globalThis; f(env);",
      "f((globalThis satisfies object) as any);",
      "f(window);",
      "const w = self as unknown as Record<string, unknown>;",
      "f(globalThis[k]);",
      'f((globalThis as any)["fetch"]);',
      "f(<any>globalThis);",
      "const o = { globalThis };",
      "f((process satisfies object).env);",
      "f((process).env);",
      "f(process!.env);",
      "f((process as NodeJS.Process).env);",
      "f((0, process).env);",
      "f((process.env as any)[k]);",
      "f(process?.env);",
      'f((process as any)["env"]);',
      "process.env = {} as any;",
      'if ("X" in process.env) f();',
      "for (const k in process.env) f(k);",
      "let e3; ({ env: e3 } = process); f(e3);",
      "const { env: { ...rest } } = process; f(rest);",
      "const o2 = { process }; f(o2.process.env);",
      "function h(this: any) { return this.process.env; }",
      "f(`process`);",
      'const c = (globalThis as any)[Symbol.for("datankare.platform.kernel." + "SecretReaders.v1")];',
      // Allowed: a member of the global object read by name (wrappers aside), typeof, a local named
      // like a global, a type, the global object's members read by name.
      "const MR = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;",
      "globalThis.fetch(u);",
      'if (typeof window !== "undefined") window.location.assign(u);',
      "{ const self = pick(); f(self); }",
      "function z(window: number) { return window + 1; }",
      "declare global { interface Window { x: 1 } }",
      "type G = typeof globalThis;",
      "const v = (window!).innerWidth;",
      "const evalSuite = { eval: 1, Function: 2 }; f(evalSuite.eval);",
      "type F = Function;",
    ].join("\n");
    const found = lines(planted);
    const reported = new Set(found.map(([line]) => line));
    for (let line = 1; line <= 41; line++)
      expect([line, reported.has(line)]).toEqual([line, true]);
    for (let line = 42; line <= 51; line++)
      expect([line, reported.has(line)]).toEqual([line, false]);
    expect(found).toContainEqual([
      1,
      "reads a property named process ((globalThis as unknown as { process: NodeJS.Process }).proce)",
    ]);
    expect(found).toContainEqual([7, "uses globalThis as a value"]);
    expect(found).toContainEqual([7, 'names process in a string ("process")']);
    expect(found).toContainEqual([8, "uses globalThis as a value"]);
    expect(found).toContainEqual([12, "runs text as code (eval)"]);
    expect(found).toContainEqual([13, "runs text as code (Function)"]);
    expect(found).toContainEqual([19, "uses window as a value"]);
    expect(found).toContainEqual([20, "uses self as a value"]);
    expect(found).toContainEqual([21, "uses globalThis as a value"]);
    expect(found).toContainEqual([24, "uses globalThis as a value"]);
    expect(found).toContainEqual([
      26,
      "uses the whole process environment ((process).env)",
    ]);
    expect(found).toContainEqual([29, "uses process as a value (0, process)"]);
    expect(found).toContainEqual([38, "uses process as a value (process)"]);
  });

  it("[self-test] round 4 R3-L1: each exception holds its exact count, and nothing else in its file", () => {
    const ex = SCAN_EXCEPTIONS["platform/input/intent.ts"];
    const one = { file: "platform/input/intent.ts", line: 77, what: ex.what };
    const other = {
      file: "platform/input/intent.ts",
      line: 9,
      what: "uses window as a value",
    };
    expect(withoutExceptions(one.file, [one])).toStrictEqual([]);
    expect(withoutExceptions(one.file, [one, other])).toStrictEqual([other]);
    expect(withoutExceptions(one.file, [one, { ...one, line: 80 }])).toStrictEqual([
      one,
      { ...one, line: 80 },
      {
        file: one.file,
        line: 0,
        what: `holds 2 of "${ex.what}"; SCAN_EXCEPTIONS allows 1`,
      },
    ]);
    expect(withoutExceptions(one.file, [])).toStrictEqual([
      {
        file: one.file,
        line: 0,
        what: `holds 0 of "${ex.what}"; SCAN_EXCEPTIONS allows 1`,
      },
    ]);
    expect(withoutExceptions("lib/x.ts", [{ ...one, file: "lib/x.ts" }])).toHaveLength(1);
    for (const [f, e] of Object.entries(SCAN_EXCEPTIONS)) {
      expect([f, e.count >= 1, e.why.split(/\s+/).length >= 8]).toEqual([f, true, true]);
      const found = scanSource(f, readFileSync(join(ROOT, f), "utf8"), secretNames());
      expect([f, found.filter((x) => x.what === e.what).length]).toEqual([f, e.count]);
      expect([f, found.filter((x) => x.what !== e.what)]).toEqual([f, []]);
    }
    withPlantedRoot(
      {
        ...ENTRIES,
        "platform/input/intent.ts":
          'const a = { id: "process" };\nconst b = { id: "process" };\n',
      },
      (root) => {
        expect(oneReaderProblems(root).map((f) => f.what)).toStrictEqual([
          'names process in a string ("process")',
          'names process in a string ("process")',
          `holds 2 of "${ex.what}"; SCAN_EXCEPTIONS allows 1`,
        ]);
      }
    );
  });

  it("[self-test] Stryker's header is skipped in a Stryker sandbox only; the rest of the file is scanned", () => {
    const header = [
      "function stryNS_9fa48() { var g = typeof globalThis === 'object' && globalThis || new Function(\"return this\")(); if (g.process && g.process.env) {} }",
      "stryNS_9fa48();",
      "function stryCov_9fa48() { return globalThis; }",
      "function stryMutAct_9fa48(id) { return self; }",
    ].join("\n");
    const text = `${header}\nconst leak = globalThis.process.env;\n`;
    const sandboxed = scanSource("lib/x.ts", text, NAMES, true).map((f) => [
      f.line,
      f.what,
    ]);
    expect(sandboxed).toStrictEqual([
      [5, "reads a property named process (globalThis.process)"],
    ]);
    expect(scanSource("lib/x.ts", text, NAMES).length).toBeGreaterThan(5);
    // A function of another name, or a call of another function, is scanned in a sandbox too.
    expect(
      scanSource(
        "lib/x.ts",
        "function stryNS_other() { f(globalThis); }\nother(window);",
        NAMES,
        true
      ).map((f) => f.what)
    ).toStrictEqual(["uses globalThis as a value", "uses window as a value"]);
    for (const [root, sandbox] of [
      ["/r/pf/.stryker-tmp/sandbox-1", true],
      ["/r/pf/.stryker-tmp-r4/sandbox-1", true],
      ["C:\\r\\.stryker-tmp\\s", true],
      ["/r/pf", false],
      ["/r/stryker-tmp/s", false],
      ["/r/x.stryker-tmp/s", false],
    ] as const) {
      expect([root, isStrykerSandbox(root)]).toEqual([root, sandbox]);
    }
  });

  it("[self-test] what a reference is, and what declares a name around it", () => {
    const refs = (text: string, name: string) => {
      const sf = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
      const out: boolean[] = [];
      const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && n.text === name) out.push(isReference(n));
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return out;
    };
    expect(
      refs("f(process); a.process; ({ process }); ({ process: 1 });", "process")
    ).toEqual([true, false, true, false]);
    expect(refs("const { process: p } = o; l: for (;;) { break l; }", "l")).toEqual([
      false,
      false,
    ]);
    expect(refs("let x: process.T; type U = typeof process;", "process")).toEqual([
      false,
      false,
    ]);
    expect(
      refs("import { process as q } from 'm'; export { q as process };", "process")
    ).toEqual([false, false]);
    // A local named like a global is not the global, in each scope that declares it.
    const scoped = [
      "function a(self: number) { return self; }",
      "for (const window of xs) f(window);",
      "try { x(); } catch (global) { f(global); }",
      "const f2 = function globalThis() { return globalThis; };",
      "switch (k) { case 1: { const self = 1; f(self); } }",
      "class K { m() { const [, window] = xs; return window; } }",
      "import self from 'x'; f(self);",
      "import * as window from 'x'; f(window);",
      "enum self { A } f(self);",
      "const c = class self { m() { return self; } };",
      "function d() { var global = 1; return () => global; }",
      "switch (k) { default: const window = 2; f(window); }",
      "for (let self = 0; ; ) f(self);",
      "for (const global in o) f(global);",
      "function e({ a: { window } }: any) { return window; }",
    ];
    for (const line of scoped) expect([line, lines(line)]).toEqual([line, []]);
    // Declared elsewhere, not around it: still the global.
    expect(lines("function a() { const self = 1; } f(self);")).toStrictEqual([
      [1, "uses self as a value"],
    ]);
    expect(lines("{ const window = 1; } f(window);")).toStrictEqual([
      [1, "uses window as a value"],
    ]);
  });
});

describe("the scanned roots: derived, never a hand list (round 3, L1, M2)", () => {
  it("scans prompts, vendor, next.config.ts and every root next build compiles", () => {
    const roots = appRoots(ROOT);
    for (const r of [
      "app",
      "platform",
      "lib",
      "prompts",
      "vendor",
      "next.config.ts",
      ...REQUIRED_ENTRIES,
    ]) {
      expect([r, roots.includes(r)]).toEqual([r, true]);
    }
    for (const r of tsconfigRoots(ROOT)) {
      expect([r, roots.includes(r) || r in NOT_APP_CODE]).toEqual([r, true]);
    }
    for (const r of codeRoots(ROOT)) {
      expect([r, roots.includes(r) !== r in NOT_APP_CODE]).toEqual([r, true]);
    }
    expect(appCodeFiles(ROOT)).toEqual(
      expect.arrayContaining(["next.config.ts", "proxy.ts"])
    );
  });

  it("every exclusion says why, in four words or more", () => {
    for (const [root, why] of Object.entries({ ...NOT_APP_CODE, ...READERS })) {
      expect([root, why.split(/\s+/).length >= 4]).toEqual([root, true]);
    }
  });

  it("[self-test] a planted read is found in every scanned place, and nowhere excluded", () => {
    const plant = "export const zz = process.env.CRON_SECRET;\n";
    const scanned = [
      "app/a.ts",
      "prompts/p.ts",
      "vendor/v/index.js",
      "next.config.ts",
      "newdir/deep/n.mjs",
      "lib/x.tsx",
      "lib/x.mts",
      "lib/x.cts",
      "lib/x.jsx",
      "lib/x.cjs",
      "top.js",
    ];
    const excluded = [
      ...Object.keys(NOT_APP_CODE).map((r) => (/\.\w+$/.test(r) ? r : `${r}/x.ts`)),
      "lib/__tests__/t.ts",
      "lib/a.test.ts",
      "lib/a.spec.tsx",
      "prompts/evals/live.run.ts",
      "lib/notes.md",
      "lib/data.json",
      ".hidden/h.ts",
      "node_modules/pkg/index.js",
    ];
    const files = Object.fromEntries(
      [...scanned, ...excluded].map((f) => [f, plant] as const)
    );
    withPlantedRoot({ ...files, ...ENTRIES }, (root) => {
      const found = oneReaderProblems(root).map((f) => f.file);
      expect([...new Set(found)].sort()).toStrictEqual([...scanned].sort());
      expect(appRoots(root)).toStrictEqual([
        "app",
        "instrumentation.ts",
        "lib",
        "newdir",
        "next.config.ts",
        "prompts",
        "proxy.ts",
        "top.js",
        "vendor",
      ]);
    });
  });

  it("[self-test] a reader is exempt; the same text elsewhere is not", () => {
    const text = "export const all = { ...process.env, x: process.env.CRON_SECRET };\n";
    withPlantedRoot(
      { ...ENTRIES, "platform/providers/secrets.ts": text, "lib/other.ts": text },
      (root) => {
        expect(oneReaderProblems(root).map((f) => f.file)).toStrictEqual([
          "lib/other.ts",
          "lib/other.ts",
        ]);
      }
    );
  });

  it("[self-test] refuses a tree with no app code, or without proxy.ts or instrumentation.ts", () => {
    withPlantedRoot({ "README.md": "x" }, (root) => {
      expect(() => oneReaderProblems(root)).toThrow(/found no app code/);
    });
    withPlantedRoot({ "instrumentation.ts": "export {};" }, (root) => {
      expect(() => oneReaderProblems(root)).toThrow(/did not reach proxy\.ts/);
    });
    withPlantedRoot({ "proxy.ts": "export {};" }, (root) => {
      expect(() => appCodeFiles(root)).toThrow(/did not reach instrumentation\.ts/);
    });
    withPlantedRoot({ ...ENTRIES }, (root) => {
      expect(appCodeFiles(root)).toStrictEqual(["instrumentation.ts", "proxy.ts"]);
    });
  });

  it("[self-test] tsconfig's own roots: what it includes, dot-directories aside; none without one", () => {
    withPlantedRoot(
      {
        "tsconfig.json": JSON.stringify({
          include: ["src/**/*.ts", "conf.ts", ".gen/**/*.ts"],
        }),
        "src/a/b.ts": "export {};",
        "conf.ts": "export {};",
        ".gen/g.ts": "export {};",
      },
      (root) => {
        expect(tsconfigRoots(root)).toStrictEqual(["conf.ts", "src"]);
        expect(codeRoots(root)).toStrictEqual(["conf.ts", "src"]);
      }
    );
    withPlantedRoot({ "a.ts": "export {};" }, (root) => {
      expect(tsconfigRoots(root)).toStrictEqual([]);
    });
  });

  it("[self-test] what a code file and a test file are", () => {
    for (const f of [
      "a.ts",
      "a.tsx",
      "a.mts",
      "a.cts",
      "a.js",
      "a.jsx",
      "a.mjs",
      "a.cjs",
    ])
      expect([f, CODE_FILE.test(f)]).toEqual([f, true]);
    for (const f of ["a.md", "a.json", "a.ts.map", "a.d.css"])
      expect([f, CODE_FILE.test(f)]).toEqual([f, false]);
    for (const f of [
      "__tests__/a.ts",
      "x/__tests__/a.ts",
      "a.test.ts",
      "a.spec.js",
      "e/live.run.ts",
    ])
      expect([f, TEST_FILE.test(f)]).toEqual([f, true]);
    for (const f of [
      "lib/a.ts",
      "lib/tests/a.ts",
      "lib/run.ts",
      "lib/a.runner.ts",
      "lib/a.run.tsx",
      "lib/a.run.ts.bak",
      "x__tests__/a.ts",
    ])
      expect([f, TEST_FILE.test(f)]).toEqual([f, false]);
  });
});

describe("server actions (DESIGN §2)", () => {
  it("none exists without a review row", () => {
    const actions = appCodeFiles(ROOT).filter((f) =>
      hasServerAction(f, readFileSync(join(ROOT, f), "utf8"))
    );
    expect(actions.filter((f) => !(f in SERVER_ACTIONS_REVIEWED))).toStrictEqual([]);
    for (const f of Object.keys(SERVER_ACTIONS_REVIEWED)) expect(actions).toContain(f);
  });

  it("[self-test] finds a module's and a function's directive, and not a string that is no directive", () => {
    expect(hasServerAction("a.ts", '"use server";\nexport async function x() {}')).toBe(
      true
    );
    expect(
      hasServerAction(
        "b.tsx",
        'export async function act() {\n  "use server";\n  return 1;\n}'
      )
    ).toBe(true);
    expect(hasServerAction("c.ts", 'const s = "use server";')).toBe(false);
    expect(hasServerAction("d.ts", '"use client";\nexport const x = 1;')).toBe(false);
    expect(hasServerAction("e.ts", 'f("use server");')).toBe(false);
  });
});
