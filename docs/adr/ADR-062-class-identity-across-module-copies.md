# ADR-062 — Class Identity Across Module Copies

**Status:** Accepted **Date:** 2026-12-19 **Phase:** Phase 5 (TASK-240) **Extends:** ADR-032
(bundle-safe singletons). ADR-032 made one value per process; this makes one identity per class.

---

## Context

ADR-032 established that a production build loads a shared module more than once in one process:
`instrumentation.ts` is bundled apart from the routes, so each module both import exists as two
copies, and ADR-032 anchored process-wide values on `globalThis` under `Symbol.for` keys. It left
one consequence of the same duplication unaddressed: **each copy also has its own classes.**

`initProviders()` runs in instrumentation and installs every provider in ADR-032's registry. The
installed objects are the boot copy's, so the errors they throw and the values they return are the
boot copy's classes. A route checking `err instanceof AudioConversionError` uses its own copy's
class, and the check is false.

This was found on playform-dev, not inferred. After TASK-235 landed (2026-12-19), Playform's live
journey sent a WAV whose header said 8 kHz to `POST /api/extract`. The answer was 500, not 422
`audio.invalid`; the log read `{"message":"Audio conversion error","error":"invalid_audio"}` then
`POST /api/extract → 500`: the converter had refused the audio correctly, and
`respondToConversionError` did not recognise the refusal, so it fell through to `internalError`. The
same request on a local production build (`next build`, `next start`) answered 500 the same way.
Read from that build's source maps (Playform, 2026-12-19), `AudioConversionError`'s file is bundled
into three server chunks, one of them among the 28 instrumentation loads; `DataUnavailableError`'s
and `AuditWriteError`'s into seven, `AIProviderError`'s and `CognitoError`'s into five. Of the 52
classes an `instanceof` checks in Playform (its register), 44 are bundled into more than one server
chunk in the build with this decision, and each of those 44 into one of instrumentation's (42 of the
51 checked before it, in the build without it).

Why nothing surfaced it before:

1. **Tests do not bundle.** Jest loads a module once per test file, so a class has one identity.
2. **The class names are minified.** The build writes `class av extends Error`; a log naming the
   class by `constructor.name` names nothing.
3. **The failure is a fallback, not a crash.** Every `instanceof` sits in a branch whose `else` is a
   working path — a 500, a retry, a rethrow — so the wrong branch looks like an ordinary error.

The class of defect is wider than `instanceof` on errors. Three other identity checks break the same
way: a private-field brand (`#bytes in x`, `CanonicalWav`), a module's own `WeakSet` of what it
issued (the jobs' authorities), and a module's own `WeakMap` of what it counted (the rate limiter's
charges).

---

## Decision

**Every identity check in the bundled code holds across module copies, through two primitives in
`platform/kernel/identity.ts`, and a guard holds every check to them.**

### D1 — `recogniseAcrossCopies(this, key)` in the class's first static block

Each copy's prototype holds the same `Symbol.for(key)` in the walk slot (`Symbol.for("datankare.
platform.kernel.identity.v1")`, on prototypes only), and the class holds it in a second slot, the
class slot (`…identity.class.v1`, on the class, never on a prototype). The class's own
`Symbol.hasInstance` reads its key from the class slot and walks the object's prototype chain for a
prototype whose walk slot holds it — the walk native `instanceof` makes, compared by key instead of
by object. Every slot is non-writable and non-configurable. So:

- an instance any copy made is an instance in every copy;
- a subclass instance is an instance of its base, as natively; a subclass marked in its own right
  answers for itself, so an instance of the base is not one of the subclass; a subclass that is not
  marked keeps the native check;
- nothing on the instance changes, so a clone, a spread, `structuredClone`, JSON, or a plain object
  with the same `name` and `code` has another prototype and is not recognised;
- a subclass's constructor is not an instance of its base, marked or not: a constructor's prototype
  chain holds its base class, which holds only the class slot, never the walk slot (R2, REVIEW-A L1;
  the first version kept one slot on both and answered yes).

Under `next dev`, hot reload defines a class again in the same process: its copies keep answering
for each other, and each reload adds one brand check to D3's registry (Gotcha 4 in the kernel file;
development only — a production process loads each copy once).

