# ADR-057: Server-Side Sessions — the Browser Holds No Token

Status: Accepted (2026-11-12, batch S9 of the sweep, TASK-214). Decision maker: Raman Sud — the three choices marked **Owner's decision (2026-11-12)** below were put to the owner and confirmed on that date.
Related: ADR-012 (authentication), ADR-033 (agent identity), ADR-050 (guests), ADR-051 (coded errors), ADR-052 (rate limiting), ADR-053 (tenancy), ADR-056 (jobs, readiness); `docs/SECURITY_DEBT.md` SEC-016 (closed here) and SEC-018 (what remains); register item N-30. `platform/auth/session*.ts`, `platform/auth/request-origin.ts`, `platform/auth/middleware.ts`, `proxy.ts`, migration 070.

---

## 1. Context

Until this decision a signed-in browser held the identity provider's access token in `localStorage` (`pf_access_token`) and sent it as `Authorization: Bearer` on every call; the refresh token was in an httpOnly cookie for the auth routes. Any script that ran in the page — an XSS, a malicious extension, a compromised dependency — could read the access token, take it elsewhere, and use it until it expired. Worse, a Cognito access token from a native sign-in always carries the `aws.cognito.signin.user.admin` scope, so the thief could call Cognito's own user API with it (`SetUserMFAPreference`, `ChangePassword`, `UpdateUserAttributes`, …) and go round the step-up the app's routes require (SEC-016, TASK-194 finding C1).

Two facts about Cognito constrain the answer, both checked against AWS's documentation on 2026-11-12:

- Tokens from `InitiateAuth` / `AdminInitiateAuth` always carry the single scope `aws.cognito.signin.user.admin`; scopes can be chosen only for the managed-login (OAuth) flow. (Amazon Cognito Developer Guide, "Scopes, M2M, and resource servers"; API reference, `InitiateAuth`.)
- Enrolling a TOTP factor (`AssociateSoftwareToken`, `VerifySoftwareToken`) has no IAM-signed `Admin*` form: it takes the user's access token or a challenge session. (API reference, `AssociateSoftwareToken`.)

## 2. Decisions

**D1 — The session lives on the server; the browser holds an opaque id.** (Backend-for-frontend.) Sign-in creates a row in `auth_sessions` (migration 070; tenant-owned, forced row-level security, read and written only through the data layer) and sets one cookie: `__Host-pf_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain`. The id is 32 random bytes (256 bits); the table stores only its SHA-256, so a read of the table yields nothing a browser could present. No token is in page script's reach: not in storage, not in a script-readable cookie, not in any response body. Outside production builds the cookie is `pf_session` without `Secure` (a `__Host-` cookie cannot be set over plain `http://localhost`); a production build always uses the `__Host-` name. Without a database the store is in memory; a production process without a database refuses to start sessions (only the E2E harness, on its own host, may run so). The page learns who is signed in from `GET /api/auth/session` — once per page load, and every 30 seconds for a staff tab. That read is counted for the session its cookie names (`AUTH_SESSION_STATUS`, 120 a minute; ADR-052), not for the address: an office or a school is many signed-in people behind one address, and a per-address count would refuse some of them on an ordinary morning. A first read the server cannot answer for the moment (a limit, an error, the network) is asked again twice, briefly, before the page concludes it is signed out.

