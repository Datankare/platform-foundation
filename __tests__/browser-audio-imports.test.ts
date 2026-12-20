/**
 * __tests__/browser-audio-imports.test.ts — the browser audio modules stay browser-only, and the
 * browser encoder stays theirs (TASK-234; DESIGN-56f1 §7.1, test T20)
 *
 * @guard a server module or any other file importing the browser encoder or the browser modules'
 * dependencies, or browser audio code outside "@/platform/voice/browser-audio" and
 * "@/platform/voice/browser-recorder"
 *
 * Rules, each read from the TypeScript AST (identifiers and import declarations — never comments
 * or strings):
 *   R1  "@/platform/voice/browser-audio" and "@/platform/voice/browser-recorder" import only
 *       "@/platform/voice/canonical-wav" and "@/platform/kernel/identity" (and DOM globals) — no
 *       server module, no package. The identity file (TASK-240: their error classes are marked
 *       for `instanceof` across module copies) imports nothing itself, which R1 checks too.
 *   R2  `encodeCanonicalPcm`, the browser's way to mint a CanonicalWav, is imported only by
 *       browser-audio.ts (tests aside).
 *   R4  neither browser module reads the browser's name or version (`navigator.userAgent`,
 *       `navigator.vendor`, `appVersion`, `userAgentData`): support is decided by capability.
 *   R3  `decodeAudioData`, `OfflineAudioContext`, `AudioContext`, `MediaRecorder` and
 *       `getUserMedia` appear in no source file under the checked directories (app, components,
 *       hooks, lib, platform, modules) except the two browser modules and this repository's own
 *       exceptions below.
 *   R5  (TASK-235, CONFIRM-56f2 CF2-1) "@/platform/voice/browser-audio" and
 *       "@/platform/voice/browser-recorder" are imported — statically, by `import()`, `require`,
 *       `export … from` or `export *`, in any spelling — only by the app's declared browser
 *       consumers (platform/modules/app-manifest.json `browserAudioConsumers`, exact: a stale entry
 *       fails) and by tests: their test seam can mint a CanonicalWav, so a server file must never
 *       reach it. Every tracked source file outside tests is read.
 * An exception that matches nothing fails, and so does a rule that finds nothing where it must
 * (a scan that reads nothing proves nothing). In Playform the app's hooks reach these modules; in
 * platform-foundation only its browser gate loads them, by URL (e2e/audio/serve.mjs), so they are
 * entries for Playform (CONSUMER_ENTRIES in reachable-modules.test.ts) and this test reads them.
 */

import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import ts from "typescript";
import { filesUnder, isTest } from "./helpers/reachability";
import { importsOfModule } from "./helpers/audio-path-scan";
import {
  compilerResolve,
  moduleKey,
  specifierPath as normalisedPath,
} from "./helpers/specifier";

const ROOT = join(__dirname, "..");
/** The reachability check's directories (reachable-modules.test.ts CHECKED_DIRS; a test below keeps them equal). */
const CHECKED_DIRS = ["app/", "components/", "hooks/", "lib/", "platform/", "modules/"];
const BROWSER_AUDIO = "platform/voice/browser-audio.ts";
const BROWSER_RECORDER = "platform/voice/browser-recorder.ts";
const BROWSER_MODULES = [BROWSER_AUDIO, BROWSER_RECORDER];
const CANONICAL = "@/platform/voice/canonical-wav";
const ENCODER = "encodeCanonicalPcm";
const BROWSER_API = [
  "webkitOfflineAudioContext",
  "webkitAudioContext",
  "decodeAudioData",
  "OfflineAudioContext",
  "AudioContext",
  "MediaRecorder",
  "getUserMedia",
];

/**
 * Files outside the two modules that may still use the browser audio API, by package name, each
 * with why. Each must match a file that uses one (else it fails, so it cannot linger).
 */
export const BROWSER_API_EXCEPTIONS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "platform-foundation": {},
  // TASK-235: the recorder hook now uses platform/voice/browser-recorder.ts; nothing else may.
  playform: {},
};

export interface ImportFact {
  readonly specifier: string;
  readonly names: readonly string[];
  readonly typeOnly: boolean;
}

