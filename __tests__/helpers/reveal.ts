/**
 * __tests__/helpers/reveal.ts — a test's read of a Secret that may be absent (TASK-241)
 *
 * Tests read values freely (they are not the app's code, which the use-site register binds). This
 * is `revealSecret` for an optional value: undefined stays undefined.
 */

import { revealSecret } from "@/platform/kernel/secret-reveal";
import type { Secret, SecretUseSite } from "@/platform/kernel/secret";

export function revealMaybe(
  secret: Secret | undefined | null,
  site: SecretUseSite
): string | undefined {
  return secret === undefined || secret === null ? undefined : revealSecret(secret, site);
}
