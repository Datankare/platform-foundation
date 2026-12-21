# Secret use sites — every place a secret's value leaves its `Secret` (TASK-241, ADR-063)

A secret (a setting the environment contract marks `secret: true`, or a value minted at run time) is
held as a `Secret` (`platform/kernel/secret.ts`), which has no member that gives its value. It
leaves only through `revealSecret(secret, site)`, exported by `platform/kernel/secret-reveal.ts`
alone. `site` is one of the names below, a closed list (`SECRET_USE_SITES`,
`platform/kernel/secret-sites.ts`); a name outside it is a type error and is refused at run time.
Each call is written inside the call expression that sends the value, and its result is never stored
(TASK-241 round 3); nor is the result of that call, or of any expression around it (round 4): it is
returned, passed on or used as a statement.

`__tests__/secret-uses.test.ts` holds this table and the list equal; holds the files that load
`secret-reveal.ts`, in any form a module can be loaded, equal to the files this table names (the
Secret class itself aside); and holds each row's files equal to the files that reveal that site. A
new outbound use adds its name to `SECRET_USE_SITES` and a row here, and is reviewed as one
(REVIEW.md).

## Deployment settings

| Site                                     | File                                        | What it sends, where                                                                                                         |
| ---------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `anthropic.messages.x-api-key`           | `platform/ai/provider.ts`                   | ANTHROPIC_API_KEY, the `x-api-key` header of a Messages call to api.anthropic.com                                            |
| `anthropic.stream.x-api-key`             | `platform/ai/provider.ts`                   | ANTHROPIC_API_KEY, the `x-api-key` header of a streamed Messages call to api.anthropic.com                                   |
| `anthropic.readiness.x-api-key`          | `platform/ai/readiness-probe.ts`            | ANTHROPIC_API_KEY, the `x-api-key` header of readiness's model calls to api.anthropic.com                                    |
| `anthropic.health-probe.x-api-key`       | `platform/observability/health.ts`          | ANTHROPIC_API_KEY, the `x-api-key` header of the (deprecated) LLM health probe's call                                        |
| `google.translate.x-goog-api-key`        | `platform/translation/google-translate.ts`  | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of a Cloud Translation translate call                                            |
| `google.detect.x-goog-api-key`           | `platform/translation/google-translate.ts`  | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of a Cloud Translation detect call                                               |
| `google.tts.x-goog-api-key`              | `platform/voice/google-tts.ts`              | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of a Cloud Text-to-Speech call                                                   |
| `google.stt.x-goog-api-key`              | `platform/voice/google-stt.ts`              | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of a Cloud Speech-to-Text call                                                   |
| `google.translate-health.x-goog-api-key` | `platform/translation/google-health.ts`     | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of readiness's Cloud Translation call                                            |
| `google.tts-health.x-goog-api-key`       | `platform/voice/google-tts-health.ts`       | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of readiness's Text-to-Speech voices call                                        |
| `google.lib-translate.x-goog-api-key`    | `lib/translate.ts`                          | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of the app library's Cloud Translation call                                      |
| `google.lib-tts.x-goog-api-key`          | `lib/tts.ts`                                | GOOGLE_API_KEY, the `X-Goog-Api-Key` header of the app library's Text-to-Speech call                                         |
| `upstash.cache.rest-url`                 | `platform/cache/redis-cache.ts`             | UPSTASH_REDIS_REST_URL, the address of the cache's REST call to Upstash                                                      |
| `upstash.cache.bearer`                   | `platform/cache/redis-cache.ts`             | UPSTASH_REDIS_REST_TOKEN, the `Authorization: Bearer` header of the cache's REST call to Upstash                             |
| `upstash.rate-limit.rest-url`            | `platform/rate-limit/redis-limiter.ts`      | UPSTASH_REDIS_REST_URL, the address of the rate limiter's REST call to Upstash                                               |
| `upstash.rate-limit.bearer`              | `platform/rate-limit/redis-limiter.ts`      | UPSTASH_REDIS_REST_TOKEN, the `Authorization: Bearer` header of the rate limiter's REST call                                 |
| `valkey.url.parse`                       | `platform/cache/valkey-cache.ts`            | VALKEY_URL, to `parseValkeyUrl`, which returns its user and password as Secrets                                              |
| `valkey.ioredis.username`                | `platform/cache/valkey-cache.ts`            | VALKEY_URL's user name, the `username` option of `new Redis(...)` (ioredis, to the Valkey server)                            |
| `valkey.ioredis.password`                | `platform/cache/valkey-cache.ts`            | VALKEY_URL's password, the `password` option of `new Redis(...)` (ioredis, to the Valkey server)                             |
| `postgres.pool.connection-string`        | `platform/data/pool.ts`                     | DATABASE_URL, the `connectionString` of the request pool's `new Pool(...)` (pg, to Postgres)                                 |
| `postgres.owner-pool.connection-string`  | `platform/data/pool.ts`                     | DATABASE_OWNER_URL, the `connectionString` of the owner pool's `new Pool(...)` (pg, to Postgres)                             |
| `cognito.secret-hash.hmac`               | `platform/auth/cognito-provider.ts`         | COGNITO_CLIENT_SECRET, the key of the SECRET_HASH HMAC sent in Cognito's auth calls                                          |
| `cognito.revoke-token.client-secret`     | `platform/auth/cognito-provider.ts`         | COGNITO_CLIENT_SECRET, the `ClientSecret` of a RevokeToken call to Cognito                                                   |
| `cognito.oauth-token.basic-auth`         | `platform/auth/cognito-provider.ts`         | COGNITO_CLIENT_SECRET, the `Authorization: Basic` header of the hosted UI's `/oauth2/token` call                             |
| `cognito.client-secret.compare`          | `platform/auth/admin-key-readiness.ts`      | COGNITO_CLIENT_SECRET, compared in constant time with the pool's own (readiness); sent nowhere                               |
| `aws.sigv4.access-key-id`                | `platform/auth/aws-sigv4.ts`                | COGNITO_ADMIN_ACCESS_KEY_ID, the `Credential=` of the SigV4 `Authorization` header to Cognito's admin API                    |
| `aws.sigv4.signing-key`                  | `platform/auth/aws-sigv4.ts`                | COGNITO_ADMIN_SECRET_ACCESS_KEY, the key of the SigV4 signing HMAC; sent nowhere                                             |
| `aws.sigv4.session-token`                | `platform/auth/aws-sigv4.ts`                | COGNITO_ADMIN_SESSION_TOKEN, the `x-amz-security-token` header to Cognito's admin API                                        |
| `guest-token.hmac-key`                   | `platform/auth/guest-token.ts`              | GUEST_TOKEN_SECRET (or the development key), the WebCrypto HMAC key of a guest token; sent nowhere                           |
| `cron.bearer.compare`                    | `platform/jobs/tick-auth.ts`                | CRON_SECRET, compared in constant time with the tick's `Authorization: Bearer`, and its length checked; sent nowhere         |
| `record-hash.hmac-key`                   | `platform/auth/record-hash.ts`              | RECORD_HASH_KEY (and _PREVIOUS), the key of a record hash's HMAC and of its key id; sent nowhere                             |
| `erasure-hash.hmac-key`                  | `platform/auth/user-provisioning.ts`        | ERASURE_HASH_KEY (and _PREVIOUS), the key of an erased address's HMAC and of its key id; sent nowhere                        |
| `refresh-cookie.hmac-key`                | `platform/auth/auth-response.ts`            | REFRESH_COOKIE_KEY (and _PREVIOUS), the key verifying a legacy refresh cookie's MAC; sent nowhere                            |
| `session-vault.aes-key`                  | `platform/auth/session-vault.ts`            | SESSION_ENCRYPTION_KEY (and _PREVIOUS, or the development key), hashed into the AES-256-GCM key and its key id; sent nowhere |
| `provenance.hmac-key`                    | `platform/ai/provenance.ts`                 | PROVENANCE_SIGNING_KEY (and _PREVIOUS), the key of a provenance record's HMAC; sent nowhere                                  |
| `provenance.key-id`                      | `platform/ai/provenance.ts`                 | PROVENANCE_SIGNING_KEY, hashed into the key id stored beside a signature (the hash, not the key)                             |
| `acrcloud.signature.hmac`                | `platform/voice/acrcloud-identify.ts`       | ACRCLOUD_ACCESS_SECRET, the key of the request signature's HMAC-SHA1; sent nowhere                                           |
| `acrcloud.access-key.form`               | `platform/voice/acrcloud-identify.ts`       | ACRCLOUD_ACCESS_KEY, the `access_key` field of the identify form posted to ACRCloud (and of the signed string)               |
| `sentry.init.dsn`                        | `platform/observability/error-reporting.ts` | SENTRY_DSN, the `dsn` of `Sentry.init(...)` (@sentry/nextjs, to Sentry)                                                      |

