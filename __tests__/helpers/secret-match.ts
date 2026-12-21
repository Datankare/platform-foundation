/**
 * __tests__/helpers/secret-match.ts — match a Secret by its value in a jest assertion (TASK-241)
 *
 * A `Secret` (platform/kernel/secret.ts) is opaque: `toBe`/`toEqual` see "[redacted]" or an object
 * with no fields, so two Secrets of different values would compare equal. A test that asserts what
 * a call was given uses this matcher, which reveals by the site the value is for:
 *
 *   expect(provider.signOut).toHaveBeenCalledWith(undefined, secretWith("r-1", "cognito.revoke-token.client-secret"));
 *
 * It matches only a genuine Secret (a plain string of the same value does not match).
 */

import { isSecret, type Secret, type SecretUseSite } from "@/platform/kernel/secret";
import { revealSecret } from "@/platform/kernel/secret-reveal";

export interface SecretMatcher {
  asymmetricMatch(actual: unknown): boolean;
  toString(): string;
  toAsymmetricMatcher(): string;
}

/** A jest asymmetric matcher: a Secret whose value, revealed at `site`, is `value`. */
export function secretWith(value: string, site: SecretUseSite): SecretMatcher {
  return {
    asymmetricMatch: (actual) => isSecret(actual) && revealSecret(actual, site) === value,
    toString: () => "SecretWith",
    toAsymmetricMatcher: () => `SecretWith<${site}>`,
  };
}

/**
 * A token's value, for a test double that looks a token up by it (a stand-in `verifyToken`): the
 * mock provider's own site, as the platform's test double reads it (TASK-241).
 */
export function tokenText(token: Secret): string {
  return revealSecret(token, "mock-provider.token");
}
