/**
 * __tests__/identity-across-copies.test.ts — every identity check holds across the build's module
 * copies (TASK-240, ADR-062)
 *
 * @guard a class checked with instanceof, a private brand, a weak collection or AsyncLocalStorage,
 * a module's own Symbol, or module state that a second copy of its module would break, with no mark
 * and no listed reason
 *
 * A production build bundles instrumentation apart from the routes, and the route layers apart from
 * each other, so a module they share is loaded more than once in one process. The provider
 * installed at boot threw the boot copy's AudioConversionError and the route's `instanceof` — its
 * own copy's class — was false: a WAV with an 8 kHz header answered 500 on playform-dev
 * (2026-12-19). The scan (scripts/identity-scan.cjs) reads every bundled file (SCAN_ROOTS) and
 * refuses exactly these (ADR-062 D5 and TASK-240 list the same seventeen):
 *
 *   1. an `instanceof` whose right side the scan cannot resolve to a class name;
 *   2. a class any `instanceof` names (an import alias or a namespace member resolved to the
 *      exported name) without `static { recogniseAcrossCopies(this, "<key>"); }`;
 *   3. an `instanceof` naming a class that is neither declared here nor a runtime global, unless
 *      identity-register.json's `packageClasses` says why it is one class in the process;
 *   4. a class marked more than once;
 *   5. a key other than `datankare.<the file's directory, dotted>.<the class>.v<n>`;
 *   6. a key two classes share;
 *   7. a `recogniseAcrossCopies` call anywhere but as a statement of a class's static block, as
 *      `(this, "<key>")`;
 *   8. an identity check that bypasses `instanceof` (`.constructor ===`, `isPrototypeOf`, a
 *      comparison with `X.prototype`) against a class declared here;
 *   9. a `.name` or `["name"]` compared with such a class's name (`err.name === "X"`, `case "X":`
 *      of `switch (err.name)`);
 *  10. a class's name read (`x.constructor.name`, or `X.name` for a class declared here), which the
 *      production build minifies (`av`);
 *  11. the kernel's identity or singleton import placed after a doc comment, which then documents
 *      the import instead of its declaration;
 *  12. an import from a top-level directory that is neither a scan root nor listed in `NOT_CODE`;
 *  13. a register class whose key differs from the code's, or a register class the code does not
 *      mark;
 *  14. an item with no reason of four words or more in the register: a package class (3); a private
 *      brand (`#x in y`, or `other.#x` read on another object); a `brandAcrossCopies` registration;
 *      a registry (`new` WeakMap, WeakSet, WeakRef, FinalizationRegistry or AsyncLocalStorage:
 *      bare, renamed by its import, held in a top-level `const`, or through `globalThis`, `window`,
 *      `self`, `global` or a namespace); a module-private `Symbol(…)`; module state (a top-level
 *      `let` or `var`; a top-level `const` made by `new` other than a `Map`, a `Set`, `Intl.*`,
 *      `RegExp`, `TextEncoder`, `TextDecoder` or `URL`; a top-level binding that a reference
 *      changes in place, or hands where the scan cannot follow it, in its own file or any file that
 *      imports it, through an alias of it or of a part of it that the scan models (ADR-062 D6); an
 *      object literal whose own methods change or hand on `this`; a mutable static field); or a
 *      text or regex literal naming a class declared here (other than the class's own
 *      `this.name = "X"`);
 *  15. a register entry in those sections the scan no longer finds;
 *  16. a `brandAcrossCopies` call whose key is not a literal `"datankare.<…>.v<n>"`;
 *  17. a reference to a top-level binding in a syntactic position the module-state reading has no
 *      rule for (the problem names it): it cannot be listed, only rewritten or taught to the scan.
 *
 * Rules 10–12 and the R2 items of 14 came with fix round R2 (REVIEW-A L2, L3, N4; REVIEW-B M1, L1,
 * L5, N1); 14's renamed and held registries, its instances made by `new` and its changes through a
 * local alias or an importer with R3 (REVIEW-R2-A L2, REVIEW-R2-B L1); 14's reading of module state
 * reference by reference, and 17, with R4 (REVIEW-R3 L1); the ten forms REVIEW-R4 L1 found it read
 * as plain reads, with R5. ADR-062 D6 states its limits: it reads the forms it models, and a form
 * it does not model may read as a read. The three lists hold the same text, rule by rule (a test
 * below; R3, REVIEW-R2-B N2).
 *
 * Runs in every repository that takes the platform's tests, over its own code and register.
 *
 * @jest-environment node
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const scan = require("../scripts/identity-scan.cjs") as {
  identityProblems: (root: string, register: Record<string, unknown>) => string[];
  readRegister: (root: string) => Record<string, unknown>;
  scanIdentity: (root: string) => {
    classes: { name: string; file: string; keys: string[] }[];
    checks: { name: string | null; file: string }[];
  };
  bundledFiles: (root: string) => string[];
  SCAN_ROOTS: string[];
};

const ROOT = join(__dirname, "..");

// A temporary tree per test of the self-tests below: `plant` writes files into it.
let root: string;
const plant = (files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
};
const usePlantedTree = () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "identity-scan-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
};

const MARKED = (dir: string, name: string) =>
  `import { recogniseAcrossCopies } from "@/platform/kernel/identity";
export class ${name} extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.${dir}.${name}.v1");
  }
}
`;

/**
 * A numbered list's items as text: each rule's lines joined, comment marks and wrapping removed.
 */