/** The import declarations (and re-exports) of a source text. */
export function importsOf(file: string, text: string): ImportFact[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: ImportFact[] = [];
  const visit = (n: ts.Node) => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      const names: string[] = [];
      let typeOnly = false;
      if (ts.isImportDeclaration(n)) {
        const clause = n.importClause;
        typeOnly = !!clause?.isTypeOnly;
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements)
            names.push((el.propertyName ?? el.name).text);
        } else if (bindings && ts.isNamespaceImport(bindings)) names.push("*");
        if (clause?.name) names.push("default");
      } else {
        typeOnly = n.isTypeOnly;
        const clause = n.exportClause;
        if (clause && ts.isNamedExports(clause)) {
          for (const el of clause.elements) names.push((el.propertyName ?? el.name).text);
        } else names.push("*");
      }
      out.push({ specifier: n.moduleSpecifier.text, names, typeOnly });
    }
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      out.push({ specifier: n.arguments[0].text, names: ["*"], typeOnly: false });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The property a `Reflect.get(o, "x")` or `Object.getOwnPropertyDescriptor(o, "x")` names. */
function reflectedName(n: ts.Node): string | undefined {
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression))
    return undefined;
  const target = n.expression.expression;
  const method = n.expression.name.text;
  const ok =
    ts.isIdentifier(target) &&
    ((target.text === "Reflect" && (method === "get" || method === "has")) ||
      (target.text === "Object" && method === "getOwnPropertyDescriptor"));
  const arg = n.arguments[1];
  return ok && arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

/** The browser audio API a source text uses: identifiers, string element access, Reflect (AST). */
export function browserApiIn(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const visit = (n: ts.Node) => {
    if (
      (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) &&
      BROWSER_API.includes(n.text)
    ) {
      found.add(n.text);
    }
    // window["MediaRecorder"], ctx["decodeAudioData"], Reflect.get(window, "MediaRecorder")
    if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      BROWSER_API.includes(n.argumentExpression.text)
    ) {
      found.add(n.argumentExpression.text);
    }
    const reflected = reflectedName(n);
    if (reflected !== undefined && BROWSER_API.includes(reflected)) found.add(reflected);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...found].sort();
}

/**
 * A specifier as a repository path without its extension: "@/x" and relative paths resolved from
 * the importing file; a .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts ending and a trailing "/index"
 * removed — so every spelling of one module compares equal. A package name is returned as is.
 */
export function specifierPath(from: string, spec: string): string {
  // The compiler's own answer first (R4, R3-A M-3), then the shared normaliser (R2, B-H2).
  const p = normalisedPath(from, spec);
  if (p === null) return spec;
  const c = compilerResolve(from, spec);
  return moduleKey(c !== null && c !== "outside" ? c : p);
}

const CANONICAL_PATH = "platform/voice/canonical-wav";
const isCanonicalFrom = (from: string, s: string) =>
  specifierPath(from, s) === CANONICAL_PATH;
/** R1's one other import (TASK-240): the kernel's identity marks, a file that imports nothing. */
const IDENTITY = "@/platform/kernel/identity";
const IDENTITY_FILE = "platform/kernel/identity.ts";
const isIdentityFrom = (from: string, s: string) =>
  specifierPath(from, s) === "platform/kernel/identity";

const NAME_READS = ["userAgent", "vendor", "appVersion", "userAgentData", "platform"];