- _`SameSite=Lax`, not `Strict` (**Owner's decision, 2026-11-12**)._ RFC 10017 §6.1.3.2 and the OWASP Session Management Cheat Sheet prefer `Strict` and ask that a deviation be justified: with `Strict`, a signed-in user who follows a link from an email or another site (a verification link, a shared item, the return from an SSO provider) arrives without the cookie and is shown the sign-in page. `Lax` sends the cookie on top-level `GET` navigations only; no `GET` in the platform changes state (`__tests__/api-route-auth.test.ts` and the route fixtures), and D4 does not rest on `SameSite`.

**D2 — The provider's tokens are sealed at rest, behind one module.** `platform/auth/session-vault.ts` is the only code that seals, opens or hands out a provider token (`__tests__/session-token-confinement.test.ts`). Tokens are encrypted with AES-256-GCM before they reach the database, under a key derived (HKDF-SHA-256) from `SESSION_ENCRYPTION_KEY`; the session's id hash is bound in as associated data, so a sealed value copied to another row does not open. `SESSION_ENCRYPTION_KEY_PREVIOUS` still opens what the old key sealed, and each such session is sealed again under the current key at its next renewal: rotation signs nobody out, and the previous key is removed once the longest absolute lifetime has passed. Setting a new key without the previous one is the emergency lever — every session then fails to open and ends at its next request. A value that opens under no key ends its session (`unreadable`). The key is required wherever a real auth provider is configured.

**D3 — Renewal is the server's, and one renewal wins.** When the held access token is within 60 seconds of expiry the server exchanges the refresh token (`renewSession`) and stores the result by compare-and-set on `token_version`; concurrent requests in one process share one exchange, and across processes the loser re-reads the winner's tokens. A provider that _refuses_ the refresh token ends the session (`provider_refused`) — as RFC 10017 §6.1.2.3 asks, the session does not outlive its refresh token; a provider that _cannot answer_ is a 503, not a sign-out.

**D4 — Forgery: three defences, each for what the others do not cover.**

1. **`SameSite=Lax` + `__Host-`** — the browser does not attach the cookie to another site's `POST`, and no sibling subdomain can set or overwrite it. _Not sufficient alone:_ `SameSite` is scoped to the registrable domain, so a sibling subdomain is "same-site"; older browsers and some embedded web views apply it differently (OWASP CSRF Prevention Cheat Sheet: "useful as a defense-in-depth control but it does not replace a proper CSRF defense").
2. **Origin check** — a state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`) whose `Origin` (or, absent that, `Referer`) names another origin is refused `403 auth.csrf_failed`; in `proxy.ts` for every API route (this is the defence of the routes that have no session yet: sign-in, sign-up, a guest's start — "login CSRF"), and again in the session check. _Not sufficient alone:_ a request may carry neither header, and a missing header is not evidence of the same origin.
3. **Per-session token** (synchronizer pattern) — every session has a random token, returned only by `GET /api/auth/session` (which another origin cannot read) and sent back in the `x-csrf-token` header on every state-changing request; compared in constant time. A header, not a cookie or form field: a cross-site form cannot set one, and it is not stored anywhere script-readable beyond the page's memory. _Not sufficient alone:_ it protects only requests that already have a session.

A state-changing request with a session must pass 2 (not "cross") **and** 3. The request's own origin is read from the forwarded host and scheme when present; a caller can set those headers, but a forging page cannot (a browser sends no custom header cross-site without a preflight the app never grants), so a forged request can only ever look more foreign, never less (`platform/auth/request-origin.ts`). None of this survives a script running in the page (an XSS can make same-origin requests with the token): that is what the content-security policy (SEC-001, SEC-017) is for, and RFC 10017 §5.1.4 names it as the attack a backend-for-frontend still leaves — the attacker can act through the victim's browser while the page is open, but can no longer take a credential away.

**D5 — Lifetimes are governed settings with safe bounds (Owner's decision, 2026-11-12).** Safety tier, operator-only, clamped in code as well as in the row:

| Audience                           | Idle       | Absolute | Setting                                      |
| ---------------------------------- | ---------- | -------- | -------------------------------------------- |
| Signed-in user                     | 7 days     | 30 days  | `auth.session.user_{idle,absolute}_seconds`  |
| Staff (holds any staff permission) | 30 minutes | 12 hours | `auth.session.staff_{idle,absolute}_seconds` |
| Guest                              | —          | 24 hours | `auth.session.guest_absolute_seconds`        |

Bounds: idle 15 minutes to 30 days; absolute 1 hour to 90 days. Both are enforced on the server at every request; an expired session's row is ended, not merely ignored. The audience is read from the caller's current permissions at each request (permissions that cannot be read are treated as staff — the shorter limits). The staff values follow the OWASP Session Management Cheat Sheet's ranges for low-risk and office applications; the user values are longer than it suggests, by the owner's choice for a consumer app, and an operator can shorten them to the cheat sheet's without a deploy. A staff member is warned two minutes before an idle sign-out and can stay signed in without leaving the page or losing a half-filled form (`components/auth/SessionIdleWarning.tsx`; the status poll does not itself count as use).

**D6 — A session's id changes when its authority does, and ends when its owner's standing does.** A new id on every sign-in (an id presented before sign-in is never adopted: fixation) and on a change of second factor; the old row is ended (`rotated`). Sign-out ends the row first — the record, not the provider, is what refuses the id afterwards — then revokes the refresh token at the provider (`RevokeToken`). `POST /api/auth/sign-out-everywhere` ends every session of the user and calls `AdminUserGlobalSignOut`. Every session of an account is ended when its password is reset, its role or tenant role changes, it is banned or suspended, or it is erased (`password_changed`, `role_changed`, `account_restricted`, `account_erased`). Ended rows are kept 45 days (governed, 31–400) for the record of why, then deleted by the retention job.

**D6a — The browser signs out only when the server has (TASK-219, 2026-11-15).** Every state-changing request the page sends — a screen's through `apiFetch`, the auth context's own (sign out, sign out everywhere, stay signed in) through `sessionChange` — waits for the page's read of its session when one is under way, sends the session's forgery token, and, refused `auth.csrf_failed`, reads the session again and sends once more with its current token (`__tests__/session-change-requests.test.ts` refuses any other; the legacy move, which has no session yet, is listed with why). A sign-out is claimed only when the server ended the session (2xx; 401: already ended) or a fresh read finds none; otherwise the page stays signed in and says so (`SignOutFailedNotice`, with "Sign out again"), and no screen goes to sign-in. Before, the context sent the token only if its read had already answered and forgot the session whatever the server said: the console's Sign out, clicked while that read was still under way, was refused 403 and the page showed sign-in over a live session and cookie (Playform's Deploy smoke run 43722206512) — on a shared computer, the next person's reload signed them back in.

**D7 — The server keeps the Cognito-scoped token; the browser never sees it; everything that can be done with the IAM key is (Owner's decision, 2026-11-12 — "option A").** SSO sign-ins no longer request `aws.cognito.signin.user.admin` when the administrative key is configured. Native sign-ins cannot drop it (§1), so the token stays sealed on the server and is used for exactly one purpose — enrolling a TOTP factor (§1: `AssociateSoftwareToken`, `VerifySoftwareToken`, and the `SetUserMFAPreference` that completes the enrolment). A single sign-on session, whose token no longer has the scope, is told so (`auth.mfa_sso_managed`): Cognito applies no factor of its own to a federated sign-in. Verifying a session's user, sign-out everywhere and removing a factor use the IAM-signed `AdminGetUser`, `AdminUserGlobalSignOut` and `AdminSetUserMFAPreference`. The IAM policy grows by the last two (`docs/TENANCY_OPERATIONS.md` §3.3); until the owner adds them, sign-in keeps working, sign-out everywhere ends every session in its record and revokes each refresh token but reports `providerSignedOut: false`, removing a factor answers a coded 503, and readiness reports `sessions` not ready and names the missing action. What remains is recorded as SEC-018. The alternative of moving native sign-in to the managed-login flow, so that no token anywhere carries the scope ("option C"), is not built; because every token use is behind the vault, adopting it later changes that module and the provider, not the routes.

**D8 — A user route accepts only the cookie session (Owner's decision, 2026-11-12).** `requireAuth`, `requireActor`, `requireAdmin` and `optionalAuth` never read an `Authorization` header. A bearer credential is a machine's: after this batch exactly these read one — the jobs tick (`POST /api/internal/jobs/tick`, `CRON_SECRET`: a scheduler has no browser) and, in an app that has agents, the agent routes that take an agent's delegation token or client credential (an agent is not a browser, and its credential is issued to it, scoped and revocable — ADR-033). `proxy.ts` lets a request with a bearer through to its route without a cookie for those. The list is a register (`client-credential-register.json`, `bearerReaders`), and `__tests__/user-route-credentials.test.ts` fails when any other file reads the header.

**D9 — Signed-in users are moved, not signed out.** On its first load after the deploy the page deletes `pf_access_token`, `pf_refresh_token` and `pf_user` from storage without reading them, and calls `POST /api/auth/session/migrate` once: the legacy httpOnly refresh cookie (MAC-checked as before; same-origin only) is exchanged at the provider and becomes a server-side session. The token that was in storage is never sent or trusted. A browser whose refresh cookie is missing, forged, or refused signs in again; guests start a new guest session. `REFRESH_COOKIE_KEY` is now needed only to verify those legacy cookies and can be removed 30 days after the deploy (the refresh token's lifetime).

**D10 — It cannot quietly come back.** Guards with self-tests: no client code reads or writes a credential in `localStorage`, `sessionStorage` or `document.cookie`, and no route answers one in a body (`__tests__/no-client-tokens.test.ts`, with the register of what is allowed); no user route reads a bearer (`user-route-credentials`); no code outside the vault opens a sealed token (`session-token-confinement`).

**Step-up for deletion (TASK-232, 2026-11-17; batch 56e-3c-2).** A session alone never deletes its
account. `POST /api/account/delete` asks for the account's own address typed — a guard against a
slip or a wrong account, not a proof: whoever holds the session can read the address — then chooses
its path from how the session signed in (`auth_sessions.method`), never from the body. A password
session proves the person is present with the same step-up a change of second factor uses
(`confirmStepUp`, `allowPasswordOnly`): the password and, when a factor is enrolled, its current
code, checked by the identity provider in a fresh challenge; a wrong proof is a failed sign-in
(`purpose: account_delete`), and the tries are counted in the credential bucket every step-up shares
(`AUTH_LOGIN` by the identity's subject), spent only by a request that goes on to the provider — an
address typo or a request is counted in the deletion's own limit (`ACCOUNT_DELETE`). An approver's
own deletion that would leave fewer than two erasure approvers is refused
(`account.delete_last_approver`): dual control keeps its two people (the two-approver floor, below).
A single sign-on session cannot prove presence here — a forced re-authentication travels through the
browser, where its `prompt=login` can be removed, and the identity provider does not pass the
upstream provider's own sign-in time on (review CC2-1) — so its deletion is only recorded (audit
`account_deletion_requested` for every request, alert `account.deletion_requested` for the first in
24 hours, 202) and staff carry it out through the dual-controlled admin erasure after confirming
with the person (`docs/runbooks/accounts.md`). A browser that has saved the password of an account
without two-step verification hands it to whoever is at it; two-step verification, a code from
another device, is what covers that case.

**The two-approver floor (TASK-232, the owner's decision of 2026-11-21; batch 56e-3c-2 rounds
4–9).** An erasure is dual-controlled under the strict rule of 2026-11-07: two different people who
each hold `admin_purge_user_data` and the admin area, in good standing — the requester and a
different approver; nobody approves the erasure of their own account. One platform rule keeps that
possible: **no change may take a tenant from two or more lasting eligible approvers to fewer than
two, or lower a tenant that already has fewer.** A tenant's count is its own staff in good standing,
plus — in a shared deployment — the other active tenants' operators (`platform_operate`) who hold
the approval's permissions, since they may decide its holds
(`platform/admin/eligible-approvers.ts`). The tenants weighed are every active tenant, one whose
members have no staff of their own included (its erasures rely on the operators alone). ONE reading
counts them before a change and after it, on every path: staff of active tenants only
(`countedState`). One guard, `keepApproverFloor(tx, change, write)`
(`platform/admin/erasure-approvers.ts`), runs inside the transaction of every path that can take an
approver away: an account's own deletion and any erasure (`softDeleteUser`), a role change
(`assignUserRole`: the Users screen, the command bar, an operator making a tenant's administrator),
a role's permissions removed or a role deleted, an entitlement group turned on or off or its
permissions changed, an entitlement revoked or given again with an earlier or past expiry, a
suspension or ban (the moderation Sentinel, which never restricts; a ban carried to a new address),
an overturn that restores a restriction still in force, a tenant suspended or deleted. A change that
touches no approver runs at once and takes no lock — except a catalog change, which always takes it
(it can make anyone an approver); an account that leaves is read once more with its row locked, so
one promoted meanwhile takes the floor's lock after all. Otherwise the guard takes the floor's
advisory lock — the tenant's in a single-tenant deployment, one key for the whole deployment in a
shared one — reads who approves again under it, and decides: before the write for an account that
leaves, after it (undone by a savepoint) for a change of what accounts hold. There is one lock
order: the floor's lock, then rows (`withFloorOrder` for a path that locks a user row before it
decides). The refusals are `account.delete_last_approver` (the account's own deletion) and
`approvals.approver_floor` (every other path), each saying how many approvers would remain, whether
other workspaces' operators were counted, and whether the workspace that would fall short is the
person's own or another. A single sign-on member who approves erasures and asks for deletion is
recorded and alerted all the same (`handover`): the erasure waits until staff give a second person
the permission. An erasure records its `account_deleted` attempt in its own transaction, on its one
connection — a refused one leaves no record, any other failure is recorded after it.

Approvers are counted by what cannot lapse on its own (R6): a role, an inherited role, or an
entitlement without an end date. One whose approval rests on an entitlement that expires still
approves while it lasts but is never counted toward the two — an expiry writes nothing that could be
refused, so it can never be what takes a workspace below the floor. A catalog change (a role or an
entitlement group gaining or losing the permission, a group turned on or off) always takes the
floor's lock; and under the lock every account counted is settled first — its row held for share,
which waits for a change of it already under way (a member's own deletion that a catalog change has
just made an approver) — so a count never includes an account whose leaving is in flight, and that
account, approving, waits for the floor's lock in turn.

What the floor guarantees (rounds 7–9): no change the application makes commits with an active
workspace going from two or more lasting approvers to fewer than two, or lowers one already below
two — two such changes at once included. They meet in one lock order on every path the application
has — the floor's lock, then catalog rows (a catalog change, by the command bar or the entitlements
route, takes the floor's lock before its role or group row), then account rows — so two of them end
in the floor's answer, not a deadlock (each catalog path is tested against a demotion and a grant
held in that order, Postgres's deadlock count unchanged). Who counts — a lasting approver, a lasting
operator — is decided once, by 077's `erasure_floor_lasting()`, which the staff read returns and the
floor takes as it is; every staff read first asks 077's `erasure_floor_missing()` and refuses, in
every mode, while any of its functions is not as 077 made it, so a changed rule is never counted
with — and every change the floor guards is refused meanwhile, a member's too (the floor reads
staff before it knows whether the change touches an approver), as is every dual-controlled request
(review R9-B L-1). An approver's permission running out, its operator status included, can never
take a workspace below two lasting approvers, since none of the counted approvals depends on an end
date; operator readiness names a workspace whose count is below two by the same count. The floor's
every reading — other tenants' included, through 077's `erasure_floor_counts()`, which answers only
per other active workspace its id and two counts (its lasting approvers, and how many are
operators), and only to a transaction holding the floor's deployment lock (ADR-053 A13: a bound on
use, not a credential) — runs on the connection of the transaction that holds its lock: the floor
never asks for a second pooled connection while it holds its lock, in a single-tenant and a shared
deployment alike, and an account's deletion uses one pooled connection in all (its `account_deleted`
attempt included).

By design: a change made in the SQL Editor bypasses the application (the owner's own access); a
workspace that never had two approvers is not given them (readiness reports it,
`dual-control-readiness.ts`); the floor keeps an erasure possible and cannot make one happen (an
approver's single sign-on request waits for the hand-over); a password deletion refused at the floor
is said before the step-up, so an approver spends no credential try on it (its words are neutral);
in a shared deployment the floor's lock is one for the deployment, so approver changes of different
workspaces wait for each other (members never take it); every command-bar catalog transaction
(`catalogTx`) takes the floor's lock first, its read-only look-ups included (a role or group read
before the change), so in a shared deployment a command-bar preview of a catalog change waits while
an approver's erasure is under way; and the advisory reading said before an approver's own deletion
or an erasure request (`previewApproverFloor`) takes the same lock in a shared deployment, in its
own short transaction, since 077's readings answer only its holder.

## 3. Alternatives considered

- **Keep the token in the browser, in memory only** (no storage). Removes theft at rest, not theft by a running script, and signs the user out on every reload unless a refresh cookie re-mints it — which is this design without its benefits. RFC 10017 §8.4, §6.3.4: "not recommended for business applications".
- **Token-mediating backend** (the server holds the refresh token and hands the page a short access token). RFC 10017 §6.2: the access token is still exposed to script, and here it carries the Cognito scope. Rejected.
- **Stateless encrypted cookie holding the tokens.** No table, but no server-side revocation: a banned or erased user's cookie works until it expires, and "sign out everywhere" cannot exist. Cognito's tokens also approach the 4 KB cookie limit. Rejected for the revocation requirement.
- **Double-submit cookie instead of a per-session token.** Needs no server state, but a sibling subdomain that can set cookies defeats the naive form, and the signed form needs a secret per session anyway — the session row already holds one. Rejected.
- **Fetch-metadata (`Sec-Fetch-Site`) alone.** Good signal, not sent by every client, and the OWASP cheat sheet requires the origin-header fallback regardless; the origin check covers the same ground.
- **Sessions in the cache (Redis) instead of Postgres.** Faster reads, but the cache is optional in a deployment, is not under row-level security, and loses revocations on eviction. One indexed primary-key read per request is affordable; rejected.
- **Managed login for every sign-in ("option C").** Removes the scoped token entirely, at the cost of replacing the app's own sign-in, sign-up, challenge and recovery screens with Cognito's and re-testing every journey. Deferred by the owner (D7).
- **The floor on self-deletion only, with readiness reporting the rest (round 3).** Simple, but a
  demotion, a suspension or an admin erasure of the second-to-last approver went unchecked, and two
  such changes at once were not serialised with a deletion (reviews R3-A L-4, R3-B L-1).
- **A lock per tenant in a shared deployment.** Cheaper, but other tenants count a tenant's
  operators: two approvers of different tenants leaving at once took different locks and both passed
  (review R3-B M-1). One deployment-wide lock is taken only by changes that touch an approver, which
  are rare.
- **A database constraint or trigger.** It would also cover the SQL Editor, but the count depends on
  roles, inherited roles, entitlements and their expiry, account standing and (shared) other
  tenants, which a per-row trigger would recompute on every write to five tables under row-level
  security that hides other tenants; the application guard reads exactly what the approval reads.
- **Refusing at approval time only.** The erasure would be requested, held and then refused or
  approved into a tenant without approvers; the floor refuses the change that removes the approver,
  where the person making it can hand the permission over first.

## 4. Consequences

- A script in the page can no longer take a credential away; it can still act as the user while it runs (D4). SEC-016's stated threat is closed; SEC-018 records the server-held scoped token.
- Every authenticated request reads one row (and writes it at most once a minute). Sessions can be listed, counted and ended by subject; staff sessions are short.
- New required secret wherever real auth is configured: `SESSION_ENCRYPTION_KEY`. Two more IAM actions. `REFRESH_COOKIE_KEY` becomes temporary.
- API clients that sent a user's bearer token must use the cookie session (in the repository: the E2E suites, the smoke test, the monkey and an app's live journeys, each through one helper; the k6 load scripts send no credential today — TASK-046, whose way to authenticate is now a cookie session). Agents keep their own credentials.
- Sign-out no longer fails when the provider cannot revoke: the session is ended in its record, and the refresh token expires on its own.
- The challenge handles of a sign-in in progress (`mfaSession`, `challengeSession`) still pass through the page: they are Cognito's short-lived handles for one step of one sign-in, not session credentials, and cannot be used without the password or code that step asks for.

## 4a. Note of 2026-11-22 — a server read through a page (platform TASK-235, R2; corrected in R3,

R4)

The guard behind D1 (`__tests__/no-client-tokens.test.ts`) treats every page and component, and
everything they import, as code that runs in the browser. A server component page that reads server
data at render (Playform's home page reads the audio offer) would pull the whole server into that
scope. One exception is made, and it is a change to a security guard: a page listed in
`client-credential-register.json` `serverReads` may import ONE named module whose imports are not
followed into the client scope.

What the page passes to a client component is serialized into the page, so the value, not the
module's code and not its declared type, is what must hold no credential. TypeScript's object types
are not exact — an object built in a variable, a spread of an `object`, `any` or a cast carries
extra properties under a plain-looking type (reviews R2-A NF-1 / R2-B M1 showed a secret crossing
with the R2 type check green) — so the boundary is enforced at run time:

- **the boundary**: every use of a registered export in the page is
  `toClientPlain(await read(…), [the registered keys])` (`platform/security/client-plain.ts`),
  written out at the call with exactly the entry's keys — no variable, spread or other path from the
  module's value to a prop. `toClientPlain` builds a new frozen object holding only the listed keys,
  each a boolean or a finite number (anything else becomes `null`), and nested plain objects only
  under keys listed with their own children; a getter is never called, and a class instance, a
  Promise, an array or a prototype carries nothing across. `__tests__/client-plain.test.ts` runs
  every probe of both reviews against it and checks the serialized result holds none of the secret.
- **the boundary is a binding, not a name (R4, review R3-A H-1)**: the type checker resolves each
  call's callee — the registered read's and the projection's, aliases followed — so a page-local
  look-alike (a const, a parameter, a destructured local, an inner function) is not it; and no
  production file other than `client-plain.ts` may declare, import as or export a `toClientPlain` of
  its own.
- **only strings in, only the projection out (R4, R3-A M-1)**: a registered read may be called only
  with arguments the checker types as string, number, boolean, `null` or `undefined` — no object the
  module could write into and no function it could call back.
- **one importer (R4, R3-A L-2)**: a server-read module is imported at run time only by the page
  that registers it — no second page, no wrapper, no re-exporting entry (type-only imports emit
  nothing and are allowed).

Further layers, each enforced by the guard with a planted self-test
(`__tests__/helpers/server-read.ts`):

- the page is `app/**/page.tsx` and not a `"use client"` file, and still imports the module (a stale
  entry fails), by name, only the registered exports;
- the module starts with `import "server-only"` (a client import fails the build), lives under
  `platform/` or `lib/` but not `platform/auth/`, passes no other module's exports on, and its own
  text passes the client-body scan;
- each registered export's **declared** return type, read by the TypeScript checker, is a tree of
  booleans, numbers, `null` and plain objects whose keys are exactly the registered ones, none named
  like a token or a credential. This checks the declaration only; it is not what keeps a value out
  of the page — the projection is.

**R6 (reviews R5-A H-1, M-1 to M-4, L-1 to L-3): the outcome is the proof, the guards are layers.**
Five rounds found holes in the static guards — the last a `.tsx` twin that Turbopack (which tries
`.tsx` before `.ts`) bundled while the compiler, and so every guard, read the `.ts`. The primary
proof is now the shipped artefact itself: `scripts/canary-build-check.mjs` (run by
`__tests__/canary-build.test.ts`, in every `npm test`, in R6; from R7B by `npm run test:canary`, its
own step once per pipeline) builds the app with `next build` with a random canary in every
secret-bearing setting, scans `.next/static`, and renders `/` and every page with a registered
server read in both tenancy modes — any canary in a client chunk, the HTML or the RSC payload fails.
The guards stay as further layers, widened: one spelling is one file for the compiler and Turbopack
alike (no source twins, no `x/index.*` beside `x.*`, no tracked symlinks, no string-named imports or
exports, no wildcard ambient modules; `__tests__/module-identity-guard.test.ts` also holds
Turbopack's extension order equal to the compiler's for every production module); the scope is every
tracked source (the root, `games/` and JavaScript included); the server-read modules are derived and
checked against this register; the read takes only the two header values — no cast, `!`, `satisfies`
or `any` behind them — and is called straight in the page's component, outside any `try`, and never
throws (it logs and answers nothing offered).

**R7 (reviews R6-A H-1 split, M-1, M-2, L-1 to L-3; R6-B M2, L1 to L3): what the canary covers,
exactly.** It builds with a canary in every setting the app's code reads (a setting read but neither
canaried nor listed as not secret, with its reason, fails it), scans `.next/static` and the
prerendered output (`.next/server/app` and `pages`: `.html`, `.rsc`, segment `.rsc`, `.body`,
`.meta`), and renders through the standalone server — with a canary in every setting the harness
boots with — the HTML and RSC payload of `/`, of every page with a registered server read and of a
planted page, each as the page itself and anonymously, in both tenancy modes. It plants, every run,
a force-static route returning a build-time setting and a page rendering a runtime-only one, and
fails unless it finds both. R7B: it scans what the standalone server prints too, and a third plant
(a runtime-only setting the planted page logs) must be found there, so it fails unless it finds all
three. **It does not cover** other pages and route handlers, metadata routes, response headers and
cookies, or encoded forms of a secret (it matches each canary's exact text): by the owner's decision
of 2026-11-23 those are the repository-wide leak check, its own batch, designed problem-first and
landed before this promotion. The guards gain: a package.json in the source tree whose entry fields
name different files, and a `.json` (or other file) sharing a module's or a directory index's
spelling, are refused, and the canary's build holds `turbopackResolve`'s model to what Turbopack
loads for both cases and a `.tsx` twin; G11 counts by shape, not spelling; the read's arguments are
a string literal, null or a header read, directly or through a const — no helper call, whose body
could return anything typed as a string.

## 5. Credits

- **"OAuth 2.0 for Browser-Based Applications"**, RFC 10017 / BCP 212 — A. Parecki, P. De Ryck, D. Waite (IETF, August 2026): the backend-for-frontend pattern (§6.1), its cookie requirements (§6.1.3.2), CSRF requirement (§6.1.3.3), session lifetime tied to the refresh token (§6.1.2.3), browser storage analysis (§8) and the residual threat (§5.1.4). Text read 2026-11-12.
- **"Session Management Cheat Sheet"** — OWASP Cheat Sheet Series (OWASP Foundation and its contributors): identifier entropy, cookie attributes, renewal of the id after any privilege change, idle and absolute timeouts enforced on the server, no credentials in web storage. Read 2026-11-12.
- **"Cross-Site Request Forgery Prevention Cheat Sheet"** — OWASP Cheat Sheet Series (OWASP Foundation and its contributors): the synchronizer token in a custom header, `SameSite` as defence in depth with its limits, verifying the origin with standard headers, the `__Host-` prefix, login CSRF. Read 2026-11-12.
- **Amazon Cognito Developer Guide and API Reference** (Amazon Web Services): "Scopes, M2M, and resource servers"; `InitiateAuth`; `AssociateSoftwareToken`; `AdminUserGlobalSignOut`; `AdminSetUserMFAPreference`; `RevokeToken`. Read 2026-11-12.
- AES-GCM as in NIST SP 800-38D (M. Dworkin); HKDF as in RFC 5869 (H. Krawczyk, P. Eronen).