const numberedRules = (text: string) => {
  const rules: { n: number; text: string }[] = [];
  let open = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^\s*\*?\s*/, "");
    const item = /^(\d+)\. (.*)$/.exec(line);
    if (item) {
      rules.push({ n: Number(item[1]), text: item[2] });
      open = true;
    } else if (line === "" || /^- /.test(line)) open = false;
    else if (open) rules[rules.length - 1].text += ` ${line}`;
  }
  return rules;
};
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  return start < 0 ? "" : text.slice(start, text.indexOf(to, start + from.length));
};
/** The guard's rules as its header, ADR-062 D5 and TASK-240 list them (R3, REVIEW-R2-B N2). */
const ruleLists = (
  root: string,
  edit: (rel: string, text: string) => string = (_, t) => t
) => {
  const read = (rel: string) => edit(rel, readFileSync(join(root, rel), "utf8"));
  return {
    header: numberedRules(
      between(
        read("__tests__/identity-across-copies.test.ts"),
        "refuses exactly",
        "Rules 10–12"
      )
    ),
    adr: numberedRules(
      between(
        read("docs/adr/ADR-062-class-identity-across-module-copies.md"),
        "### D5",
        "### D6"
      )
    ),
    task: numberedRules(
      between(read("docs/TASKS.md"), "- **The guard**", "- **Module state moved")
    ),
  };
};

describe("identity across module copies (TASK-240)", () => {
  it("every identity check in the bundled code holds across copies or is listed with its reason", () => {
    expect(scan.identityProblems(ROOT, scan.readRegister(ROOT))).toEqual([]);
  });

  it("the scan reads the code that is bundled, and only that", () => {
    const files = scan.bundledFiles(ROOT);
    expect(files).toContain("platform/voice/audio-format-types.ts");
    expect(files).toContain("instrumentation.ts");
    expect(files.some((f) => /__tests__\/|\.test\.|\.d\.ts$/.test(f))).toBe(false);
    // R2 (REVIEW-A L3, REVIEW-B L1): every bundled root; the guard above refuses an import from any
    // other top-level directory, so a new one cannot go unread.
    expect(scan.SCAN_ROOTS).toEqual(
      expect.arrayContaining(["prompts", "types", "vendor"])
    );
    expect(files.some((f) => f.startsWith("prompts/"))).toBe(true);
  });

  it("the guard's rules are listed alike, text for text, in its header, ADR-062 D5 and TASK-240 (R3, REVIEW-R2-B N2)", () => {
    const lists = ruleLists(ROOT);
    // BECAUSE: R2 compared the numbering only; a reworded rule in one list passed.
    expect(lists.header).toHaveLength(17);
    expect(lists.header.map((r) => r.n)).toEqual(
      Array.from({ length: 17 }, (_, i) => i + 1)
    );
    expect(lists.adr).toEqual(lists.header);
    expect(lists.task).toEqual(lists.header);
  });

  it("the class this batch was found by is marked, and every check of it is seen", () => {
    const found = scan.scanIdentity(ROOT);
    const audio = found.classes.find((c) => c.name === "AudioConversionError");
    expect(audio?.keys).toEqual(["datankare.platform.voice.AudioConversionError.v1"]);
    expect(
      found.checks.filter((c) => c.name === "AudioConversionError").length
    ).toBeGreaterThan(0);
  });
});

