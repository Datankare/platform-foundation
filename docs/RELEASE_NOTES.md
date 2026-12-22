# Release notes

New platform capabilities per release, newest first. This is the discovery surface for
consumers building on platform-foundation: what shipped, what it gives you, and where to read
more. Engineering detail lives in the ADRs and design docs referenced from each entry; the
per-commit history lives in git.

Each entry names the capabilities a consumer inherits on sync, not every internal change.

---

## v6.0.0 (continued) — gaps found adopting the release candidate in Playform

Four gaps Playform worked around in its own code (its `docs/APP_SECURITY_DEBT.md`), one found
deploying Playform v0.9.0, a race behind a flaky test (TASK-175), and an address flag never
updated (TASK-176), closed in the platform — and review 16 of the last three, and the subject
made the Cognito `sub` for every provider (TASK-177), and review 17 of sign-out and the Cognito
provider (TASK-178), and the admin Users screen with the address kept in step (TASK-185), and the
standard tier on Sonnet 5.5 with governed prompt caching (#461, #462, TASK-186), and the
command bar's search limited to what the admin pages show (TASK-189), and one list on the Users
screen (TASK-190), and roles and permissions in a logical order (TASK-192), and every lifecycle
closed and every erasure completed (TASK-193), and the sweep's access-control batch (TASK-194),
and external dependency failures coded, probed and alerted (TASK-197), and the engineering process
enforced in CI (TASK-200), and erasure, retention and dual-control readiness (TASK-203), and
server-side sessions (TASK-214). Deploy: every migration from 053 to 070, in order, in the SQL
Editor ([MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md) §1 step 2 lists each with its check), set
`SESSION_ENCRYPTION_KEY` (a deployment that already ran an earlier candidate keeps its
`REFRESH_COOKIE_KEY` for 30 days more), then the code. Consumer steps: §1b, the twelve "Release
candidate" rows.

- **An account is erased in one stage, completely (TASK-231, ADR-060; migration 078).** Every entry
  point — the account's own deletion, the admin erasure and the command bar's purge, a child's
  consent expiry — calls `eraseAccount`: closed, purged, and its mentions in other tenants and its
  id on records kept for others (12 attribution columns) erased, in the one call; there is no 30-day
  period. What the call could not finish, `gdpr.retention-purge` resumes on every tick (5 minutes;
  at most an hour between tries), and a settling pass runs the register once more 5 minutes after
  the purge before the erasure is recorded complete (`user_deletions.settled_at`). An erasure not
  complete 24 hours after it was asked for raises `gdpr.erasure_overdue` (72 hours:
  `gdpr.erasure_overdue_escalated`), naming its step; the operators' Erasures view shows it. No
  address is stored in free text: `storedFreeText` / `storedFreeJson`
  (`platform/auth/stored-free-text.ts`) replace each with `[address]` in every column of the
  `FREE_TEXT_COLUMNS` register (an app's own in `platform/auth/app-free-text-columns.ts`, excluded
  from the sync), and 078 converts what was stored before; a held action's operands run as typed, so
  the erased account's own address there becomes its id. **An erased account stays in the database
  backups taken before its erasure until they expire: 7 days (daily backups, 7 kept).** Logs and
  error reports keep an account's id as a pseudonym for the provider's period. Retired: 074's
  interim erasure gate (and readiness line 8), `supabase/optional/redact_orphan_addresses.sql`.
  Deploy: 078 before the build ([MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md), 078). Round 2 of the
  review: an account's id inside 15 JSON columns (a note's `approvedBy`, among others) is erased by
  register; a held action's typed operands are funnelled when held, and the erased account's address
  is found inside its sentences too; the writers' guard checks each statement, every written column
  has an address plant through its writer; a request's transactions end at its 300-second lifetime
  on any host (`transaction_timeout`); a close that fails is recorded, alerted
  (`gdpr.erasure_close_failed`) and retried; readiness checks the erasure's database functions; an
  embedding and an agent's external-call record keep no address; package versions are no longer
  taken for addresses. Older erasures (asked for before 078) are retried, never counted overdue.
- **No secret reaches a browser, by construction (TASK-241, ADR-063).** Every secret the app reads
  is declared `secret: true` in the environment contract (28; new: `ANTHROPIC_API_KEY`,
  `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`,
  `ACRCLOUD_ACCESS_KEY`, `ACRCLOUD_ACCESS_SECRET`, `SENTRY_DSN`, with loose shapes no working value
  fails) and read only by `platform/providers/secrets.ts` (`import "server-only"`), which hands out
  a `Secret` (`platform/kernel/secret.ts`): `[redacted]` in any string, JSON, header, cookie,
  redirect, SSE event, log line or RSC prop, the value only through `revealSecret(secret, site)` at
  one of the use sites listed in `docs/secret-uses.md`. `initProviders()` empties `process.env` of
  every secret after the contract's check, so a read that bypasses the store finds nothing
  (readiness probe `secret-settings` names one set again). Session ids, CSRF tokens, SSO state and
  verifier, guest tokens, the TOTP secret and the sealed tokens are Secrets from mint;
  `platform/data` reads `auth_sessions.csrf_token` and `sealed_tokens` as Secrets and refuses a
  Secret as a query value. A self-plant route (compiled only with `E2E_SECRET_PLANT=1`, CI's E2E
  build) proves each path in the E2E layer. Consumer steps: read your secrets through `secrets.ts`'s
  getters (a getter returns a `Secret`; reveal it inside the call that sends it, with a site you add
  to `SECRET_USE_SITES` and `docs/secret-uses.md`); never read a secret setting from `process.env`
  after boot (it is gone) — `__tests__/secret-one-reader.test.ts` names each such read; mark your
  own secret rows `"appSecret": true` in your credential register; declare your own secrets in the
  new seam `platform/providers/app-environment-contract.ts` (read them with `getAppSecret`) and name
  your own reveal sites in `platform/kernel/app-secret-sites.ts` with rows in
  `docs/APP_SECRET_USES.md` — sync-exclude all three (now in `docs/templates/sync-config.json`); if
  your `next.config.ts` is your own, add the plant's page extensions (`pageExtensions` with
  `plant.tsx` and `plant.ts` when `E2E_SECRET_PLANT=1`); a test that sets a secret after
  `initProviders` resets the providers first. No migration; no setting changes for a
  deployment. **The `AuthProvider` seam changes (round 2).** Every token it passes is a `Secret`:
  `AuthToken` is now `Secret` — `AuthResult`'s and `AuthSession`'s access, refresh and id tokens,
  `verifyToken`'s argument and every access-token argument, `signOut` and `renewSession`'s refresh
  token, the guest token, `SsoInitOptions.state` and `SsoCallbackOptions.codeVerifier`. `signOut`'s
  first argument is `AuthToken | undefined` (the session passes none, where it passed `""`), and
  `AuthSession.refreshToken` is optional (absent: keep the one held). The helpers take Secrets too:
  `verifyAccessTokenSignature`, `TokenVerifier.verify`, `tokenKey`, `forgetTokenVerification`,
  `tokenSubject`, `idTokenIdentity`, `ensureIdentityTenant`; the session vault's `UserTokens`,
  `SessionTokens` and `OpenedIdentity.token`. The MFA and new-password challenge sessions and the
  SSO `code` stay strings (the browser holds them on purpose). Consumer steps: an `AuthProvider` of
  your own wraps each token as it reads it from its identity provider's answer (`Secret.maybe`) and
  reveals it only at a named site (`cognito.access-token`, `cognito.refresh-token`,
  `sso.state.redirect`, `sso.pkce.code-exchange`, `jwt.claims.decode`, …); where your file replaces
  a platform file that reveals a platform site, list the site again in your
  `docs/APP_SECRET_USES.md` with your files (your row replaces the platform's); a test asserts a
  token with `secretWith` (`__tests__/helpers/secret-match.ts`), and a stand-in `verifyToken` reads
  one with `tokenText`. **Round 3:** `Secret` has no `reveal` method any more. Replace every
  `x.reveal("site")` with `revealSecret(x, "site")`, imported by a named import from
  `@/platform/kernel/secret-reveal` — only in a file your register names for that site, and passed
  straight into the call that sends it (never stored in a local, a property or a return); tests may
  use `__tests__/helpers/reveal.ts`'s `revealMaybe`. Where your code took `process.env` whole (a
  default `env = process.env`, a spread, `Object.keys`), take `deploymentSettings()` from the
  environment contract instead: the secret guards now refuse any use of `process.env` but a static
  name, `process` as a value and `globalThis.process`. The guards scan every top-level code root
  your repository has (prompts, vendor and `next.config.ts` included) but their listed exclusions,
  and refuse a tree without `proxy.ts` or `instrumentation.ts`. SQL that names `auth_sessions` lives
  only in `platform/data/auth-sessions.ts`. **Round 4:** `process` may appear only as
  `process.env.NAME` or `process.<member>`: rewrite `process.env["NAME"]` and a destructuring of
  `process.env` as `process.env.NAME`; no property named `process`, no `"process"` text, no
  `globalThis` / `window` / `self` / `global` as a value (read a member by name, or keep a
  process-wide value with `globalSlot` from `@/platform/kernel/identity`), no `eval` or `Function`
  (ESLint now refuses them too). The name `auth_sessions` is written only in
  `platform/data/auth-sessions.ts`: import `AUTH_SESSIONS_TABLE`. A column of `SECRET_COLUMNS`
  classified `exported:` in your `app-tenant-export.ts` now throws. A reveal's enclosing call may
  not be stored: return it from a helper (`const send = () => fetch(…revealSecret(…)…)`).
  `__tests__/reachable-modules.test.ts` gains `HARNESS_ENTRIES` (the self-plant's page and route):
  `platform/security/client-plain.ts` is a consumer entry again, which your own home page must
  reach.
- **Platform classes and state recognised across the build's module copies (TASK-240, ADR-062).** A
  production build loads a platform module once for `instrumentation.ts` and once per route layer,
  and what boot installs belongs to the boot copy: a route's `instanceof` against its own copy was
  false (a WAV with an 8 kHz header answered 500, not 422 `audio.invalid`), and module-level state
  was one per copy (an app's `registerDeletionModule` and `registerExportModule` at boot never
  reached the account routes; a classifier, detector or risk policy set at boot never reached a
  route). Every class an `instanceof` names carries
  `recogniseAcrossCopies(this, "datankare.<directory>.<Class>.v1")` in its first static block
  (`platform/kernel/identity.ts`); a private brand is asked of every copy (`brandAcrossCopies`); the
  platform's registries, caches, counters and boot seams live in ADR-032's registry. The guard
  (`__tests__/identity-across-copies.test.ts`) refuses a checked class with no mark, a name or
  prototype check, and any brand, weak collection, AsyncLocalStorage, module-private Symbol, piece
  of module state or class-name text not listed with its reason in `identity-register.json`;
  `__tests__/outside-next-loaders.test.ts` lists every place that loads the code outside Next.
  Consumer steps: mark your own classes that an `instanceof` names (the guard names each, with its
  key); keep your own `identity-register.json` (`node scripts/identity-scan.cjs --write`, then a
  reason for each listed item); sync-exclude `/identity-register.json` and
  `/docs/credential-register.json` (both now in `docs/templates/sync-config.json`); register into a
  platform registry at boot (`instrumentation.ts`) or idempotently by key, never at module load,
  which runs once per module copy (ADR-062 D6: `registerTool` takes the same declaration under a
  held id as registered and throws on a different one; `subscribeSessionEvents` holds one function
  once, but a subscriber made at module load is a different function in each copy, so subscribe at
  boot). The guard reads the references to each top-level binding through the forms it models
  (ADR-062 D6, R4 and R5): one changed, or handed where the scan cannot follow, is listed and needs
  a reason — a constant every copy holds equal says so — and a reference in a form the scan has no
  rule for fails until rewritten. A form it does not model, or a call its trusted table summarises
  wrongly, may read as a read: a stated limit (D6), not a guarantee. No migration.
- **Deleting an account asks for its address and a fresh proof (TASK-232; migration 077, applied
  before the build: the audit action `account_deletion_requested`).** The account page's **Delete my
  account** asks the person to type the address they sign in with (the field starts empty; the
  dialog does not show it) and, for a password account, their password and — when two-step
  verification is on — the current code, which the identity provider checks at that moment; a wrong
  proof is a failed sign-in and changes nothing. A single sign-on account cannot prove itself this
  way, so its deletion is recorded as a request (`account.deletion_requested`) that staff confirm
  with the person and carry out through the dual-controlled admin erasure
  ([runbooks/accounts](runbooks/accounts.md)): every request is recorded, the first of an account in
  24 hours is alerted. The deletion has its own limit (`ACCOUNT_DELETE`, ten an hour per account),
  and a password check also counts in the credential bucket the other step-ups use — an address typo
  or a request never does. The two-approver floor (ADR-057): nothing the application does may leave
  a workspace with fewer than two people who can approve an erasure — an approver's own deletion
  (`account.delete_last_approver`), a role change, a permission or entitlement removed (or given
  again with an earlier expiry), a suspension or ban, an overturn that restores a restriction in
  force, an erasure, a workspace suspended or deleted (`approvals.approver_floor`; both name the
  workspace when it is another); an account deletion uses one database connection, also at
  `DATABASE_POOL_MAX=1` and in a shared deployment (077 adds the floor's readings: per other active
  workspace its id and two counts, for a transaction holding the floor's lock, run by `app_tenant`
  alone; who counts decided once, in 077; every staff read refuses while 077's functions are not as
  it made them, so every change the floor guards, members' own deletions included, and every
  dual-controlled request is refused until 077 is pasted again — ADR-053 A13); the floor counts only
  approvals that cannot lapse on their own (a role, an entitlement without an end date), so an
  expiry cannot take a workspace below two, and a catalog change always takes the floor's lock; a
  single sign-on approver's deletion request is recorded and alerted, waiting for a hand-over.
  Consumer changes: a client of your own that sent `{ "confirm": "DELETE" }` to
  `POST /api/account/delete` sends the address and the proof; a step-up whose code the provider
  finds missing is no longer recorded as a failed sign-in, nor is one the provider makes before
  trying any password (`passwordTried: false`); the mock provider now refuses a step-up without a
  code, as Cognito does for an account with a second factor
  ([MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md) §3).
- **An agent run's steps are rows (TASK-230, ADR-059; migration 076).** Each step of a
  trajectory is a row of `agent_trajectory_steps`; an append inserts one row and reads no other
  step, a reader reads one segment in one statement, and the database keeps every rule for every
  writer — the next place only, 1 000 steps and 16 MiB of text per segment by appends (128 MiB
  after rewrites), never into a segment that has a continuation, a step never moved, deleted only
  with its run. A statement's appends or rewrites of steps update each run once (statement
  triggers), not once per step. 076 converts the stored steps (nothing cleared) and is safe pasted twice;
  `supabase/optional/076_rollback.sql` undoes it exactly. Consumer changes:
  `TrajectoryStore.addStep` returns `AppendedStep`, `query()` returns no steps (`stepCount`
  instead), `deleteFinishedBefore` returns `{ deleted, more }` and is bounded by the steps it
  deletes, the action pipeline's result names the step as `appended`; SQL of your own that read
  `agent_trajectories.steps` reads the rows, and a rewrite of steps locks their runs first
  ([MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md), 076; §2).
- **Audio through one interface (TASK-235, ADR-061 Part 2).** Every route that receives audio
  converts it through `AudioFormatConverter` (`getAudioConverter()`): the default, `passthrough`,
  converts nothing and checks the canonical WAV the browser makes; an app may register its own in
  `platform/modules/app-audio-converters.ts` (sync-excluded) and prove it with kit 1
  (`__tests__/audio-converter-kit.test.ts`). Every provider takes a `CanonicalWav`
  (`IdentifyRequest.audio`, `STTRequest.audio`; `durationSeconds`, `encoding` and `sampleRateHertz`
  are gone; Google always gets LINEAR16 at 16 kHz). The `mock` converter, the hosted ffmpeg-service
  client and its health probe are deleted: `AUDIO_CONVERTER=mock` or `ffmpeg-service`, a stray
  `AUDIO_CONVERTER_URL`/`KEY`, or `STT_PROVIDER=mock` on a deployment now stop the build
  (`npm run build` runs `prebuild`) and refuse the boot in production. The STT slot defaults to
  `google` and stores its provider (`getSTTProvider()`). New feature `server_audio_conversion`;
  `music_identification` and `audio_upload` follow the converter's configuration (a harness preview
  of Music in local and CI runs). Six `audio.*` error codes; readiness gains `song-limits`; the
  deploy smoke can compare each environment's features (`SMOKE_ENVIRONMENT`). The translation module
  now depends on audio-convert. Guards hold the one path. A unit of the daily paid quota is spent
  only for a call actually sent: a unit counted for a call the deadline then stopped is given back
  (`RateLimiter.refund`, new on every store; R5), and an audio route answers by its deadline plus
  one second — 29 s from the top of the handler, under `maxDuration` — whatever any store, provider
  or classifier does (R6, R7). What reaches the browser is checked by outcome:
  `npm run test:canary`, its own CI step once per pipeline, builds the app with a canary in every
  setting the app reads and fails on any canary in a client chunk, the prerendered output, or the
  HTML or RSC payload of `/` and the server-read pages, in both tenancy modes, served by the
  standalone server, or in that server's log (R6, R7, R7B; a repository-wide check of every route,
  header and encoding is its own batch). EMBEDDING_PROVIDER, ERROR_REPORTER, REALTIME_PROVIDER and
  the store selectors now refuse an unknown value at boot; the rate-limit store's refusal names its
  value by length only.
  Upgrade: [MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md) "Audio (TASK-234–236)".