/** R4: property reads of the browser's name or version in a source text (AST). */
export function r4Problems(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && NAME_READS.includes(n.name.text)) {
      found.push(
        `${file}: reads ${n.name.text} — decide by capability, never by the browser's name`
      );
    }
    if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      NAME_READS.includes(n.argumentExpression.text)
    ) {
      found.push(
        `${file}: reads ${n.argumentExpression.text} — decide by capability, never by the browser's name`
      );
    }
    // const { userAgent } = navigator; const { userAgent: ua } = navigator
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      if (ts.isIdentifier(key) && NAME_READS.includes(key.text)) {
        found.push(
          `${file}: reads ${key.text} — decide by capability, never by the browser's name`
        );
      }
    }
    const reflected = reflectedName(n);
    if (reflected !== undefined && NAME_READS.includes(reflected)) {
      found.push(
        `${file}: reads ${reflected} — decide by capability, never by the browser's name`
      );
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** R1: what a browser module imports besides canonical-wav. */
export function r1Problems(file: string, text: string): string[] {
  return importsOf(file, text)
    .filter(
      (i) => !isCanonicalFrom(file, i.specifier) && !isIdentityFrom(file, i.specifier)
    )
    .map(
      (i) =>
        `${file}: imports "${i.specifier}" — a browser module imports only ${CANONICAL} and ${IDENTITY}`
    );
}

/** R2: a file other than browser-audio.ts importing the encoder. */
export function r2Problems(file: string, text: string): string[] {
  if (file === BROWSER_AUDIO) return [];
  return importsOf(file, text)
    .filter((i) => isCanonicalFrom(file, i.specifier))
    .filter((i) => i.names.includes(ENCODER) || i.names.includes("*"))
    .map(
      (i) =>
        `${file}: imports ${ENCODER} (or the whole module) from "${i.specifier}" — only ${BROWSER_AUDIO} may`
    );
}

/** R3: browser audio API used outside the two modules and the allowed exceptions. */
export function r3Problems(
  file: string,
  text: string,
  exceptions: Readonly<Record<string, string>>
): string[] {
  if (BROWSER_MODULES.includes(file) || file in exceptions) return [];
  return browserApiIn(file, text).map(
    (id) =>
      `${file}: uses ${id} — browser audio lives in ${BROWSER_MODULES.join(" and ")}`
  );
}

/** R5: the files (besides the two modules) that import either browser module, in any form. */
export function r5Importers(
  files: readonly string[],
  text: (f: string) => string
): string[] {
  return files.filter(
    (f) =>
      !BROWSER_MODULES.includes(f) &&
      // A type-only import is erased at build: it reaches nothing at run time.
      BROWSER_MODULES.some((m) => importsOfModule(f, text(f), m).some((i) => !i.typeOnly))
  );
}

/** R5 (R2, A-L20): what makes a declared browser consumer wrong — it must be client code. */
export function r5ConsumerProblems(file: string, text: string): string[] {
  const out: string[] = [];
  if (!/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*["']use client["']/.test(text))
    out.push(`R5: ${file} is a declared browser consumer but not a "use client" file`);
  if (
    /(?:^|\/)route\.[cm]?[jt]sx?$/.test(file) ||
    /^(?:proxy|middleware)\.[cm]?[jt]s$/.test(file) ||
    file.startsWith("platform/") ||
    /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*["']use server["']/.test(text)
  )
    out.push(`R5: ${file} is server code — a browser module never runs there`);
  return out;
}

function packageName(): string {
  return (
    JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string }
  ).name;
}

/**
 * Every tracked source file (git ls-files), tests excluded — R2's scope: a server file anywhere
 * (proxy.ts, instrumentation.ts, next.config.ts, prompts/, scripts/, …) could mint with the encoder.
 */
const trackedSources = () =>
  execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 64 << 20 })
    .toString("utf8")
    .split("\0")
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !isTest(f) && existsSync(join(ROOT, f)));

const sources = () =>
  CHECKED_DIRS.flatMap((d) => filesUnder(ROOT, d.replace(/\/$/, ""))).filter(
    (f) => !isTest(f)
  );
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

