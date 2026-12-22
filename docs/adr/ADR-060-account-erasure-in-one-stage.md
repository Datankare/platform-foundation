# ADR-060: An Account Is Erased in One Stage, Completely, by Construction

Status: Accepted (2026-12-21 design 3c-1 v2, built 2026-12-22 — batch 56e-3c-1 v2, platform
TASK-231; Playform TASK-5033). Decision maker: the owner (design approved; O-1 answered 2026-12-21:
daily backups, 7 kept, production). Replaces the first 3c-1 design (2026-11-17), which found
personal data with a sweep over every stored document. Related: ADR-053 (tenancy), ADR-058 (the JSON
bound and its interim erasure gate, retired here as its §3 foresaw), ADR-059 (step rows: the one
locking form of a step rewrite); migration 078; `platform/auth/gdpr-deletion.ts`,
`platform/auth/user-data.ts`, `platform/auth/stored-free-text.ts`,
`platform/auth/free-text-columns.ts`.

---

## 1. Context

Erasure was already driven by closed registers held to the schema (`USER_DATA_TABLES`,
`NO_USER_DATA`, `NO_USER_DATA_COLUMNS`, the JSON columns, the audit-details kinds). Six gaps
remained: two stages 30 days apart (a soft delete, then a daily purge); other tenants' mentions
erased only after the purge; a staff member's id kept in the attribution columns of records kept for
others; an address typed into free text reached only in audit details (and not for the `value` kind
or the identity re-link's record); no watched deadline (a failing purge alerted after 5 attempts
with a backoff up to 7 days); and nothing stated about backups, logs and error reports.

## 2. Decisions

**E1 — One stage.** Every entry point calls one function,
`eraseAccount(userId, requestedBy, options)`: the account's own deletion
(`POST /api/account/delete`), the admin erasure's pipeline (`AccountErasureHandler`, which the
command bar's purge runs too), a child's consent expiry, and the job's retry. In one call it closes
the account (the two-approver floor, the record, the anonymised row, sessions ended, the app's
modules, the stores outside the database), purges it (the register in one transaction) and erases
its mentions in other tenants and its attribution across the deployment. `softDeleteUser` and
`hardPurgeUser` are internal to it (`__tests__/erasure-entry-points.test.ts` fails on any other
production caller). `ERASURE_RETENTION_DAYS` and `purgeAfterDays` are gone;
`user_deletions.purge_after` defaults to `now()` (078), and the erasures that were waiting are made
due (converted, never cleared). An account already recorded is not closed again: the call resumes
where it stopped.

**E2 — The job is a retry and a settling pass, not a stage.** `gdpr.retention-purge` runs every tick
(5 minutes; an operator may slow it to 60). `resumeErasures` calls `eraseAccount` for each erasure
not finished (its purge, or its mentions), with a backoff of 5 minutes doubling to at most an hour.
The mentions in other tenants and the attribution run in the same call, on the owner's connection
(`withOwnerTx("erasure")`): `app_tenant` cannot update the catalogue's tables, and staff act across
tenants. **Settling pass:** a request already running when the erasure began (the longest runs 300
s, `maxDuration`) could still write a row under the erased id where no foreign key stops it, so
`settleErasures` runs the register once more at least 300 s after the purge, and only then sets
`user_deletions.settled_at`: the erasure is complete. **Round 2 (review L-1): the 300 s is enforced
on any host,** not assumed from `maxDuration`: every route runs in a request scope that carries its
deadline (`REQUEST_LIFETIME_SECONDS`, `platform/tenancy/context.ts`); no transaction of a request
begins after it (`RequestLifetimeExceeded`, a 503), and the database ends one that would outlive it
(`transaction_timeout`, set in each request transaction to what is left; SQLSTATE 25P04, nothing it
wrote kept: `__tests__/db/request-lifetime.db.test.ts`). `LONGEST_REQUEST_SECONDS` is that value.

