/**
 * platform/kernel/identity.ts — class identity that survives the bundler (TASK-240, ADR-062)
 *
 * ADR-032 found that a module is not loaded once per process: a production build bundles
 * `instrumentation.ts` apart from the routes, and the route layers apart from each other, so a
 * module they share exists as more than one copy, each with its own classes. ADR-032 made one VALUE
 * per process (the singleton registry). This makes one IDENTITY per class: the objects installed at
 * boot are the boot copy's, so the errors they throw and the values they return are the boot copy's
 * classes, and a route's `err instanceof AudioConversionError` — the route copy's class — was
 * false. On playform-dev a WAV with an 8 kHz header answered 500, not 422.
 *
 * ## Two primitives
 *
 * `recogniseAcrossCopies(this, key)`, in a class's static block, makes `instanceof` that class true
 * for an object whose prototype chain holds that class's prototype from ANY copy: each copy's
 * prototype carries the same `Symbol.for(key)`, and the class's `Symbol.hasInstance` walks the
 * chain for it — the walk native `instanceof` makes, compared by key instead of by object. Only
 * prototypes carry that mark; the class holds its own key in a second slot the walk never reads, so
 * a subclass's constructor (whose prototype chain holds the base class, not its prototype) is no
 * instance of the base, as natively (REVIEW-A L1, R2). A subclass is recognised as its base, as
 * natively; a subclass marked in its own right answers for itself (an instance of the base is not
 * one of the subclass); a subclass not marked keeps the native check. Nothing on the instance
 * changes: a clone, a spread, `structuredClone`, JSON or a plain object with the same `name` and
 * `code` has another prototype and is not recognised.
 *
 * `brandAcrossCopies(key, ownCheck)` is for a check that must stay unforgeable by a value — a
 * private-field brand (`#bytes in x`, CanonicalWav) or a module's WeakSet of what it issued (the
 * jobs' authorities). A prototype is a value anyone can reach, so a brand is never a prototype
 * mark: each copy registers its own check under the key, and the returned function asks every
 * registered check. A value passes only if some copy of that module made it; a clone, a proxy, a
 * subclass instance or an object built from the prototype passes none of them.
 *
 * ## What this does not defend against
 *
 * Code running in the process. A mark and a brand's checks are reached by a `Symbol.for` name, as
 * ADR-032's singletons are, so code in the process can build a marked prototype or register a check
 * that says yes — exactly as it can replace any installed provider today. Values from outside the
 * process (a request body, a stored row, a message) cannot hold a symbol or a function, so they
 * cannot forge either. The guard (__tests__/identity-across-copies.test.ts) lists every brand
 * registration in identity-register.json, so a new one is reviewed.
 *
 * @module platform/kernel
 */

/** Whether a slot holds a value: anything but undefined and null. */
const held = (x: unknown): boolean => x !== undefined && x !== null;

/**
 * The process-wide value under `key` (a `Symbol.for` key, so every copy of a module finds the same
 * one): the value held there when `holds` accepts it, otherwise `create()`'s, kept there first.
 *
 * The one place the app's code reaches the global object as a value (TASK-241 round 4, R3-L1:
 * __tests__/helpers/secret-scan.ts SCAN_EXCEPTIONS), and only by a symbol key — never by a name, so
 * never `process`. Here, in the module that imports nothing, so a browser module may use it too
 * (singleton.ts's registry, the brand registry below, the secret readers, the async-local stores).
 */
export function globalSlot<T>(
  key: symbol,
  create: () => T,
  holds: (x: unknown) => boolean = held
): T {
  if (typeof key !== "symbol") throw new TypeError("a global slot's key is a symbol");
  const g = globalThis as unknown as Record<symbol, unknown>;
  const current = g[key];
  if (holds(current)) return current as T;
  const made = create();
  g[key] = made;
  return made;
}

/** The property each marked prototype holds: its class's `Symbol.for(key)`. The walk reads it. */
const MARK = Symbol.for("datankare.platform.kernel.identity.v1");
/**
 * The property each marked class holds: the same `Symbol.for(key)`, read only by the class's own
 * `Symbol.hasInstance`. Never on a prototype, so the walk never finds it: a constructor whose
 * prototype chain holds a marked class is not an instance of that class.
 */
const CLASS_MARK = Symbol.for("datankare.platform.kernel.identity.class.v1");
/** The process-wide brand checks, by key (anchored on globalThis, as ADR-032's registry). */
const BRANDS = Symbol.for("datankare.platform.kernel.brands.v1");

/** A key: `datankare.<the declaring file's directory, dotted>.<the class>.v<n>` (ADR-062 D2). */
const KEY_SHAPE = /^datankare(?:\.[A-Za-z0-9-]+)+\.v[1-9]\d*$/;

const own = (o: object, slot: symbol): unknown =>
  Object.prototype.hasOwnProperty.call(o, slot)
    ? (o as Record<symbol, unknown>)[slot]
    : undefined;
/** A prototype's mark (the walk's slot). */
const ownMark = (o: object): unknown => own(o, MARK);
/** A class's own key (hasInstance's slot). */
const ownClassMark = (o: object): unknown => own(o, CLASS_MARK);

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !KEY_SHAPE.test(key)) {
    throw new TypeError(
      "an identity key is datankare.<directory>.<name>.v<n> (platform/kernel/identity.ts)"
    );
  }
}