describe("the browser audio modules' imports (T20)", () => {
  const exceptions = BROWSER_API_EXCEPTIONS[packageName()];

  it("this repository has an exception list", () => {
    expect(exceptions).toBeDefined();
  });

  it("R1: browser-audio.ts and browser-recorder.ts import only canonical-wav — and do import it", () => {
    for (const f of BROWSER_MODULES) {
      expect(r1Problems(f, read(f))).toEqual([]);
      // What R1 lets them import imports nothing (TASK-240): the browser bundle stays server-free.
      expect(importsOf(IDENTITY_FILE, read(IDENTITY_FILE))).toEqual([]);
      expect([
        f,
        importsOf(f, read(f)).some((i) => isCanonicalFrom(f, i.specifier)),
      ]).toEqual([f, true]);
    }
  });

  it("R4: no browser-side module (the two, and canonical-wav.ts with the support lists) reads the browser's name or version", () => {
    for (const f of [...BROWSER_MODULES, "platform/voice/canonical-wav.ts"])
      expect(r4Problems(f, read(f))).toEqual([]);
  });

  it("R2: only browser-audio.ts imports encodeCanonicalPcm — and it does (every tracked source file read)", () => {
    const files = trackedSources();
    expect(files).toEqual(expect.arrayContaining(["proxy.ts", "next.config.ts"]));
    expect(files.some((f) => f.startsWith("scripts/"))).toBe(true);
    expect(files.flatMap((f) => r2Problems(f, read(f)))).toEqual([]);
    expect(
      importsOf(BROWSER_AUDIO, read(BROWSER_AUDIO)).some((i) => i.names.includes(ENCODER))
    ).toBe(true);
  });

  it("R3: the browser audio API appears only in the two modules and the listed exceptions", () => {
    expect(sources().flatMap((f) => r3Problems(f, read(f), exceptions ?? {}))).toEqual(
      []
    );
  });

  it("R3 finds the API where it must: the two modules use it", () => {
    expect(browserApiIn(BROWSER_AUDIO, read(BROWSER_AUDIO))).toEqual(
      expect.arrayContaining(["OfflineAudioContext", "decodeAudioData"])
    );
    expect(browserApiIn(BROWSER_RECORDER, read(BROWSER_RECORDER))).toEqual(
      expect.arrayContaining(["MediaRecorder", "getUserMedia"])
    );
  });

  it("every exception names a file that uses the API (else remove it)", () => {
    for (const [file, why] of Object.entries(exceptions ?? {})) {
      expect(why.split(/\s+/).length).toBeGreaterThanOrEqual(8);
      let text = "";
      try {
        text = read(file);
      } catch {
        text = "";
      }
      expect([file, browserApiIn(file, text).length > 0]).toEqual([file, true]);
    }
  });

  it("R5: the browser modules are imported only by the app's declared browser consumers — exactly", () => {
    const declared = (
      JSON.parse(
        readFileSync(join(ROOT, "platform/modules/app-manifest.json"), "utf8")
      ) as {
        browserAudioConsumers?: string[];
      }
    ).browserAudioConsumers;
    expect(Array.isArray(declared)).toBe(true);
    expect(r5Importers(trackedSources(), read).sort()).toEqual(
      [...(declared ?? [])].sort()
    );
  });

  it("R5 (R2, A-L20): every declared browser consumer is client code — never a route, a server action, the middleware or platform/", () => {
    const declared =
      (
        JSON.parse(
          readFileSync(join(ROOT, "platform/modules/app-manifest.json"), "utf8")
        ) as { browserAudioConsumers?: string[] }
      ).browserAudioConsumers ?? [];
    expect(declared.flatMap((f) => r5ConsumerProblems(f, read(f)))).toEqual([]);
  });

  it("scans the reachability check's directories (CHECKED_DIRS of reachable-modules.test.ts)", () => {
    const text = read("__tests__/reachable-modules.test.ts");
    const m = /export const CHECKED_DIRS = \[([^\]]*)\]/.exec(text);
    expect(m).not.toBeNull();
    const theirs = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(theirs).toEqual(CHECKED_DIRS);
  });

  it("names the three modules by their import paths (read by reachable-modules)", () => {
    const self = read("__tests__/browser-audio-imports.test.ts");
    for (const m of ["canonical-wav", "browser-audio", "browser-recorder"]) {
      expect(self).toContain(`"@/platform/voice/${m}"`);
    }
  });
});