## Runtime secrets

| Site                                 | File                                                               | What it sends, where                                                                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session.cookie`                     | `platform/auth/session.ts`                                         | the session id, the value of the HttpOnly session cookie set on the response (to the browser, on purpose)                                                                                                                                        |
| `session.id-hash`                    | `platform/auth/session.ts`                                         | a newly minted session id, hashed (SHA-256) into the id the store keeps; sent nowhere                                                                                                                                                            |
| `session.csrf.compare`               | `platform/auth/session.ts`                                         | the session's CSRF token, compared in constant time with the request's `x-csrf-token`; sent nowhere                                                                                                                                              |
| `session.csrf.store`                 | `platform/auth/session-store.ts`                                   | the session's CSRF token, the `csrf_token` value of the session row's insert (to Postgres)                                                                                                                                                       |
| `session.csrf.body`                  | `app/api/auth/session/route.ts`                                    | the session's CSRF token, in the body of `GET /api/auth/session` (to the session's own page, on purpose)                                                                                                                                         |
| `mfa.csrf.body`                      | `platform/auth/mfa-routes.ts`                                      | the moved session's new CSRF token, in the body of the MFA verify answer (to the session's own page, on purpose)                                                                                                                                 |
| `sso.state.cookie`                   | `platform/auth/sso.ts`                                             | the SSO state, in the value of the HttpOnly attempt cookie                                                                                                                                                                                       |
| `sso.state.redirect`                 | `platform/auth/cognito-provider.ts`                                | the SSO state (a Secret across the AuthProvider seam), the `state` of the provider's authorize redirect (to the identity provider, on purpose)                                                                                                   |
| `sso.state.compare`                  | `platform/auth/sso.ts`                                             | the SSO state, compared in constant time with the state the callback presents; sent nowhere                                                                                                                                                      |
| `sso.pkce.cookie`                    | `platform/auth/sso.ts`                                             | the PKCE verifier, in the value of the HttpOnly attempt cookie                                                                                                                                                                                   |
| `sso.pkce.challenge`                 | `platform/auth/sso.ts`                                             | the PKCE verifier, hashed (SHA-256) into the challenge sent with the authorize redirect                                                                                                                                                          |
| `sso.pkce.code-exchange`             | `platform/auth/cognito-provider.ts`                                | the PKCE verifier (a Secret across the AuthProvider seam), the `code_verifier` of the hosted UI's `/oauth2/token` exchange (to the identity provider)                                                                                            |
| `totp.show-once`                     | `platform/auth/cognito-provider.ts`, `platform/auth/mfa-routes.ts` | the authenticator secret Cognito returned, into its `otpauth://` URI, and both in the body of `POST /api/auth/mfa/setup` (to the enrolling user, once, `no-store`)                                                                               |
| `guest-token.verify`                 | `platform/auth/guest-token.ts`                                     | a guest token, split to check its HMAC (constant time) and read its claims; sent nowhere                                                                                                                                                         |
| `session-vault.seal`                 | `platform/auth/session-vault.ts`                                   | a session's provider tokens (access, refresh) or guest token, into the plaintext AES-256-GCM seals (then to Postgres encrypted); sent nowhere in the clear                                                                                       |
| `session-vault.sealed.open`          | `platform/auth/session-vault.ts`                                   | a session's sealed tokens, decrypted (AES-256-GCM) to verify, renew or revoke                                                                                                                                                                    |
| `session-vault.sealed.store`         | `platform/auth/session-store.ts`                                   | a session's sealed tokens, the `sealed_tokens` value of the row's insert or renewal (to Postgres)                                                                                                                                                |
| `cognito.access-token`               | `platform/auth/cognito-provider.ts`                                | a user's access token, the `AccessToken` of a Cognito call made with it: AssociateSoftwareToken, VerifySoftwareToken, SetUserMFAPreference, GetUser (where the administrative key cannot), ChangePassword, ListDevices, ForgetDevice, DeleteUser |
| `cognito.refresh-token`              | `platform/auth/cognito-provider.ts`                                | a refresh token, the `Token` of RevokeToken (sign-out, a step-up's discarded sign-in) or the `REFRESH_TOKEN` of a renewal or refresh to Cognito                                                                                                  |
| `cognito.pool-client-secret.compare` | `platform/auth/admin-key-readiness.ts`                             | the app client's secret Cognito returned (DescribeUserPoolClient), compared in constant time with COGNITO_CLIENT_SECRET; sent nowhere                                                                                                            |

## Provider tokens across the AuthProvider seam (TASK-241 round 2)

Every token the `AuthProvider` seam passes is a `Secret` (`AuthToken = Secret`,
`platform/auth/types.ts`; ADR-063 "The AuthProvider seam"): Cognito's access, refresh and id tokens
from sign-in, refresh and SSO, the tokens the session vault opens, `verifyToken`'s argument, the
guest token, and the SSO state and PKCE verifier. They are revealed only at the named sites above
(`cognito.access-token`, `cognito.refresh-token`, `session-vault.seal`, `sso.state.redirect`,
`sso.pkce.code-exchange`, `guest-token.verify`) and these:

| Site                           | File                                                                                               | What it sends, where                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `jwt.claims.decode`            | `platform/auth/cognito-provider.ts`, `platform/auth/sso.ts`, `platform/auth/token-verification.ts` | an access or id token, split to read its claims (subject, expiry, address) without trusting them; sent nowhere                    |
| `jwt.access-token.verify`      | `platform/auth/jwt-verification.ts`                                                                | an access token, to jose's `decodeProtectedHeader` and `jwtVerify` (its signature against the pool's keys, locally); sent nowhere |
| `token-verification.cache-key` | `platform/auth/token-verification.ts`                                                              | an access token, hashed (SHA-256) into the shared cache's key for its remembered verification; the token is never stored          |
| `mock-provider.token`          | `platform/auth/mock-provider.ts`                                                                   | the test double's own tokens, compared with the values it issued (tests and the e2e harness only; refused off ci and local hosts) |

## An app that replaces a platform file

An app that replaces a platform file which reveals a platform site (Playform's own Cognito provider,
split into its `platform/auth/cognito-*` files) lists that site again in its
`docs/APP_SECRET_USES.md`, with its own files. The app's row then replaces this one for that app
(`__tests__/secret-uses.test.ts`); a site the app lists that is neither the platform's nor in
`APP_SECRET_USE_SITES` is refused.