- **Audio in the browser, part 1: the modules, the strict check and the cross-browser gate
  (TASK-234, ADR-061).** `platform/voice/canonical-wav.ts` is the one place a WAV header is read
  or written: `checkCanonicalWav` accepts exactly the canonical 16 kHz mono 16-bit WAV and
  nothing else, limits that are not usable numbers throw, and the `CanonicalWav` it returns
  cannot be forged or changed (`requireCanonicalWav` at a provider's boundary).
  `platform/voice/browser-audio.ts` converts a recording or a picked file in the browser —
  an upload's container named from its own first bytes (never from the type it declares), its
  length known before it is decoded, a recording trimmed rather than refused, every failure
  coded and carrying the step that ended it — and `detectAudioSupport()` decides by capability (Safari 18.4 or later;
  older Safari is told it needs a newer browser). `platform/voice/browser-recorder.ts` is the
  recorder core. Nothing calls them yet; the next audio batch wires them. The test audio is
  generated or made bit-exact, with two recordings real Safari made, all checked by checksum;
  `test-fixtures/audio/` is gone. A new
  workflow, `browser-audio.yml`, runs the modules in Chromium on Linux and in Chromium, Firefox,
  WebKit and real Safari on macOS. Guide: [AUDIO_CONVERSION.md](AUDIO_CONVERSION.md).
- **The admin console on shared parts, pass 1 of 3 (TASK-216).** The console's core — its
  shell, the command bar and Users — is rebuilt on one set of shared parts
  (`components/admin/ui/`: the table, the panel state, the outcome display, the confirmation
  step and its registry, the permission gate, labels, the call helper, the detail panel, the
  field, the section registry), and a guard keeps a screen from building one by hand
  (`__tests__/admin-shared-components-guard.test.ts`; pass 3, TASK-221, emptied its known list,
  which now takes no entry). What an admin sees: who is signed in; sections in five groups, the open
  one in the address (`?section=`); a failed read said as that on every section, with Refresh;
  every command that cannot be undone marked so, saying what is lost; outcomes that say what
  changed, for whom and what happens next, kept until dismissed; a role change confirmed "from →
  to"; "1–25 of 312". No migration, no setting. Three answers grow, compatibly:
  `GET /api/admin/session` adds `email` and `displayName`; `GET /api/admin/users` adds
  `page.total` and `page.totalCapped`; `POST /api/admin/ai` adds `plan.roles`. A consumer's own
  admin screens under `components/admin/` are read by the guard too: build them from the shared
  parts (since TASK-221 there is no known list to put one on).

- **The admin console on shared parts, pass 3 of 3: the operator and moderation screens
  (TASK-221).** Tenant, Tenants, Jobs, Erasures, the agent kill switch, the review queue and staff
  two-step enrolment are built from the shared parts; no admin screen builds a table, a panel
  state, an outcome, a confirmation, a call or a form control of its own. What an operator sees:
  every tenant change, purge, run now, replay, discard and held-change decision confirmed first,
  saying what happens to people (a job that removes records, a purge and a discard marked as
  ones that cannot be undone, with a reason recorded); a tenant opened in its own panel with its
  settings edited by type and offered only with the tier's permission; tenants, jobs and erased
  accounts by name, never an id; the review queue paged, its people by address, its claims and
  due times shown, only the claimant offered Resolve and Release, each decision explained and
  confirmed with notes; no admin screen scrolls sideways on a phone. No migration, no setting.
  Answers that change, compatibly unless said: `GET /api/moderation/review` pages (`offset`,
  `limit` — 25 by default, at most 200 — and `hasMore`), names `target`, `claimer` and
  `resolver` by address, adds `claimedByViewer` and, for an open escalation, `dueAt`, and
  **answers 503 `service.unavailable` when the queue cannot be read** (it answered an empty
  list); `GET /api/operator/jobs` adds `tenantName` and `deletesData`;
  `GET /api/operator/erasures` adds `tenantName`; `GET /api/operator/tenants` adds
  `pendingDeletion.requester` and `byViewer`; `POST …/jobs/schedules/[kind]/run` and
  `POST …/jobs/dead/[id]` take an optional `reason`, recorded. A consumer's own job kinds declare
  `schedule.deletesData` when a run removes records, and name themselves in
  the app's catalogue, `screens.app.jobs`. `ReviewQueueStore` gains `page()` (throws when it cannot read);
  `components/admin/PanelUnavailable` is removed (use `PanelState` / `ReadFailed`).

- **The sign-in screens (TASK-222).** Every step of the sign-in page — sign-in, account
  creation with its date of birth and verification, the password reset, two-step verification,
  a new password — is built from shared parts (`components/auth/ui/`), and a guard keeps a
  sign-in screen from building a field, an error or a heading of its own
  (`__tests__/auth-shared-components-guard.test.ts`). What a person sees: each step in the
  address, with Back and Forward between steps and the step's heading focused; every error tied
  to its field and announced; the password rules of the tenant's own policy, each said met or not
  met in words; after verifying or resetting, sign-in says so with the address filled in; the
  reset's code step names the address ("If … belongs to an account"), offers a new code after a
  minute and another address; one date field for the date of birth; drawn provider marks, in the
  first paint; a cancelled single sign-on said as a cancellation; sentence case throughout; no
  internal tagline; and sign-in goes back to the page that sent the person there. New route:
  `GET /api/auth/password-policy` (public, the policy's rules only). Answers that grow,
  compatibly: `GET /api/auth/sso/[provider]` reads `?redirect=` (a path of this site, else
  ignored); `POST /api/auth/sso/callback` adds `returnTo`. `platform/auth/password-rules.ts`
  holds the policy's pure rules (re-exported from `password-policy.ts`). No migration, no
  setting. Consumer steps: the "Sign-in screens (TASK-222)" row of
  [MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md).

- **The signed-in app on shared parts (TASK-224).** Every user page (home, account, assistant)
  is in one frame, `components/app/ui/AppShell.tsx`: one dark header (Home, Assistant, Your
  account, Sign out — or Sign in for a guest), Skip to content, one `main`, one announced wait;
  a signed-out visitor goes to sign-in and comes back to the page, its query too. New pages:
  `app/not-found.tsx`, `app/error.tsx`, `app/global-error.tsx` (the app's words, the way home).
  A guard (`__tests__/app-shared-components-guard.test.ts`) keeps every user screen on the parts;
  an app lists its own screens in `app-screens.app.json`. Also: the assistant's answers shown
  formatted (a safe Markdown subset, never HTML) and the visit's last five kept; a blocked item
  says why (`GET /api/moderation/appeals` adds `reason` to each decision) and gives a reference;
  a restricted account's standing and a rate limit's wait in words; the input's counter
  announced only near the limit; `AdaptiveInput` and `AppealForm` lose their `variant` prop (the
  app is always dark). No migration, no setting. Consumer steps: the "App screens (TASK-224)"
  row of [MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md).

- **Every stored JSON value bounded; today's erasure lossless (TASK-229, ADR-058).** Migration
  074 bounds every jsonb column for every writer: 128 levels deep, every number 0 or
  1e-18 ≤ |n| < 1e21, 8 MiB of text as printed (two `BEFORE` triggers per table, the whole test in
  `WHEN`); 075 reads what was stored before once. The application refuses first, coded: the new
  `request.json_number_out_of_range` (422) and `request.json_value_not_storable` (422: a text
  holding U+0000 or half of a surrogate pair, a BigInt); what an action is known to record is
  tested before it performs, and what its work returned — an action's result, a classifier's
  output, an agent step — is kept as an explicit "not kept" marker, never failed after its work.
  An effect's receipt is kept up to 6 MiB as printed (a generated image of about 4.4 MiB, so a
  held image is delivered after approval); over that, `resultKept: false` on a replay, and a
  generation that needed approval is withheld saying the limit. Rows stored before the bound that
  are over it are counted before 074, named by 075 and converted — never deleted — by
  `json_bound_convert()`. Readiness probe `json-bound` (degraded) names every way the bound is
  not in force; the deploy smoke requires it. The soft delete's and the purge's rewrites
  (`jsonb_erase_address_text`, `jsonb_erase_id_text`) lose no value and match no id across a JSON
  escape. PostgreSQL 17 is the minimum. Tests no longer depend on the worker count, the
  architecture, the clock or fixed "closed" ports (docs/PORTABILITY.md). Deploy: 074 then 075 in
  the SQL Editor, the check, then the code ([MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md), "074
  and 075"); the bound's one definition is [JSON_BOUND.md](JSON_BOUND.md). Consumer steps: an
  app's own jsonb columns go in `platform/auth/app-json-columns.ts`, each naming the files that
  write it; a later migration that adds one calls `json_bound_install` and `json_bound_check` for
  its table (and one that changes a covered column's type, or drops it, drops the two triggers
  first: ADR-058 §3); **round a computed amount before storing it** — the residue of ordinary
  arithmetic on small amounts, `(a + b) - a - b`, is often under 1e-18 and is refused like any
  number out of range; a session's `budget` takes numbers below 1e21 (leave a cap out rather than
  passing `Number.MAX_VALUE`); `admin.config_invalid_value` has two more reasons
  (`number_out_of_range`, `too_deep`).

- **The image builds from a context with no test code (TASK-237).** `.dockerignore` leaves
  `e2e-live/` out: an app's live journeys that import a `__tests__` helper stopped the image's
  `next build` (TS2307). `__tests__/docker-context.test.ts` applies `.dockerignore` as Docker
  does and refuses a kept file that loads a dropped one, and test code the context keeps.
  Consumer steps: none (`.dockerignore` and the guard sync).

- **Axe measures a still page; the return path refuses more (TASK-226).** `checkA11y`
  (`e2e/helpers/a11y.ts`) waits until no CSS transition or animation runs before axe measures,
  and fails, naming them, when the page does not come to rest within 5 s (an option,
  `settleTimeoutMs`); a guard keeps every browser audit on it. `safeReturnPath` refuses a path
  that resolves to `//host` (`/.//host`, `/%2e%2e//host`), an open redirect in 56e-1 on develop.
  No migration, no setting. Consumer steps: the "Accessibility audits (TASK-226)" row of
  [MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md).

- **The one account page (TASK-225).** `/account` now lets a person change their password,
  turn two-step verification on or off, download a copy of their data and delete their account
  — each asked first, through the routes that already existed and the platform's one erasure
  path. New route: `GET /api/account/security` (the caller's own `mfaEnabled` — `null` when the
  provider did not say — and how the session signed in). Export and delete now store an account not yet
  stored before serving it (they answered "no permission" to a new account), and
  `GET /api/moderation/appeals` answers no decisions to one (it answered `account.not_found`, which
  signs a page out). An app adds its own sections to the
  page through the consumer seam `platform/modules/app-account.tsx` (Playform puts its profile
  there). No migration, no setting. Consumer steps: the "Account page (TASK-225)" row.

- **A test run's per-worker databases (TASK-223).** A run stopped before its teardown left its
  per-worker database copies, which a later run counted as its own. Each copy is now marked with
  its run and owner process; the next run's setup drops a killed run's (its owner gone, nobody
  connected); a teardown that leaves one fails the run; CI's Layer 1 and `npm run test:db` end
  with `node scripts/check-test-database-copies.mjs`. A consumer with its own CI keeps the step.

- **Server-side sessions: the browser holds no token (TASK-214, ADR-057, SEC-016).** A sign-in is
  a server-side record (`auth_sessions`, migration 070) behind one HttpOnly, Secure, SameSite=Lax
  cookie, `__Host-pf_session`; the identity provider's tokens stay on the server, encrypted under
  the new required `SESSION_ENCRYPTION_KEY` (rotation: `_PREVIOUS`). No route answers a token and
  no client code stores one (`no-client-tokens`). Every state-changing request must come from this
  origin with the session's own token (`x-csrf-token`; `apiFetch` sends it): `auth.csrf_failed`
  otherwise. Session lifetimes are governed, bounded settings (users 7 days idle / 30 days; staff
  30 minutes / 12 hours, warned before an idle sign-out; guests 24 hours). Sign-out ends the
  session on the server; **sign out everywhere** is on the account page; a password reset, a
  ban, a role change and erasure end every session of the account at once. **A user route no
  longer accepts `Authorization: Bearer`** — a bearer is a machine's credential (the jobs tick, an
  agent's own). With Cognito the session's user is read with the administrative key, single
  sign-on stops asking for the `aws.cognito.signin.user.admin` scope, and the key's policy gains
  `AdminUserGlobalSignOut` and `AdminSetUserMFAPreference` (operator readiness: `sessions`).
  Browsers signed in before are moved over without a new sign-in. **MUST:** apply migration 070
  before the code; set `SESSION_ENCRYPTION_KEY`; add the two IAM actions; move your own client
  code and tests off bearer tokens ([MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md) §1b, "server-side
  sessions").

- **Erasure, retention and dual-control readiness (TASK-203).** A dual-controlled request no one
  else could approve is refused up front (`approvals.no_eligible_approver`), never held to lapse;
  operator readiness checks that every dual-controlled action has a second approver, that the
  Cognito key may erase (`erasure`) and that the client secret is the pool's (`client_secret`).
  Every table has a retention rule or a reason (`platform/jobs/retention.ts`, an app's own in its
  manifest's `retention`), applied by the new `data.retention` job with governed ages (migration
  064). A purge that runs out of time is `indeterminate`; every route body is read against a
  schema; claiming a moderation case is audited; `applied_migrations` refuses an out-of-order
  record. TENANCY_OPERATIONS adds the second super admin and reconciling the migration record.
  The policy allows no inline style without the response's nonce (SEC-017): an app's components
  render no `style` attribute (`no-inline-style-attributes`). `npm audit` is clean: Sentry
  11.11.0, overrides for glob, minimatch and qs, and a vendored deepmerge (no fixed release
  upstream).

- **The engineering process, enforced (TASK-200).** CI's Layer 0f (`scripts/process-check.mjs`)
  fails a code commit whose task entry lacks a complete Design check and Self-review, and a route
  test file changed without its `[hostile:…]` cases; every repository scan is a `@guard` with a
  planted-violation `[self-test]` (`guard-self-tests`); screen tests answer fetch with fixtures the
  real route handlers produce (`__tests__/fixtures/route-responses`), hand-written bodies counted
  down in `fake-fetch-baseline.json`; `readJsonBody(request, SCHEMA)` reads a JSON body against a
  declared schema, refusing unknown keys, schemaless reads counted down in
  `body-schema-baseline.json`; a hand-built error status is the registry's
  (`route-status-registry`, for the body's own code; an init it cannot read is refused). The check
  judges every commit after the rule — one that deletes the script, though restored later, and a
  merge by what it changes against git's re-merge — and refuses a commit that deletes, empties or
  softens the script or its CI steps; it refuses a ratchet baseline raised by hand against the merge
  base (`body-schema-`, `fake-fetch-`, `refusal-coverage-`, `screen-literal-` and
  `coverage-baseline.json` — floors only rise, the margin never — and `open-input-register.json`);
  an app's sync commit is reported, not judged, only when every file it touches is byte for byte
  platform-foundation's at the sha it names, fetched. `readJsonBody` reads an open schema node (`{}`) closed
  unless it says why (`openBecause`, below the top only, each in `open-input-register.json`). A
  `[self-test]` counts only when it runs (not skipped) and calls the guard's scan with an input.
  Review round 2: a merge is judged against git's re-merge (`--remerge-diff`), so a clean merge of a
  file both sides edited passes; a pull request is judged at its own head, and again by the **base
  branch's** copy of the check (`.github/workflows/process-check-base.yml`, `pull_request_target`,
  nothing of the head run; an owner's override review for a fix to the check itself); a sync commit is skipped only when every file equals platform-foundation's at the full
  sha its subject names, fetched (the sync workflow's pull request title now carries the full sha;
  no manifest the commit can edit decides it); reverts, route tests through a helper and renamed baselined files are
  handled; the coverage margin never rises; `.github/CODEOWNERS`. Review round 3: a synced sha must
  be on platform-foundation's protected branches or `v*` tags, its URL fixed in the script; true
  reverts only of commits on the base (GitHub's Revert of a merged pull request included); octopus
  merges read; the base check runs from the default branch's workflow file (`main`): turn its
  required status check on after promotion. Review round 4: a merge's own paths read NUL-separated
  (octopus: differing from every parent; git 2.36+ required); a true revert is an exact inverse; the
  override is an owner's review of the exact head (`process-check-override: <why>`), read live, not a
  label; the platform-foundation fetch is timed and bounded; protect its branches and `v*` tags.
  Review round 5: a sole owner overrides by an unedited pull request comment
  `process-check-override <head sha>: <why>` (Code Owners' review is not required; the admin bypass is
  the last resort); CODEOWNERS read as GitHub reads it; the fetch never lazy (every partial-clone
  setting switched off), retried once, then "platform-foundation unreachable — re-run"; modes,
  symlinks and submodules compared; an app's own task register (`scripts/process-check.app.json`);
  only the task group a subject ends with names a task; a revert-only pull request's title, a
  deletion-only sync, a squash's `(#n)` and a baseline re-keyed without rising pass; a retitled pull
  request judged by `process-check-title.yml`; a gate's task carries a **Threat model**; StrykerJS
  mutation testing of the check (`npm run test:mutation`, `mutation.yml`, 90% to pass). Review round
  6: a check step must equal its canonical copy (`CHECK_STEPS`, by hash) — no pattern judges it —
  and `ci.yml` is one of the check's own files; a sync descends from the last one (a sync subject's
  sha, or `lastSynced` in the sync config) and its whole tree is platform-foundation's; deletions
  only of files platform-foundation dropped; a pushed commit is adopted by `**Commits:** <sha>`; a
  Dependabot pin bump needs no task; an app's `(platform TASK-nnn)` is recorded in its own register;
  a true revert ignores the registers; Layer 0f no longer reads the title (the base's check does;
  `process-check-title.yml` removed); a force-pushed branch is judged since the last promotion;
  findings say why; required checks on `staging` and `main` only; mutation testing runs
  incrementally from the committed `reports/stryker-incremental.json` (the check refuses a stale one
  or a score below 90%), fully on dispatch, weekly and when the suite or config changes, its time in
  the job summary. Then the owner's cut (round 7): the check catches our own mistakes and is no
  longer a tamper-proof gate — one owner pushes. The base's check and every title judgement, both
  overrides, `CHECK_STEPS`, the pin-bump exemption, the mutation workflow with its committed report
  and stale-report check, and the sync verification (the platform-foundation fetch, descent, blob
  equality, deletion rules, `lastSynced`, the script's hash) are removed; TASK-200 lists each under
  _Deliberately not built_ with the trigger to build it (another contributor with push or PR rights).
  A sync is exempt by its subject (`chore(sync)… @ <full sha>`), a Dependabot commit by its author;
  any workflow change names a task; baselines compare from the later of the merge base and the rule's
  first commit (the first promotion passes); a revert of a commit earlier in the range is a net no-op;
  an app's `platform TASK-nnn` takes its Threat model from the app's own entry; mutation testing is a
  manual check (`npm run test:mutation`, by hand whenever the script changes, at least 90%). Round 8:
  the pushes to staging and main after the first promotion pass; the baselines and
  `platform-paths.json` are not High tier; `Reapply "…"` is a revert; a Dependabot commit a person
  amended is judged; the sync template opens one pull request at a time (none for a sha already
  open; a new one closes the older ones) — Gotcha 81. REVIEW.md
  rules 10–17 block on
  the rest, and 18–24 set how a gate is reviewed
  ([AI_ENGINEERING](AI_ENGINEERING.md) §3a). Consumer steps: add Layer 0f to your own `ci.yml`
  (with the history fetched), sync-exclude `/fake-fetch-baseline.json` and
  `/body-schema-baseline.json` and create your own with your counts, tag your own scans `@guard`
  with a `[self-test]` (or `@not-guard: <why>`); copy a `.github/CODEOWNERS`, sync-exclude `/open-input-register.json` and keep your own, list your
  own fetch wrappers in `scripts/fetch-wrappers.app.json`, and put the full sha in your sync pull
  request's title (`docs/templates/sync-from-foundation.yml`).

- **External dependencies: failures coded, probed and alerted (TASK-197, audit D).** A stream that
  carries an `error` event or ends before `message_stop` is a failure (`service.unavailable`),
  never a complete answer — in the Anthropic provider, the orchestrator (for any provider) and
  `screenStream`. Readiness probes every paid dependency with the deployed credential, cached and
  optional (degraded): `ai-provider` (each registry model, `max_tokens` 1), `google-translate`,
  `google-tts` (also: every voice the platform names is still offered), `rate-limit-store`
  (Upstash) and `certificates` (CA bundles' `notAfter`); `buildReadinessProbes()` is what an app's
  `instrumentation.ts` now calls, and every provider selection declares its probe or why it has
  none (`ModuleProviderSlot.coverage`). A refused credential, an exhausted quota or a retired
  model — Google 403/429, ACRCloud's in-body 3001/3003, a rotated Upstash token, a refused Cognito
  client secret — is an `ExternalServiceError` (`externalFailure()`: a metric, and an alert
  `external.<reason>`), answered `service.unavailable` naming the service. Retries honour
  `Retry-After` (bounded, 10 s per wait and in total, aborted with the caller) with jitter; 429 and 529 are transient. The Upstash limiter fails
  closed on an `{ error }` item. The model check fails on a deprecated model or one retiring within
  30 days, and checks the Google voices. A credential register (`docs/credential-register.json`)
  with a weekly expiry check. **Migration 063** (`applied_migrations.checksum`): from 063 a
  migration records its own checksum and parity reports a migration edited after it was applied;
  the replay applies every migration twice. The security review sets `claude-model` (a registry
  model; the model check fails any other workflow model, and warns loudly — failing after its
  review-by date, 2026-12-31 — while the pinned action that validates with a retired model is used:
  the 2026-10-28 incident), warns when the action's
  false-positive filter was disabled, and fails a PR too large to diff (406) as not reviewed: a repository admin reviews the diff by
  hand and merges with the ruleset's admin bypass, which GitHub records (no label or
  acknowledgement; auto-sync PRs are expected to hit it). Alerts are
  deduplicated per service and reason for 10 minutes; a paid probe has its own 15 s budget and
  caches a failure for 60 s (song identification's too); the health routes keep the function alive until running paid checks settle (`after()`), and a check in flight past twice its budget is abandoned (degraded, never cached); a billed probe takes its budget (song identification's now does). Consumer: call `buildReadinessProbes()` from your
  `instrumentation.ts`, keep your own `docs/credential-register.json`, set
  `SMOKE_HEALTHY_PROBES` in your deploy smoke, and apply 063.
- **Roles and permissions in a logical order (TASK-192).** Migration 059 sets the roles'
  `sort_order`: staff first (super_admin 10, admin 20, moderator 30, safety_approver 40), then the
  plans from smallest to largest (guest 50 … lifetime 100); any other role still at an old default
  (0 or 99) moves to 1000, so it follows them by name, and a value an app chose is kept; the
  column's default is now 1000, and the command bar's create and duplicate write it
  (`NEW_ROLE_SORT_ORDER`, they wrote 99). Every list of roles — the Roles screen, the Users
  screen's role picker (`GET /api/admin/users` `roles`), the command bar's search and its planner
  context — is ordered by `sort_order`, then name (case-insensitively, then exactly, by code
  point: `collate "C"`, as the browser compares — identical for ASCII and for any name whose
  lower case JavaScript and the database agree on; a few case mappings, such as "İ" or a final
  sigma, can differ, acceptable for role and permission names). A role's permissions are grouped by category under a
  heading (Administration, Moderation, Gameplay, Social, Profile, Privacy, then any other
  category alphabetically) and sorted by display name: `GET /api/admin/roles` returns each role's
  `permissions`, and `availablePermissions`, in that order; the search's `permissions` the same,
  its `role_permissions` by role, then category, then name. A category matches in any case
  ("Admin" is Administration). On the Roles screen a row's permissions open with a disclosure
  button (keyboard and screen readers: `aria-expanded`, `aria-controls`); each group is a region
  named by its `<h3>`. The order lives in `platform/auth/catalog-order.ts`
  (client-safe: `SEEDED_ROLE_SORT_ORDER`, `NEW_ROLE_SORT_ORDER`, `PERMISSION_CATEGORY_ORDER`,
  `comparePermissions`, `compareRoles`, `groupPermissions`, and the SQL `roleOrderSql`,
  `permissionOrderSql`). The Roles screen's and the Audit log view's dates read
  "29 Oct 2026" (with the time where it showed one), the whole UTC timestamp on hover. A refused
  users search that came before a successful one no longer says the list shows "the filters of
  the earlier search". Consumer steps: apply 059. The seeded roles use 10–100 in steps of 10. An
  app's own roles keep the `sort_order` it gave them, unless it is 0 or 99 (the old defaults,
  which become 1000) — so a role an app placed below 10 (1–9, or a negative value; 0 is an old default and moves to 1000) now sorts ahead of super_admin
  (10): move it (to 1000 to follow the seeded roles by name, or between two of them — 55 sits
  between guest and free). An app's own category of permissions is listed after the platform's,
  headed by its name. TASKS TASK-192.
- **Every state has a way out; every erasure completes (TASK-193).** Trajectories opened for a
  request are ended (`withTrajectory` / `finishTrajectory`, `platform/agents/trajectory-closure.ts`),
  every decision on a hold ends its trajectory (`settleHeldTrajectory`), and
  `agents.trajectory-retention` first ends open trajectories with no activity for
  `agent.trajectory.abandon_after_hours` and no open hold (**`TrajectoryStore.closeAbandoned`**,
  optional). A hold never decided expires after `config.approval_expiry_days`; a held role change
  applies only onto the role it was requested against. An approved configuration change never
  applied is found and applied-marked or reopened (`applied_at`). Erasure: the record is written
  with the anonymisation (one transaction), an account deleted without one is recorded by the job,
  failing purges back off and are alerted, the soft delete also clears the parent's address, ban
  reason, time zone, language and last sign-in, and the sign-in identity is deleted with the
  administrative credentials through a register of external stores (**`AuthProvider.adminDeleteUser`**,
  optional; `registerExternalErasure`), retried until done — the self-service route included. A
  child's account whose parental consent stays pending or denied past `coppa.consent_expiry_days`
  (14) is erased — once `coppa.consent_expiry_enabled` is on (off until the parental-consent flow
  ships). A workflow's trajectory is the user's to continue: reaped only past
  `agent.workflow.abandon_after_days` (30). An identity not found counts as erased only in the pool
  the identity was proven present in, confirmed (`gdpr.identity_pool_unverified` otherwise); two
  operators may attest one the system cannot verify (`POST
/api/operator/tenants/[id]/erasures/[userId]/attestation`) — the only way to close it. Audit details are allowlisted per action
  (`platform/auth/audit-details.ts`): an unregistered key is dropped, no address is stored (but a
  setting's value is kept as set), free text is erased from the records about the account, in every
  tenant. Migration 060. **Consumer steps:** implement `adminDeleteUser` in your own auth provider —
  by the subject, resolving the provider's own user (a federated one's username is not its
  subject); `notFound` only when no user has that subject — with `identityPoolId` and
  `confirmIdentityPool` (and give its IAM key `cognito-idp:AdminDeleteUser` and
  `cognito-idp:ListUsers`); register any store outside the database
  that holds people (`registerExternalErasure`); an audit record of your own carries only keys in
  `AUDIT_DETAILS_SCHEMA`; `softDeleteUser` takes an optional third argument and may return
  `externalPending`. TASKS TASK-193.
- **Tests a loaded runner cannot fail, and failures that can be replayed (TASK-198).** The
  stamp reader's breaker tests run on jest's fake clock (the real-clock proofs in the fuzz job's
  soak step, `__tests__/soak/`); DB suites keep the 10 s statement timeout, plan on fixed
  statistics, and never write a seeded config key; the Valkey test server is verified as its own.
  CI fixes the fast-check seed per commit (`FC_SEED`, in the step summary), keeps each pass's
  results as an artifact on failure, requires the Valkey suites in every pass, and retries its
  installs. New guards a consumer inherits: `real-clock-bounds`, `db-suite-hygiene`,
  `valkey-server-helper`, the ESLint rule `pf-tests/every-needs-nonempty`, more of
  `workflow-hygiene` (fail on absence) and `journey-coverage` — every page and API route has an
  e2e or live journey, or an entry with its reason in the consumer's own `journey-exemptions.json`
  (a ratchet; not synced). Consumer step: create `journey-exemptions.json` (the test prints what
  is missing), and mirror the `ci.yml` changes — the seed step, `--json --outputFile`, the upload,
  `REQUIRE_VALKEY_TESTS` in every pass and the install retries — which `workflow-hygiene` now
  checks — and add `/jest-results-*.json` to `.gitignore` (not synced; a later pass's tree check
  otherwise counts an earlier pass's results file).

- **Access control: approvers, erasure, step-up, feature permissions (TASK-194).** An approver of a
  held change must satisfy the change's own rules, evaluated for them against the held payload
  (`HoldAuthority.approverRuleRefusal`; the command bar's `APPROVER_RULES`): an admin can no longer
  approve a role change they could not make. An account's erasure (`POST /api/admin/gdpr`) is always
  held for a second holder of `admin_purge_user_data` (202 `held`; the Users screen says so); a dry
  run answers at once. Turning MFA off, or re-enrolling an enrolled account, needs
  `{ password, currentCode }` (`auth.step_up_required`; `AuthProvider.confirmCurrentFactor` — a
  consumer with its
  own provider implements it); a federated (SSO) account without a pool password is told
  `auth.step_up_unavailable` and recovers through the operator-assisted reset
  (`docs/TENANCY_OPERATIONS.md`, "Resetting two-step verification"). The feature permissions are
  enforced (`platform/auth/feature-permissions.ts`, by `requireActorWithStatus`: translate,
  view_profile, update_profile; migration 061 grants them to every role). `makeTenantAdmin` applies
  the role rules to the operator (no super_admin demoted); every `users.role_id` change goes through
  `assignUserRole`. The config assistant checks the tier of the key each tool acts on
  (`configToolTargetKey`). A review-queue submission names and records its moderator; the
  reviewer-assist prompt wraps every record field as data. `/api/admin/tenant` returns settings and
  job history only with `config_view`; `/api/admin/capabilities` names no plumbing. Guards: route
  checks per method (compiler API), owner-transaction lenders traced, the role-write,
  irreversible-route, data-family, staff-audit and catalog-enforcement registries ([TASKS](TASKS.md)
  TASK-194). Review round 1: Approvals shows what each held action would do — the account it acts
  on, an erasure's reason, a role change's roles (`PendingApproval.summary`, server-built and
  allowlisted); an erasure's request is recorded when made, and an account has one open erasure at a
  time (409 `admin.erasure_pending`; the Users screen shows it after a reload). Migration 061 also
  grants `admin_purge_user_data` to `safety_approver` — **dual control needs a second approver
  account**: give a second person one, or bootstrap the first safety approver once
  (TENANCY_OPERATIONS). An approver never acts on their own account, whatever the action. A role
  created in the command bar has the three feature permissions by default; the Roles screen says
  when a role lacks any. A guest's feature permission is the `guest` role's, a user's is resolved by
  their account (users.id), and a user refused one cannot continue as a guest. 061 refuses a catalog
  without its permissions. `confirmStepUp` is exported for other routes to reuse;
  `confirmCurrentFactor(token, password, null)` proves an account with no second factor by its
  password. The logger redacts client secrets, PKCE verifiers and step-up codes. The step-up covers
  the app's routes only: a stolen access token can still call Cognito directly until server-side
  sessions (batch S9) — SECURITY_DEBT SEC-016. Review round 2: a held action's summary goes only to
  an admin holding its required permission; the guest-block marker only on a definite refusal on a
  route guests use (an unreadable permission is 503); one open erasure per account is kept by the
  database too (061's `proposals_purge_one_open`); an admin lacking a default feature permission
  still creates the role without it, and is told; an erasure needs two distinct holders of
  `admin_purge_user_data`. Rebased onto TASK-193, and its review (TASKS TASK-194): an erasure
  request withdraws the account's open erasure hold whose period ran out (recorded) instead of
  refusing, and the Users screen does not show it as pending; a held role change records the account
  by id (an account not found is refused, never held), and Approvals says when the account's role
  changed since; an erasure's listed reason is kept as `purgeReason` (a code) when the account's
  free text is erased; account ids are normalised for every command-bar action and the execute route
  answers coded errors only (`internal.error` with a reference); an undecided duplicate erasure hold
  is rejected on approval; applying 061 again replaces a draft's index (TASK-199). **Consumer
  steps:** an app's own audit records register their keys in the new seam
  `platform/auth/app-audit-details.ts` (sync-excluded: add it to your `.github/sync-config.json`;
  never `text`, never a platform key), not in `audit-details.ts`; a reader of erasure records reads
  `purgeReason` (older records keep `reason`); `HoldAuthority.duplicateOf` is optional. Round 2:
  every command-bar refusal is a code of the contract — new `admin.already_exists`,
  `admin.role_in_use`, `admin.write_indeterminate`, `admin.purge_incomplete`, `admin.action_failed`
  — shown as its message (no free text, no store or exception text); a duplicate erasure hold is
  judged only against a live one; ids in authorization decisions are compared with `sameId`
  (`platform/auth/same-id.ts`: UUIDs in any case — an admin's own id in upper case no longer passes
  the entitlement self-change rule). **Consumer steps:** a command-bar handler of your own returns
  `coded(code, params)` for a refusal (`__tests__/command-bar-coded-results.test.ts`), and compares
  ids in your own authorization code with `sameId` (`__tests__/id-equality.test.ts` scans `app/api`
  too). Round 3: a held change made stale is withdrawn again (stale detection on the code
  `approvals.stale`; the `"approvals.stale: "` text prefix is gone — a consumer that matched it
  reads the code); every coded refusal carries its required params (`coded()` typed by the
  registry); a dry-run erasure that did not complete answers its result; `sameId` reads every UUID
  spelling Postgres accepts, and entitlement grants refuse a user id without the canonical UUID
  shape; the id-equality guard covers moderation, social, jobs, sessions, the pipeline and `lib/`;
  061 refuses, naming them, while an account has more than one open erasure hold. Round 4: 061's
  refusal gives each hold's status and what to do with it; `request.invalid_value`'s `allowed` is a
  list wherever the command bar or the Users list answers it (a screen reading it as a string reads
  its first entry). Round 5: a participant leaves a turn order in every spelling of their id, and a
  session naming one participant twice is refused; an undecided run verified not to have taken
  effect can be **withdrawn** without running (**Approvals**: "Did not — withdraw it"), and an
  undecided duplicate erasure hold is never approved again (a second erasure) — 061 and the deploy
  notes say so. Round 6: nobody decides a hold about their own account, rejecting and withdrawing
  included (`admin.self_target`); a decision's audit record keeps its note and the hold's previous
  approver; an agent workflow's undecided step can be withdrawn too. Round 7: that note names the
  account the hold acts on, and is erased with it; an undecided hold no one in its tenant may
  decide says so in **Approvals** and in its alert, and a platform operator decides it from the
  tenant's settings. Round 8: an undecided duplicate refused approval again answers
  `approvals.duplicate_undecided`; an erased account's decided holds lose the notes and reasons
  written about it. Round 9: and every run's step about it loses its free text; an erasure is held
  only with a listed reason; a hold whose only other deciders fail its own rules is flagged too.
  Round 10: an action's input may carry only its own keys (any other is refused, never dropped);
  a holder who fails a change's own rules may still withdraw it.
  Round 11: a change held for approval is shown as held on the dual-control screen (it read as an
  error); a refused command-bar plan says why; an input's nested keys are checked too; the
  approval policy's default approver is applied — round 12: and may only be a person, and a
  restricted action is always a person's to approve; a held policy change shows what it would
  store; a change filed for two-person approval shows as pending; an invalid value for a
  dual-controlled setting is refused, never held. Round 13: every hold today is restricted, so a
  person approves it whatever the approval policy says (and the screens say so); the dual-control
  screen says why a value is refused; a config change is held only as it would run. Round 14: a
  change already waiting, an unavailable audit log or approval store and a write of unknown outcome
  are said as such on the config page, Jobs schedules, the command bar and an approved hold (they
  read as an unexpected error); a refused value says why in words of the catalog; no store's own
  error text reaches the screen. Round 15: an approved change that could not be applied says why and what
  to do next (decide a change already waiting first; check a change that may have applied); a
  refused filing is never shown as pending; a value a list setting does not take names the list;
  after a change that may have applied, the setting is read again. Round 16: an approved change whose write may
  have applied is never run again blind — it is listed as undecided, to verify and mark executed or
  withdraw; a configuration approval whose outcome is being checked says when it is listed again;
  one withdrawn by the system says so, and is recorded. Round 17: a change being settled is said as such; a
  requester who may no longer run an approved action is named as the requester; an operator's held
  changes say what the approvals page says. Round 18: the job that settles these
  (config.expire-approvals) can no longer be turned off — only its interval changed (migration
  062). Round 19: no config write turns it off or sets it for one tenant — the config page,
  tenant settings, the config assistant and an approval all refuse it (`jobs.schedule_required`),
  and 062 withdraws any approval still pending for it. Round 20: a change to it held before then is
  withdrawn by the system when approved, never left to be approved again. Round 21: a held change
  withdrawn because the setting changed is said so and the list is read again.
- **One list on the Users screen; ids behind "Show details" (TASK-190).** A command-bar search
  of `users` run on the Users screen now filters the screen's own list — removable chips ("Role:
  Moderator ✕", "Clear all") — and its results row says "The matching users are shown in the
  list below." instead of drawing a second table (the panel's own search box is cleared; a chip
  removed or "Clear all" dismisses the row). `GET /api/admin/users` takes the users filters
  (`text`, `role`, `status`, `signed_in_within_days`, `created_within_days`), checked by the
  search's own check, now shared and client-safe in `app/api/admin/ai/search-filters.ts`
  (`checkSearchFilter`, `parseUserListFilters`); a search's `ActionResult.table.filters` carries the
  filters as validated, which the console applies — never the planner's input. Ids are hidden
  unless "Show details" is on, offered only to the `admin` and `super_admin` roles (the session's
  `roleName`) — and a search's `id` column is now sent only to those roles: for any other role the
  execute response leaves it out (`searchResultFor`; the recorded step keeps the ids). An audit
  entry's actor and target ids stay, as 8-character prefixes. Tooltip timestamps are in UTC. Dates read "29 Oct 2026" with the full timestamp on hover, a users
  row's role is its display name, the standing capitalised. The confirm panel shows a value the
  server will refuse as invalid; the recorded step keeps `ignored_key_count`, not the ignored keys'
  names (**`ignored_keys` is gone**). `AUDIT_ACTIONS` now lives in `platform/auth/audit-actions.ts`
  (re-exported by `audit.ts`). No migration. Consumer steps: none, unless an app reads
  `ignored_keys` from a recorded search step, copies `SEARCH_FILTERS`, or reads a search
  result's `id` column for a non-admin role. TASKS TASK-190.
- **The command bar's search shows what the admin pages show, and reads its filters
  (TASK-189).** It selected whole rows (`to_jsonb`) — a user's date of birth, identity-provider
  subject, real name, ban reason, parental consent address — and showed and recorded them; and it
  ignored its `query`. Each table now has a column allowlist mirroring its page (audit `details`
  stays on the Audit log page), and typed, bound filters (`text`, and per table `role`, `status`,
  `signed_in_within_days`, `created_within_days`, `action`, `actor_id`, `target_id`,
  `within_days`, `category`); a bad value or an unknown filter is refused. The result is a table
  (`ActionResult.table`), shown as one in the results panel, with "Showing 20 of N" when capped;
  the confirm panel names the filters. The recorded step keeps only the rows' ids and counts, the
  validated filters with free text (text, role) as its length, and any other key by name only. A
  role matches its name or display name. `query` is still read as `text`; both together are
  refused. No migration. TASKS TASK-189; review eval case 22.
- **The standard tier on Sonnet 5.5; prompt caching, governed (#461, #462, TASK-186).** Sonnet 4
  was retired on 2026-06-15; `standard` is now `claude-sonnet-5-5` ($2 / $10 per 1M). It rejects
  `temperature` (dropped for it: `ModelConfig.acceptsTemperature`, now **required** on every
  registry entry) and is sent `thinking: { type: "between_tools" }`, which turns off up-front
  thinking only; thinking blocks are now kept as an opaque `{ type: "thinking", raw }` content
  block, passed back unmodified in a tool loop and never rendered. A forced `tool_choice` (`any`
  or a named tool) is answered with a 400 on Sonnet 5.5. A model refusal (`stop_reason:
"refusal"`) now **throws** `AIRefusalError` (permanent, carrying the `usage` it was billed for —
  recorded in the failure metrics) instead of returning an empty reply; test for it with
  **`isAIRefusalError(err)`**, which holds across bundled module copies. The admin command bar and
  `/api/stream` answer it with the new code **`ai.request_declined`** (422), and a refusal by the
  safety classifier (`declined: true`) is withheld for human review at every level — escalated to the review queue, never allowed, and no strike unless a reviewer decides it was a violation — not an outage. The held-actions panel now says what each Approve / Reject did, in an announced status above the refreshed list. **Prompt
  caching** is opt-in twice over: the request's `promptCache` and the governed setting
  `ai.prompt_cache_enabled` (migration 058, default off), and only an explicit `cacheablePrefix` —
  fixed, tenant-free text — is ever cached. **Cost:** `ModelConfig` has `cacheReadCostPer1M` and
  `cacheWriteCostPer1M` (both **required**), and `estimateCost(tier, usage)` takes the response's
  whole usage (**signature changed** from `(tier, input, output)`); `ai.call` metrics and
  `MetricsSummary` carry cache reads and writes and the prompt's total. A weekly workflow,
  `model-registry-check.yml` (also on a PR changing the registry), fails when a registry model ID
  stops resolving or is retired, warns when it is deprecated, and sends each tier one
  `max_tokens: 1` request with its real settings; set `MODEL_CHECK_REQUIRED` = `true` once the key
  is set, so a keyless run fails. The response cache's key now includes `cacheablePrefix`. Consumer steps: add
  `acceptsTemperature`, `cacheReadCostPer1M` and `cacheWriteCostPer1M` to any `ModelConfig` of the
  app's own; call `estimateCost(tier, response.usage)`; catch a refusal (`isAIRefusalError`) where an empty
  reply was expected; route the app's own model calls through the orchestrator (no `claude-`
  literal outside the registry — a test holds it); run migration 058. Haiku 4.5 (the fast tier) is past its earliest
  retirement date: TASK-187.
- **Refusals handled the same way on every screen (TASK-181).** `platform/errors/refusal.ts`:
  `REFUSAL_HANDLERS` (every platform code → its kind), `handleRefusal` / `readRefusal`,
  `fetchWithProvisioningRetry`, `announceSessionEnd`; components in `components/refusal/`
  (`RefusalNotice`, `TenantUnavailable`, `useRefusalSessionEnd`). Password reset and sign-in of an
  unconfirmed account now follow the server's answer. **Under-13 accounts are refused**
  (`account.child_accounts_unavailable`) until parental consent ships — one switch,
  `UNDER_13_ACCOUNTS_AVAILABLE` in `platform/auth/age.ts`. **Refusal coverage**
  (`__tests__/refusal-coverage.test.ts`) checks every (screen, route, code) pair against a
  shrink-only `refusal-coverage-baseline.json`; guards declare their codes as `REFUSAL_GUARDS`.
  **Tests no longer read the operator's shell** (`__tests__/helpers/isolate-env.ts`). The deployed
  smoke test can exercise a session route (`SMOKE_SESSION_PATH` / `SMOKE_DISPATCH_PATH`). Consumer
  steps: add `import "@/__tests__/helpers/isolate-env";` as the first import of the app's own
  `jest.setup.ts`; sync-exclude `/refusal-coverage-baseline.json` and keep the app's own (create it
  with `{"gaps": []}`, then list the app's gaps); route the app's screens through
  `handleRefusal` or declare `HANDLED_CODES` for its own codes.
- **The admin console's Users screen, and addresses that follow the provider (TASK-185).**
  `users.email` was written only when provisioning made the row, so an account provisioned without
  one kept `NULL` for good (listed "—"; missed by the ban carry-over). The TASK-176 sync now also
  records the address from the same trusted verified claim — when the row has none, or when it
  changed on an active account and the provider answered that very request (`addressFresh`, set
  by the token verifier; never from a remembered answer, so two devices cannot flip it); never a
  banned account's, never from an unverified or un-allow-listed provider; the ban carry-over
  applies to it (ADR-012 D5b–D5d). It runs on `requireActor` and on `GET /api/admin/session`. The
  last sign-in is recorded (`users.last_login_at`, each sign-in but a refresh; migration 057 fills
  it from the audit log). `GET /api/admin/users` adds `status`, `statusUntil`, `emailVerified`,
  `lastSignInAt`, `roleDisplayName`, `entitlements`, `sort` / `dir` (fixed choices, else
  `request.invalid_value`) and `page.hasMore`; migration 056 indexes both orders. Search is a
  bounded scan of one tenant (under row-level security no trigram index is used), and
  `likeTerm` now escapes `%` and `_` (it stripped them: `john_doe` could not be found). The screen
  (`components/admin/UsersPanel.tsx`): server search, sort and paging; readable roles and "26 Oct
  2026" dates; a missing address reads "never signed in since <created>" only when no sign-in is
  recorded, else "address not received from the sign-in provider"; a detail panel (focus managed,
  `aria-current` row) with the actions the admin's permissions allow (`USER_ROW_ACTION_PERMISSIONS`:
  change role — "Held for approval" under dual control — and erase account data, behind an
  `alertdialog`), none on the admin's own or a `super_admin` row. The command bar's examples are
  only commands the role can run (`components/admin/section-hints.ts`), with no second fixed hint
  line, and every section has a proper title from one source (`sectionTitle`). Not shown, because
  the platform cannot say it truthfully: authenticator enrolment, and whether an identity is from a
  previous pool; no suspend / restore (no route does it). Consumer steps: apply 056, then 057; a
  provider that verifies tokens without `TokenVerifier` never sets `addressFresh` (a changed
  address is then never recorded — a missing one still is); a consumer's own call of
  `checkAccountStatus` or `isInGoodStanding` that holds the token passes its profile
  (`{ email, emailVerified: trustedVerifiedClaim(user) }`); an app's screen literal baseline drops
  by one (the removed hint line); `UsersDataView` is gone (use `UsersPanel`).
- **The admin console opens on a section the admin may open (TASK-184).** It reads no panel
  until `GET /api/admin/session` has answered, then opens the first section the admin's
  permissions allow — from `permittedSections` in `components/admin/AdminShell.tsx`, the shell's
  own mapping — so a moderator opens on Approvals and is refused no read. A "no sections
  available for your role" screen (`screens.admin_console.no_sections`) is kept as a safety net;
  the platform's session route cannot produce it today (`can_access_admin` always opens Approvals
  and Tenant). It read `/api/admin/roles` and `/api/admin/users` at load, a 403 for anyone without
  those permissions. The console's own **Sign Out now signs out** (the server's sign-out, the
  stored session cleared, then `/auth`); it only left for `/`, still signed in. No consumer step.
- **A QR code for authenticator setup (TASK-180).** The admin console's two-step setup draws the
  otpauth URI as a QR code in the browser (`qrcode-generator` 2.0.4, no dependencies of its own); the
  key is behind "Can't scan? Show key". The pool must allow software-token MFA (ENV_REFERENCE,
  "Cognito pool shape"). Consumer step: add `qrcode-generator` at `2.0.4` to the app's dependencies.
- **The AI-engineering review process (TASK-183, `docs/AI_ENGINEERING.md`).** Following _How the
  Claude Code team does code review_ (Osmani, Westlee Lunt and Wang, 2026-10-15), acknowledged in
  §1: a short `CLAUDE.md` and a `REVIEW.md` per repository; the per-change review protocol the AI
  engineer runs before handover (independent finders, a verifier, Important / Nit / Pre-existing,
  at most three rounds); risk tiers set from the change (`scripts/risk-tier.mjs`, patterns in
  `scripts/risk-tiers.json`, the `review-tier` job); the Claude Code security review on every PR
  (`security-review.yml`, failing while findings are open, skipped without `ANTHROPIC_API_KEY` —
  failing instead for a fork's PR, or when the variable `SECURITY_REVIEW_REQUIRED` is `true`);
  the reviewer eval set `docs/review-evals/`. Consumer steps: copy `review-tier.yml`,
  `security-review.yml` and the PR template into the app's `.github/`; sync-exclude `/CLAUDE.md`,
  `/REVIEW.md`, `scripts/risk-tiers.app.json` and the app's own eval folder; write the app's own
  `CLAUDE.md` and `REVIEW.md` (the test `review-process` holds them); once the app has the
  `ANTHROPIC_API_KEY` secret, set the repository variable `SECURITY_REVIEW_REQUIRED` to `true`.
- **Formal verification planned (TASK-182, ASSURANCE §7).** Following Anthropic's research on
  LLM-written formal proofs (Frontier Red Team with Theorem, 2026-10-22), with the authors
  acknowledged: specifications checked in CI for the job queue, dual control, tenant isolation and
  sessions. Nothing is formally verified yet; §7 says so.
- **The sync template's version guard (TASK-179).** `docs/templates/sync-from-foundation.yml`
  now syncs only a strictly newer platform (`docs/templates/sync-version-guard.sh`, copied to the
  app's `.github/scripts/`), so a scheduled pull request never syncs an older `main` over a
  platform the app adopted from `develop`. Consumer step: copy the script with the workflow
  (SETUP_AND_INTEGRATION §6).
- **GitHub security tooling recorded (ASSURANCE §6).** Every security check, when it runs, whether
  it blocks, and where it runs or skips — including the repository settings a private app needs.
- **Moving to a new identity pool (TASK-174).** A replaced Cognito pool gives every identity a new
  subject, and accounts were found by `id = cognito_sub = sub`: a sign-in with the new subject was
  given a second, ordinary account and the staff accounts were unreachable (Playform's dev/staging
  pool, deleted with its AWS account). An account is now bound to its identity by
  `users.cognito_sub` and keeps its id (ADR-012 amendment): `requireActor`'s `actor.id` is the
  bound account, provisioning recognises it by its subject, and an operator re-links accounts to
  the new pool with `node scripts/relink-identity.mjs --email <addr> --operator <who> --reason
<why> [--apply]` — a dry run by default; exactly one verified pool user and one live account
  required; another tenant's identity, an erased one and ambiguity refused; the stray account a
  first sign-in made merged only when named and safe; the subject changed with its audit record in
  one owner transaction; both subjects' cached permissions and token verifications voided through
  the shared cache. Bulk: `--all-staff` / `--all`. An erasure now remembers the identity it closed
  (migration 054). Runbook: [TENANCY_OPERATIONS.md](TENANCY_OPERATIONS.md) §6.
  Hardened by review 15: `--created-before <pool move time>` is required, and an account made in
  the new pool is never a target; an account already bound to an identity of the current pool
  (its subject a user there, or an `identity_relinked` record for this pool) is never moved — a
  later run no longer hands a staff account to whoever now holds its stale address; accounts
  never verified (`users.email_verified`) or made after the move no longer block a re-link
  (`--unverified-account <id>` names one of several unverified targets — TASK-176, below);
  non-ASCII addresses are refused and provisioning now stores an address with only its ASCII
  letters lower-cased, so a Kelvin-sign lookalike is never stored as an ASCII staff address (a
  ban still follows a lookalike); two accounts planned onto one identity are both refused
  (`subject.contested`); bulk applies in chunks of 500, each one transaction, with set-based
  lookups on migration 055's index (100,000 accounts: dry run 7 s, apply 20 s); a cache failure
  after the commit is reported as applied with a warning (exit 5) — `revokeTokenVerification`
  no longer throws on a misconfigured cache; exit codes 4 (applied, some skipped) and 6 (partly
  applied); the workstation's database settings are checked as the environment contract checks
  them. Also: Sentinel revokes token verifications by the account's subject; the old subject of a
  re-linked account is refused `403 account.identity_conflict` (not the retryable
  `account.not_provisioned`) and its sign-in events record no actor; GovCloud pool ids accepted.
- **`users.email_verified` now follows the identity provider (TASK-176).** Every account made
  through `/api/auth/sign-up` was stored unverified (it is made before the address is confirmed)
  and nothing updated it. Now the first signed-in request after the person confirms (through
  `requireActor`) marks it verified — false → true only, for the stored address only, once, with
  a `profile_updated` audit record (`field: email_verified`); read in the binding's own statement,
  so no extra read and no write per request. Never from an unverified claim, never downgraded,
  and `users.email` is never rewritten. For Google users map the claim to `email_verified` in the
  pool. No migration and no backfill: a person's next sign-in marks them. The re-link command
  now takes the current pool's verification for an address's one pre-move account, whatever its
  old flag — legitimate staff accounts need no `--unverified-account`; `--accept-unverified` is
  removed (refused as unknown); accounts made after the move are still never counted or chosen.
  [TENANCY_OPERATIONS.md](TENANCY_OPERATIONS.md) §6.6, ADR-012 amendment (TASK-176).
- **The subject is the Cognito `sub` (TASK-177).** The platform's own `CognitoAuthProvider` named
  a verified token by the pool's username (`Google_1093…` for a federated user) while its sessions
  and Playform's provider used the `sub` — so on the platform's provider a brand-new Google user
  could never be provisioned (provisioning takes only a UUID subject), and a sign-out missed a
  federated user's remembered verifications. Every subject is now the token's `sub` — verified
  payloads, `getUserInfo`, sessions, revocation stamps, provisioning, the identity tenant; the
  tenant is assigned by the user's pool username (Cognito accepts no federated `sub` there),
  learnt from its signed token. **MUST (scripts):** drop `--subject` from
  `scripts/relink-identity.mjs` — it always binds the `sub`; `--subject sub` still runs for one
  release with a deprecation note, `--subject username` is refused (exit 2). An
  `IdentityDirectory` of your own: `findBySub(sub)` (review 15's shape) — `subjectAttribute`,
  `findBySubject` and `DirectoryUser.subject` are gone. The token-verification kit gains federated
  cases. No data migration (platform-foundation has no deployment with existing users; Playform's
  provider always bound the `sub`). ADR-012 amendment (TASK-177), TENANCY_OPERATIONS §6,
  MIGRATION_v5_to_v6 §1b.
- **Review 17: whose sign-out it is, and the pool's shape (TASK-178).** Sign-out took the subject
  to revoke and the `logout` actor from the unsigned refresh cookie: anyone could void another
  user's remembered verifications and record their sign-out, and a bearer with another user's
  cookie voided that user instead of itself. Now sign-out revokes and records only a subject the
  provider proved (the bearer, verified before its sign-out; else the cookie's user, proven by a
  refresh — whose token is then signed out everywhere), and the refresh cookie is
  `<user id>.<mac>.<refresh token>`, an HMAC under the new **required** `REFRESH_COOKIE_KEY`
  (rotation: `REFRESH_COOKIE_KEY_PREVIOUS`) — a forged, edited or pre-release cookie is refused by
  refresh and ignored by sign-out (those users sign in again once). The Cognito provider refuses a
  GetUser answer without a `sub` (and remembers its username only after the check); the
  token-verification kit's mismatch case can now fail. Readiness gains a required `identity-pool`
  probe: a pool that signs in by username (it cannot refresh sessions) is unready; `identities`
  hidden from the app client is degraded and no user is then taken as native. A native user linked
  to a federated identity is that provider's user. `AUTH_TRUSTED_EMAIL_IDPS` matches
  case-insensitively, spaces around commas allowed; a malformed value is refused by boot and the
  re-link command. **MUST:** set `REFRESH_COOKIE_KEY`; check the pool shape
  ([ENV_REFERENCE.md](ENV_REFERENCE.md#cognito-pool-shape-review-17-l2l4)). ADR-012 amendment
  (review 17), MIGRATION_v5_to_v6 (review 17 row, §1 step 3, §1b).
- **Review 16 of the re-link (TASK-174/175/176).** _(Its `--subject username|sub` flag is
  superseded by TASK-177, above.)_ **MUST:**
  an account whose own `users.email_verified` is false is re-linked only with
  `--confirm-unverified <its id>` (repeatable; the dry run lists each one, with why), recorded
  `unverifiedConfirmed` — it no longer goes, with a note, to whoever verifies the address in the
  new pool. **MUST:** a `TrajectoryStore` declares `supportsStatusCas: true` once it passes the
  conformance kit's new compare-and-set case — `resumeApprovedAction` refuses a store that does not
  (`TrajectoryStoreCasError`); the platform's stores declare it. New setting
  `AUTH_TRUSTED_EMAIL_IDPS` (default `Google`): only those providers' `email_verified` is believed
  by the re-link, provisioning and the TASK-176 sync — never Microsoft Entra ID's (mutable email,
  nOAuth); `TokenPayload.identityProviders` says who verified the address (an app's own provider
  fills it from GetUser's `identities`, or nothing it says marks an address verified). The
  command's report is truthful: an invalidation not published is named per subject (exit 5); a
  connection lost at a chunk's COMMIT is `indeterminate` — "may have committed, run the verify
  command" (new exit 7), never "nothing was changed"; a dry run that refused anything exits 1. An
  address the dry run refused stays refused when applied (`--skip-ambiguous`); a named
  `--unverified-account` that is not the target is refused; a legacy row is checked by its id; an
  unconfirmed or unverified pool user beside the one verified owner no longer blocks
  (`pool.many`). On a resume, every status the run's own path writes is a compare-and-set: a
  resume that lost the race no longer overwrites the winner's `completed` with `paused`. No
  migration. ADR-012 amendment (review 16), TENANCY_OPERATIONS §6, MIGRATION_v5_to_v6 §1b.
- **The CI image job no longer runs the smoke test's translation.** The image runs
  `AI_PROVIDER=mock` with no translation key; when the repository had `ANTHROPIC_API_KEY` the job
  passed it into the container and ran the translation step, where the real model screening the
  mock's output refused it (422 `content.rejected` — Playform's identical job failed that way). The
  job now passes no AI credential, always sets `SMOKE_SKIP_TRANSLATE=1` for the image smoke and
  says so in a notice; the translation is proved on each deployment, with real providers, by the deploy smoke workflow (the app's `deploy-smoke.yml`, or `scripts/deploy-smoke.mjs` run after each deploy — §1 step 7 of the migration guide).

- **Approve again to retry, for agent workflows (TASK-170).** An approved workflow step whose run
  fails before taking effect keeps its approval — and now its workflow too: the trajectory waits at
  that step in `awaiting_retry` (migration 053) instead of ending `failed`. Approving it again
  (`resumeApprovedAction` on the kept approval) resumes it there, once, however many approve at
  once; the workflow's own agent cannot retry it alone (its continuation answers `held`, `awaiting:
"retry"`). A run whose approval could not be given back blocks the workflow (`indeterminate`,
  `awaiting: "outcome"`) until a person decides it — `resolveUndecidedHeldAction`; a withdrawal
  (`withdrawHeldAction`, or the expiry job) ends it, recorded. Runbook
  [approvals-and-agents §1b](runbooks/approvals-and-agents.md#1b-a-workflow-waiting-to-be-approved-again).
- **Concurrent re-approvals: the claim decides (TASK-175).** Of several concurrent
  `resumeApprovedAction` calls on one approval, only the one whose claim of it succeeds runs and
  answers; every other is refused (`HeldActionNotApprovedError`) — a call that passed the checks
  before another's run could answer with the workflow that run completed, or run the step after
  it. A resume is bound to the approval and step it checked. `TrajectoryStore.updateStatus` takes
  `{ from }` (a compare-and-set), which the withdrawal, the decision on an undecided run and the
  continuation's moves now use, so none overwrites a status a concurrent run recorded. A consumer
  `TrajectoryStore` MUST honour `from` and declare `supportsStatusCas: true` (review 16, above).
  No migration.
- **A lost run's workflow waits with its approval (TASK-173).** When `config.expire-approvals`
  takes back a run that never ended (an instance lost mid-run), it now moves the run's trajectory
  too, in the same audited statement: `indeterminate` for an undecided run, `awaiting_retry` for an
  atomic one approved again. The agent's continuation answers `held` (`awaiting: "outcome"` /
  `"retry"`) instead of re-proposing the step — which the proposal store refused with a plain
  error, a 500 in the consumer's route. And every continuation reads its next step's proposal
  whatever the trajectory says, so any other path to that state answers `held` too. No migration.
- **A token-verification kit for any AuthProvider (TASK-171).** The hostile-token, signing-key,
  cold-start, outage and revocation cases of reviews 8 and 9 are a provider-level conformance kit,
  `__tests__/contract/auth-token-verification-contract.ts`
  (`runAuthTokenVerificationContract(name, { makeProvider })`), given the provider's key store,
  token verifier and user lookup. The platform runs it against `CognitoAuthProvider`; an app runs it
  against its own provider instead of copying the cases.
- **The kill switch in the consoles (TASK-172).** The admin console's **Agent kill switch**
  (`config_manage_safety`, `POST /api/admin/agents/suspend`) and a per-tenant one in the operators'
  Tenants console (`platform_operate`): a required reason, an explicit confirmation, and the result —
  agents suspended, holds withdrawn, the invalidation republished. The operators' route also answers
  `withdrawn`. Components `AgentKillSwitch`, `AdminKillSwitchView`; catalog `screens.kill_switch`.
- **No uncaught exception from the Valkey socket.** ioredis listens for a socket's `error` with
  `once()`; a TLS alert arriving after the first error (a server the client cannot verify, closed
  while reconnecting) was thrown as an uncaught exception and stopped the process — the Valkey
  suite's intermittent failure under load. The provider now gives ioredis its own connector
  (`platform/cache/valkey-connector.ts`, ioredis's public `Connector` option) that opens the socket
  with the same verify-full settings and keeps a listener for the socket's whole life; later errors
  are counted (`valkeyLateSocketErrors()`), never thrown. Proved deterministically and against a real
  TLS server under CPU load (`__tests__/valkey-connector.test.ts`: 2 of 5 runs failed without it,
  10 of 10 passed with it).

---

## v6.0.0 — Tenancy, modules, jobs, the container, and the audit's Wave 2

Date: 2026-10-24 (Sprint 7R close). **Breaking** — deploy with the ordered runbook in
[MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md) §1: migrations 046–052 in the SQL Editor, then the
settings per environment (`CRON_SECRET` on every Preview and Production deployment, `JOB_STORE`,
`DATABASE_*`, `TENANCY_MODE`/`TENANT_ID`, `CACHE_PROVIDER`, the confidential Cognito client,
`PROVENANCE_SIGNING_KEY`). ADR-053, ADR-054, ADR-055 and ADR-056 are Accepted.

### R2 — Integrity fixes

- `adminGuard` returns the verified admin and every admin audit record names them (TASK-138).
- `ai_metrics` exists (migration 048) for the metrics sink (TASK-113).
- Agent budget days are UTC dates, and the COPPA age is computed the same way — never overstated,
  whatever the host's zone (TASK-144).
- The cache is chosen (`CACHE_PROVIDER`), never inferred; production refuses to boot without it,
  and `upstash` without its credentials refuses instead of falling back to memory (TASK-139).
- Host-neutral deployment: `DEPLOYMENT_HOST`, the commit from `GIT_COMMIT_SHA`, the version from
  `platform/version.ts` (TASK-140).
- Migration records tell the truth: 047 records `007_seed_separation.sql` as "absent" where its
  effect never happened; migration parity lists "absent" records (TASK-148).

### R3 — Tenancy (ADR-053; Sprint 7T brought in whole)

- One codebase, `TENANCY_MODE=single` (one `TENANT_ID`) or `shared`; every API route runs in a
  tenant scope (`tenantRoute`), failing closed.
- Migration 049: tenants and domains, `tenant_id` with tenant-scoped keys and foreign keys, forced
  row-level security for the `app_tenant` role on every tenant-owned table, layered configuration,
  the public key closed (TASK-114).
- `platform/data` — direct Postgres through a transaction pooler (`withTenantTx`, `withPlatformTx`,
  `withOwnerTx`); every store and admin path on it; values only as parameters (a CI check).
- Per-tenant cache keys, rate limits, budgets (with a tenant cap), audit, metrics and realtime
  topics; shared-mode identity assignment (Cognito `custom:tenant_id`).
- The operator console and lifecycle — provision, addresses, suspend, two-operator deletion,
  restore, purge, export — and tenant settings for tenant administrators.
- The isolation kit on every store, in memory and on Postgres in CI; review-queue state conflicts,
  soft deletions, `signups_enabled`, the AI cache key, `apiFetch` and dual-control config fixed
  (TASK-150–155).

### R4 — The core and product modules (ADR-054)

- `definePlatformModule` and extensible registries (providers, agents, prompts and evals, content
  types, features, goals, rate rules, consent and moderation lists, health probes, kit manifests);
  the app's modules listed in `platform/modules/app-modules.ts` and registered at boot.
- The 22 boundary imports removed and `import/no-restricted-paths` on, drawn from the module
  manifest; the core's tests pass with no module (`npm run test:core`); module migrations replay
  after the core's, in dependency order.

### R5 — Background work and health (ADR-056)

- `platform/jobs`: a Postgres-backed queue and scheduler (migrations 050, 051) with retries,
  idempotency, dead letters and fair claims; every timed duty a registered job, run by a signed
  tick (`/api/internal/jobs/tick`, Vercel Cron or `scripts/jobs-worker.mjs`) — `CRON_SECRET` is
  required on every deployment (TASK-141).
- Live and ready health: readiness reports boot, the database and the selected cache; realtime and
  modules degrade without taking an instance out (TASK-142). The scheduled load test runs (TASK-143).

### R6 — The container (ADR-055)

- Standalone output, a `Dockerfile` (non-root, read-only friendly, base image by digest), graceful
  shutdown (readiness flips, requests drain, telemetry flushes, pools close), and a CI job that
  builds the image, runs it and passes the deploy smoke test and the job worker against it
  (TASK-128). The R4–R6 adversarial review's sixteen findings fixed before release (TASK-156).

### R7 — The close: consumer seams, time zones, dependencies

- **The app's own module manifest** (TASK-157): `platform/modules/app-manifest.json`, a consumer
  seam the platform ships empty, merged with the platform's `manifest.json` for every reader. An
  app adds its files to a platform module and declares its own modules (dependencies, migrations);
  a path claimed twice, a platform module's dependencies redefined, an unknown dependency or a
  cycle fails loudly, saying what to change. The tests derive module ids from the merge.
- **App migrations never collide** (TASK-158): an app's are `NNN<letter>_<app>_<name>.sql`
  (`052a_playform_…`), after the platform's `NNN` and before `NNN+1`; the platform's are listed in
  `supabase/platform-migrations.json`. Replay, parity and `applied_migrations` take the form; the
  replay and `migration-naming` refuse a bare-numbered app migration and name the file to rename
  it to.
- **UTC everywhere** (TASK-159): every data-layer transaction sets `TimeZone` to UTC, so day
  arithmetic never depends on a database or role time zone; the suite passes under New York,
  Kolkata and UTC, and CI runs it under New York with New York database sessions.
- **A compliant sync to copy** (TASK-160): `docs/templates/sync-from-foundation.yml` and
  `sync-config.json`; `workflow-hygiene` failures name the file, the line and what to write.
- **Dependencies**: Next 16.4.3, `eslint-config-next` 16.4.3, `@sentry/nextjs` 11.9, Jest 30.5
  (`babel-jest`, `jest-environment-jsdom`), `@types/jest` 30, `@testing-library/jest-dom` 7,
  `intl-messageformat` 12.1.4, `@types/react` and `@types/react-dom` 19.3, ESLint 9.39.5; the
  lockfile regenerated (npm 11). `npm audit`: 0 vulnerabilities. ESLint 10 still waits on Next's
  React, accessibility and import plugins (TASK-149); TypeScript 7 waits on `ts-jest` (TypeScript
  `<7`); `@types/node` stays on 24 with the runtime.

### Sprint 7X Wave 2 — the October 2026 audit

Every Wave 2 item of the [register](audits/2026-10-REGISTER.md#wave-2-sprint-7x-on-develop-for-v600),
each with its test; migration 052.

- **Two-person control on every path.** Runtime holds have authorities: an approver must hold the
  permission the change needs; an approved hold runs once. Role, agent and approval-policy actions
  — from the command bar or the role page — are held for a second admin.
- **Sessions that can be revoked.** The refresh token lives only in an httpOnly cookie; sign-out
  revokes it and every token of the sign-in; staff sign in with a second factor; a confidential
  Cognito client; sign-in, sign-out and failures are audited; no answer reveals whether an account
  exists.
- **Erasure and export that cover everything.** One register of every table that holds a user's
  data (`platform/auth/user-data.ts`), checked against the schema; `GET /api/account/export` and
  `POST /api/account/delete`; the admin purge erases for real; a banned address keeps its ban.
- **Age at sign-up**, recorded once, with the consent gate on every user route.
- **Fail-closed multimodal safety and signed provenance**; screening consequences recorded before
  the response; a classifier outage never floods the review queue; a ban is never lowered.
- **Plumbing**: whole-exchange fetch timeouts that keep the caller's signal and never resend a
  paid call; a per-request CSP nonce; invalidations that reach every instance; `AI_PROVIDER` that
  takes effect; `LOG_LEVEL` `warn` by default.
- **Checks that run in your repository too**: the route-level role matrix on Postgres, property
  tests for every validator and route body, the monkey's paced sequence mode, workflow hygiene
  (no interpolated inputs, pinned scanners, anchored sync excludes), an exact override audit with
  your own register, and a guard that no route reaches the latent modules.

### Review 7 — fixed before release

An adversarial review of this release's candidate, and its adoption in Playform
([register](audits/2026-10-REGISTER.md#found-by-review-7-of-the-unreleased-wave-2-and-close-out-2026-10-24-fixed-in-v600)):

- **Nothing unjudged is cleared**: a classifier outage, or an unreadable answer, is withheld at
  every content rating level.
- **The app manifest takes nothing of the platform's**: no platform migration, nothing under
  `platform/`, no file the platform ships (`platform/modules/platform-paths.json`).
- **Exports and erasure**: every row, in pages, or a coded refusal (`account.export_too_large`);
  no staff member's data and no other participant's; erasure reaches columns and JSON naming the
  user; the coverage test classifies columns, and a consumer's tables by its own declarations
  (`noUserData` in the app manifest).
- **Power changes under dual control**: entitlement groups and capability mappings; the
  permissions cache follows every role-catalog and account change; an approved hold that failed
  can be rejected and lapses.
- **Token verification remembered** in the shared cache (≤ 60 s, revoked at once everywhere,
  single flight): no Cognito `GetUser` per request; a throttled Cognito fails privileged routes
  closed (503), never a 401.
- **Keys**: the erased-ban address hash is an HMAC (`ERASURE_HASH_KEY`); provenance credentials
  name their key and verify across a rotation (`PROVENANCE_SIGNING_KEY_PREVIOUS`).
- **Checks**: migration numbers bounded, 052 safe over an app's rows and keeping a retired
  setting's history, workflow hygiene over every script form and installer, the role matrix over
  operator routes with the database's permissions and valid bodies.

### Review 8 — fixed before release

A second adversarial review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-8-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
every finding fixed with its regression test:

- **Token verification**: every access token's signature is checked locally against the pool's
  keys (`jose`, RS256 only, JWKS kept and refreshed at most once per 30 s) before Cognito's
  `GetUser` — forged tokens cost no quota; a request after a sign-out, role or MFA change never
  takes a racing pre-revocation answer; a new user's tenant and a verified address are read at
  the next request; account export and deletion and MFA routes fail closed.
- **Nothing unjudged is cleared, or queued**: a classifier answer missing or mangling any field
  is unjudged and withheld at every level; unjudged content is not queued for review, and is
  counted for an alert (`moderation.screening_unjudged`).
- **Erasure**: an address is replaced only as a whole value (never another account's near miss);
  every uuid, string, array and JSON column is classified, and each claim is proved by a hostile
  scan; others' cases, contexts, sessions and audit details lose the user's id; the export's
  steps are the user's own. An operator step redacts addresses of accounts erased before this
  release (`supabase/optional/redact_orphan_addresses.sql`).
- **Governance**: every setting whose change is a change of power is under dual control (052);
  lapsed hold withdrawals are audited; the erased-ban hash has a key id and rotation
  (`ERASURE_HASH_KEY_PREVIOUS`), and legacy hashes are upgraded.
- **Boundaries and checks**: the app manifest refuses glob characters and case or Unicode
  variants of platform paths; workflows are parsed as YAML (flow steps, folded lines, aliases,
  composite actions); the in-memory cache is bounded and swept, and refused in a deployment.

### Review 14 — fixed before release

The final verification review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-14-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
no Critical or High; every finding fixed with its regression test (TASK-169):

- **A busy instance does not blame the cache**: a stamp read yields once at its 200 ms bound and
  takes an answer that has arrived; a timeout during event-loop lag above 100 ms is counted as lag
  (metric and alert `cache.stamp_read_lag`), never a cache failure, so a CPU-saturated instance no
  longer opens the stamp breaker against a healthy cache. `cache.stamp_breaker_open` and
  `cache.stamp_read_lag` are raised at most once per 5 minutes per instance, with a count.
- **A lost commit keeps its invalidation**: when a commit's answer is lost with the connection, the
  config and permission invalidations still publish (`onCommit(hook, { idempotent: true })`); the
  error is `CommitOutcomeUnknownError`; `audited()` records `indeterminate`; config writes, resets
  and command-bar role changes answer "may or may not have been applied" (`indeterminate`), not
  "failed".
- **Withdrawals leave nothing unreported, in no tenant**: an approval a concurrent reviewer held is
  counted and alerted (`approvals.withdrawal_incomplete`, `remaining`); a platform-scope reduction
  withdraws the platform-scope holds of every tenant holding one, audited in each.
- **"Unavailable", never "empty"**: an admin panel whose read is answered 503 says "Unavailable —
  could not read" (with a retry); the agent-registry and capability-mapping routes answer 503 for a
  malformed stored value; the console reads its first panel at once.
- **For app authors**: run the capability kit under your own names —
  `runCapabilityFeaturesContract(fixtures, { names: { …, fallback: [...] } })`; tag a helper that
  reaches outside the database (or runs hooks that may) with JSDoc `@external`, and pass
  `{ external: true }` to `audited()` / `auditedResponse()` for an act that calls one — a CI check
  reads the code; DB tests run under a 30 s bound (`__tests__/helpers/db.ts`).

### Found adopting the candidate in Playform — fixed before release

Two defects Playform carried as sync-excluded copies (TASK-168); consumers drop their copies:

- **Concurrent first requests each get their account**: the account insert arbitrates every
  unique key of the row (`on conflict do nothing`, no target), not only the id, so a first request
  that loses to a concurrent one answers `existing` — never a unique violation on
  `players_cognito_sub_key` and `account.not_provisioned`. A subject held by another account, or an
  identity held in another tenant, answers `failed`, decided by a read in the same transaction.
- **`migration-naming` is consumer-correct**: it reads the merged manifest, the app's
  `migrationsBeforeTheConvention` included, so an app with grandfathered migrations inherits it
  unchanged.

### Review 13 — fixed before release

A seventh adversarial review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-13-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
no Critical or High; every finding fixed with its regression test:

- **An approved reset resets to what the approver saw**: it applies only while the platform
  default it would inherit is the one recorded at request time (`approvals.stale` otherwise).
- **A hanging shared cache never holds a request**: reading a stamped key's invalidation stamp —
  the agent registry, the capability map, every permission check — waits at most 200 ms; after 5
  failures in a row a circuit breaker stops asking for 30 s (alert `cache.stamp_breaker_open`),
  then probes. Such reads go to the database, never to what is cached.
- **For app authors — the capability contract, usable and fail closed**: run
  `runCapabilityFeaturesContract` against your own decision through its seams (`serveMap`,
  `serveUnreadable`, `holdFeatures`, `decide`) — no adapter to write. A malformed **or unreadable**
  `agent.capability_features` allows nothing: there is no built-in fallback map. Read the two
  governed agent keys with `readCapabilityFeatures` / `readTrustedAgents`, or decide with
  `evaluateGovernedCapability` (`platform/agents/governed-agent-config.ts`) — never `getConfig`
  with a default.
- **Withdrawals are scoped and bounded**: a reduction withdraws only the holds of the scope it
  reduced, found by key in the store and withdrawn 100 at a time, one audit record per batch
  (`holdIds`); the kill switch re-run publishes the invalidation again (`republished`).
- **The database keeps chains and lists true**: the chain guard locks a continuation's predecessor
  (a concurrent update waits, then is refused); 052 seeds each dual-control key once, so a database
  that ran an earlier 052 gets `agent.trajectory_max_segments` and an operator's removal stands.
- **Truthful records**: a commit lost with its connection is recorded `indeterminate`, never
  `rolled_back`; an external act (`audited(…, { external: true })`) is refused inside a transaction;
  cache invalidations are published after the commit (`onCommit`). ABA on a compare-and-set is
  documented as accepted (the base value is identical).

### Review 12 — fixed before release

A sixth adversarial review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-12-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
every finding fixed with its regression test:

- **A kill switch cannot be undone by an older approval**: every held config change records the
  value it replaces and is applied only onto it — if the setting changed since (a kill switch, a
  power reduction, another approved change), nothing is applied, the request is withdrawn and the
  approver is told `approvals.stale`. The kill switch and every one-admin reduction withdraw the
  pending holds on their setting, each audited. A suspension reaches every instance at its next
  read (the config cache is invalidated through the shared cache), and single-tenant deployments
  have the kill switch too: `POST /api/admin/agents/suspend` for `config_manage_safety` holders.
- **For app authors — capability mappings fail closed**: a capability absent from
  `agent.capability_features` is not allowed. `evaluateCapabilityFeatures` (platform/agents) is
  the evaluator and `__tests__/contract/capability-features-contract.ts` the kit to run against
  your own. Removing or emptying a mapping is held for a second admin; adding a required feature is
  applied at once.
- **For app authors — long sessions stay in order and bounded**: a step always goes to the chain's
  last segment (the database refuses a chain that is cyclic, forked or misnumbered); a chain holds
  at most `agent.trajectory_max_segments` segments (default 20 × 1 000 steps), then
  `request.trajectory_chain_full`; `loadSession` reads only the last segment, and
  `trajectoryChainPages` pages a session's history one segment at a time.
- **Truthful records**: an audited act whose transaction rolls back is recorded as rolled back;
  the kill switch is recorded as attempted, then succeeded or failed; a one-admin reduction is
  recorded before it is made (no record, no change); `toJSON` values are measured as what they
  write; a tenant's compare-and-set is serialised with a platform-default write; marking an
  undecided run executed needs someone other than its requester.

### Review 11 — fixed before release

A fifth adversarial review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-11-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
every finding fixed with its regression test:

- **An approval runs once, even when its run is slow**: each claim carries a run token, and only
  that run ends it. A run that outlives its 10-minute lease is never given back to `approved` on a
  guess: the recovery job marks it **undecided** (`indeterminate` — not runnable, alerted, listed
  first on the approvals page) unless its step was recorded (executed) or it was atomic (rolled
  back with it). A person decides: **Took effect** (`mark_executed`) or **Did not — approve again**
  (`reapprove`, a fresh independent approval). A completion that can no longer land is reported
  as applied and audited as a conflict, never swallowed. A failure after a tool's own work is
  "applied", never "approve again to retry"; an approved tool runs once (no output retry).
- **For app authors — sessions no longer stop at 1 000 moves**: when a session's trajectory
  reaches its cap (1 000 steps / 16 MiB), the next move starts a continuation trajectory linked to
  it (`segment`, `previousTrajectoryId`, `stepOffset`), in the same transaction as the move.
  Nothing to change in an app that uses `dispatch()`/`loadSession()`: the result's `trajectory`
  is the continuation, and the next move goes there. To read a session's whole history use
  `readTrajectoryChain(store, trajectoryId)` / `chainSteps(chain)` — a single trajectory row now
  holds one segment. A long-running agent opts in with `invokeTool({ rolloverTrajectory: true })`
  and continues on `outcome.trajectory`; every other path still gets `request.trajectory_full`.
  Exports and erasure cover every segment.
- **A kill switch**: suspending an agent, narrowing its scopes, lowering its token lifetime or
  removing a capability mapping is applied at once by the one admin making it (with
  `config_manage_safety`), audited and alerted — a mixed change that also widens anything is held
  as before. Operators suspend every agent of a tenant with
  `POST /api/operator/tenants/[id]/agents/suspend`. Runbook:
  [runbooks/approvals-and-agents](runbooks/approvals-and-agents.md).
- **Bounded and truthful**: the stored-JSON pre-check counts strings by their length (a shared
  1 MB string no longer makes it write out 1.2 GB); erasure's last-resort redaction keeps the
  document's content (as its text, the address replaced); the command bar's search skips only the
  rows too large to show, names them, and shows the newest first.
- **Smaller**: an atomic action's audit records survive its rollback; a retried policy write inside
  a transaction uses a savepoint; 052 no longer re-creates the email-hash CHECK on every
  application; a cold request waits at most 1 s in all for signing keys; a malformed
  `VALKEY_URL` (a bad percent-escape, a user without a password) is refused at boot with
  `config.valkey_url_invalid`.

### Review 10 — fixed before release

A fourth adversarial review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-10-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
every finding fixed with its regression test:

- **One hold per change**: the command bar's agent and capability actions are config writes, held
  only by their key (`agent.trusted_agents`, `agent.capability_features`) under the key's rules —
  `config_manage_safety` to approve, never the requester, an operator for a shared deployment's
  platform default. The review 9 approval capability is removed; a test keeps any action from
  being both action-held and a config write. `admin.dual_control_actions` is always held.
- **A failed run keeps its approval**: an approval is claimed for its run (`executing`) and
  returned when the run fails before taking effect — "approve it again to retry" is now true; a
  crashed run's claim is recovered after 10 minutes; tenant-transaction actions run claim, effect
  and completion in one transaction.
- **Truthful limits**: an oversized tool output is recorded as not kept rather than failing work
  already done; a state too large is refused before the effect; a failure after it says
  "applied, record not stored" and is audited; a trajectory holds at most 1 000 steps / 16 MiB;
  the command bar's search result is cut at 256 KiB.
- **Outages and transport**: a cold instance waits at most 1 s per request for signing keys;
  `VALKEY_URL` options in the URL are refused (they overrode TLS).
- **Erasure**: never a change of type, never a lost key; the email-hash scheme CHECK has no NULL
  hole. Timing tests measure inside the database or assert work.

### Review 9 — fixed before release

A third adversarial review of the candidate
([register](audits/2026-10-REGISTER.md#found-by-review-9-of-the-v600-candidate-2026-10-24-fixed-in-v600)),
every finding fixed with its regression test:

- **Dual control, truthfully**: a held change is its own result everywhere (`held: true`, never
  success — command bar, config page, Jobs console). An approved `register_agent`,
  `set_agent_scope` or `set_capability_mapping` applies exactly once: its write presents the
  approval's capability, minted when the approval is used and bound to it, the key and the value;
  a forged or reused one is refused, and a direct write of those keys is still held.
- **Erasure cannot be blocked**: `jsonb_replace_text_value` no longer recurses and cannot fail on
  any document (depth 10 000, a million elements in seconds); it replaces an address that is an
  object key too. Stored caller JSON is bounded (64 levels, 1 MiB) with coded errors. The
  erased-ban hash records its scheme, and only rows recorded as unkeyed are upgraded.
- **Outages are not sign-outs**: a cold instance retries the signing keys on a short backoff;
  unavailable keys fall through to the remembered verification and the stale grace; a suppressed
  key refresh is 503, never 401; an outage answer after a revocation never stands in.
- **A shared cache for containers**: `CACHE_PROVIDER=valkey` — Valkey or Redis over verified TLS
  (`ioredis`, pinned), passing the cache conformance kit; `memory` stays refused, and the boot
  error and the container guide say what to set.
- **Checks**: a classifier's `"reason": null` is an absent reason; workflow hygiene resolves
  aliases everywhere and matches `uses:` without case; app manifest paths are plain ASCII segments.

---

## v5.1.1 — Dependencies, and no state set inside an effect

Date: 2026-10-23

Clears every open Dependabot update, and fixes the platform's own sign-in page in a production
build ([register](audits/2026-10-REGISTER.md) PR-17). No migration.

### What a consumer inherits on sync

- **Next's lint configuration 16** (`eslint-config-next` 16.4.2) in flat-config form, with React's
  newer hook rules. Every component that set state inside an effect now does not:
  - a component that loads data drops a response for a request it has since replaced
    (`ReviewDashboard` — its Refresh included —, the admin console, `DualControlKeysPanel`,
    `useProfileForm`), so a slow earlier response never overwrites a newer one;
  - state that follows a prop is adjusted during render (`HeldActionsPanel`,
    `useRealtimeChannel`), so the old value never renders first;
  - the auth session is an external store read with `useSyncExternalStore`
    (`platform/auth/context.tsx`): the server render and hydration both show loading, storage is
    read once on the client, and a stale or corrupt session is purged as before;
  - the sign-in page reads a failed SSO attempt's `?error=` the same way (`useReturnError`).
- **The browser signs in through the server.** `createBrowserAuthProvider()`
  (`platform/auth/browser-auth-provider`, Playform's, adopted by the platform) posts to the
  `/api/auth/*` routes and reads a failure from the status, not the body (a coded error keeps
  its code; a reply that is not JSON is `internal.error`); a method with no route answers
  `feature.not_configured` without a request, never a fake success. The platform's sign-in page registers it instead of starting
  every server provider in the browser, which in a production build refused to boot on the
  browser's absent store settings and left the page on "Loading...".
- **The auth screens meet WCAG AA contrast.** With the page rendering at last, the baseline
  accessibility audit reached the sign-in form and found secondary text (`text-gray-500/600` on
  the dark card) at 3.7:1; every auth component now uses `text-gray-400`. Sign-in, register and
  forgot-password pass axe (WCAG 2 A/AA) in a production build.
- React and React DOM 19.3.1 (React DOM 19.3 requires React 19.3), `@sentry/nextjs` 11.8
  (every call the error reporter makes was checked against it), `@supabase/supabase-js` 2.117,
  Playwright 1.63, Prettier 3.9.10 (two ADRs reformatted), and the patch group.
- Removed, unused: `@anthropic-ai/sdk`, `dotenv`, `@eslint/eslintrc` (the flat config needs no
  compatibility layer).
- Dependabot ignores ESLint 10 (the React, accessibility and import plugins in Next's
  configuration declare ESLint up to 9) and `@types/node` majors above the Node we run (24;
  `@types/node` moves from 25 to 24 to match).

### Upgrading

Your own `eslint.config.mjs` is yours (sync-excluded): replace `FlatCompat` with
`eslint-config-next/core-web-vitals`, `eslint-config-next/typescript` and
`eslint-config-prettier/flat`, as PF's does, and fix what React's hook rules report in your own
components the same ways.

---

## v5.1.0 — Held actions decided and resumed only as approved

Date: 2026-10-22

The independent review of Playform v0.8.0 drove the agent-approval path end to end against the real
workflow loop and found that it had never worked on the durable store, and that once it did, one
approval could release a different action; the independent review of this release then closed the
remaining gaps ([register](audits/2026-10-REGISTER.md) PR-1–PR-16,
[learning 119](ENGINEERING_LEARNINGS.md)). Apply migration 046 before deploying.

### What a consumer inherits on sync

- **The whole proposing identity, durably.** Proposals keep the actor's kind, the user it acts for,
  its delegation and its sign-in session (`proposals.actor_identity`, migration 046). Held actions
  still open from before are superseded by the migration (the agent proposes again).
- **`heldActionRefusal(proposal, decider, decision, policy)`** — one rule for every decision route:
  the owner only (anyone else's is "not found"), still open; an approval never by the proposing
  agent, never through the sign-in session it was proposed through (whoever proposed it), refused
  when either session is unknown, and only by the approver type the policy requires. New code
  `approvals.approver_not_allowed` (403). `principalOf(actor)`: a user is themselves; an agent
  stands for the user it acts for, and only if its attested delegation agrees.
- **`resumeApprovedAction({ proposalId, checkCapability })`** — runs the step an approval released,
  once, taking goal, actor, tool and payload from the proposal and its trajectory, never from the
  caller. The pipeline's approved commit also verifies the action and its input (compared as JSON)
  and then **uses the approval atomically**: `ProposalStore.consume` moves it `approved` →
  `executed` (new terminal status), so concurrent resumes run the step once; a loser gets
  `HeldActionNotApprovedError`, never a fresh hold. An operation that is approved or used is never
  proposed again (`proposeOnce`; the database's `idx_proposals_one_live`, migration 046, keeps one
  open, approved or used proposal per operation). `executed` means the approval was used and the
  action attempted — if it then failed, its trajectory is `failed`; the approval is not reusable.
  A store you implement yourself adds `consume` and the one-live rule (the kit checks `consume`).
- **Trajectories belong to their user.** Scoped to the user an actor stands for; continuing another
  owner's, another goal's or a failed one throws `TrajectoryAccessError` (answer it as not found).
  Platform-scoped trajectories from before 5.1 cannot be continued by a delegated agent.
- **`TokenPayload.sessionId`** (optional, stable across refreshes; Cognito: `origin_jti`, reported
  by the platform's Cognito provider and mock). Carry it into `AgentIdentity.sessionId` where your
  route builds the acting identity: without it no held action can be approved.
- `rejectHeldAction` returns the decided record, or nothing when the action was already decided; the
  admin approvals route answers `approvals.decision_conflict` (409) for a decision that did not
  commit. `screenProfileUpdate` refuses a non-text value in a screened field instead of skipping it, and
  `getOwnProfile` throws on a store failure instead of reporting the profile missing;
  `profileUpdateNeedsScreening(update)` tells a route whether an update makes a paid screening call.
  The Cognito provider warns once when tokens carry no `origin_jti` (token revocation off on the app
  client), because then no held action can be approved.
- **Auth routes take text only.** `requireTextFields(body, names, request)` (`@/platform/errors`)
  answers a non-text field `request.invalid_body` and an absent or empty one `request.missing_fields`;
  every auth route uses it. Sign-up applies the built-in password policy when the stored one cannot be
  read, instead of an uncoded 500 (found by the promotion's monkey run, latent since v5.0.0).
  `callAuthProvider(call, { request, context })` (`@/platform/auth/auth-response`) answers a provider
  that throws — yours may — as `internal.error` with a request id; every auth and SSO route uses it.

### Upgrading

Apply `046_proposal_actor_identity.sql` (idempotent) to every database before deploying, and see
[MIGRATION_v4_to_v5.md](MIGRATION_v4_to_v5.md) §7 for a consumer route that decides held actions.

---

## v5.0.0 — Adversarial Validation: the October 2026 audit fixed, and the checks that keep it fixed

Date: 2026-10-22

An independent whole-system adversarial review (nine auditors, eight static and one dynamic) found that
the perimeter held but the inside did not: a moderator could make themselves `super_admin` through the
AI command bar, admin and moderation audit records were never written, strikes and the review queue
lived in per-instance memory, `/api/stream` was an unscreened model proxy, and no route capped paid
calls per day — while every test passed. v5.0.0 fixes the Critical and High findings that live in the
platform ([register](audits/2026-10-REGISTER.md)) and adds, for each pattern behind them, a check that
runs on every commit. **Adversarial Validation** is now a core tenet ([ASSURANCE.md](ASSURANCE.md)).

**This release is breaking**: production refuses to start on settings v4 accepted, ungoverned config
APIs are removed, and new checks scan your code. Upgrade with
[`MIGRATION_v4_to_v5.md`](MIGRATION_v4_to_v5.md); its section 1 must be done before deploying.

### What a consumer inherits on sync

- **Authorization that holds on every path.** `requireAdmin` returns the verified admin, refuses staff
  not in good standing, and answers 503 (never access) when permissions cannot be resolved. Role
  governance (`platform/auth/role-governance.ts`): nobody grants what they do not hold, protected
  roles stay protected. The AI command bar checks each action's own permission, offers only the tools
  the admin holds, and reads only tables they may read.
- **Audit that fails closed.** `audited`/`recordAudit`: the record is written first; no record, no
  action. Real user ids only; agents and processes named in `agent`. `auditedResponse` for routes.
- **Governed configuration only.** `writeGovernedConfig`: tier, validation, history, two-person and
  dual-control checks on every write path; the dual-control list itself is always dual-controlled.
- **Moderation that cannot be turned against users.** Durable strike and review-queue stores
  (`STRIKE_STORE`, `REVIEW_QUEUE_STORE`); an overturn only lowers status; no self-review; the safety
  check knows the user; the classifier's input wrapper cannot be closed from inside.
- **AI spend and output bounded.** A daily paid-request quota per user or guest (governed
  `ai.daily_paid_requests_per_actor`, migration 044), required on every paid route by CI. `/api/stream`
  uses the platform's system prompt and releases output only after screening it (`screenStream`).
- **Fail-closed defaults.** Every durable store refuses `memory` in production; boot failure stops the
  server; harness switches need `DEPLOYMENT_HOST=ci|local`; the paid health probe is cached.
- **Checks that scan your code too** — see [ASSURANCE.md](ASSURANCE.md) §2: the authorization matrix,
  real guards in tests, paid-route quota, JSON bodies, REST URL encoding, security wiring (with the
  consumer-owned register `platform/assurance/unwired-security.ts`), coverage ignores, property-test
  depth.
- **Dynamic and weekly checks.** `fuzz.yml` (deep property tests and the monkey run against a
  production build, on every promotion PR and weekly), `migration-parity.yml`, `zap-scan.yml`; every
  workflow least-privilege.
- **Test infrastructure** for hostile tests: `FakeDatabase` (filters evaluated, writes recorded,
  failures injected, filter strings refused), `test-identities` (real roles from the migrations, the
  real guard), store conformance kits for strikes and the review queue, `fast-check`.
- **Fixed by the independent release review** (register, RR-1–RR-25): an overturn lifts only its own
  decision's consequence; governed config values are stored as JSON, not JSON text (migration 045
  repairs existing rows); the input safety check follows the pipeline's final action; approval
  decisions are audited and an approved change is applied or reopened; failed role lookups stop the
  change; the reviewer-assist route is quota-counted, self-review-checked and injection-safe; the
  checks' own blind spots closed.
- **Security update:** Next.js 16.3.8 → 16.4.2 (critical advisories GHSA-2464-fhr4-w9xw,
  GHSA-673q-mjm6-r5xr — remote code execution; GHSA-p3m5-59mp-jv5r — denial of service) and
  `@sentry/nextjs` → 10.76.2 (GHSA-mchm-gjx6-7h55, tunnel-route middleware bypass). A consumer pins
  its own `next` in its own `package.json`: bump it to 16.4.2 now, independent of adopting v5.0.0.
- Migrations **041–045**; error codes `admin.self_target`, `admin.target_not_found`, `admin.config_invalid_value`,
  `auth.grant_exceeds_own`, `auth.role_protected`, `moderation.self_review`,
  `request.field_not_accepted`.

### Actions for a consumer

1. Follow [`MIGRATION_v4_to_v5.md`](MIGRATION_v4_to_v5.md) section 1 before deploying.
2. Add `platform/assurance/unwired-security.ts` to the sync exclude list.
3. Fix what the new checks report in your routes (section 5), and adopt the consumer-side fixes your own
   routes need (the register's **Consumer** rows).

---

## v4.1.0 — an app declares its own route guards and settings

Date: 2026-10-21

The first consumer sync of v4.0.0 showed that the two route checks recognised only the platform's
verifiers and limiters by name, while a consumer that wraps them — a route guard adding its own
account rules, an agent context verifying two principals — had no way to say so: the checks are
synced files a consumer cannot edit. The same class of gap as learning 110, closed the same way as
ADR-051's app codes.

### What a consumer inherits on sync

- **`platform/route-policy/app-route-policy.ts` (consumer-owned, shipped empty; TASK-136).** Declare the
  app's verifier and limiter wrappers by name, and its own public or rate-limit-exempt routes with a
  reason. **Checked, not trusted:** the route checks locate each declared function's definition and
  require it to call a platform verifier (or `enforceRateLimit`), directly or through another declared
  wrapper; a wrapper that does neither, or cannot be found, fails CI.
- Both route checks share one helper (`__tests__/helpers/route-policy.ts`) with self-tests of the checker.
  Wrapper definitions are looked for in source only — never in tests or Jest manual mocks
  (`__mocks__/`), which re-declare a wrapper's name without its behaviour.
- **`docs/APP_ENV_REFERENCE.md` (consumer-owned, shipped as a template).** The app's own settings and
  its per-environment provider choices. The docs check now reads it with `ENV_REFERENCE.md`, so a
  consumer can inherit the docs check (and `ENV_REFERENCE.md`) instead of excluding them.
- **`PLATFORM_VERSION` (`platform/version.ts`).** The platform release the synced code is; a
  consumer's `package.json` is its own. The release-notes check now tracks it, not `package.json`.

### Actions for a consumer

1. Add `platform/route-policy/app-route-policy.ts` to the sync exclude list, then declare your wrappers in it.
2. Add `docs/APP_ENV_REFERENCE.md` to the sync exclude list and fill it in. If you had excluded
   `docs/ENV_REFERENCE.md` or `__tests__/docs-integrity.test.ts`, stop excluding them; the docs check
   then also needs your own `README.md` (ADR and migration counts), `docs/README.md` (lists every doc)
   and `docs/TAD.md` (indexes every ADR, carries a review date).

---

## v4.0.0 — public-repository hardening: rate limiting, verified callers, secret scanning

Date: 2026-10-21

Preparing the repository for public use found two controls that existed on paper only: a rate limiter
no route called, and a streaming route that verified nothing past the proxy's presence check. Both are
fixed so they cannot silently recur — CI now checks every API route for both — and the repository itself
was hardened for public readers.

**This release is breaking** for a consumer that deploys: production now requires a shared rate-limit
store. Upgrade with [`MIGRATION_v3_to_v4.md`](MIGRATION_v3_to_v4.md).

### What a consumer inherits on sync

- **Rate limiting on every API route (ADR-052, TASK-134).** `enforceRateLimit(request, rule, { actorId? })`
  — `429 rate.limited` with `Retry-After`; `503 service.unavailable` when the store cannot answer (fail
  closed). The store is a provider slot, `RATE_LIMIT_STORE` = `supabase` (migration 039: an exact sliding
  window in Postgres, serialised per bucket) · `upstash` · `memory`, with one conformance kit for all three;
  production refuses `memory`. Spoof-resistant caller address (`TRUSTED_PROXY_HOPS`). Rules per route group:
  sign-in 10 per 15 minutes, account flows 10 per hour, guest minting 20 per hour, AI 20 per minute per user.
- **`/api/stream` verifies its caller (TASK-133).** Signed-in users only, account-governed under the
  `stream` feature; every request field bounded server-side and refused with a coded error when out of
  bounds; input screened before the model; upstream errors reported by code only.
- **CI checks over every route.** `__tests__/api-route-auth.test.ts` (each route verifies its caller or is
  public by design, with a reason) and `__tests__/api-route-rate-limit.test.ts` (each handler is limited or
  the route is exempt, with a reason). They scan a consumer's own routes after sync.
- **Migration replay checks behaviour.** The CI replay now exercises the rate-limit functions on real
  Postgres, including concurrency (20 simultaneous requests, limit 5: exactly 5 admitted).
- **Repository hygiene.** A full-history secret scan in CI (gitleaks, pinned and checksum-verified; known
  false positives listed by fingerprint); Semgrep results uploaded to code scanning; `SECURITY.md` (private
  vulnerability reporting); [`COMPONENT_REGISTER.md`](COMPONENT_REGISTER.md) (licence verdict and exit
  path for each dependency and service); resource identifiers removed from docs and examples; the
  licence names its owner; RAMPS "M" is Manageability throughout.
- **Removed.** `platform/auth/rate-limit.ts` (the per-instance admin limiter). `createRateLimiter`'s
  `"redis"` provider is now `"upstash"`, chosen explicitly.

### Actions for a deploying consumer

1. Apply migration 039 to every database; set `RATE_LIMIT_STORE=supabase` on every deployment.
2. Rate-limit and verify your own routes until both route tests pass; reset the limiter in your
   `jest.setup.ts`.
3. To offer streaming, add `stream` to `account_status.known_features`.

---

## v3.1.0 — consumer seams: app error codes, consumer migrations, platform guests

Date: 2026-10-09

The first consumer sync of v3.0 showed three places where the platform said a consumer could do
something but gave it no way to. Each is a seam now, exercised by tests in this repository.

### What a consumer inherits on sync

- **Its own error codes (ADR-051 D1, TASK-120).** `platform/errors/app-codes.ts` (`APP_ERROR_CODES`,
  codes `app.<area>.<name>`), `messages/app/en.json` (messages under `errors.app` and `screens.app`
  only) and the generated `docs/APP_API_ERRORS.md`. The registry and catalog merge them at load, so
  `apiError("app.files.too_large", …)` type-checks and renders like a platform code; a key outside the
  app namespaces, or one the platform already defines, is refused at load. Shipped empty. See
  [`platform/errors/README.md`](../platform/errors/README.md).
- **Consumer migrations are replayed (TASK-119).** The baseline covers what it _records_, not a number
  range: `scripts/migration-replay.sh` applies every migration the baseline does not record — a
  consumer's own migrations whatever their number, then newer platform ones — and the schema-baseline
  test checks the record instead of the numbers.
- **Platform-minted guests (ADR-050 D4).** `POST /api/auth/guest` signs the guest token itself, under any
  auth provider, and the sign-in screen calls it. A guest now works under the test double too, so an E2E
  harness can exercise guests (on a production build, set `GUEST_TOKEN_SECRET`).
- **`SMOKE_TRANSLATION_FIELD`** for the deployed smoke test — the field of each `translations[]` item that
  holds the text (default `text`).
- **CI: the migration replay no longer pulls from Docker Hub (TASK-122).** It installs Postgres 17 and
  pgvector from the PostgreSQL apt repository on the runner; anonymous Docker Hub pulls are rate-limited
  and failed the job with nothing wrong in the code. `.github/` does not sync — a consumer copying the job
  takes this form.

### Actions for a consumer

1. Add `platform/errors/app-codes.ts`, `messages/app/**` and `docs/APP_API_ERRORS.md` to the sync
   exclude list **before the next sync after this one** — this sync brings the empty versions; the next
   would overwrite yours.
2. Move the app's own API errors onto codes (`apiError`), declaring app codes only where no platform code
   fits; regenerate `docs/APP_API_ERRORS.md`.
3. **Check every existing database for the app's own migrations** (`applied_migrations` against the
   files). A database built from the baseline before v3.1.0 does not have them; apply them in filename
   order.

No breaking change: the empty app files change nothing, and the guest route returns the same body.

---

## v3.0.1 — development-dependency advisories

Date: 2026-10-09

No runtime change; the production dependency tree is unchanged and `npm audit --omit=dev` is clean.

- **handlebars** 4.7.10 (in-range update, via ts-jest) — SEC-014.
- **brace-expansion** overrides raised to 1.1.21 and 2.1.7 — SEC-015.
- **sprintf-js** (SEC-012) and **braces** (SEC-013) have no patched release; both are reachable only
  from the test toolchain with the repository's own input. Recorded as accepted risk in
  [`SECURITY_DEBT.md`](SECURITY_DEBT.md) and reassessed at every dependency sweep.

**Consumer action:** `package.json` is sync-excluded — apply the same handlebars update and
brace-expansion overrides in your own `package.json` and run `npm install`.

---

## v3.0.0 — Sprint 7A: deployment & auth readiness

Date: 2026-10-09

The first real deployment showed that configuration no test could see broke every user: mock auth
in a deployment, unsigned guest tokens, no database, the wrong branch live, and end-to-end tests
passing while users saw errors. v3.0.0 makes that class of failure loud and early.

**This release is breaking** for a consumer that deploys — the production boot is stricter by
design — and it removes the never-working guest lifecycle. Upgrade with
[`MIGRATION_v2_to_v3.md`](MIGRATION_v2_to_v3.md).

### What a consumer inherits on sync

- **Deployment environment contract (ADR-050 D1/D2, Accepted).** Production refuses to boot on test-double
  auth, a missing, mis-shaped or alias-only setting, or an in-memory store, and names every violation.
  One source per setting (`SUPABASE_URL`, `NEXT_PUBLIC_COGNITO_*`); `AWS_REGION` no longer read.
- **Signed, bounded guests (ADR-050 D4).** Platform-owned HMAC-signed, namespaced guest tokens
  (`GUEST_TOKEN_SECRET`); routes opt guests in (`requireActorWithStatus … allowGuests`); a governed
  translate allowance (1–10, default 5, dual control) enforced before any paid call (migration 037,
  `GUEST_USAGE_STORE`).
- **One error contract (ADR-051 D1–D3, D5 a–e).** Every API error is `{ code, message, params }` from a
  registry and an ICU catalog (`messages/en.json`, locale negotiation); auth routes return real statuses;
  generated [`API_ERRORS.md`](API_ERRORS.md); free-text errors fail CI (now including `proxy.ts`); a
  screen-literal ratchet (287) for Sprint 7B.
- **Optional features offered only when configured (ADR-050 D3).** `platform/features`,
  `GET /api/features`, `requireFeature()` → `feature.not_configured`; durable social store required in
  production.
- **Single sign-on (TASK-101).** Cognito hosted sign-in with `state` + PKCE, `/auth/callback`, declared
  hosted domain and `SSO_PROVIDERS`; only configured providers are shown.
- **Accounts provisioned on first use (TASK-117).** The platform `users` row is created on a new user's
  first request; a missing row is no longer reported as "suspended"; new code `account.not_provisioned`.
- **Schema baseline + migration replay in CI (TASK-091).** `supabase/baseline/000_baseline.sql` builds a new
  database (the numbered chain could not); the CI job **Migration replay** applies the baseline and every
  newer migration to Postgres 17 + pgvector on every push and fails on a SQL error, a missing table or
  function, or a table without row-level security.
- **Deployed smoke test (ADR-050 D5/D6, TASK-102/105).** `scripts/deploy-smoke.mjs` checks a deployed
  address — health and the deployed commit, features, a coded refusal, a signed guest token, a real
  translation; `/api/health` reports `commit`.
- **Proxy.** A credentialed API call is no longer redirected to `/auth` without a session cookie; its 401 is
  coded.
- **Removed (TASK-111).** The session-count guest lifecycle (exports, `/api/admin/guest-config`, admin tool and
  panel) and, via migration 038, its table, four `users` columns and two config keys — it never worked.
- **Security.** Next.js 16.3.8 (critical GHSA-vcvr-r3jv-pc5j), sharp 0.35.5, brace-expansion 5.0.12, fast-uri
  3.1.8, source-map-js 1.2.2; production audit clean.

### Actions for a deploying consumer

1. Set the production settings in [MIGRATION_v2_to_v3.md](MIGRATION_v2_to_v3.md) §1 before deploying.
2. Existing database: apply 037 before deploying; apply 038 after the code without the guest lifecycle is
   live. New database: the baseline, then migrations after it.
3. Run the deployed smoke test after each deploy.

Apple and Microsoft sign-in moved to Phase 6 (TASK-112). Screen strings move to the catalog in Sprint 7B
(ADR-051 stays Proposed until then).

---

## v2.6.2 — migration 036 fix

Date: 2026-09-26

`036_governed_agent_budget.sql` (v2.5.0, ADR-048 M1) failed when applied: its `UPDATE` cast a jsonb
expression back to text on the jsonb `platform_config.value` column. The update now operates on jsonb
directly. Verified on Postgres 16: the migration seeds both governed budget keys, appends both to
`config.dual_control_keys`, and self-records. Consumers that already applied 036 successfully need no
action; consumers whose 036 failed should apply this version. Migration replay in CI is TASK-091.

---

## v2.6.1 — portable production-boot check

Date: 2026-09-26

Patch to the TASK-089 production-boot check (v2.6.0). The test drives `register()` through a
simulated production boot but did not set `NEXT_RUNTIME`, which Next.js sets to `nodejs` on a real
server. A consumer whose `instrumentation.ts` returns early outside the Node runtime (Playform's does)
therefore saw `register()` as a no-op and the check failed on sync. The simulated boot now sets
`NEXT_RUNTIME=nodejs`, so the check is faithful to a real server boot and runs unchanged against any
consumer's own instrumentation.

---

## v2.6.0 — Sprint 7: activity session durability & ownership (ADR-049)

Date: 2026-09-26

What a consumer inherits on sync:

- **Only a participant can load a session (ADR-049 D2).** `loadSession` now rejects an actor that
  is not one of the session's participants with `SessionAccessDeniedError`, before any D6 repair
  write. A session id is no longer a credential — consumers can resume sessions by id without
  writing their own ownership check.
- **Activity sessions are durable in production (ADR-049 D1).** The ADR-048 D3 fail-closed guard now
  covers `APP_STATE_STORE`: an in-memory activity state store refuses to boot in production, and
  `APP_STATE_STORE=supabase` without credentials no longer falls back to memory silently. The
  `E2E_IN_MEMORY_STORES=true` test-harness opt-out applies. **Action for production consumers:** set
  `APP_STATE_STORE=supabase` with Supabase credentials.
- **Production-boot check in PF's own gate (TASK-089)** and the **override reaudit cadence**
  (TASK-070/058) from Sprint 7 milestones 1–2.

---

## v2.5.1 — Sprint 6.5 patch: E2E opt-out for the production store guard

Date: 2026-09-25

Patch to the ADR-048 D3 production store guard (v2.5.0). The guard refuses to boot the agent
runtime on in-memory trajectory/budget stores when NODE_ENV=production — correct for a real
deployment, but an E2E harness runs the production build (Playwright's `next start` forces
NODE_ENV=production) with no Supabase provisioned, which the guard could not distinguish from a
deployment. It now honors an explicit `E2E_IN_MEMORY_STORES=true` opt-out set by the test harness;
a real deployment never sets it and still fails closed. The opt-out is logged when used.

---

## v2.5.0 — Sprint 6.5: maintenance & governance hardening

Date: 2026-09-24

A maintenance sprint — no new consumer capability, but the platform's governance and quality
gates are materially harder to regress. What a consumer inherits on sync is a stronger set of
guardrails.

### Headline changes

- **Governed agent budget & durability config (ADR-048).** Per-agent daily-cost and per-trajectory
  step caps resolve from governed config as a platform ceiling: governance may only tighten a
  per-agent default, never silently raise it, and any config-store error or non-positive value
  fails safe to that default. The durable trajectory/budget stores are now required in a production
  context — an in-memory store refuses to boot the runtime (fail-closed), the stance the Supabase
  path already took on missing creds.
- **Promotion guard (TASK-060).** CI rejects any PR into `main` that is not a real promotion source
  (staging / promote/* / hotfix/*), so `develop → main` can no longer be merged wrong-base.
- **Coverage ratchet (TASK-080).** Coverage floors ratchet with hysteresis from a committed
  baseline: a fall below fails CI, slack above baseline+margin raises the floor automatically, and
  it never auto-lowers.
- **Boundary-map conformance (TASK-064).** A conformance arm ties every config tool to an explicit
  cognition/commitment boundary, so the map and the tool roster cannot drift apart unnoticed.
- **Dependency-override hygiene (TASK-070) + audit sweep (TASK-058).** Every package.json override
  has a recorded reason and removal condition, enforced by a CI drift guard; a scheduled npm audit
  sweep surfaces advisories proactively.

See ADR-048 and docs/SECURITY_DEBT.md for detail.

---

## v2.4.0 — Sprint 6: multimodal AI (input, governed generation, safety, provenance)

Date: 2026-09-24

Multimodal lands end to end on one shared substrate: image/audio input, governed image generation, a
screening seam for both directions, and provenance / synthetic-media detection. Everything fails closed.

### Headline capabilities

- **Multimodal provider interface (ADR-044).** Image and audio enter the provider interface as content
  blocks; providers declare a per-modality capability descriptor that drives routing; an unsupported
  modality degrades to text rather than failing the turn. The content model + descriptor are the write-once
  substrate the rest of the sprint builds on.
- **Multimodal content safety (ADR-046).** One screenModality seam screens image/audio in both directions,
  fail-closed, across independent NSFW / real-person / baseline axes. CSAM and real-person sexual imagery are
  hard-refused above the tunable tier system, non-configurable. Input is screened before any model sees it.
- **Governed image generation (ADR-045).** Generation is a committed effect: draft (idempotent) -> screen ->
  risk-classify -> auto-commit low-risk at the boundary / hold high-risk for Confirm. Committed images carry a
  verifiable provenance credential; held generations enqueue in the admin approval queue.
- **Provenance & synthetic-media detection (ADR-047).** A C2PA-shaped, verifiable credential is emitted on
  every committed image; inbound media is classified for synthetic origin as a risk signal that raises the
  generation tier — never a standalone gate.

---

## v2.3.0 — Sprint 5: application-specific RAG & UGC input screening

Date: 2026-09-22

Retrieval-grounded knowledge and a screened input surface land on the platform. Both follow
the platform pattern (PF owns the loop and the isolation; the consumer supplies content and
queries), and both fail closed.

### Headline capabilities

- **Application-specific RAG (ADR-042).** A store-agnostic isolation contract with named-dimension
  scope and a knowledge-base registry: every read, write, and delete is confined to its scope, and
  a store earns trust only by passing the store-agnostic no-leak conformance kit. Two reference
  stores ship — in-memory and a durable Supabase/pgvector store — both enforcing scope in the
  platform layer (an optional Row-Level-Security backstop is documented, never depended on). A
  curator reference knowledge base is registered on the boot path; adopters copy it.
- **UGC input screening (ADR-043).** Input screening made structural (Standing Rule 11) and
  fail-closed at both enforcement points on the RAG data path — ingestion (data-poisoning) and
  query (prompt-injection) — on the provider-agnostic screenContent seam. A poisoned document
  never enters the index; a malicious query never reaches retrieval. Block, escalate, or a screen
  error all withhold; a store-agnostic conformance kit proves both points.

---

## v2.2.0 — Sprint 4: adaptive behavior & dynamic content generation frameworks

Date: 2026-09-19

Two PF-native generative frameworks land on the prompt-eval harness they gate on. Both follow
the platform pattern (PF owns the loop, the consumer supplies the functions), run on the governed
agent runtime, and fail closed.

### Headline capabilities

- **Adaptive behavior framework (ADR-036).** A consumer describes how an agent should adapt; the
  framework runs the decision on the governed runtime with a mandatory deterministic fallback,
  routes any effectful outcome through the action pipeline, and keeps adaptation to within-session
  working memory.
- **Dynamic content generation framework (ADR-037).** Generated content runs on the runtime, is
  schema-validated, and — the gap this closes — is screened by the Guardian before it can
  surface; any orchestrator error, parse failure, schema miss, or screening block falls back to the
  consumer's static template. Curator is the reference content type; durable content surfaces only
  through the governed commitment boundary.
- **Prompt-eval harness (ADR-038).** A deterministic record-replay CI gate that runs recorded
  fixtures through each prompt's own parser, with enum-exhaustive / fail-closed / boundary /
  adversarial coverage enforced; both frameworks gate on it.

Each framework ships an L21 conformance kit a consumer runs against its own implementations.

### References

ADR-036 (adaptive behavior), ADR-037 (dynamic content generation), ADR-038 (prompt-eval harness).

## v2.1.1 — patch: agent registry survives bundle duplication

Date: 2026-09-14

A patch fixing a production agent-registration defect surfaced by a downstream consumer's
end-to-end tests. No API change; consumers inherit the fix on sync.

### Fix

- **Agent registry now survives Next.js/Turbopack module duplication.** The registry held
  agents in a module-level `Map`, which Next duplicates across the instrumentation bundle and
  the route bundles — so a consumer registering agents at server startup populated one copy
  while the routes read another, empty one, and moderation failed closed. The registry is now
  backed by the same `globalThis` singleton carrier the observability layer uses.

---

## v2.1.0 — Sprint 3d: registry unification & held-action governance

Date: 2026-09-10

The first minor release on the v2 line. It ships Sprint 3d — Agent Registry Unification
(ADR-039) — and the dual-control governance surface built on it, plus a full test-coverage
remediation of the admin surface. No breaking changes; consumers inherit these on sync.

### Headline capabilities

- **Unified agent registry (ADR-039).** One registry is the single source of truth for every
  agent; a CI guard fails the build if an agent runs off the governed runtime, and the
  Guardian fails closed to escalation.
- **Escalation SLA + reaper (ADR-041).** Over-SLA escalations are swept by a permission-gated
  route and resolved to a concrete, appealable block (never "allow"); the SLA is fail-closed
  to the shortest window, and the reaper is idempotent.
- **Held-action & dual-control admin (ADR-040).** A `safety_approver` role (a safety peer that
  cannot self-escalate) makes two-person control operable without a second super_admin; a
  unified Approvals queue over both hold mechanisms; approve/reject with self-approval blocked
  server-side (even for super_admin); dual-control-keys management through the governed config
  path; and approve-by-conversation behind a mandatory confirm.
- **Admin coverage remediation.** The whole admin surface — services, routes, handlers, tool
  schemas — is now in the coverage map (no blanket ignores), with the enforced floors ratcheted
  to statements 88 / lines 90 / functions 90 / branches 76.
- **Security.** The bundled Next.js is patched to 16.3.5 and sharp to 0.35.4, clearing two
  published advisories (an unauthenticated RCE in the Next.js image-optimization path; libheif
  vulnerabilities via sharp). Consumers inherit the fix on sync.

---

## v2.0.0 — Phase 5 application framework & governed agency

Date: 2026-09-04

The first major release since v1.6.0. It brings the entire Phase 5 framework-and-governance
arc (Sprints 2–3c) to a stable, adoptable baseline: a durable agentic-workflow framework,
attested and admin-governed agent authority, and the full consumer documentation set.

**This release contains one breaking change** — agent identity moved from the rung-1
`x-agent-role` header/allowlist to attested delegation. Consumers using the old header must
migrate; see [`MIGRATION_v1_to_v2.md`](MIGRATION_v1_to_v2.md).

### Headline capabilities

- **Agent identity rung 2 — attested delegation (ADR-033).** Governed trusted-agent registry
  (owner/scope/lifecycle) + RS256 delegation tokens minted through an OAuth 2.1 / PKCE consent
  flow, verified with an on-behalf-of binding and replay defense. Two-principal check
  throughout, fail-closed. Governed token TTL (per-agent ceiling + global cap; no refresh
  tokens). Rung-1 header retired. **Breaking** — see the migration guide.
- **Per-account feature restriction (ADR-034).** Block a specific feature for a specific user,
  orthogonal to account status, fail-closed.
- **GenAI-native governance admin (ADR-035).** Administer the trusted-agent registry, the
  capability→feature map, the approval policy, and per-account blocks through the
  natural-language admin (prompt → AI plan → confirm → execute) — a reusable, vocabulary-free
  platform capability inherited by any consumer with agents.
- **Application & agentic-workflow framework (ADR-028/029/031).** Durable trajectories,
  budgets, proposals, and external effects; gated actions held and resumed rather than
  refused; rollback via compensating actions; three-valued failure (`indeterminate` never
  collapsed into success/failure).
- **AUX, gating, capability, identity stack + observability (Sprints 3/3a/3b).** The agent
  user-experience surface, the capability/gating seams, and Sentry / tracing / metrics /
  health.

### Adopter documentation (new)

A complete consumer-facing set: [`SETUP_AND_INTEGRATION.md`](SETUP_AND_INTEGRATION.md),
[`ENV_REFERENCE.md`](ENV_REFERENCE.md) (every variable, incl. the delegation keys),
[`AGENT_DELEGATION_GUIDE.md`](AGENT_DELEGATION_GUIDE.md), and
[`MIGRATION_v1_to_v2.md`](MIGRATION_v1_to_v2.md). The architecture docs (TAD,
PLATFORM_ARCHITECTURE, AGENT_ARCHITECTURE) are brought current, and a docs-integrity test now
keeps them from drifting.

### Deploy notes

- Set `DELEGATION_JWT_PUBLIC_KEY` / `DELEGATION_JWT_PRIVATE_KEY` before agents can act (see
  ENV_REFERENCE). Migrations apply on deploy. Dependency security advisories cleared (0 audit
  high, prod).

### References

ADR-028 through ADR-035; the `docs/SPRINT3C_*` design docs; the per-sprint changelog in
[`GENAI_ROADMAP.md`](GENAI_ROADMAP.md).

---

## Sprint 3c — Agent governance + identity

Date: 2026-09-02

Agent authorization becomes attested and governed end to end, plus a reusable admin surface to
run it.

### New capabilities

- **Agent identity rung 2 — attested delegation (ADR-033).** Agent authorization moves from a
  bare header/allowlist to a governed trusted-agent registry (owner / scope / lifecycle) plus
  RS256 delegation tokens. `resolveAgentIdentity` verifies a signed token (signature, expiry,
  audience, on-behalf-of binding, replay); an OAuth 2.1 / PKCE consent flow mints it. The
  two-principal check (user gate + agent gate) holds throughout, fail-closed. The rung-1
  `x-agent-role` header is retired — a signed token is the only thing that resolves an agent
  identity.
- **Governed token lifetime (ADR-033).** Delegation-token TTL is `min(requested, per-agent
ceiling, global cap)` — a per-agent ceiling in the registry, an optional capped request, and
  a global backstop. No refresh tokens; short-lived, re-minted through consent. See
  `docs/AGENT_DELEGATION_GUIDE.md` (consumer) for the developer contract and the user-absent
  long-work patterns.
- **Per-account feature restriction (ADR-034).** Block a specific feature for a specific user,
  orthogonal to account status — a surgical revocation that needs no status change. Checked in
  the account-status guard, fail-closed on a read error.
- **GenAI-native governance admin (ADR-035).** Administer the trusted-agent registry, the
  capability→feature map, the approval policy, and per-account blocks through the
  natural-language admin — prompt → AI plan → confirm → execute, not forms, with two-person
  approval on safety-tier changes. A reusable, vocabulary-free platform capability: the tools
  operate on governed config of a known shape, so any consumer with agents inherits the
  governance surface on sync.

### Deploy notes

- Set `DELEGATION_JWT_PUBLIC_KEY` (verify) and `DELEGATION_JWT_PRIVATE_KEY` (mint) before the
  release that carries delegation, or delegation is disabled (fail-closed — agents cannot act).
- Migrations apply on deploy. Consumer migrations that rewrite governed config rows (the
  trusted-agent registry, the known-features set) are idempotent.

### References

ADR-033 (agent identity), ADR-034 (per-account feature restriction), ADR-035 (governance
admin); `docs/SPRINT3C_D_IDENTITY_RUNG2_DESIGN.md`,
`docs/SPRINT3C_F_PER_ACCOUNT_RESTRICTION_DESIGN.md`,
`docs/SPRINT3C_UX_GOVERNANCE_ADMIN_DESIGN.md`.
