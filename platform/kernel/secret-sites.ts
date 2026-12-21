/**
 * platform/kernel/secret-sites.ts — the closed list of places a secret's value may leave its Secret
 * (TASK-241, ADR-063 C5)
 *
 * Each name is one outbound use: a header to one provider, one HMAC, the pg connection … It is
 * written as the second argument of `revealSecret(secret, "<site>")` inside the call expression
 * that sends the value. docs/secret-uses.md (and the app's docs/APP_SECRET_USES.md) maps each name
 * to the one file allowed to reveal it, and says what it sends where; __tests__/secret-uses.test.ts
 * holds the list, the documents and the code equal. A name outside the list is a type error, and
 * refused at run time as well.
 *
 * @module platform/kernel
 */

import { APP_SECRET_USE_SITES } from "./app-secret-sites";

/**
 * Every outbound use of a secret the platform makes. Grouped by what is sent; each is listed in
 * docs/secret-uses.md with its file and its destination.
 */
export const PLATFORM_SECRET_USE_SITES = [
  // Deployment settings (ENVIRONMENT_CONTRACT `secret: true`)
  "anthropic.messages.x-api-key",
  "anthropic.stream.x-api-key",
  "anthropic.readiness.x-api-key",
  "anthropic.health-probe.x-api-key",
  "google.translate.x-goog-api-key",
  "google.detect.x-goog-api-key",
  "google.tts.x-goog-api-key",
  "google.stt.x-goog-api-key",
  "google.translate-health.x-goog-api-key",
  "google.tts-health.x-goog-api-key",
  "google.lib-translate.x-goog-api-key",
  "google.lib-tts.x-goog-api-key",
  "upstash.cache.rest-url",
  "upstash.cache.bearer",
  "upstash.rate-limit.rest-url",
  "upstash.rate-limit.bearer",
  "valkey.url.parse",
  "valkey.ioredis.username",
  "valkey.ioredis.password",
  "postgres.pool.connection-string",
  "postgres.owner-pool.connection-string",
  "cognito.secret-hash.hmac",
  "cognito.revoke-token.client-secret",
  "cognito.oauth-token.basic-auth",
  "cognito.client-secret.compare",
  "aws.sigv4.access-key-id",
  "aws.sigv4.signing-key",
  "aws.sigv4.session-token",
  "guest-token.hmac-key",
  "cron.bearer.compare",
  "record-hash.hmac-key",
  "erasure-hash.hmac-key",
  "refresh-cookie.hmac-key",
  "session-vault.aes-key",
  "provenance.hmac-key",
  "provenance.key-id",
  "acrcloud.signature.hmac",
  "acrcloud.access-key.form",
  "sentry.init.dsn",
  // Runtime secrets (minted by the platform or received from the identity provider)
  "session.cookie",
  "session.id-hash",
  "session.csrf.compare",
  "session.csrf.store",
  "session.csrf.body",
  "mfa.csrf.body",
  "sso.state.cookie",
  "sso.state.redirect",
  "sso.state.compare",
  "sso.pkce.cookie",
  "sso.pkce.challenge",
  "sso.pkce.code-exchange",
  "totp.show-once",
  "guest-token.verify",
  "session-vault.seal",
  "session-vault.sealed.open",
  "session-vault.sealed.store",
  "cognito.pool-client-secret.compare",
  // Provider tokens across the AuthProvider seam (TASK-241 round 2, ADR-063 "The AuthProvider
  // seam"): Cognito's access, refresh and id tokens, the guest token, the SSO state and verifier
  "cognito.access-token",
  "cognito.refresh-token",
  "jwt.claims.decode",
  "jwt.access-token.verify",
  "token-verification.cache-key",
  "mock-provider.token",
] as const;

/**
 * The only names `revealSecret` takes: the platform's sites and the app's own (a consumer seam).
 */
export const SECRET_USE_SITES = [
  ...PLATFORM_SECRET_USE_SITES,
  ...APP_SECRET_USE_SITES,
] as const;

/** One outbound use of a secret: a name from SECRET_USE_SITES. */
export type SecretUseSite = (typeof SECRET_USE_SITES)[number];

const SITES: ReadonlySet<string> = new Set<string>(SECRET_USE_SITES);

/** Whether `site` is a listed use site (revealSecret and the register test ask it). */
export function isSecretUseSite(site: unknown): site is SecretUseSite {
  return SITES.has(site as string);
}
