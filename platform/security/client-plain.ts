/**
 * platform/security/client-plain.ts — the one door a server value takes into a client component's
 * props at render (SEC-016; ADR-057 §4a; platform TASK-235 R3, reviews R2-A NF-1 / R2-B M1)
 *
 * A server component page may read server data at render through one registered module
 * (client-credential-register.json `serverReads`). Next serialises every own property of what the
 * page hands a client component into the page's HTML, so the declared type of that value proves
 * nothing: TypeScript's object types are not exact (an object built in a variable, a spread of an
 * `object`, `any`, a cast all carry extra properties under a plain-looking type). The page
 * therefore passes the registered export's result through `toClientPlain(value, keys)`, written out
 * at the call (__tests__/helpers/server-read.ts requires exactly that form, with the registered
 * keys), and what crosses is built here, key by key:
 *
 *   - only the keys listed (dotted for a nested object: "songLimits", "songLimits.minSeconds");
 *   - a leaf is kept only when it is a boolean or a finite number; anything else — a string (the
 *     shape every secret takes), a bigint, a function, an array, an object, NaN — becomes null;
 *   - a key with listed children is kept only when its value is a plain object (its prototype is
 *     Object.prototype or null — never a class instance, a Promise, an array, a Map); otherwise
 *     null;
 *   - a property is read only when it is an own data property: a getter is never called (null).
 *
 * The result is a new frozen plain object, so nothing of the input — no extra property, no
 * prototype, no getter — reaches the client. Typed as the input's type: for a value that already
 * has exactly that shape the projection is the identity; for anything else a field is null.
 *
 * @module platform/security
 */

const KEY = /^[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)*$/i;

/** A plain object: an object literal's prototype (or none). */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** An own data property's value; undefined for an accessor or a missing key. */
function ownData(obj: Record<string, unknown>, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  return d !== undefined && "value" in d ? d.value : undefined;
}

function project(
  value: unknown,
  keys: readonly string[],
  prefix: string
): Readonly<Record<string, unknown>> {
  const source = isPlainObject(value) ? value : null;
  const out: Record<string, unknown> = {};
  const children = new Set(
    keys
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("."))
      .map((k) => k.slice(prefix.length))
  );
  for (const name of children) {
    const full = `${prefix}${name}`;
    const v = source ? ownData(source, name) : undefined;
    if (keys.some((k) => k.startsWith(`${full}.`))) {
      out[name] = isPlainObject(v) ? project(v, keys, `${full}.`) : null;
    } else {
      out[name] =
        typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))
          ? v
          : null;
    }
  }
  return Object.freeze(out);
}

/**
 * `value`, keeping only `keys` (dotted for nested ones) and only booleans, finite numbers, null and
 * plain objects of the same: the one way a registered server read's result reaches a client
 * component's props.
 */
export function toClientPlain<T>(value: T, keys: readonly string[]): T {
  for (const k of keys) {
    if (!KEY.test(k) || k.split(".").includes("__proto__"))
      throw new TypeError(`toClientPlain: ${JSON.stringify(k)} is not a key`);
  }
  return project(value, keys, "") as T;
}