**E3 — Attribution is erased by register.** The design counted 11 attribution columns; the code has
12 (`platform_config.updated_by` too): `config_pending_approvals.requested_by` and `reviewed_by`,
`platform_config_history.changed_by`, `platform_config.updated_by`,
`tenant_config_overrides.updated_by`, `role_permissions.granted_by`,
`entitlement_groups.created_by`, `agent_approval_policy.decided_by` and `default_approver`,
`tenant_lifecycle_requests.requested_by` and `decided_by`, `tenants.status_changed_by`. They join
`USER_DATA_TABLES` (marked `deployment`) and leave `NO_USER_DATA_COLUMNS`. **Deviation, recorded:**
the design says the id becomes `'erased'`; a `uuid` column cannot hold that text, so a `uuid` column
is set to `null` and a `text` column to `'erased'` — the most conservative correct reading (the
record stands; who made it is gone; the act itself is in the audit log, whose `actor_id`/`target_id`
stay per Art. 17(3)(e)). The deletion manifest's platform row names the nine tables (078). **Round 2
(review M-1): an account's id inside JSON is erased by register too.** A platform note's
`approvedBy`, an audit-like record's `actorId` and the rest (`JSON_ACCOUNT_ID_KEYS`,
`platform/auth/json-id-fields.ts`) are kept in 15 JSON columns of 11 tables; `JSON_ID_ERASURE`
claims each, and `USER_DATA_TABLES` erases it with `jsonb_erase_id_text` on the owner's connection
(the id becomes `erased`, any key). Every other json/jsonb column is listed with its reason
(`JSON_COLUMNS_WITHOUT_ACCOUNT_IDS`; an app adds its own through
`APP_JSON_COLUMNS_WITHOUT_ACCOUNT_IDS` in `platform/auth/app-json-columns.ts`); the schema test
holds both lists to the live schema, a static scan refuses a writer that stores an id-named key the
register does not know (`__tests__/json-id-fields.test.ts`), and a plant-and-dump erases an approver
and finds their id nowhere but the security and erasure records
(`__tests__/db/json-id-erasure.db.test.ts`). 078's manifest row names twelve tables (`roles`,
`effect_ledger` and `jobs` added).

**E4 — No address is ever stored in free text.** `storedFreeText()` (and `storedFreeJson()` for a
document, keys included) replaces every address-shaped part with `[address]`: the audit sanitiser's
rule moved to `platform/auth/stored-free-text.ts`, covering the `value` kind too. The rule
(`ADDRESS_SOURCE`) is written once, in a form JavaScript and PostgreSQL read alike, and migration
078's `public.stored_free_text` / `public.stored_free_json` carry the same text
(`__tests__/db/stored-free-text.db.test.ts` holds both to one answer on the hostile corpus: mixed
case, quoted local parts, IDN, percent-encoded, JSON-escaped, HTML references, full-width signs,
inside URLs). Round 2 (reviews L-2, L-3): a package's version (`lodash@4.17.21`, `@types/node@22`)
and an address's numeric last label stay; `&#46;`, `&period;`, `%2540`, `\x40` and the like are
caught; each case is in the corpus. The free-text columns form a closed register,
`FREE_TEXT_COLUMNS` (49 columns: `effect_ledger.request` and `receipt` joined in round 2, L-7), with
every other text-like column in `NOT_FREE_TEXT_COLUMNS` with its reason; both are held to the schema
(`__tests__/db/free-text-columns.db.test.ts`). **Round 2 (review M-3): the writers' guard is per
statement, not per file** (`__tests__/free-text-writers.test.ts`, its decisions in
`__tests__/helpers/free-text-sites.ts`): each statement writing a listed column must funnel the
value written to that column in its own call (matched by parameter where it can be read), and an
exemption is a named comment on the statement, pinned per file; every column written has an address
plant through its real writer (`[plant:table.column]`, held by
`__tests__/free-text-plants.test.ts`), and removing any one funnel call fails a test (the static
guards, or the named test for the nine they cannot see). A text is funnelled before it is cut, never
after (review N-2, `__tests__/funnel-before-cut.test.ts`). The direct `audit_log` inserts (hold
expiry ×3, config approval, the reconcile, the identity re-link's record) pass through it. A held
action's input (`proposals.payload`) is rewritten at its text keys only (`HELD_INPUT_TEXT_KEYS`):
its other values run as typed when it is approved, and a setting's value may itself be an address.
Round 2 (review M-2): the operands an executor stores as free text (`display_name`, `description`,
`new_display_name`, `reason`: `HELD_OPERAND_TEXT_KEYS`, held to the executors by
`__tests__/held-operand-text.test.ts`) are funnelled when the action is held, so what is held is
what would be stored. So the design's premise — no stored document holds an address — does not hold
for a held action's other operands, and the one rewrite kept is there (built: the most conservative
reading, recorded here): `rewriteHeldAddress`, the erased account's own address anywhere in a held
action's input or effects — a whole value, a key, or inside a sentence, in any ASCII case, never
inside a longer address — becomes its id, in the close's transaction, and the purge then finds it by
its id. Round 2 does it in the build (`mapJsonText`, the same walk as the funnel's) on the rows a
byte search finds; 074's `jsonb_erase_address_text` is no longer called. Everywhere else no stored
text can hold an address, so the erasure never searches for one: `ADDRESS_REPLACEMENTS`' other four
statements (steps, audit details, review cases, session state) are retired; ids inside documents are
rewritten by the register's statements, as before. 078 converts what was stored before, once.

**E5 — A watched deadline.** `user_deletions.requested_at` (078; null on the rows before it, which
are retried but never counted overdue: review N-6 — the Erasures view says so).
`checkErasureDeadlines`, on every tick, raises `gdpr.erasure_overdue` for every erasure not complete
(`settled_at` not set) 24 hours after it was asked for, and `gdpr.erasure_overdue_escalated` at 72
hours, each naming the step it is held at (`close`, `purge`, `external`, `mentions`, `settle`).
Round 2 (review L-4): a close that fails is recorded (`close_pending`), alerted
(`gdpr.erasure_close_failed`) and retried by the job with the same backoff, so its deadline is
watched too; and readiness `json-bound` asks `public.erasure_functions_changed()` (078) for every
database function the erasure and its writers call (`jsonb_erase_id_text`, `stored_free_text`,
`stored_free_json`): missing, or not as 074 or 078 made it (its definition, owner and grants).
Completion clears both. The operators' Erasures view shows the step, when it was asked for and
whether it is past its deadline. The backoff is capped at an hour. An alert is raised on every tick
while it holds (noisy by intent: an erasure past its deadline is a legal matter).

**E6 — Stated, not hidden.** The retention register (`RETENTION_STORES`) gains the database backups
(Supabase daily physical backups, 7 kept, production; point-in-time recovery not in use: an erased
account stays in a backup taken before its erasure until it expires) and states that logs and Sentry
keep an account's id as a pseudonym (addresses are redacted by `lib/logger.ts`) for the provider's
configured period. RELEASE_NOTES and the accounts runbook say the same.

**Retired.** `ADDRESS_REPLACEMENTS` (the held actions' rewrite is `rewriteHeldAddress`, in the
build); every `jsonb_erase_address_text` call (the function stays in the database for a build before
this one); 074's interim gate (`public.erasure_functions_missing()` answers no row from 078,
`requireErasureFunctions` and `ErasureSchemaMissing` are gone, and readiness line 8 with them — the
gate also asked 076's lines 1–3, which 078's order rule now guarantees: 078 requires 077, which
requires 076); the job's "erasures refused" failure; `supabase/optional/redact_orphan_addresses.sql`
and its test.

