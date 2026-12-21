# ADR-063 — No Secret Reaches a Browser, by Construction

**Status:** Accepted **Date:** 2026-12-20 **Phase:** Phase 5 (TASK-241, batch 56g v2) **Builds on:**
ADR-050 (the environment contract), ADR-032 (process-wide singletons), ADR-062 (identity across
module copies). **Keeps:** the 56f-2 canary build (TASK-235), unchanged.

---

## Context

A secret reaches a browser only if its value is copied into something a browser receives: a JSON
field, a coded error's parameters, an SSE event, a header, a cookie, a redirect, an RSC prop, a
`new Response` body. Before this decision the platform found such copies after the fact: the 56f-2
canary build planted a marker in every secret-bearing setting and scanned what the build and a few
pages served. That covers what it crawls, not every route, header or encoded form; the 56g R3 plan
would have crawled about 29,000 requests to widen it.

The inventory behind this decision (batch 56g v2, INVENTORY.md) found the secrets read in 19 direct
reads and 37 getter calls outside the environment contract, 52 outbound uses, 8 secrets minted at
run time, and no single register: 20 secrets were declared in the contract, 7 the app reads were not
(ANTHROPIC, GOOGLE, OPENAI, the Upstash token, the ACRCloud key and secret, the Sentry DSN), and
"secret" was a word in a shape hint, not a field.

---

## Decision