A static block, not a call after the class: it runs before any other static code (a class that
freezes itself is marked first), and it travels with the class.

### D2 — The key is the file's and the class's, versioned

`datankare.<the declaring file's directory, dotted>.<the class>.v<n>` — for example
`datankare.platform.voice.AudioConversionError.v1`. Never the class's `name`, which the build
minifies. The guard holds the key to the file and the class and refuses a key two classes share. The
version changes only if a class is split or its meaning changes, so two meanings never share a key.

### D3 — `brandAcrossCopies(key, ownCheck)` for checks that must stay unforgeable

A prototype is a value any code can reach, so a brand is never a prototype mark. Each copy registers
its own check (`#bytes in x`, `issued.has(x)`) under the key in a process-wide registry, and the
returned function asks every registered check. A value passes only if some copy of that module made
it; a clone, a proxy, a subclass instance or an object built from the prototype passes none.
`CanonicalWav` and the jobs' authorities use it.

### D4 — The rate limiter's charge state lives in ADR-032's registry

The rate limiter's charges (`refunds`, `used`, `abandoned`) move into one `getSingleton` holder: a
charge made by one copy and counted by another is counted, abandoned and given back once. D6 applies
the same rule to every other module state.

### D5 — The guard

`__tests__/identity-across-copies.test.ts` scans every bundled file (`scripts/identity-scan.cjs`;
the roots `app`, `components`, `lib`, `platform`, `prompts`, `types`, `vendor` and the root files)
and refuses exactly these seventeen (the test's header and TASK-240 list the same):

1. an `instanceof` whose right side the scan cannot resolve to a class name;
2. a class any `instanceof` names (an import alias or a namespace member resolved to the exported
   name) without `static { recogniseAcrossCopies(this, "<key>"); }`;
3. an `instanceof` naming a class that is neither declared here nor a runtime global, unless
   identity-register.json's `packageClasses` says why it is one class in the process;
4. a class marked more than once;
5. a key other than `datankare.<the file's directory, dotted>.<the class>.v<n>`;
6. a key two classes share;
7. a `recogniseAcrossCopies` call anywhere but as a statement of a class's static block, as
   `(this, "<key>")`;
8. an identity check that bypasses `instanceof` (`.constructor ===`, `isPrototypeOf`, a comparison
   with `X.prototype`) against a class declared here;
9. a `.name` or `["name"]` compared with such a class's name (`err.name === "X"`, `case "X":` of
   `switch (err.name)`);
10. a class's name read (`x.constructor.name`, or `X.name` for a class declared here), which the
    production build minifies (`av`);
11. the kernel's identity or singleton import placed after a doc comment, which then documents the
    import instead of its declaration;
12. an import from a top-level directory that is neither a scan root nor listed in `NOT_CODE`;
13. a register class whose key differs from the code's, or a register class the code does not mark;
14. an item with no reason of four words or more in the register: a package class (3); a private
    brand (`#x in y`, or `other.#x` read on another object); a `brandAcrossCopies` registration; a
    registry (`new` WeakMap, WeakSet, WeakRef, FinalizationRegistry or AsyncLocalStorage: bare,
    renamed by its import, held in a top-level `const`, or through `globalThis`, `window`, `self`,
    `global` or a namespace); a module-private `Symbol(…)`; module state (a top-level `let` or
    `var`; a top-level `const` made by `new` other than a `Map`, a `Set`, `Intl.*`, `RegExp`,
    `TextEncoder`, `TextDecoder` or `URL`; a top-level binding that a reference changes in place, or
    hands where the scan cannot follow it, in its own file or any file that imports it, through an
    alias of it or of a part of it that the scan models (ADR-062 D6); an object literal whose own
    methods change or hand on `this`; a mutable static field); or a text or regex literal naming a
    class declared here (other than the class's own `this.name = "X"`);
15. a register entry in those sections the scan no longer finds;
16. a `brandAcrossCopies` call whose key is not a literal `"datankare.<…>.v<n>"`;
17. a reference to a top-level binding in a syntactic position the module-state reading has no rule
    for (the problem names it): it cannot be listed, only rewritten or taught to the scan.

Rules 10–12 and the R2 items of 14 came with fix round R2 (REVIEW-A L2, L3, N4; REVIEW-B M1, L1, L5,
N1); 14's renamed and held registries, its instances made by `new` and its changes through a local
alias or an importer with R3 (REVIEW-R2-A L2, REVIEW-R2-B L1). The test's header, this list and
TASK-240's hold the same text, rule by rule, and a test compares them (R3, REVIEW-R2-B N2). Each
repository keeps its own register.

### D6 — Module state a second copy would split lives in ADR-032's registry

Module state is a top-level `let` or `var`; a top-level `const` made by `new` other than a Map, a
Set or an immutable runtime object (its own methods can change it); a top-level binding that a
reference changes in place or hands where the scan cannot follow; an object literal whose own
methods change or hand on `this`; or a mutable static field. Where a second copy would split it — a
registry filled at boot and read by a route, a seam set at boot, a cache a route must clear, a
counter or a once-per-process alert — it is held by `getSingleton(key, () => …)`: one object per
process, whichever copy made it. Where a copy's own value is right (a warn-once flag per copy, a
memoised compilation, a browser module, a renewal shared by one copy's callers, a constant every
copy holds equal) it stays, and the register says why. The guard (D5, rule 14) lists each.

