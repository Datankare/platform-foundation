/**
 * __tests__/secret-uses.test.ts — only the register's files can reveal a secret, each only its own
 * sites (TASK-241, ADR-063 C5; DESIGN 56g v2 §3.5; round 3 M1, M2, N1)
 *
 * @guard a file that loads the reveal module without a register row, any other mention of that
 * module, a reveal that is not a direct call with a literal site, a stored reveal, a site revealed
 * where the register does not say, a listed site no code reveals
 *
 * A Secret's value leaves it only through `revealSecret` (platform/kernel/secret-reveal.ts): the
 * class has no member that gives it. So the register is closed by who loads that module, read in
 * every form a module can be loaded (helpers/secret-uses.ts). `SECRET_USE_SITES` (the platform's,
 * and the app's own from the app-secret-sites.ts seam) is the closed list of sites;
 * docs/secret-uses.md (and the app's docs/APP_SECRET_USES.md) maps each to its file(s) and says
 * what it sends where. This holds:
 *
 *   - the list and the documents name the same sites, each once;
 *   - every file that loads the reveal module is a register file (or the Secret class itself);
 *   - each row's files are exactly the files that reveal that site;
 *   - every reveal names its site as a literal and passes its result straight into a call;
 *   - no listed site is unused (a stale name is a door nobody reviews).
 *
 * An app that replaces a platform file revealing a platform site (Playform's own Cognito provider)
 * lists the site again in its APP_SECRET_USES.md with its own files: the app's row replaces the
 * platform's for that site (`mergedRegister`, TASK-241 round 2).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SECRET_USE_SITES } from "@/platform/kernel/secret";
import {
  COMPUTED_LOADS,
  KERNEL_IMPORTERS,
  READERS_KEY,
  REVEAL_MODULE,
  mergedRegister,
  registerRows,
  resolveSpecifier,
  revealSites,
  revealUsesIn,
  useSiteProblems,
} from "./helpers/secret-uses";
import { withPlantedRoot } from "./helpers/plant-root";

const ROOT = join(__dirname, "..");
const REGISTER = "docs/secret-uses.md";
/** The app's own rows (a consumer seam; empty in platform-foundation). */
const APP_REGISTER = "docs/APP_SECRET_USES.md";
const IMPORT = 'import { revealSecret } from "@/platform/kernel/secret-reveal";\n';
const ENTRIES = { "proxy.ts": "export {};\n", "instrumentation.ts": "export {};\n" };

/** What one planted file does, as `line what` strings, and its reveals as `line site`. */
const scan = (text: string, file = "lib/p.ts") => {
  const uses = revealUsesIn(file, text);
  return {
    imports: uses.imports,
    problems: uses.problems.map((p) => `${p.line} ${p.what}`),
    reveals: uses.reveals.map((r) => `${r.line} ${r.site}`),
  };
};

describe("the secret use sites (TASK-241, DESIGN §3.5)", () => {
  const read = (f: string) =>
    existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), "utf8") : "";
  const register = mergedRegister(
    registerRows(read(REGISTER), REGISTER),
    registerRows(read(APP_REGISTER), APP_REGISTER)
  );
  const { bySite, computed, importers, problems } = revealSites(ROOT);

  it("SECRET_USE_SITES, the register, the code's reveals and the module's importers agree", () => {
    expect(useSiteProblems(SECRET_USE_SITES, register, bySite, importers)).toStrictEqual(
      []
    );
    expect(register.size).toBe(SECRET_USE_SITES.length);
    expect(importers.length).toBeGreaterThan(20);
    for (const f of Object.keys(KERNEL_IMPORTERS)) expect(importers).toContain(f);
  });

  it("every reveal is a direct call with a literal site, straight into a call; nothing else loads or names the module", () => {
    expect(problems).toStrictEqual([]);
    expect(computed).toStrictEqual([]);
    expect(bySite.size).toBeGreaterThan(40);
  });

  it("every exception says why, in four words or more", () => {
    for (const [f, why] of Object.entries({ ...KERNEL_IMPORTERS, ...COMPUTED_LOADS })) {
      expect([f, why.split(/\s+/).length >= 4]).toEqual([f, true]);
    }
  });
});

