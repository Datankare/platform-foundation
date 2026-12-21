/**
 * platform/kernel/secret.ts — a secret value that cannot be copied into anything (TASK-241,
 * ADR-063)
 *
 * A secret reaches a browser, a log or a stored record only if its value is copied into something
 * that goes there: a JSON body, a template string, a header, a URL, an SSE event, an RSC prop, a
 * log line. A `Secret` holds its value in an ES-private field, so every one of those copies gives
 * `[redacted]` instead:
 *
 *   - `String(s)`, `${s}`, `"" + s`, `s.toString()`, `s.valueOf()`, `Symbol.toPrimitive`,
 *     `JSON.stringify(s)` (toJSON), `util.inspect(s)` and `console.log(s)` all give `[redacted]`;
 *   - `structuredClone(s)` (and `postMessage`, which uses the same algorithm) throws
 *     `DataCloneError`: the instance holds an own function, which the algorithm refuses;
 *   - a spread, `Object.assign`, `Object.entries` copy no private field;
 *   - React refuses a class instance as a prop of a client component, and `toClientPlain` turns
 *     anything that is not a boolean or a finite number into null.
 *
 * The class has no method, property or accessor that gives the value. It leaves only through
 * `revealSecret(secret, site)`, exported by one kernel module that only the files in the use-site
 * register may import (ADR-063 C5): `site` is one of `SECRET_USE_SITES`, a closed list, and each
 * name is one outbound use (a header to one provider, one HMAC, the pg connection …), written
 * inside that call expression and never stored. `docs/secret-uses.md` maps every name to its file
 * and says what it sends where; `__tests__/secret-uses.test.ts` holds the list, the document, the
 * importers and the calls equal. A name outside the list is a type error, and refused at run time
 * as well.
 *
 * ## Across module copies (ADR-062, TASK-240)
 *
 * A production build loads a module more than once (instrumentation's copy, each route layer's), so
 * a Secret the boot copy made reaches a route's copy. Each copy of this class registers, as it
 * loads, a reader of its own private field with the reveal module (one process-wide list, as
 * `brandAcrossCopies` keeps its checks), so a Secret any copy made is revealed by any copy. Whether
 * a value IS a Secret is asked with `isSecret`, registered with `brandAcrossCopies`, never with
 * `instanceof`: a forged object, a clone, a proxy or an object made from the prototype passes no
 * copy's private-field check and has no value in any reader.
 *
 * ## What this does not defend against
 *
 * Code running in the process that reveals with a listed name and copies the result: each listed
 * site is one reviewed call expression in one registered file. Logs and Sentry are batch 56h
 * (ADR-063 §9).
 *
 * @module platform/kernel
 */

import { brandAcrossCopies } from "./identity";
import { registerSecretReader } from "./secret-reveal";

export {
  PLATFORM_SECRET_USE_SITES,
  SECRET_USE_SITES,
  isSecretUseSite,
  type SecretUseSite,
} from "./secret-sites";

/** What every copy of a secret gives: its string form, its JSON, its inspection. */
export const REDACTED = "[redacted]";

/** Node's inspection hook (util.inspect, console.log), named without importing node:util. */
const INSPECT = Symbol.for("nodejs.util.inspect.custom");
/** The own function that makes `structuredClone` refuse an instance (DataCloneError). */
const unclonable = Object.freeze(function redacted(): string {
  return REDACTED;
});

/**
 * A secret value: a deployment setting the environment contract marks `secret: true`, or a value
 * minted at run time (a session id, a CSRF token, an SSO state). Opaque everywhere but
 * revealSecret.
 */
export class Secret {
  readonly #value: string;
  /** Present only so that `structuredClone` throws: it refuses an own function property. */
  readonly redacted: () => string = unclonable;

  private constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }

  /** Wrap a value. A value that is not a non-empty string is a programming error (TypeError). */
  static of(value: string): Secret {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError("a secret is a non-empty string");
    }
    return new Secret(value);
  }

  /** `value` wrapped, or undefined when it is undefined or empty (an unset setting). */
  static maybe(value: string | undefined): Secret | undefined {
    return typeof value === "string" && value.length > 0 ? new Secret(value) : undefined;
  }

  /** Whether this copy of the class made `x` (its private field). Use `isSecret` across copies. */
  static ownedByThisCopy(x: object): boolean {
    return #value in x;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  valueOf(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  [INSPECT](): string {
    return REDACTED;
  }

  get [Symbol.toStringTag](): string {
    return "Secret";
  }

  static {
    // This copy's reader of its own private field, for revealSecret alone: the class has no method,
    // property or accessor that gives the value.
    registerSecretReader((x) => (#value in x ? x.#value : undefined));
    Object.freeze(this.prototype);
  }
}

Object.freeze(Secret);

/**
 * Whether `x` is a Secret made by any copy of this module (ADR-062's brandAcrossCopies). A forged
 * object, a clone, a proxy or an object built from the prototype is not.
 */
export const isSecret: (x: unknown) => x is Secret = brandAcrossCopies(
  "datankare.platform.kernel.Secret.v1",
  (x) => Secret.ownedByThisCopy(x)
) as (x: unknown) => x is Secret;