**What the module-state reading reads (R4, REVIEW-R3 L1; R5, REVIEW-R4 L1): the forms it models, and
its limits.**

- Its roots: every top-level binding of every bundled file (a `const`, `let` or `var`, a
  destructured name, a function, a class), each file's `export default` value, and each JSON file a
  bundled file imports.
- Its references: the uses of a root it finds in the bundled code — in its own file by scope; in
  another file through the import forms it models (named, renamed, default, a namespace,
  `export … from`, `export *`, `require`, `import a = require(…)`, `module.exports`, `import()`
  awaited or through `.then`); through the aliases it models (a `const` or `let`, an assignment, a
  destructured part, `as`, `satisfies`, `!`, parentheses, either branch of `?:`, `??`, `||` and
  `&&`, an array element, a spread, a member, a `for…of` element); through a holder it is put into
  (an object, an array, a Map or a Set, `Array.of`, an entry of `Object.fromEntries`, an array's
  `entries()` pairs); through an own function's parameter (a constructor's parameter property
  included, held by the instance), return value or callback (`Array.from`'s and `sort`'s too), a
  derived class's base constructor, and a parameter called as a function; and through `getSingleton`
  and `setSingleton` with a literal key. A function that reads `arguments`, and a runtime
  constructor not on its reading list (an `Error`'s `cause` included), hand the value on.
- Each reference ends in one of four: **read** (a member read, a reading method, a comparison, a
  primitive, a runtime call that only reads, the list `READING_CALLS`); **changed** (an assignment,
  `++` or `--`, `delete`, a changing method, the target of `Object.assign`, `Object.defineProperty`,
  `Object.defineProperties`, `Object.setPrototypeOf`, `Reflect.set`, `Reflect.defineProperty`,
  `Reflect.deleteProperty` or `Reflect.setPrototypeOf`, or an own method that changes or hands on
  `this`); **escapes** (handed to a function or a place the scan cannot follow: a package, an
  interface's method, an unresolved parameter); or **unread**, a position the reading has no rule
  for.
- Changed and escapes are module state, listed with a reason (rule 14); unread fails the guard and
  cannot be listed (rule 17), whether it is reached from a root or from an object literal's own
  `this` (R5, REVIEW-R4 L2). A `Map` or a `Set` stays out of the instance rule (a choice against
  REVIEW-R2-A L2's letter, REVIEW-R3 N2): it changes only through its own methods or by being handed
  on, and the reading reads each of those it models, so a helper call that changes it is listed.
- **Its limits: a stated limit, not a guarantee.** The reading follows the forms it models, and
  refuses (rule 17) a syntactic position it has no rule for. It is not a proof that it reads every
  way the code can reach a binding. Its call summaries (`READING_CALLS`, `PASSING_CALLS`,
  `CALLBACK_METHODS`, `ARRAY_READS` and `ARRAY_PASSES`, `MUTATORS`, `COLLECTION_READS` and
  `COLLECTION_PASSES`, `READ_NAMES`, the runtime constructors' reading list) are a trusted table: a
  call whose summary is wrong, or a form the reading does not model, may read as a plain read, with
  nothing listed and nothing refused. REVIEW-R4 L1 found ten such forms in R4 (a parameter property,
  `arguments` beside a declared parameter, a derived class with no constructor, `Array.of`,
  `Object.fromEntries`, an array's `entries()`, `Array.from`'s callback, `sort`'s comparator,
  `import a = require(…)`, an `Error`'s `cause`); R5 models each, with a self-test, and a review
  that finds another adds it the same way. Beyond the table, what the parser cannot know without
  running the code: a name computed at run time (`globalThis[name]`, `eval`, `new Function`,
  `with`); a type the code makes false (a binding, a parameter or a return declared a primitive type
  but holding an object through a cast or `any`, which the reading trusts); and a runtime reading
  method's name (`READ_NAMES`) called on a part of a literal whose shape the reading lost, taken as
  a read even if a function of the literal's own by that name changes something.

A registry held per process takes each registration idempotently, by its key (R3, REVIEW-R2-A L1,
REVIEW-R2-B L2). A registration made at module load runs once for each copy the build makes, so the
second one is the same registration, not a conflict: `registerDeletionModule`,
`registerExportModule` and `registerExternalErasure` replace by name; `registerTool` takes the same
declaration under a held id as registered and throws on a different one, naming this rule.
`subscribeSessionEvents` is not one of these (R4, REVIEW-R3 N1): it de-duplicates one function
object, but a subscriber made at module load is a different function in each copy, held once per
copy, so it would hear each event once per copy; a subscriber subscribes at boot. Its copy test's
case is one function subscribed twice. A registration into a process registry is made at boot
(`instrumentation.ts`), or is idempotent by key, never at module load: the platform's other
registries (agents, workflows, jobs, content types, adaptive behaviours, knowledge bases) throw on a
second registration under a held key, and `registerModules` takes the same set again, as they did
before this ADR; each is filled at boot. Neither repository registers or subscribes anything at
module load (a search for a top-level registration call finds none).

### D7 — Loaders outside the Next build resolve the kernel import

A page, harness, script or worker that loads platform modules without Next's bundler (the browser
audio gate's `e2e/audio/serve.mjs`, `scripts/run-ts.mjs` and the `ts-paths-hook`, the canary build
check) must resolve every import the modules it loads make, the kernel's identity file among them.
`serve.mjs` serves its entries' whole import graph and stops at start on an import it cannot serve,
and on one that resolves outside the repository (R3, REVIEW-R2-A N1);
`__tests__/outside-next-loaders.test.ts` finds every such loader — by a transpiler call, the module
hooks, Node's TypeScript flags, or a `node` command on a `.ts`, `.mts` or `.cts` file, which Node 24
strips with no flag (R3, REVIEW-R2-B L3) — runs each one that loads modules through the path hooks
on a command whose TypeScript imports the kernel, and holds the canary check's single file to
importing nothing.

---

## Consequences

**Good.** A route recognises a refusal whichever copy made it: the 8 kHz WAV answers 422. The fix
covers the class, not the instance: 50 platform classes are marked, and the guard refuses the next
unmarked one. The end-to-end proof runs where the defect lives — `e2e/music-and-upload.spec.ts` in
Playform, on CI's production build.

**Costs.** `instanceof` on a marked class walks a prototype chain comparing symbols — a few property
reads, no allocation. A class checked anywhere must carry three lines. The register is one more file
each repository keeps.

**What it does not defend against.** Code running in the process. A mark and a brand's checks are
reached by `Symbol.for` names, as ADR-032's singletons are: code in the process can build a marked
prototype or register a check that says yes, exactly as it can replace any installed provider.
Values from outside the process — a request body, a stored row, a message — cannot hold a symbol or
a function, so they cannot forge either. The register lists every brand registration, so a new one
is reviewed.

**Logs.** A log names an error by its own `name` (set in each constructor), never by
`constructor.name`, which the production build minifies; the guard refuses the latter (D5, rule 10).

---

_Last updated: December 20, 2026 (TASK-240 R5 — module state read through the forms the scan models,
ten more of them, with its limits stated; a load-time subscriber subscribes at boot; accepted)_