describe("planted violations (self-tests)", () => {
  it("[self-test] R2 (RA-5/RB-6): every spelling of the module, from a file outside the checked folders", () => {
    for (const spec of [
      "@/platform/voice/canonical-wav",
      "@/platform/voice/canonical-wav.js",
      "@/platform/voice/canonical-wav.ts",
      "./platform/voice/canonical-wav.mjs",
    ]) {
      expect([
        spec,
        r2Problems("proxy.ts", `import { ${ENCODER} } from "${spec}";`).length,
      ]).toEqual([spec, 1]);
    }
    expect(
      r2Problems(
        "platform/voice/x.ts",
        `import { ${ENCODER} } from "./canonical-wav.ts";`
      )
    ).toHaveLength(1);
    expect(
      r2Problems(
        "platform/voice/x.ts",
        `import { ${ENCODER} } from "../voice/canonical-wav/index";`
      )
    ).toHaveLength(1);
    expect(
      r2Problems(
        "proxy.ts",
        `import { ${ENCODER} } from "@/platform/voice/canonical-wavy";`
      )
    ).toEqual([]);
  });

  it("[self-test] R3 (RB-7): string element access, Reflect.get and the webkit-prefixed constructors", () => {
    const text = [
      'const R = (window as any)["MediaRecorder"];',
      "const C = new webkitOfflineAudioContext(1, 1, 16000);",
      'new webkitAudioContext()["decodeAudioData"](b);',
      'const g = Reflect.get(navigator.mediaDevices, "getUserMedia");',
    ].join("\n");
    expect(browserApiIn("hooks/x.ts", text)).toEqual(
      [
        "MediaRecorder",
        "decodeAudioData",
        "getUserMedia",
        "webkitAudioContext",
        "webkitOfflineAudioContext",
      ].sort()
    );
  });

  it("[self-test] R4 (RA-10/RB-7): destructuring, Reflect.get, getOwnPropertyDescriptor, navigator.platform", () => {
    const text = [
      "const { userAgent } = navigator;",
      "const { vendor: v } = navigator;",
      'const a = Reflect.get(navigator, "appVersion");',
      'const d = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgentData");',
      "const p = navigator.platform;",
    ].join("\n");
    expect(r4Problems(BROWSER_AUDIO, text).map((x) => x.split(" — ")[0])).toEqual([
      `${BROWSER_AUDIO}: reads userAgent`,
      `${BROWSER_AUDIO}: reads vendor`,
      `${BROWSER_AUDIO}: reads appVersion`,
      `${BROWSER_AUDIO}: reads userAgentData`,
      `${BROWSER_AUDIO}: reads platform`,
    ]);
  });

  it("[self-test] R4: navigator.userAgent, navigator['vendor'], userAgentData are reported", () => {
    const text = [
      "const ua = navigator.userAgent;",
      'const v = navigator["vendor"];',
      "const d = navigator.userAgentData;",
      "// navigator.appVersion in a comment",
    ].join("\n");
    expect(r4Problems(BROWSER_AUDIO, text)).toEqual([
      `${BROWSER_AUDIO}: reads userAgent — decide by capability, never by the browser's name`,
      `${BROWSER_AUDIO}: reads vendor — decide by capability, never by the browser's name`,
      `${BROWSER_AUDIO}: reads userAgentData — decide by capability, never by the browser's name`,
    ]);
  });

  it("[self-test] R1: a browser module importing a server module, a package, or by require", () => {
    const planted = [
      'import { CANONICAL } from "@/platform/voice/canonical-wav";',
      'import { getDb } from "@/lib/db";',
      'import fs from "fs";',
      'const x = require("@/platform/voice/google-stt");',
      'export { y } from "@/lib/z";',
      'import { recogniseAcrossCopies } from "@/platform/kernel/identity";',
      'import { getSingleton } from "@/platform/kernel/singleton";',
    ].join("\n");
    expect(r1Problems(BROWSER_RECORDER, planted)).toEqual([
      `${BROWSER_RECORDER}: imports "@/lib/db" — a browser module imports only ${CANONICAL} and ${IDENTITY}`,
      `${BROWSER_RECORDER}: imports "fs" — a browser module imports only ${CANONICAL} and ${IDENTITY}`,
      `${BROWSER_RECORDER}: imports "@/platform/voice/google-stt" — a browser module imports only ${CANONICAL} and ${IDENTITY}`,
      `${BROWSER_RECORDER}: imports "@/lib/z" — a browser module imports only ${CANONICAL} and ${IDENTITY}`,
      `${BROWSER_RECORDER}: imports "@/platform/kernel/singleton" — a browser module imports only ${CANONICAL} and ${IDENTITY}`,
    ]);
    // The identity file itself imports nothing: a planted import there is reported.
    expect(r1Problems(IDENTITY_FILE, 'import { x } from "@/lib/z";')).toHaveLength(1);
  });

  it("[self-test] R2: a route importing the encoder, renamed, by namespace, or re-exported", () => {
    const route = "app/api/x/route.ts";
    expect(
      r2Problems(route, `import { ${ENCODER} as enc } from "${CANONICAL}";`)
    ).toHaveLength(1);
    expect(r2Problems(route, `import * as W from "${CANONICAL}";`)).toHaveLength(1);
    expect(r2Problems(route, `export { ${ENCODER} } from "${CANONICAL}";`)).toHaveLength(
      1
    );
    expect(
      r2Problems("platform/voice/x.ts", `import { ${ENCODER} } from "./canonical-wav";`)
    ).toHaveLength(1);
    expect(
      r2Problems(route, `import { checkCanonicalWav } from "${CANONICAL}";`)
    ).toEqual([]);
    expect(
      r2Problems(BROWSER_AUDIO, `import { ${ENCODER} } from "${CANONICAL}";`)
    ).toEqual([]);
  });

  it("[self-test] R3: an identifier counts; a comment or a string does not; an exception is honoured", () => {
    const text = [
      "// MediaRecorder in a comment",
      'const s = "getUserMedia in a string";',
      "const r = new MediaRecorder(stream);",
      "ctx.decodeAudioData(buf);",
    ].join("\n");
    expect(r3Problems("hooks/useX.ts", text, {})).toEqual([
      `hooks/useX.ts: uses MediaRecorder — browser audio lives in ${BROWSER_MODULES.join(" and ")}`,
      `hooks/useX.ts: uses decodeAudioData — browser audio lives in ${BROWSER_MODULES.join(" and ")}`,
    ]);
    expect(r3Problems("hooks/useX.ts", text, { "hooks/useX.ts": "why" })).toEqual([]);
    expect(
      browserApiIn("a.ts", "// OfflineAudioContext\nconst t = 'getUserMedia';")
    ).toEqual([]);
  });

  it("[self-test] R5: an app/api route importing toCanonicalWav; a lib file re-exporting it; a dynamic import", () => {
    const files: Record<string, string> = {
      "app/api/x/route.ts":
        'import { toCanonicalWav } from "@/platform/voice/browser-audio";',
      "lib/audio.ts": 'export * from "../platform/voice/browser-audio.ts";',
      "lib/rec.ts": 'const r = await import("@/platform/voice/browser-recorder/index");',
      "lib/clean.ts":
        'import { checkCanonicalWav } from "@/platform/voice/canonical-wav";',
    };
    expect(r5Importers(Object.keys(files), (f) => files[f]).sort()).toEqual([
      "app/api/x/route.ts",
      "lib/audio.ts",
      "lib/rec.ts",
    ]);
  });

  it("[self-test] R3: AudioContext is browser audio API too", () => {
    expect(browserApiIn("hooks/x.ts", "const c = new AudioContext();")).toEqual([
      "AudioContext",
    ]);
  });

  it("[self-test] an exception whose file uses no browser audio API would fail its check", () => {
    expect(browserApiIn("hooks/useAudioRecorder.ts", "export const x = 1;")).toEqual([]);
  });
  it("[self-test] R5 (R2, A-L20): a route, a server action or a platform module declared as a consumer is refused", () => {
    expect(
      r5ConsumerProblems("hooks/useX.ts", '/** h */\n"use client";\nexport {};')
    ).toEqual([]);
    expect(
      r5ConsumerProblems("app/api/x/route.ts", "export async function POST() {}")
    ).toEqual([
      'R5: app/api/x/route.ts is a declared browser consumer but not a "use client" file',
      "R5: app/api/x/route.ts is server code — a browser module never runs there",
    ]);
    expect(
      r5ConsumerProblems("lib/act.ts", '"use server";\nexport async function a() {}')
    ).toEqual([
      'R5: lib/act.ts is a declared browser consumer but not a "use client" file',
      "R5: lib/act.ts is server code — a browser module never runs there",
    ]);
    expect(
      r5ConsumerProblems("platform/voice/x.ts", '"use client";\nexport {};')
    ).toEqual([
      "R5: platform/voice/x.ts is server code — a browser module never runs there",
    ]);
  });
});