describe("[self-test] the scan reports each planted violation (TASK-240)", () => {
  usePlantedTree();

  it("[self-test] a clean tree with a marked class and a listed WeakSet has no problem", () => {
    plant({
      "platform/x/errors.ts": MARKED("platform.x", "XError"),
      "platform/x/use.ts": `import { XError } from "./errors";
const seen = new WeakSet<object>();
export const isX = (e: unknown) => e instanceof XError || seen.has(e as object);
`,
    });
    const register = {
      classes: { "platform/x/errors.ts#XError": "datankare.platform.x.XError.v1" },
      registries: { "platform/x/use.ts#seen": "a cache that another copy recomputes" },
    };
    expect(scan.identityProblems(root, register)).toEqual([]);
  });

  it("[self-test] a checked class with no mark, through an alias and a namespace", () => {
    plant({
      "platform/x/errors.ts":
        "export class XError extends Error {}\nexport class YError extends Error {}\n",
      "app/api/x/route.ts": `import { XError as Renamed } from "@/platform/x/errors";
import * as errors from "@/platform/x/errors";
export const a = (e: unknown) => e instanceof Renamed;
export const b = (e: unknown) => e instanceof errors.YError;
`,
    });
    const problems = scan.identityProblems(root, {});
    expect(problems.join("\n")).toMatch(
      /platform\/x\/errors\.ts:1 class XError is checked with instanceof \(app\/api\/x\/route\.ts:3\) but is not recognised across module copies: add static \{ recogniseAcrossCopies\(this, "datankare\.platform\.x\.XError\.v1"\); \}/
    );
    expect(problems.join("\n")).toMatch(/class YError is checked with instanceof/);
  });

  it("[self-test] a wrong key, a shared key, a second mark and a mark outside a static block", () => {
    plant({
      "platform/x/a.ts": `import { recogniseAcrossCopies } from "@/platform/kernel/identity";
export class AError extends Error {
static {
  recogniseAcrossCopies(this, "datankare.platform.y.AError.v1");
}
}
export class BError extends Error {
static {
  recogniseAcrossCopies(this, "datankare.platform.x.BError.v1");
  recogniseAcrossCopies(this, "datankare.platform.x.BError.v2");
}
}
export class CError extends Error {}
recogniseAcrossCopies(CError, "datankare.platform.x.CError.v1");
`,
      "platform/x/b.ts": `import { recogniseAcrossCopies } from "@/platform/kernel/identity";
export class BError extends Error {
static {
  recogniseAcrossCopies(this, "datankare.platform.x.BError.v1");
}
}
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    expect(text).toMatch(
      /class AError is marked "datankare\.platform\.y\.AError\.v1": the key must be "datankare\.platform\.x\.AError\.v<n>"/
    );
    expect(text).toMatch(/class BError is marked 2 times/);
    expect(text).toMatch(
      /class BError's key "datankare\.platform\.x\.BError\.v1" is also platform\/x\/a\.ts#BError's/
    );
    expect(text).toMatch(
      /platform\/x\/a\.ts:14 recogniseAcrossCopies is called outside a class's static block/
    );
  });

  it("[self-test] an unlisted brand, registry, sentinel, brand registration and package class", () => {
    plant({
      "platform/x/w.ts": `import { brandAcrossCopies } from "@/platform/kernel/identity";
import { Foreign } from "some-package";
const made = new WeakMap<object, number>();
const TOKEN = Symbol("token");
export class Wav {
#bytes = 1;
static {
  brandAcrossCopies("datankare.platform.x.Wav.v1", (x) => #bytes in x);
}
}
export const f = (e: unknown) => e instanceof Foreign && made.has(e) && TOKEN;
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    expect(text).toMatch(/brands: platform\/x\/w\.ts#Wav\.#bytes has no reason/);
    expect(text).toMatch(
      /brandRegistrations: platform\/x\/w\.ts#datankare\.platform\.x\.Wav\.v1 has no reason/
    );
    expect(text).toMatch(/registries: platform\/x\/w\.ts#made has no reason/);
    expect(text).toMatch(/sentinels: platform\/x\/w\.ts#TOKEN has no reason/);
    expect(text).toMatch(
      /instanceof Foreign: not declared here and not a runtime global/
    );
    // A reason of three words is not one.
    const short = scan.identityProblems(root, {
      registries: { "platform/x/w.ts#made": "a plain cache" },
    });
    expect(short.join("\n")).toMatch(/registries: platform\/x\/w\.ts#made has no reason/);
  });

  it("[self-test] a stale register entry, a register class out of step, a prototype check", () => {
    plant({
      "platform/x/errors.ts": MARKED("platform.x", "XError"),
      "lib/check.ts": `import { XError } from "@/platform/x/errors";
export const same = (e: { constructor: unknown }) => e.constructor === XError;
export const proto = (e: object) => XError.prototype.isPrototypeOf(e);
`,
    });
    const text = scan
      .identityProblems(root, {
        classes: {
          "platform/x/errors.ts#XError": "datankare.platform.x.XError.v2",
          "platform/x/gone.ts#Gone": "datankare.platform.x.Gone.v1",
        },
        registries: { "platform/x/gone.ts#cache": "a cache nothing reads any more" },
      })
      .join("\n");
    expect(text).toMatch(
      /classes: platform\/x\/errors\.ts#XError is marked "datankare\.platform\.x\.XError\.v1" but the register says "datankare\.platform\.x\.XError\.v2"/
    );
    expect(text).toMatch(/classes: platform\/x\/gone\.ts#Gone is listed but not marked/);
    expect(text).toMatch(
      /registries: platform\/x\/gone\.ts#cache is listed but the scan does not find it/
    );
    expect(text).toMatch(
      /lib\/check\.ts:2 compares a prototype or constructor with XError/
    );
    expect(text).toMatch(
      /lib\/check\.ts:3 compares a prototype or constructor with XError/
    );
  });

  it("[self-test] a name compared with a class declared here, by === and by switch", () => {
    plant({
      "platform/x/errors.ts": MARKED("platform.x", "XError"),
      "lib/by-name.ts": `export const a = (e: Error) => e.name === "XError";
export const b = (e: Error) => "XError" !== e.name;
export function c(e: Error) {
switch (e.name) {
  case "XError":
    return 1;
  case "AbortError":
    return 2;
}
}
export const d = (e: Error) => e.name === "AbortError";
`,
    });
    const text = scan
      .identityProblems(root, {
        classes: { "platform/x/errors.ts#XError": "datankare.platform.x.XError.v1" },
      })
      .join("\n");
    expect(text).toMatch(
      /lib\/by-name\.ts:1 compares a name with "XError", a class declared here/
    );
    expect(text).toMatch(/lib\/by-name\.ts:2 compares a name with "XError"/);
    expect(text).toMatch(/lib\/by-name\.ts:5 compares a name with "XError"/);
    expect(text).not.toMatch(/AbortError/);
  });

  it("[self-test] an instanceof the scan cannot resolve to a class name", () => {
    plant({
      "lib/dyn.ts":
        "export const f = (e: unknown, k: { c: Function }) => e instanceof k.c;\n",
    });
    expect(scan.identityProblems(root, {}).join("\n")).toMatch(
      /lib\/dyn\.ts:1 instanceof k\.c: not a class name the scan can resolve/
    );
  });

  it("[self-test] a brand registered under a key that is not a literal of the shape", () => {
    plant({
      "platform/x/k.ts": `import { brandAcrossCopies } from "@/platform/kernel/identity";
const issued = new WeakSet<object>();
const KEY = "datankare.platform.x.K.v1";
export const isK = brandAcrossCopies(KEY, (x) => issued.has(x));
export const isL = brandAcrossCopies("platform.x.L", (x) => issued.has(x));
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    expect(text).toMatch(
      /platform\/x\/k\.ts:4 brandAcrossCopies needs a literal key "datankare\.<…>\.v<n>"/
    );
    expect(text).toMatch(
      /platform\/x\/k\.ts:5 brandAcrossCopies needs a literal key "datankare\.<…>\.v<n>"/
    );
  });

  it("[self-test] tests and declaration files are not read; a runtime global needs nothing", () => {
    plant({
      "platform/x/__tests__/t.test.ts":
        "class T {}\nexport const f = (e: unknown) => e instanceof T;\n",
      "platform/x/a.test.ts":
        "class T {}\nexport const f = (e: unknown) => e instanceof T;\n",
      "lib/globals.ts":
        "export const f = (e: unknown) => e instanceof Error || e instanceof URL;\n",
    });
    expect(scan.identityProblems(root, {})).toEqual([]);
  });
});

describe("[self-test] the scan reports each planted violation (TASK-240 R2)", () => {
  usePlantedTree();

  it("[self-test] R2: a private field read on another object, and every way to make a registry", () => {
    plant({
      "platform/x/m.ts": `import * as hooks from "node:async_hooks";
import { AsyncLocalStorage } from "node:async_hooks";
export class Money {
#cents = 1;
equals(other: Money) {
  return this.#cents === other.#cents;
}
}
const a = new globalThis.WeakSet<object>();
const b = new window["WeakMap"]<object, number>();
const c = new AsyncLocalStorage<true>();
const d = new hooks.AsyncLocalStorage<true>();
export const f = () => [a, b, c, d];
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    // BECAUSE (REVIEW-B M1, REVIEW-A L2): R1 read only \`#x in y\` and a bare \`new WeakSet\`.
    expect(text).toMatch(
      /brands: platform\/x\/m\.ts#Money\.#cents read on another object has no reason/
    );
    for (const name of ["a", "b", "c", "d"])
      expect(text).toMatch(
        new RegExp(`registries: platform/x/m\\.ts#${name} has no reason`)
      );
  });

  it("[self-test] R2: module state — a top-level let, a const changed in place, a mutable static field", () => {
    plant({
      "platform/x/state.ts": `import { getSingleton } from "@/platform/kernel/singleton";
let count = 0;
const issued = new Set<object>();
const byName = new Map<string, number>();
const list: string[] = [];
const totals = { n: 0 };
const flags = { on: false };
const LOOKUP = new Set(["a", "b"]);
const shared = getSingleton("platform.x.shared", () => new Map<string, number>());
export class Holder {
static current = 0;
static readonly fixed = 1;
}
export function touch(o: object) {
count++;
issued.add(o);
byName.set("x", 1);
list.push("y");
totals.n += 1;
delete (flags as { on?: boolean }).on;
shared.set("z", 1);
return LOOKUP.has("a");
}
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    for (const name of [
      "count",
      "issued",
      "byName",
      "list",
      "totals",
      "flags",
      "Holder.current",
    ])
      expect(text).toMatch(
        new RegExp(
          `moduleState: platform/x/state\\.ts#${name.replace(".", "\\.")} has no reason`
        )
      );
    // Read only, or the process's own (ADR-032's registry): nothing to list.
    expect(text).not.toMatch(/#LOOKUP|#shared|#Holder\.fixed/);
  });

  it("[self-test] R2: a class's name as text — element access, a set, a regex — and a minified name read", () => {
    plant({
      "platform/x/errors.ts": MARKED("platform.x", "XError").replace(
        "  }\n}",
        '  }\n  constructor() {\n    super("x");\n    this.name = "XError";\n  }\n}'
      ),
      "lib/by-text.ts": `import { XError } from "@/platform/x/errors";
export const a = (e: Error) => e["name"] === "XError";
const NAMES = new Set(["XError"]);
export const b = (e: Error) => NAMES.has(e.name);
export const c = (e: Error) => /XError|Other/.test(e.name);
export const d = (e: Error) => e.constructor.name;
export const f = () => XError.name;
`,
    });
    const register = {
      classes: { "platform/x/errors.ts#XError": "datankare.platform.x.XError.v1" },
    };
    const text = scan.identityProblems(root, register).join("\n");
    // BECAUSE (REVIEW-A N4): R1 read only \`x.name\` compared with a literal, and a switch.
    expect(text).toMatch(/lib\/by-text\.ts:2 compares a name with "XError"/);
    expect(text).toMatch(/nameLiterals: lib\/by-text\.ts#XError has no reason/);
    // BECAUSE (REVIEW-B L5): a constructor's or a class's name is minified in the build.
    expect(text).toMatch(
      /lib\/by-text\.ts:6 reads a constructor's name, which the production build minifies/
    );
    expect(text).toMatch(/lib\/by-text\.ts:7 reads class XError's name/);
    // The class's own \`this.name = "XError"\` is not a check.
    expect(text).not.toMatch(/platform\/x\/errors\.ts.*XError has no reason/);
    expect(
      scan.identityProblems(root, {
        ...register,
        nameLiterals: { "lib/by-text.ts#XError": "a label shown to an operator only" },
      })
    ).not.toContainEqual(expect.stringMatching(/nameLiterals/));
  });

  it("[self-test] R2: an import from a directory the scan does not read; data is allowed", () => {
    plant({
      "lib/a.ts": `import x from "@/elsewhere/thing";
import words from "@/messages/en.json";
import y from "../outside/z";
export const f = () => [x, words, y];
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    // BECAUSE (REVIEW-A L3, REVIEW-B L1): R1's roots left prompts/, types/ and vendor/ unread.
    expect(text).toMatch(
      /lib\/a\.ts:1 imports "@\/elsewhere\/thing" from elsewhere\/, which the scan does not read/
    );
    expect(text).toMatch(/imports "\.\.\/outside\/z" from outside\//);
    expect(text).not.toMatch(/messages/);
  });

  it("[self-test] R2: the kernel import between a doc comment and its declaration", () => {
    plant({
      "platform/x/doc.ts": `/**
 * platform/x/doc.ts — the file's header
 */

/** The doc of the type below. */
import { recogniseAcrossCopies } from "@/platform/kernel/identity";

export type T = 1;
export const r = recogniseAcrossCopies;
`,
      "platform/x/ok.ts": `/**
 * platform/x/ok.ts — the file's header
 */
import { recogniseAcrossCopies } from "@/platform/kernel/identity";

/** The doc of the type below. */
export type T = 1;
export const r = recogniseAcrossCopies;
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    // BECAUSE (REVIEW-B N1): R1's tool placed five imports there; nothing refused it.
    expect(text).toMatch(
      /platform\/x\/doc\.ts:6 the import of "@\/platform\/kernel\/identity" follows a doc comment/
    );
    expect(text).not.toMatch(/platform\/x\/ok\.ts/);
  });
});

describe("[self-test] the scan reports each planted violation (TASK-240 R3)", () => {
  usePlantedTree();

  it("[self-test] R3: a registry made through a renamed import or a const holding its constructor", () => {
    plant({
      "platform/x/a.ts": `import { AsyncLocalStorage as Store } from "node:async_hooks";
export const a = new Store<number>();
const W = WeakMap;
export const b = new W<object, number>();
const S = globalThis.WeakSet;
export const c = new S<object>();
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    // BECAUSE (REVIEW-R2-B L1): R2 resolved a bare name, globalThis.X and ns.X only.
    for (const name of ["a", "b", "c"])
      expect(text).toMatch(
        new RegExp(`registries: platform/x/a\\.ts#${name} has no reason`)
      );
  });

  it("[self-test] R3: an exported const changed by another file, by name or a namespace member", () => {
    plant({
      "platform/x/shared.ts": `export const shared: object[] = [];
export const table: Record<string, number> = {};
export const LOOKUP = new Set(["a"]);
`,
      "platform/x/other.ts": `import { shared } from "./shared";
import * as all from "@/platform/x/shared";
export const add = (o: object) => {
  shared.push(o);
  all.table.n = 1;
  return all.LOOKUP.has("a");
};
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    // BECAUSE (REVIEW-R2-A L2): R2 read only the declaring file's own changes.
    expect(text).toMatch(/moduleState: platform\/x\/shared\.ts#shared has no reason/);
    expect(text).toMatch(/moduleState: platform\/x\/shared\.ts#table has no reason/);
    // Read only, by every file: nothing to list.
    expect(text).not.toMatch(/#LOOKUP/);
  });

  it("[self-test] R3: an instance its own methods change, and a change through a local alias", () => {
    plant({
      "platform/x/inst.ts": `class Counter {
  n = 0;
  bump() {
    this.n++;
  }
}
const counter = new Counter();
const cache = new Map<string, number>();
const fmt = new Intl.NumberFormat("en");
const re = new RegExp("a");
const enc = new TextEncoder();
const home = new URL("https://example.com");
export function touch() {
  counter.bump();
  const m = cache;
  m.set("k", 1);
  return [fmt, re, enc, home];
}
`,
    });
    const text = scan.identityProblems(root, {}).join("\n");
    // BECAUSE (REVIEW-R2-A L2): R2 listed a const only when its file changed it by name.
    expect(text).toMatch(/moduleState: platform\/x\/inst\.ts#counter has no reason/);
    expect(text).toMatch(/moduleState: platform\/x\/inst\.ts#cache has no reason/);
    // Instances that hold nothing a module changes: nothing to list.
    expect(text).not.toMatch(/inst\.ts#(?:fmt|re|enc|home) has no reason/);
  });

  it("[self-test] R3: a rule reworded in one list, or a rule missing, is told apart", () => {
    const reworded = ruleLists(ROOT, (rel, text) =>
      rel.endsWith("ADR-062-class-identity-across-module-copies.md")
        ? text.replace(
            "9. a `.name` or",
            "9. a comment longer than 100 characters, or a `.name` or"
          )
        : text
    );
    expect(reworded.adr).not.toEqual(reworded.header);
    expect(reworded.adr[8].text).toMatch(/^a comment longer than 100 characters/);
    const dropped = ruleLists(ROOT, (rel, text) =>
      rel === "docs/TASKS.md" ? text.replace(/\n {2}15\. [^\n]*/, "") : text
    );
    expect(dropped.task).toHaveLength(16);
    expect(dropped.task).not.toEqual(dropped.header);
  });
});

/** The scan's module state and unread forms for a planted tree (R4). */
type StateEntry = { file: string; name: string; how: string; where?: { why: string } };
const stateOf = (dir: string) =>
  scan.scanIdentity(dir) as unknown as {
    moduleState: StateEntry[];
    registries: { name: string }[];
    unreadForms: { root: string; why: string }[];
  };
/** `file#name` → how the scan lists it (several hows: the first found). */
const hows = (dir: string) =>
  Object.fromEntries(stateOf(dir).moduleState.map((m) => [`${m.file}#${m.name}`, m.how]));

/**
 * Each form REVIEW-R3 L1 found R3 did not read (its plants, proof/r3-review), one self-test each:
 * planted, and the scan must list the planted const with how it is changed or where it escapes.
 */
const R4_FORMS: {
  form: string;
  files: Record<string, string>;
  listed: Record<string, string>;
}[] = [
  {
    form: "1. a const exported through an export list, renamed, or as the default, changed by an importer",
    files: {
      "platform/x/a.ts": `const shared: number[] = [];
const table: Record<string, number> = {};
const other: number[] = [];
export { shared, other as renamed };
export default table;
`,
      "platform/x/b.ts": `import table, { shared, renamed } from "./a";
export function f() {
  shared.push(1);
  renamed.push(2);
  table.x = 1;
}
`,
    },
    listed: {
      "platform/x/a.ts#shared": "imported",
      "platform/x/a.ts#other": "imported",
      "platform/x/a.ts#table": "imported",
    },
  },
  {
    form: "2. an alias through `as`, `satisfies`, `!` or parentheses, and an alias of an alias",
    files: {
      "platform/x/a.ts": `const cache = new Map<string, number>();
const seen = new Set<string>();
const list: number[] = [];
export function f() {
  const m = cache as Map<string, number>;
  m.set("a", 1);
  const a = seen;
  const b = a;
  b.add("x");
  const l = (list satisfies number[])!;
  l.push(1);
}
`,
    },
    listed: {
      "platform/x/a.ts#cache": "changed",
      "platform/x/a.ts#seen": "changed",
      "platform/x/a.ts#list": "changed",
    },
  },
  {
    form: "3. a part destructured from an imported const (`{ a }`, `[a]`), then changed",
    files: {
      "platform/x/a.ts": `export const box = { items: [] as number[] };
export const pair: number[][] = [[]];
`,
      "platform/x/b.ts": `import { box, pair } from "./a";
export function f() {
  const { items } = box;
  items.push(1);
  const [first] = pair;
  first.push(2);
}
`,
    },
    listed: { "platform/x/a.ts#box": "imported", "platform/x/a.ts#pair": "imported" },
  },
  {
    form: "4. Object.assign, Object.defineProperty and Reflect.set on an imported const",
    files: {
      "platform/x/a.ts": `export const table: Record<string, number> = {};
export const props: Record<string, number> = {};
export const t: Record<string, number> = {};
`,
      "platform/x/b.ts": `import { table, props, t } from "./a";
export function f() {
  Object.assign(table, { a: 1 });
  Object.defineProperty(props, "a", { value: 1 });
  Reflect.set(t, "a", 1);
}
`,
    },
    listed: {
      "platform/x/a.ts#table": "imported",
      "platform/x/a.ts#props": "imported",
      "platform/x/a.ts#t": "imported",
    },
  },
  {
    form: "5. a renamed re-export (`export { a as b } from`), then changed by its importer",
    files: {
      "platform/x/a.ts": `export const shared: number[] = [];
`,
      "platform/x/c.ts": `export { shared as s2 } from "./a";
`,
      "platform/x/b.ts": `import { s2 } from "./c";
export function f() {
  s2.push(1);
}
`,
    },
    listed: { "platform/x/a.ts#shared": "imported" },
  },
  {
    form: "6. a dynamic import, awaited or through `.then`, and its member changed",
    files: {
      "platform/x/a.ts": `export const shared: number[] = [];
export const other: number[] = [];
`,
      "platform/x/b.ts": `export async function f() {
  const m = await import("./a");
  m.shared.push(1);
  await import("./a").then((n) => n.other.push(2));
}
`,
    },
    listed: { "platform/x/a.ts#shared": "imported", "platform/x/a.ts#other": "imported" },
  },
  {
    form: "7. a getter that returns the const, then its result changed",
    files: {
      "platform/x/a.ts": `const list: number[] = [];
export const getList = () => list;
`,
      "platform/x/b.ts": `import { getList } from "./a";
export function f() {
  getList().push(1);
}
`,
    },
    listed: { "platform/x/a.ts#list": "imported" },
  },
  {
    form: "8. a stateful object not made by `new`: an object literal changing `this`, a factory's closure, an IIFE",
    files: {
      "platform/x/a.ts": `const counter = { n: 0, bump() { this.n++; } };
function make() {
  let n = 0;
  return { bump: () => ++n };
}
const made = make();
const iife = (() => {
  let n = 0;
  return () => ++n;
})();
export function f() {
  counter.bump();
  made.bump();
  return iife();
}
`,
    },
    listed: {
      "platform/x/a.ts#counter": "instance",
      "platform/x/a.ts#made": "escapes",
      "platform/x/a.ts#iife": "escapes",
    },
  },
  {
    form: "9. a const passed to a function that changes it: an own helper (followed) or a package's (an escape)",
    files: {
      "platform/x/a.ts": `import { put } from "./b";
import { merge } from "some-package";
const cache = new Map<string, number>();
const options = { a: 1 };
export function f() {
  put(cache, "a");
  merge(options, {});
}
`,
      "platform/x/b.ts": `export function put(m: Map<string, number>, k: string) {
  m.set(k, 1);
}
`,
    },
    listed: { "platform/x/a.ts#cache": "imported", "platform/x/a.ts#options": "escapes" },
  },
  {
    form: "10. a parameter default, a for-of element, a callback's element, a local holder",
    files: {
      "platform/x/a.ts": `const cache = new Map<string, number>();
const items = [{ n: 0 }];
const rows = [{ n: 0 }];
const kept = { n: 0 };
export function f(m = cache) {
  m.set("a", 1);
  for (const it of items) it.n++;
  rows.forEach((r) => {
    r.n = 1;
  });
  const out: { n: number }[] = [];
  out.push(kept);
  out[0].n = 2;
}
`,
    },
    listed: {
      "platform/x/a.ts#cache": "changed",
      "platform/x/a.ts#items": "changed",
      "platform/x/a.ts#rows": "changed",
      "platform/x/a.ts#kept": "changed",
    },
  },
];

describe("[self-test] the scan reports each planted violation (TASK-240 R4)", () => {
  usePlantedTree();

  it.each(R4_FORMS)("[self-test] R4: $form", ({ files, listed }) => {
    plant(files);
    // BECAUSE (REVIEW-R3 L1): R3 read changes only through an `export const`, a bare alias, a
    // MUTATORS call, an assignment, `++`/`--` or `delete`, and `new X()` as the only stateful
    // object; each form here passed it.
    expect(hows(root)).toMatchObject(listed);
    const text = scan.identityProblems(root, {}).join("\n");
    for (const key of Object.keys(listed))
      expect(text).toContain(`moduleState: ${key} has no reason`);
  });

  it("[self-test] R4: a Map or Set constant every reference reads is not listed; one passed to a package is", () => {
    plant({
      "platform/x/a.ts": `import { send } from "some-package";
const LOOKUP = new Set(["a", "b"]);
const NAMES = new Map([["a", "A"]]);
const SENT = new Map<string, number>();
export function f(k: string) {
  send(SENT);
  return LOOKUP.has(k) ? NAMES.get(k) : [...LOOKUP].join(",");
}
`,
    });
    // The Map/Set exemption from the instance rule (R3) holds because every reference is read: a
    // Map or Set no reference changes or hands on cannot be changed (R4, REVIEW-R3 L1 and N2).
    const found = hows(root);
    expect(found["platform/x/a.ts#SENT"]).toBe("escapes");
    expect(found).not.toHaveProperty(["platform/x/a.ts#LOOKUP"]);
    expect(found).not.toHaveProperty(["platform/x/a.ts#NAMES"]);
  });

  it("[self-test] R4: a reference in a form the scan has no rule for fails, and a reason does not silence it", () => {
    plant({
      "platform/x/a.ts": `const cache = new Map<string, number>();
export function f() {
  let a: Map<string, number> | undefined;
  ({ a = cache } = {} as { a?: Map<string, number> });
  return a;
}
`,
    });
    const found = stateOf(root);
    // BECAUSE (REVIEW-R3 L1): R3 passed a form it did not model silently; R4 names it (rule 17).
    expect(found.unreadForms).toEqual([
      expect.objectContaining({
        root: "platform/x/a.ts#cache",
        why: "ShorthandPropertyAssignment",
      }),
    ]);
    const listed = {
      moduleState: { "platform/x/a.ts#cache": "a reason of four words or more" },
    };
    expect(scan.identityProblems(root, listed).join("\n")).toMatch(
      /platform\/x\/a\.ts:4 reaches platform\/x\/a\.ts#cache in a form the module-state scan does not read \(ShorthandPropertyAssignment\)/
    );
  });

  it("[self-test] R4: what only reads is not listed — a primitive, a literal read by member, a function, a JSON value", () => {
    plant({
      "platform/x/a.ts": `import messages from "@/messages/en.json";
export const LIMIT = 10;
export const CONFIG = { timeout: 5, names: ["a", "b"] };
export function helper(): string {
  return "x";
}
export const label = (k: string) => (messages as Record<string, string>)[k] ?? k;
`,
      "platform/x/b.ts": `import { CONFIG, LIMIT, helper } from "./a";
export function f(n: number) {
  return n < LIMIT && CONFIG.names.includes(helper()) ? CONFIG.timeout : 0;
}
`,
      "messages/en.json": `{ "a": "A" }`,
    });
    expect(hows(root)).toEqual({});
  });
});

/**
 * Each form REVIEW-R4 L1 found R4 read as a plain read (its plants, proof/r4-review), one self-test
 * each: planted, and the scan must list the planted const with how it is changed or where it
 * escapes. Each is a call whose summary R4 had wrong, or a syntax R4 did not follow.
 */
const R5_FORMS: {
  form: string;
  files: Record<string, string>;
  listed: Record<string, string>;
}[] = [
  {
    form: "1. a constructor's parameter property, given the const as an argument or as its default",
    files: {
      "platform/x/a.ts": `const list: number[] = [];
const DEFAULT = { rules: [] as number[] };
class Box {
  constructor(private items: number[]) {}
  add() {
    this.items.push(1);
  }
}
export class Store {
  constructor(private readonly initial = DEFAULT) {}
  add() {
    this.initial.rules.push(1);
  }
}
export function f() {
  new Box(list).add();
}
`,
    },
    listed: { "platform/x/a.ts#list": "escapes", "platform/x/a.ts#DEFAULT": "escapes" },
  },
  {
    form: "2. `arguments` read by a function that declares the parameter, in its file or another",
    files: {
      "platform/x/a.ts": `import { put } from "./b";
const items: number[] = [];
const more: number[] = [];
function own(_l: number[]) {
  (arguments[0] as number[]).push(1);
}
export function f() {
  own(items);
  put(more);
}
`,
      "platform/x/b.ts": `export function put(_l: number[]) {
  (arguments[0] as number[]).push(1);
}
`,
    },
    listed: { "platform/x/a.ts#items": "escapes", "platform/x/a.ts#more": "escapes" },
  },
  {
    form: "3. a derived class with no constructor, given the const: its own base's, or a package's",
    files: {
      "platform/x/a.ts": `import { Base as Outside } from "some-package";
class Base {
  items: number[];
  constructor(items: number[]) {
    this.items = items;
  }
}
class Sub extends Base {}
class Far extends Outside {}
const list: number[] = [];
const other: number[] = [];
export function f() {
  return [new Sub(list), new Far(other)];
}
`,
    },
    listed: { "platform/x/a.ts#list": "escapes", "platform/x/a.ts#other": "escapes" },
  },
  {
    form: "4. `Array.of`, holding the const itself",
    files: {
      "platform/x/a.ts": `const o = { n: 0 };
export function f() {
  const [x] = Array.of(o);
  x.n = 1;
}
`,
    },
    listed: { "platform/x/a.ts#o": "changed" },
  },
  {
    form: "5. `Object.fromEntries`, holding an entry's second item, or the const's own entries' items",
    files: {
      "platform/x/a.ts": `const o = { n: 0 };
const items = [["a", { n: 0 }]] as const;
export function f() {
  Object.fromEntries([["a", o]]).a.n = 1;
  (Object.fromEntries(items) as Record<string, { n: number }>).a.n = 1;
}
`,
    },
    listed: { "platform/x/a.ts#o": "changed", "platform/x/a.ts#items": "changed" },
  },
  {
    form: "6. an array's `entries()`, yielding `[index, element]` pairs",
    files: {
      "platform/x/a.ts": `const items = [{ n: 0 }];
const rows = [{ n: 0 }];
export function f() {
  for (const [, v] of items.entries()) v.n = 1;
  for (const e of rows.entries()) e[1].n = 1;
}
`,
    },
    listed: { "platform/x/a.ts#items": "changed", "platform/x/a.ts#rows": "changed" },
  },
  {
    form: "7. `Array.from`'s second argument, a callback given the elements",
    files: {
      "platform/x/a.ts": `const o = [{ n: 0 }];
export function f() {
  return Array.from(o, (v) => {
    v.n = 1;
    return v;
  });
}
`,
    },
    listed: { "platform/x/a.ts#o": "changed" },
  },
  {
    form: "8. `sort`'s comparator, on a copy of the const",
    files: {
      "platform/x/a.ts": `const items = [{ n: 0 }];
export function f() {
  return [...items].sort((a, b) => {
    a.n = 1;
    return b.n;
  });
}
`,
    },
    listed: { "platform/x/a.ts#items": "changed" },
  },
  {
    form: "9. `import a = require(...)` of an own file, then a member changed",
    files: {
      "platform/x/a.ts": `export const shared: number[] = [];
`,
      "platform/x/b.ts": `import a = require("./a");
export function f() {
  a.shared.push(1);
}
`,
    },
    listed: { "platform/x/a.ts#shared": "imported" },
  },
  {
    form: "10. a runtime constructor that keeps an argument: an `Error`'s `cause`",
    files: {
      "platform/x/a.ts": `const list: number[] = [];
export function f() {
  const e = new Error("x", { cause: list });
  (e.cause as number[]).push(1);
}
`,
    },
    listed: { "platform/x/a.ts#list": "escapes" },
  },
];

describe("[self-test] the scan reports each planted violation (TASK-240 R5)", () => {
  usePlantedTree();

  it.each(R5_FORMS)("[self-test] R5: $form", ({ files, listed }) => {
    plant(files);
    // BECAUSE (REVIEW-R4 L1): R4's scan read each form here as a plain read (a call summary it had
    // wrong, or a syntax it did not follow), so the planted const was neither listed nor unread.
    expect(hows(root)).toMatchObject(listed);
    const text = scan.identityProblems(root, {}).join("\n");
    for (const key of Object.keys(listed))
      expect(text).toContain(`moduleState: ${key} has no reason`);
  });

  it("[self-test] R5: a literal's method whose `this` reaches a form with no rule fails, and a reason does not silence it", () => {
    plant({
      "platform/x/a.ts": `const counter = {
  n: 0,
  peek() {
    let a: { n: number } | undefined;
    ({ a = this } = {} as { a?: { n: number } });
    a!.n++;
  },
};
export function f() {
  counter.peek();
}
`,
    });
    const found = stateOf(root);
    // BECAUSE (REVIEW-R4 L2): R4 kept this unread form as the literal's listable "instance" hit, so
    // a reason in the register silenced rule 17; now it is the root's unread form, never listed.
    expect(found.unreadForms).toEqual([
      expect.objectContaining({
        root: "platform/x/a.ts#counter",
        why: "ShorthandPropertyAssignment",
      }),
    ]);
    expect(found.moduleState.map((m) => `${m.file}#${m.name}`)).not.toContain(
      "platform/x/a.ts#counter"
    );
    const listed = {
      moduleState: { "platform/x/a.ts#counter": "a reason of four words or more" },
    };
    expect(scan.identityProblems(root, listed).join("\n")).toMatch(
      /platform\/x\/a\.ts:5 reaches platform\/x\/a\.ts#counter in a form the module-state scan does not read \(ShorthandPropertyAssignment\)/
    );
  });
});

describe("module state read reference by reference (TASK-240 R4)", () => {
  it("no top-level binding is reached in a form the scan does not read (rule 17)", () => {
    // BECAUSE (REVIEW-R3 L1): a form the scan does not model must fail loudly, not pass silently.
    expect(stateOf(ROOT).unreadForms).toEqual([]);
  });
});