/** Whether `x`'s prototype chain holds a prototype marked `mark`. */
function carries(x: unknown, mark: symbol): boolean {
  if ((typeof x !== "object" && typeof x !== "function") || x === null) return false;
  for (let p = Object.getPrototypeOf(x); p !== null; p = Object.getPrototypeOf(p)) {
    if (ownMark(p) === mark) return true;
  }
  return false;
}

/**
 * The native check (OrdinaryHasInstance) for a class: whether `cls.prototype` is on `x`'s prototype
 * chain. Written out rather than borrowed from `Function.prototype`, which the audio path's guard
 * (G11) refuses as a value; a Proxy's prototype trap is asked as the native check asks it.
 */
function nativeInstanceOf(cls: { prototype?: unknown }, x: unknown): boolean {
  if ((typeof x !== "object" && typeof x !== "function") || x === null) return false;
  const proto = cls.prototype;
  if ((typeof proto !== "object" && typeof proto !== "function") || proto === null) {
    throw new TypeError("instanceof: the class's prototype is not an object");
  }
  for (let p = Object.getPrototypeOf(x); p !== null; p = Object.getPrototypeOf(p)) {
    if (p === proto) return true;
  }
  return false;
}

/**
 * The `Symbol.hasInstance` every marked class holds. `this` is the class on the right of
 * `instanceof`: when it is marked itself, its key decides; a subclass that is not marked inherits
 * this function and keeps the native check.
 */
function hasInstance(this: unknown, x: unknown): boolean {
  if (typeof this !== "function") return false;
  const mark = ownClassMark(this);
  if (typeof mark !== "symbol") return nativeInstanceOf(this, x);
  return carries(x, mark);
}

const fixed = (value: unknown): PropertyDescriptor => ({
  value,
  enumerable: false,
  writable: false,
  configurable: false,
});

/**
 * Make `instanceof cls` hold for an instance made by any copy of `cls`'s module. Call it as the
 * class's first static block: `static { recogniseAcrossCopies(this, "datankare.….v1"); }`. Throws
 * TypeError for a key not of the shape, a value that is not a class, or a class marked already.
 */
export function recogniseAcrossCopies(
  cls: abstract new (...args: never[]) => unknown,
  key: string
): void {
  checkKey(key);
  if (
    typeof cls !== "function" ||
    typeof cls.prototype !== "object" ||
    cls.prototype === null
  ) {
    throw new TypeError("recogniseAcrossCopies marks a class");
  }
  if (
    ownClassMark(cls) !== undefined ||
    ownMark(cls) !== undefined ||
    ownMark(cls.prototype) !== undefined
  ) {
    throw new TypeError("this class is marked already");
  }
  const mark = Symbol.for(key);
  Object.defineProperty(cls.prototype, MARK, fixed(mark));
  Object.defineProperty(cls, CLASS_MARK, fixed(mark));
  Object.defineProperty(cls, Symbol.hasInstance, fixed(hasInstance));
}

type BrandCheck = (x: object) => boolean;

/**
 * The brand checks of every copy, by key: created once per process, under a symbol slot of the
 * global object as ADR-032's registry is (`g[<symbol>]` only, which G11 allows).
 */
function brandRegistry(): Map<string, BrandCheck[]> {
  return globalSlot(
    BRANDS,
    () => new Map<string, BrandCheck[]>(),
    (x) => x instanceof Map
  );
}

/**
 * Register this copy's `ownCheck` for `key`, and return the check of every copy: true when any
 * registered check is true for `x`. Each check is asked only with an object, and one that throws
 * counts as no. Call it once per module, at load, with a check only that module can satisfy (a
 * private field's `#x in x`, its own WeakSet's `has`).
 */
export function brandAcrossCopies(
  key: string,
  ownCheck: BrandCheck
): (x: unknown) => boolean {
  checkKey(key);
  if (typeof ownCheck !== "function") throw new TypeError("a brand check is a function");
  const registry = brandRegistry();
  const checks = registry.get(key) ?? [];
  if (!checks.includes(ownCheck)) checks.push(ownCheck);
  registry.set(key, checks);
  return (x: unknown): boolean => {
    if ((typeof x !== "object" && typeof x !== "function") || x === null) return false;
    for (const check of checks) {
      try {
        if (check(x) === true) return true;
      } catch {
        // A check that throws is no.
      }
    }
    return false;
  };
}

// ── Gotchas ───────────────────────────────────────────────────────────
//
// 1. Never key on the class's `name`: the production build minifies it (`class av extends Error`
//    in the 2026-12-19 build). The key is written in the source, and the guard holds it to the
//    file and the class.
//
// 2. The static block runs before any other static code of the class, so a class that freezes
//    itself (CanonicalWav) is marked first; call it as the first static block.
//
// 3. A Proxy is walked as native `instanceof` walks it (its getPrototypeOf trap). A brand check
//    sees through no proxy: a private field and a WeakSet hold the object itself.
//
// 4. Under `next dev`, every hot reload of a module that calls brandAcrossCopies (canonical-wav.ts,
//    jobs/authority.ts) evaluates it again and appends one more check, which keeps the old module's
//    class and WeakSet alive for the dev server's life. Dev only, bounded by the edits made; a
//    production process evaluates each copy once (REVIEW-A N2, R2: noted, no code change).