describe("the reveal module's importers: every load form, closed (round 3, M1)", () => {
  it("[self-test] a named import of revealSecret, called with a secret and a literal site, straight into a call", () => {
    const text =
      IMPORT +
      [
        'fetch(u, { headers: { "x-api-key": revealSecret(k, "a.one") } });',
        "send(`Bearer ${revealSecret(k, `a.two`)}`);",
        'f(c ? { s: revealSecret(k, "a.one") } : {});',
        'g(revealSecret(k, "a.one").split(".")[1] ?? "");',
        'h([...[revealSecret(k, "a.one")]], await (revealSecret(k, "a.one") as string));',
        'new Thing(revealSecret(k, "a.one")!, `${revealSecret(k, "a.one")}`);',
        'i(revealSecret(k, "a.one") satisfies string);',
        'j(revealSecret(k, "a.one") === x);',
      ].join("\n");
    expect(scan(text)).toStrictEqual({
      imports: true,
      problems: [],
      reveals: [
        "2 a.one",
        "3 a.two",
        "4 a.one",
        "5 a.one",
        "6 a.one",
        "6 a.one",
        "7 a.one",
        "7 a.one",
        "8 a.one",
        "9 a.one",
      ],
    });
  });

  it("[self-test] an alias of the import is followed; a computed site is reported as computed", () => {
    const text =
      'import { revealSecret as rs } from "../kernel/secret-reveal";\nf(rs(k, site));';
    expect(scan(text, "platform/x/a.ts")).toStrictEqual({
      imports: true,
      problems: [],
      reveals: ["2 null"],
    });
  });

  it.each<[string, string, string]>([
    [
      "namespace import",
      'import * as r from "@/platform/kernel/secret-reveal";',
      "1 loads the reveal module other than by a named import",
    ],
    [
      "default import",
      'import r from "@/platform/kernel/secret-reveal";',
      "1 loads the reveal module other than by a named import",
    ],
    [
      "default and named",
      'import r, { revealSecret } from "@/platform/kernel/secret-reveal";',
      "1 loads the reveal module other than by a named import",
    ],
    [
      "side-effect import",
      'import "@/platform/kernel/secret-reveal";',
      "1 loads the reveal module other than by a named import",
    ],
    [
      "another export",
      'import { registerSecretReader } from "@/platform/kernel/secret-reveal";',
      "1 imports registerSecretReader from the reveal module",
    ],
    [
      "re-export",
      'export { revealSecret } from "@/platform/kernel/secret-reveal";',
      "1 re-exports the reveal module",
    ],
    [
      "re-export all",
      'export * from "./secret-reveal";',
      "1 re-exports the reveal module",
    ],
    [
      "import()",
      'const m = await import("@/platform/kernel/secret-reveal");',
      "1 loads the reveal module dynamically",
    ],
    [
      "require()",
      'const m = require("@/platform/kernel/secret-reveal.ts");',
      "1 loads the reveal module dynamically",
    ],
    [
      "import = require()",
      'import m = require("@/platform/kernel/secret-reveal");',
      "1 loads the reveal module with import = require()",
    ],
    [
      "computed require",
      "const m = require(name);",
      "1 loads a module by a computed name",
    ],
    [
      "computed import()",
      "const m = await import(`${dir}/x`);",
      "1 loads a module by a computed name",
    ],
  ])("[hostile] %s is refused", (_label, text, problem) => {
    expect(scan(text, "platform/kernel/x.ts").problems).toContain(problem);
  });

  it("[self-test] an import = require() of another module is no load of the reveal module", () => {
    expect(
      scan('import fs = require("node:fs");', "platform/kernel/x.ts").problems
    ).toStrictEqual([]);
  });

  it.each<[string, string, string]>([
    [
      "s.call",
      'revealSecret.call(null, k, "a.one");',
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "passed as a value beside one argument",
      "g(revealSecret, k);",
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "Reflect.apply",
      'Reflect.apply(revealSecret, null, [k, "a.one"]);',
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "bind",
      'revealSecret.bind(null)(k, "a.one");',
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "alias",
      "const r = revealSecret;",
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "passed on",
      "use(revealSecret);",
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "one argument",
      "f(revealSecret(k));",
      "2 uses revealSecret other than by calling it with a secret and a site",
    ],
    [
      "stored",
      'const v = revealSecret(k, "a.one");',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "assigned",
      'h["x"] = revealSecret(k, "a.one");',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "compound",
      'v += revealSecret(k, "a.one");',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "returned",
      'function f() { return revealSecret(k, "a.one"); }',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "arrow body",
      'const f = () => revealSecret(k, "a.one");',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "object stored",
      'const o = { t: revealSecret(k, "a.one") };',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "discarded",
      'revealSecret(k, "a.one");',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "method result stored",
      'const p = revealSecret(k, "a.one").split(".");',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
    [
      "callee position",
      'revealSecret(k, "a.one")();',
      "2 stores or returns a revealed value: pass it straight into the call",
    ],
  ])("[hostile] N1/M1: %s is refused", (_label, line, problem) => {
    expect(scan(IMPORT + line).problems).toContain(problem);
  });

  it("[hostile] any other mention of the module's path, or of its reader list, is refused", () => {
    expect(scan("// see secret-reveal for how\nconst x = 1;").problems).toStrictEqual([
      "0 mentions the reveal module's path outside an import",
    ]);
    expect(
      scan('const p = "@/platform/kernel/" + "secret-reveal";').problems
    ).toStrictEqual(["0 mentions the reveal module's path outside an import"]);
    expect(
      scan(`${IMPORT}// secret-reveal\nf(revealSecret(k, "a.one"));`).problems
    ).toStrictEqual(["0 mentions the reveal module's path outside an import"]);
    expect(scan(`const k = Symbol.for("${READERS_KEY}");`).problems).toStrictEqual([
      "0 names the reveal module's reader list",
    ]);
    expect(
      scan('import { x } from "@/lib/other";\nf(revealSecret(k, "a.one"));')
    ).toStrictEqual({
      imports: false,
      problems: [],
      reveals: [],
    });
  });

  it("[self-test] the kernel's Secret class may import its reader registration; a computed load is listed", () => {
    expect(
      scan(
        'import { registerSecretReader } from "./secret-reveal";',
        "platform/kernel/secret.ts"
      )
    ).toStrictEqual({ imports: true, problems: [], reveals: [] });
    expect(
      scan('const m = require(a + "b");', "platform/observability/error-reporting.ts")
        .problems
    ).toStrictEqual([]);
  });

  it("[self-test] resolves the specifiers the app writes", () => {
    expect(resolveSpecifier("lib/a.ts", "@/platform/kernel/secret-reveal")).toBe(
      REVEAL_MODULE
    );
    expect(resolveSpecifier("platform/kernel/a.ts", "./secret-reveal.ts")).toBe(
      REVEAL_MODULE
    );
    expect(resolveSpecifier("platform/auth/a.ts", "../kernel/secret-reveal")).toBe(
      REVEAL_MODULE
    );
    expect(resolveSpecifier("platform/auth/a.ts", "../kernel/secret-reveal.js")).toBe(
      REVEAL_MODULE
    );
    expect(resolveSpecifier("a.ts", "./platform/kernel/index")).toBe("platform/kernel");
    expect(resolveSpecifier("lib/x/a.ts", "./b")).toBe("lib/x/b");
    expect(resolveSpecifier("a.ts", "@/lib/indexer")).toBe("lib/indexer");
    expect(resolveSpecifier("a.ts", "@/lib/a.tsx-helper")).toBe("lib/a.tsx-helper");
    expect(resolveSpecifier("a.ts", "platform/kernel/secret-reveal")).toBeUndefined();
    expect(resolveSpecifier("a.ts", "node:fs")).toBeUndefined();
  });
});

describe("the register (TASK-241 round 2, round 3)", () => {
  it("[self-test] reports a missing row, an unknown site, an unused one, a wrong file, an unregistered importer", () => {
    const list = ["a.one", "a.two", "a.three"];
    const reg = registerRows(
      [
        "| Site | File | What |",
        "|---|---|---|",
        "| `a.one` | `lib/x.ts` | sends one |",
        "| `a.two` | `lib/y.ts`, `lib/x.ts` | sends two |",
        "| `a.extra` | `lib/z.ts` | not listed |",
      ].join("\n")
    );
    expect(reg.get("a.two")).toStrictEqual(["lib/x.ts", "lib/y.ts"]);
    const code = new Map([
      ["a.one", ["lib/w.ts"]],
      ["a.two", ["lib/x.ts", "lib/y.ts"]],
      ["a.rogue", ["lib/r.ts"]],
    ]);
    expect(
      useSiteProblems(list, reg, code, [
        "lib/x.ts",
        "lib/q.ts",
        "platform/kernel/secret.ts",
      ])
    ).toStrictEqual([
      "a.three: listed, no register row",
      "a.extra: a register row, not in SECRET_USE_SITES",
      "a.three: listed, revealed nowhere",
      "a.one: the register says lib/x.ts, the code reveals in lib/w.ts",
      "a.rogue: revealed in lib/r.ts, not listed",
      "lib/q.ts: loads the reveal module, and the register names it for no site",
    ]);
    expect(() =>
      registerRows("| `a.one` | `x` | y |\n| `a.one` | `x` | y |", "docs/x.md")
    ).toThrow("docs/x.md lists a.one twice");
    expect(() => registerRows("| `a.one` | `x` | y |\n| `a.one` | `x` | y |")).toThrow(
      "the register lists a.one twice"
    );
    expect(registerRows("| Site | File |\n| `A.one` | `x` | y |\nno table").size).toBe(0);
  });

  it("[self-test] an app row replaces the platform's row for its site; an unknown app site is still refused", () => {
    const platform = registerRows(
      "| `a.one` | `lib/x.ts` | p |\n| `a.two` | `lib/y.ts` | p |"
    );
    const app = registerRows(
      "| `a.one` | `lib/x-split-1.ts`, `lib/x-split-2.ts` | app |\n| `app.own` | `lib/z.ts` | app |"
    );
    const merged = mergedRegister(platform, app);
    expect(merged.get("a.one")).toStrictEqual(["lib/x-split-1.ts", "lib/x-split-2.ts"]);
    expect(merged.get("a.two")).toStrictEqual(["lib/y.ts"]);
    expect(platform.get("a.one")).toStrictEqual(["lib/x.ts"]);
    const code = new Map([
      ["a.one", ["lib/x-split-1.ts", "lib/x-split-2.ts"]],
      ["a.two", ["lib/y.ts"]],
    ]);
    expect(useSiteProblems(["a.one", "a.two"], merged, code)).toStrictEqual([
      "app.own: a register row, not in SECRET_USE_SITES",
    ]);
    expect(useSiteProblems(["a.one", "a.two"], platform, code)).toStrictEqual([
      "a.one: the register says lib/x.ts, the code reveals in lib/x-split-1.ts, lib/x-split-2.ts",
    ]);
  });

  it("[self-test] revealSites on a planted tree: the reveals by site, the importers, the problems; nothing scanned is refused", () => {
    withPlantedRoot(
      {
        ...ENTRIES,
        "platform/kernel/secret-reveal.ts":
          "// secret-reveal itself is not scanned\nexport {};",
        "platform/kernel/secret.ts":
          'import { registerSecretReader } from "./secret-reveal";',
        "lib/a.ts": `${IMPORT}f(revealSecret(k, "a.one"));\nf(revealSecret(k, "a.one"));`,
        "lib/b.ts": `${IMPORT}f(revealSecret(k, "a.one"), revealSecret(k, "a.two"));`,
        "lib/c.ts": `${IMPORT}f(revealSecret(k, site));`,
        "lib/d.ts": "const s = 'secret-reveal';",
        "proxy.ts": `${IMPORT}f(revealSecret(k, "a.two"));`,
      },
      (root) => {
        const r = revealSites(root);
        expect([...r.bySite.entries()]).toStrictEqual([
          ["a.one", ["lib/a.ts", "lib/b.ts"]],
          ["a.two", ["lib/b.ts", "proxy.ts"]],
        ]);
        expect(r.computed.map((c) => `${c.file}:${c.line}`)).toStrictEqual([
          "lib/c.ts:2",
        ]);
        expect(r.importers).toStrictEqual([
          "lib/a.ts",
          "lib/b.ts",
          "lib/c.ts",
          "platform/kernel/secret.ts",
          "proxy.ts",
        ]);
        expect(r.problems.map((p) => `${p.file} ${p.what}`)).toStrictEqual([
          "lib/d.ts mentions the reveal module's path outside an import",
        ]);
      }
    );
    withPlantedRoot({ "README.md": "x" }, (root) => {
      expect(() => revealSites(root)).toThrow(/found no app code/);
    });
    withPlantedRoot({ "proxy.ts": "export {};" }, (root) => {
      expect(() => revealSites(root)).toThrow(/did not reach instrumentation\.ts/);
    });
  });
});

describe("what is done with a reveal's call: never stored (round 4, R3-N2)", () => {
  it.each<[string, string]>([
    [
      "String() held in a local (REVIEW-R3 R3-N2)",
      'const v = String(revealSecret(s, "a.one")); export const leak = v;',
    ],
    [
      ".exec() held in a local (session-vault, R3-N2)",
      'const m = SEALED.exec(revealSecret(s, "a.one"));',
    ],
    [
      "an object passed, the result held (R3-N2)",
      'const o = f({ k: revealSecret(s, "a.one") });',
    ],
    [
      "an identity's result exported (round 3 plant)",
      'export const leak = id(revealSecret(s, "a.one"));',
    ],
    [
      "a fetch's response held",
      'const r = await fetch(u, { headers: { k: revealSecret(s, "a.one") } });',
    ],
    ["assigned to a declared local", 'let x; x = f(revealSecret(s, "a.one"));'],
    [
      "assigned to a field",
      'this.client = new Redis({ password: revealSecret(s, "a.one") });',
    ],
    ["a logical assignment", 'x.y ??= f(revealSecret(s, "a.one"));'],
    ["a class field's initializer", 'class C { v = f(revealSecret(s, "a.one")); }'],
    [
      "a parameter's default",
      'function g(p = f(revealSecret(s, "a.one"))) { return p; }',
    ],
    ["a binding's default", 'const { a = f(revealSecret(s, "a.one")) } = o;'],
    ["destructured from the result", 'const { a } = f(revealSecret(s, "a.one"));'],
    ["export default", 'export default f(revealSecret(s, "a.one"));'],
    ["a conditional's branch held", 'const e = c ? f(revealSecret(s, "a.one")) : null;'],
    ["a template of the result held", 'const t = `${f(revealSecret(s, "a.one"))}`;'],
    [
      "a chain on the result held",
      'const h = createHmac("sha256", revealSecret(s, "a.one")).update(x).digest();',
    ],
    [
      "a JSX element holding it, held",
      'const el = <C v={f(revealSecret(s, "a.one"))} />;',
    ],
    ["an enum member", 'enum E { A = f(revealSecret(s, "a.one")).length }'],
    [
      "an arrow called where it is written, its result held",
      'const v = (() => String(revealSecret(s, "a.one")))();',
    ],
    [
      "a function expression called where it is written, its return held",
      'const w = (function () { return f(revealSecret(s, "a.one")); })();',
    ],
    [
      "an async arrow called in place, awaited and held",
      'const x = await (async () => { return await f(revealSecret(s, "a.one")); })();',
    ],
    [
      "inside an awaited call, held",
      'const [a, b] = await Promise.all([f(revealSecret(s, "a.one")), g()]);',
    ],
  ])("[hostile] round 4 R3-N2: %s is refused", (_label, line) => {
    expect(scan(IMPORT + line, "lib/p.tsx").problems).toContain(
      "2 stores the result of the call a revealed value is passed into: return it or pass it on"
    );
  });

  it("[self-test] round 4 R3-N2: a call's result returned, passed on, tested or thrown is not stored", () => {
    const text =
      IMPORT +
      [
        'function a() { return f(revealSecret(s, "a.one")); }',
        'const send = () => fetch(u, { headers: { k: revealSecret(s, "a.one") } });',
        'if (timingSafeEqual(x, h(revealSecret(s, "a.one")))) g();',
        'await client.connect(revealSecret(s, "a.one"));',
        'throw new E(f(revealSecret(s, "a.one")));',
        'const ys = xs.map((x) => f(x, revealSecret(s, "a.one")));',
        'class K { m() { return f(revealSecret(s, "a.one")); } }',
        'console.log(revealSecret(s, "a.one"));',
        'f(Response.json({ v: revealSecret(s, "a.one") }));',
        'for (const x of f(revealSecret(s, "a.one"))) g(x);',
        'run(() => f(revealSecret(s, "a.one")));',
        'const later = (() => () => f(revealSecret(s, "a.one")))();',
      ].join("\n");
    expect(scan(text).problems).toStrictEqual([]);
    expect(scan(text).reveals).toHaveLength(12);
  });
});