**Every way a value can be copied is closed, so there is nothing to crawl for.** Seven constructions
(DESIGN 56g v2 §1; C7 is Playform's own):

### C1 — One register

`SettingDeclaration` has a `secret: true` field (`platform/providers/environment-contract.ts`).
Every secret the app reads is declared, with a shape: the 20 already there and ANTHROPIC_API_KEY,
GOOGLE_API_KEY, OPENAI_API_KEY, UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN,
ACRCLOUD_ACCESS_KEY, ACRCLOUD_ACCESS_SECRET and SENTRY_DSN (28). The new shapes refuse only what
cannot work (fewer than 8 characters, a space inside, an address that is not `http(s)://`), so no
live deployment is stopped. The credential register's rows marked `"appSecret": true` are exactly
this set (`__tests__/credential-register.test.ts`).

### C2 — One reader, server-only

`platform/providers/secrets.ts` (`import "server-only"`) is the only file of the app's code that
reads a secret setting, and every getter returns a `Secret`. The contract keeps no secret getter:
`resolveSetting` and `publicSetting` throw for a secret's name. An explicit `EnvSource` (a test, an
operator command, the contract's own checks) is read as given; `process.env`, or none, means the
store. `__tests__/secret-one-reader.test.ts` refuses a secret's name as a literal, a property or a
destructured key, and any computed `env[x]` read, in the app's code outside the contract and the
reader; the canary's dynamic-read list names secrets.ts and no longer cache/index.ts or
certificate-expiry.ts, which read through `publicSetting`. Plain-Node loaders
(`scripts/ts-paths-hook.mjs`, `scripts/run-ts.mjs`) resolve `server-only` to an empty module.

**The environment is reached whole only by the readers (round 3, M3; closed in round 4, R3-L1).** In
the app's code outside the contract and secrets.ts, `process` appears only as `process.env.NAME`
(`NAME` static, not a secret's) or `process.<member>` for a member other than `env`, or under
`typeof`: never a value, an alias, an argument or a computed member (so neither
`process.env["NAME"]` nor a destructuring of `process.env`). A property named `process` on anything
(`globalThis.process`, `(g as T).process`, `this.process`), the text `"process"` or `"node:process"`
in any string, and the global object (`globalThis`, `global`, `window`, `self`) other than as the
object of a member read by name are refused; every test sees through casts, parentheses, `!` and
`satisfies`. The process-wide slots reach the global object through one function, `globalSlot`
(`platform/kernel/identity.ts`), by a symbol key only. `eval` and `Function` are refused by the
guard and by ESLint (`no-eval`, `no-new-func`, `no-implied-eval`). The exceptions are listed with
their exact count and reason (`SCAN_EXCEPTIONS`: the input action whose id is the word "process",
and `globalSlot`). Where code needs the settings whole (a default `env` parameter, a provider slot's
settings), it takes `deploymentSettings()` (the contract, re-exported by secrets.ts): a live,
read-only view of `process.env` in which every secret name and alias is absent, before the seal as
after it, one per process. A getter handed the view reads the deployment's secret from the store, as
with no `env`. So a module that copies "the environment" at load, before `initProviders` seals the
store, copies no secret. The scanned roots are derived (round 3, L1): every top-level entry of the
repository that holds code, on disk and in tsconfig's file list, minus a list of exclusions each
with its reason (tests, e2e, operator scripts, tool configurations); `prompts/`, `vendor/` and
`next.config.ts` are scanned. Each guard refuses a tree in which it found nothing, or in which
`proxy.ts` or `instrumentation.ts` is missing.

### C3 — The environment is emptied at boot

`initProviders()` calls `sealSecrets()` right after the contract has checked the raw settings: each
secret (name and aliases) is read into a process-wide store (ADR-032's registry, key
`platform.providers.secrets`) and deleted from `process.env`. Instrumentation and every route are
module copies in one process (ADR-062), so the scrub is what every route sees. A read that bypasses
the store then finds `undefined` and the feature fails loudly, in CI and in the journeys — it never
returns the value; nor does a child process inherit it. Readiness reports a secret name that is back
in the environment (probe `secret-settings`, degraded). Instrumentation reads SENTRY_DSN from the
store (the scrub runs before observability starts).

### C4 — `Secret` is opaque

`platform/kernel/secret.ts`: the value is an ES-private field. `toString`, `toJSON`, `valueOf`,
`Symbol.toPrimitive` and `util.inspect` give `"[redacted]"`; an own function property makes
`structuredClone` throw; instances, the prototype and the class are frozen. React refuses a class
instance as a client component's prop, and `toClientPlain` turns it into null. The logger writes a
Secret field as `"[redacted]"`. Whether a value is a Secret is `isSecret`, registered with
`brandAcrossCopies` (ADR-062) — never `instanceof`; a forged, proxied or cloned object is none.

### C5 — Named unwraps only, from one module

The class has no method, property or accessor that gives the value (round 3, M1: `reveal` is off its
prototype). The value leaves only through `revealSecret(secret, site)`, exported by one kernel
module, `platform/kernel/secret-reveal.ts`; `site` is one of `SECRET_USE_SITES`
(`platform/kernel/secret-sites.ts`), a closed union of 63 names: a name outside it is a type error
and refused at run time. Each call is written inside the call expression that sends the value (a
header, an HMAC, the pg connection string, ioredis's options, SigV4, Sentry's init, …): a reveal
goes straight into the call — into another call's argument, never into a local, a property, a return
or a discarded statement — and that call's result, and the result of any expression around it, is
never stored in a local, a field, a default or an export (round 4, R3-N2: so neither
`const v = String(revealSecret(…))` nor `const m = re.exec(revealSecret(…))`). It may be returned,
passed on, tested or awaited as a statement. A function that receives the text (a helper's `string`
parameter) or returns that call's result is inside the registered file, and the register row's
review covers what it does with it. [docs/secret-uses.md](../secret-uses.md) maps every site to the
file that reveals it and says what it sends where.

**Who may reveal is closed by who loads the module, not by a search for call shapes.** A file that
does not load `secret-reveal.ts` cannot reveal anything, whatever it writes — `s["reveal"]`,
`.call`, `Reflect.apply` and `.bind` have nothing to reach. `__tests__/secret-uses.test.ts`
(`helpers/secret-uses.ts`) reads, in every app-code file, each form that loads a module — a static
`import`, `import x = require()`, `export … from`, `import()` and `require()`; there is no other —
and holds the files that load the reveal module equal to the register's files (the Secret class
itself aside: it registers its reader). It refuses any other mention of the module's path or of its
reader list, a load by a computed name (one listed, with why: Sentry's optional peer), any form but
the named import of `revealSecret`, any use of that binding but a direct call with a literal site, a
call whose result is stored, returned or discarded rather than passed into another call (N1), and a
call wrapped in an expression whose result is stored (R3-N2).

**Across module copies.** The value is a private field of the copy of secret.ts that made it. Each
copy registers, as it loads, a reader of its own field with the reveal module; the readers sit in
one process-wide list under a `Symbol.for` slot, as `brandAcrossCopies` keeps its checks (ADR-062),
and `revealSecret` asks every copy's reader. A reader answers only for an object its copy made
(`#value in x`), so a forged, cloned or proxied object reveals nothing in any copy. `isSecret` stays
`brandAcrossCopies`. Code running in the process could reach the list by its symbol, as it can every
cross-copy registry (ADR-062, "What this does not defend against"); the register test refuses that
name outside the reveal module.

### C6 — Runtime secrets are Secrets too

The session id, its CSRF token, the SSO state and PKCE verifier, a guest token, the authenticator
secret Cognito returns, a session's sealed tokens, the refresh token handed to renewal and
revocation, the ephemeral development keys: each is a `Secret` from mint. The responses that hand
one over on purpose do so by name: the session cookie (`session.cookie`), the CSRF body
(`session.csrf.body`, `mfa.csrf.body`), the SSO cookie and redirect (`sso.state.cookie`,
`sso.pkce.cookie`, `sso.state.redirect`), the TOTP show-once (`totp.show-once`). `platform/data`
maps the secret columns, `auth_sessions.csrf_token` and `sealed_tokens`, to `Secret` on every read
(`platform/data/secret-columns.ts`), and refuses a `Secret` as a query value (pg would write its
JSON, `"[redacted]"`).

**The table, not the column name (round 3, L3; round 4, R3-L2).** The columns are read only through
the named functions of `platform/data/auth-sessions.ts` (`readAuthSession`, `revokeAuthSessionsOf`),
the one file of the app's code that writes the name `auth_sessions`:
`__tests__/secret-columns-sql.test.ts` refuses the name, in any letter case, in any string, template
part, JSX text or identifier anywhere else (a register keyed by the table imports
`AUTH_SESSIONS_TABLE`), and holds the migrations that name it to a reviewed list (no view or
function over it). Any read of a column — by name, under an alias, whole-row through `to_jsonb(t)`,
`row_to_json(t)` or `t.*`, in a comma-joined FROM, after a comment or in a template's substitution —
must name its table, so one rule on the name closes every form. A database function that takes the
table as a parameter names it nowhere in the app's text: the tenant export (`tenant_export_rows`,
migration 071) is the one, and it reads only the columns `tenantExportColumns` gives, which refuses
any column of `SECRET_COLUMNS` (the one list of secret columns), in any table, by construction
(`refuseSecretColumns`, `platform/auth/user-data.ts`): a register that sets one `exported: true`
does not load. A wrap at the row mapper by table was the alternative and is weaker: pg reports no
table for an expression such as `to_jsonb(s)`, so a whole-row read would pass it.

### The AuthProvider seam (round 2)

Every token the `AuthProvider` seam passes is a `Secret`: `AuthToken` is `Secret`
(`platform/auth/types.ts`). That is Cognito's access, refresh and id tokens from sign-in, its
challenges, refresh, renewal and SSO (`AuthResult`, `AuthSession`); the tokens the session vault
opens (`OpenedIdentity.token`, `openForProvider`) and seals (`UserTokens`, `SessionTokens`);
`verifyToken`'s argument and every method that takes an access token (`changePassword`,
`listDevices`, `forgetDevice`, `getUserInfo`, `deleteUser`, `setupMfa`, `verifyMfaSetup`); `signOut`
and `renewSession`'s refresh token; the guest token (`GuestTokenResult.token`, `verifyGuestToken`);
and the SSO state and PKCE verifier (`SsoInitOptions.state`, `SsoCallbackOptions.codeVerifier`). A
provider wraps a token the moment it reads one from its identity provider's answer and unwraps it
only at a named site: `cognito.access-token`, `cognito.refresh-token`, `sso.state.redirect`,
`sso.pkce.code-exchange` (the calls that send it), `jwt.claims.decode`, `jwt.access-token.verify`,
`token-verification.cache-key` (reading its claims, checking its signature, hashing it for the
verification cache), `guest-token.verify`, and `session-vault.seal` (the plaintext the vault
encrypts). The vault refuses a token that is not a genuine Secret, and `verifyGuestToken` refuses
anything else, a string included; a provider's claim reader and `tokenSubject` read only a genuine
Secret, so a look-alike's own `reveal` is never called. `signOut`'s access token is
`AuthToken | undefined` (the session passes none), and `AuthSession.refreshToken` is optional:
absent when a renewal returned none, so the caller keeps the Secret it holds.

