/**
 * platform/kernel/secret-reveal.ts — the one way a secret's value leaves its Secret (TASK-241,
 * ADR-063 C5)
 *
 * `revealSecret(secret, "<site>")` returns the value, for one listed outbound use. It is the only
 * function in the code base that does: a `Secret` (secret.ts) has no method, property or accessor
 * that gives its value, so holding a Secret is not enough to read it — the reading file must import
 * this module, and only the files in the use-site register may (docs/secret-uses.md, the app's
 * docs/APP_SECRET_USES.md). __tests__/secret-uses.test.ts reads every import form (a static
 * `import`, `export … from`, `import()`, `require`), refuses any other mention of this module's
 * path in the app's code, and holds each site to the file the register names. Write the call inside
 * the call expression that sends the value; never store its result.
 *
 * ## Across module copies (ADR-062, TASK-240)
 *
 * A production build loads a module more than once (instrumentation's copy, each route layer's), so
 * a Secret the boot copy of secret.ts made reaches a route's copy of this module. The value is a
 * private field of the copy that made it, so each copy of secret.ts registers, when it loads, a
 * reader of its own field here; the readers sit in one process-wide list under a `Symbol.for` slot,
 * as `brandAcrossCopies`' checks do (identity.ts). A reader answers only for an object its own copy
 * made (`#value in x`): a forged object, a clone, a proxy or an object built from the prototype has
 * no value in any copy, and revealing it throws.
 *
 * `registerSecretReader` is for secret.ts alone (the register test refuses any other importer of
 * it). Code running in the process could reach the list by its `Symbol.for` name, as it can reach
 * every other cross-copy registry (ADR-062, "What this does not defend against"); the register test
 * refuses that name anywhere but here.
 *
 * @module platform/kernel
 */

import type { Secret } from "./secret";
import { isSecretUseSite, type SecretUseSite } from "./secret-sites";
import { globalSlot } from "./identity";

/** Reads the value of a Secret its own copy of secret.ts made; undefined for anything else. */
export type SecretReader = (x: object) => string | undefined;

/** The process-wide list of every copy's reader (one per loaded copy of secret.ts). */
const READERS = Symbol.for("datankare.platform.kernel.SecretReaders.v1");

function readers(): SecretReader[] {
  return globalSlot<SecretReader[]>(READERS, () => [], Array.isArray);
}

/** For secret.ts only: register this copy's reader of its private field. Idempotent. */
export function registerSecretReader(read: SecretReader): void {
  if (typeof read !== "function") throw new TypeError("a secret reader is a function");
  const list = readers();
  if (!list.includes(read)) list.push(read);
}

/**
 * The value of `secret`, for the listed outbound use `site`. Call it inside the call expression
 * that sends the value and never store the result. Throws TypeError for a name not in
 * SECRET_USE_SITES, and for anything no copy of secret.ts made (a forged, cloned or proxied object,
 * a string).
 */
export function revealSecret(secret: Secret, site: SecretUseSite): string {
  if (!isSecretUseSite(site)) throw new TypeError("not a listed secret use site");
  for (const read of readers()) {
    const value = ask(read, secret);
    if (typeof value === "string") return value;
  }
  throw new TypeError("not a Secret: only a Secret made by secret.ts is revealed");
}

/**
 * One reader's answer, or undefined when it throws: a reader's `#value in x` throws for a string,
 * null or undefined, and a reader that throws for any reason says no.
 */
function ask(read: SecretReader, x: unknown): string | undefined {
  try {
    // Stryker disable BlockStatement: the catch's body below — emptied, it returns undefined too (a
    // range, not `next-line`: that applies to the line of the node the comment leads, and no node
    // starts on the catch's own line; the try block's own mutant is collected before this)
    return read(x as object);
  } catch {
    // Stryker restore BlockStatement
    return undefined;
  }
}