## 3. Consequences

- An erasure completes within the request in the ordinary case; the person's own deletion answers
  only after the purge. A failure at any step is resumed by the next tick to the same end state
  (`__tests__/db/erasure-one-stage.db.test.ts`, a fault injected at each step).
- A staff member's erasure removes their id from the records they made for others, across tenants.
- Free text keeps no address: a text quoting one reads `[address]` (an app's translated text too).
  The replacement can take neighbouring characters a local part or a label may hold (a URL's path
  before the address, for instance); it never leaves the address.
- Residual, stated: a queued job's input (`jobs.payload`) is not free text — the input a job needs,
  kept 90 days, never shown, and no job is queued per person; `effect_ledger.error` is a coded
  failure. An external call's record (`effect_ledger.request`, `receipt`) is free text since round 2
  (review L-7): the call uses its input in memory; a replay returns the receipt as kept. An
  embedding is computed from the funnelled text since round 2 (review L-6). SQL assembled at run
  time and a column written only by a SQL function are outside the writers' guard (the register, the
  schema test and the plants still cover the column).
- The rule can lengthen a text (N-4): its shortest match, `a@b.cd` (6 characters), becomes
  `[address]` (9), so a text grows by at most 1.5×. An application write is at most 1 MiB compact
  (074), so a converted value is at most 1.5 MiB compact, far under the 8 MiB printed bound: 078's
  conversion cannot meet the bound, and the writers check the bound on what they store.
- **`app_tenant` keeps UPDATE on `agent_trajectory_steps.step` (review L-5; the decision ADR-059 §3
  left to this batch).** Kept: the purge's four step statements (`heldAboutStepNotes`,
  `stepFreeText`, `sessionMoveText`, `trajectorySteps`) run as `app_tenant` inside the purge's one
  transaction; revoking the right would fail every erasure. It stays bounded by the step trigger
  (128 MiB a segment) and the lock order of ADR-059 D5. To be revisited only if those statements
  move to the owner's connection; ADR-059 carries a dated note.
- The tenant's own deletion keeps its separate 30-day clock (`TENANT_PURGE_AFTER_DAYS`), a different
  decision, unchanged.

## 4. Alternatives rejected

- **A sweep that scans every stored document for an address** (the first 3c-1 design): costly, never
  complete (a new store is unseen until someone adds it), and unnecessary once no address is stored
  in free text.
- **Keeping the 30-day soft-delete period:** it delays an erasure the person asked for, and the two
  stages were the source of most of the gaps.