Two values stay strings, by decision: the MFA and new-password challenge sessions (`mfaSession`,
`challengeSession`), which the protocol hands to the browser and the browser posts back (they are
challenge handles, worthless without the user's code or password, and the browser holds them on
purpose); and the SSO authorization `code`, which arrives from the browser.

**A consumer implements the seam.** Playform's own Cognito provider (its `platform/auth/cognito-*`
files) takes and returns Secrets as above. Where an app replaces a platform file that reveals a
platform site, it lists the site again in its `docs/APP_SECRET_USES.md` with its own files; the
app's row replaces the platform's (`__tests__/secret-uses.test.ts`, `mergedRegister`).

### Proof

The list of paths to a browser is finite (DESIGN §2), so the proof is small: the serialisation tests
of `Secret` (`platform/kernel/__tests__/secret.test.ts`); the scrub test and its readiness
(`platform/providers/__tests__/secrets.test.ts`); the one-reader check; the use-site register; and
the self-plant — a test-only route and page compiled only by a build with `E2E_SECRET_PLANT=1` (CI's
E2E build; `next.config.ts` adds the `.plant.ts(x)` extensions) that hand a marker `Secret`,
unrevealed, to JSON, error params, SSE, a header, a cookie, a redirect, `new Response` and an RSC
prop, and (round 3, L4) through `generateMetadata` (title, description, Open Graph), the segment's
not-found page and a server error; `e2e/secret-plant.spec.ts` asserts the marker never arrives, as a
signed-out caller, as a user and as an administrator. `E2E_SECRET_PLANT` is a harness switch: a
deployment holding it is refused at boot, and the plant answers only on a `local` or `ci` host. The
56f-2 canary keeps running. The plant's page and route are `HARNESS_ENTRIES` in
`__tests__/reachable-modules.test.ts` (round 2): entries for what they import, never a production
entry, so the plant page reaching `platform/security/client-plain.ts` leaves that file a consumer
entry, which Playform's CI proves its own home page reaches.

