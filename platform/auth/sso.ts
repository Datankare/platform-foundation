/**
 * platform/auth/sso.ts — Single sign-on through the identity provider's hosted sign-in (TASK-101)
 *
 * The authorization-code flow, protected the standard way:
 *   - `state` (RFC 6749 §10.12) — a random value bound to this browser, checked on return, so an
 *     attacker cannot complete a sign-in into the victim's session (login CSRF);
 *   - PKCE S256 (RFC 7636) — the verifier never leaves the server, so an intercepted code is
 *     useless without it.
 * Both live in one short-lived httpOnly cookie scoped to /api/auth/sso, set when the flow starts
 * and cleared when it ends. The redirect address is derived from the request's own origin and
 * must be registered on the identity provider's app client.
 *
 * Web Crypto only (crypto.getRandomValues, crypto.subtle, btoa/atob), like guest-token.ts, so
 * it runs on Node and Edge alike.
 *
 * @module platform/auth
 */

import type { SsoProvider } from "@/platform/auth/types";
import { Secret } from "@/platform/kernel/secret";
import { revealSecret } from "@/platform/kernel/secret-reveal";

/** The cookie that carries one sign-in attempt (provider, state, PKCE verifier). */
export const SSO_COOKIE = "pf_sso";
/** Only the SSO routes can read it. */
export const SSO_COOKIE_PATH = "/api/auth/sso";
/** An attempt must complete within ten minutes. */
export const SSO_COOKIE_MAX_AGE_SECONDS = 600;
/** Where the identity provider returns the browser (register it on the app client). */
export const SSO_CALLBACK_PATH = "/auth/callback";

export const SSO_PROVIDER_IDS: readonly SsoProvider[] = ["google", "apple", "microsoft"];

export function isSsoProvider(value: unknown): value is SsoProvider {
  return (
    typeof value === "string" && (SSO_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

function bytesToB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlToText(s: string): string {
  if (!/^[\w-]*$/.test(s)) throw new Error("not base64url");
  const padded =
    s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * 256 random bits, base64url (43 characters) — a valid PKCE verifier and a strong state. A Secret
 * from mint (TASK-241): it leaves only through the attempt cookie, the identity provider's redirect
 * (the state), the challenge and the code exchange (the verifier).
 */
export function randomToken(): Secret {
  return Secret.of(bytesToB64url(crypto.getRandomValues(new Uint8Array(32))));
}

/** The S256 code challenge for a verifier (RFC 7636 §4.2): a hash, sent in the redirect. */
export async function pkceChallenge(verifier: Secret): Promise<string> {
  const digestVerifier = () =>
    crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(revealSecret(verifier, "sso.pkce.challenge"))
    );
  const digest = await digestVerifier();
  return bytesToB64url(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// The attempt cookie
// ---------------------------------------------------------------------------

export interface SsoAttempt {
  readonly provider: SsoProvider;
  /**
   * Secrets (TASK-241): revealed only into the attempt cookie, the redirect, the compare and the
   * exchange.
   */
  readonly state: Secret;
  readonly verifier: Secret;
  /**
   * The page sign-in was asked to return to (TASK-222, E-113): a path of this site, checked when
   * the attempt starts and again when it completes (platform/auth/return-path.ts). Kept in the
   * attempt's own httpOnly cookie, so nothing is put in the browser's storage.
   */
  readonly returnTo?: string;
}

const TOKEN = /^[\w-]{43,128}$/;

/** The attempt cookie's value: set only by the start route's `cookies.set` call. */
export function encodeSsoAttempt(attempt: SsoAttempt): string {
  // TASK-241: the state and the verifier are revealed only into the cookie's value.
  return attemptCookieText(
    attempt.provider,
    revealSecret(attempt.state, "sso.state.cookie"),
    revealSecret(attempt.verifier, "sso.pkce.cookie"),
    attempt.returnTo
  );
}

/** The cookie's text: `<provider>.<state>.<verifier>[.<returnTo, base64url>]`. */
function attemptCookieText(
  provider: string,
  state: string,
  verifier: string,
  returnTo: string | undefined
): string {
  const kept = returnTo ? `.${Buffer.from(returnTo, "utf8").toString("base64url")}` : "";
  return `${provider}.${state}.${verifier}${kept}`;
}

/** The attempt in a cookie value, or null when absent or malformed. */
export function decodeSsoAttempt(value: string | undefined): SsoAttempt | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const [provider, state, verifier, kept] = parts;
  if (!isSsoProvider(provider) || !TOKEN.test(state) || !TOKEN.test(verifier))
    return null;
  const secrets = { state: Secret.of(state), verifier: Secret.of(verifier) };
  if (kept === undefined) return { provider, ...secrets };
  if (!/^[\w-]{1,4096}$/.test(kept)) return null;
  const returnTo = Buffer.from(kept, "base64url").toString("utf8");
  // A path (its caller still checks it is one of this site's: platform/auth/return-path.ts).
  if (!returnTo.startsWith("/")) return null;
  return { provider, ...secrets, returnTo };
}

/** Constant-time comparison of the returned state with the stored one. */
export function sameState(expected: Secret, received: unknown): boolean {
  return sameText(revealSecret(expected, "sso.state.compare"), received);
}

function sameText(expected: string, received: unknown): boolean {
  if (typeof received !== "string" || received.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  }
  return diff === 0;
}

/** The redirect address for this origin — the same at the start and at the exchange. */
export function ssoRedirectUri(origin: string): string {
  return `${origin}${SSO_CALLBACK_PATH}`;
}

// ---------------------------------------------------------------------------
// Identity from the ID token
// ---------------------------------------------------------------------------

export interface SsoIdentity {
  readonly email: string;
  readonly emailVerified: boolean;
}

/**
 * Email claims from an ID token. Only for display and the client session: the token came from
 * the identity provider's token endpoint over TLS in the same request, and every API call still
 * verifies the access token. Never use this to authorize anything.
 */
export function idTokenIdentity(idToken: Secret | undefined): SsoIdentity {
  try {
    // TASK-241: the id token is a Secret, revealed only into the split that reads its claims.
    const decodeClaims = () =>
      JSON.parse(
        b64urlToText(
          (idToken ? revealSecret(idToken, "jwt.claims.decode") : "").split(".")[1] ?? ""
        )
      ) as Record<string, unknown>;
    const payload = decodeClaims();
    return {
      email: typeof payload.email === "string" ? payload.email : "",
      emailVerified: payload.email_verified === true || payload.email_verified === "true",
    };
  } catch {
    return { email: "", emailVerified: false };
  }
}