---

## Consequences

- A missed reader is a failing feature, not a leak (fail closed). The one-reader check catches it
  before push; CI's E2E and the live journeys catch it at the latest before production.
- A test that leaned on an earlier test's environment after `initProviders` must set its own (the
  provider-registry suites now restore the environment per test).
- `renewSession` returns no `refreshToken` when Cognito returns none: the caller keeps the Secret it
  holds instead of the provider copying it back out.
- The `AuthProvider` seam changes for every implementation (round 2): a provider's tests compare a
  token with `secretWith` (`__tests__/helpers/secret-match.ts`), not `toBe`.
- Playform gets this by sync. Its own files change with it: `lib/translate.ts` (so
  `TARGET_LANGUAGES` stops pulling the Google client into browser bundles), `lib/tts.ts`, the
  delegation key readers, its seven `platform/auth/cognito-*` files (the AuthProvider seam above),
  its `instrumentation.ts`, its `next.config.ts` (the plant's page extensions), its credential
  register, and C7 (the grant code stored as a hash).

## Not covered (stated)

- Logs, Sentry, build logs, a secret sent to the wrong provider: batch 56h.
- A value misused inside a named unwrap site: each is one listed, reviewed call expression in one
  registered file, its result passed straight into another call.
- A secret pasted by hand into a public setting whose shape admits it.
- The MFA and new-password challenge sessions and the SSO authorization code stay strings (above):
  the browser holds each on purpose.
- Code that runs in the process with intent to evade (round 4; a hostile module is outside the
  threat model): `/proc/self/environ` keeps the boot environment, every secret included, after the
  seal (a process that can read files is outside this model); the reader list's `Symbol.for` slot
  can be reached by a key built from parts or by `Object.getOwnPropertySymbols(globalThis)`; a name
  built from parts (`"auth_" + "sessions"`, `"pro" + "cess"`) passes the text rules.

## Alternatives rejected

- **Crawling every route for a planted value (56g R3).** About 29,000 requests, and still only what
  the crawl reaches; this decision makes the copies impossible instead.
- **A lint rule on `process.env`.** It sees names, not values: a value read correctly and then
  copied into a response passes it. The `Secret` type closes the copy itself.
