/**
 * __tests__/account-deletion-docs.test.ts — the account deletion's and the two-approver floor's
 * documents say what the build does (platform TASK-232; reviews A-5, A-14, B-4, B-21, R2-B N-2,
 * R6-A Nit-2, R6-B L-2, Nit-2, Nit-5, R7-A Nit-2, R7-B Nit-1, Nit-2, Nit-7, R8-B L-2, Nit-1, Nit-5)
 *
 * @not-guard: it reads the documents it names, each for its own sentences, and scans nothing.
 *
 * What it refuses: a document, header or comment of the batch put back to a wording a build
 * review found wrong — each test names the review finding, the words that must stand, and the
 * words that must not come back.
 *
 * Each file is read flat: comment markers at a line's start dropped (` * `, `// `, `-- `), runs of
 * spaces and newlines made one space, and a Markdown table's padding collapsed, so a re-wrap or a
 * re-padded table changes nothing here, and a changed word does.
 */
import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "..");

function flat(path: string): string {
  return readFileSync(join(ROOT, path), "utf8")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:\/\*\*|\*\/|\*(?= |$)|\/\/|--)\s?/, ""))
    .join(" ")
    .replace(/\s*\|\s*/g, " | ")
    .replace(/\s+/g, " ");
}

const RUNBOOK = "docs/runbooks/accounts.md";
const ADR057 = "docs/adr/ADR-057-server-side-sessions.md";
const ADR053 = "docs/adr/ADR-053-tenancy.md";
const TASKS = "docs/TASKS.md";
const ROUTE = "app/api/account/delete/route.ts";
const M077 = "supabase/migrations/077_account_deletion_request_action.sql";
const ROLLBACK = "supabase/optional/077_rollback.sql";

describe("the account deletion's documents (TASK-232, build review round 1)", () => {
  it("the runbook finds the account by its address, never by an id the Users search cannot match (A-5, B-4)", () => {
    const runbook = flat(RUNBOOK);
    expect(runbook).toContain(
      "The alert and the record hold only ids, and the **Users** search matches an address or a name, never an id."
    );
    expect(runbook).toContain("then **Users** → search for that address");
    expect(runbook).not.toMatch(/in \*\*Users\*\* by its id/);
  });

  it("the typed address is a guard against a slip, never called a proof against the session's holder (A-14)", () => {
    expect(flat(TASKS)).toContain(
      "the typed address is no proof — whoever holds the session can read the address"
    );
    expect(flat(ADR057)).toContain(
      "a guard against a slip or a wrong account, not a proof: whoever holds the session can read the address"
    );
    expect(flat(ROUTE)).toContain(
      "it is no proof — whoever holds the session can read the address. The proof is the step-up below."
    );
    for (const doc of [TASKS, ADR057, ROUTE])
      expect(flat(doc)).not.toContain(
        "the cookie alone gets `account.delete_confirm_mismatch`"
      );
  });

  it("the route's header says its checks in the order the code runs them — global, actor, the account's own limit (B-21)", () => {
    expect(flat(ROUTE)).toContain(
      "the global rate limit (per address), a signed-in user, the deletion's own limit (DEFAULT_RULES.ACCOUNT_DELETE by the identity's subject"
    );
    expect(flat(ROUTE)).not.toMatch(/rate limits \(global; per account\) → actor/);
  });

  it("the irreversible-routes register says where a second person stands: the single sign-on request (B-21)", () => {
    const reason = flat("__tests__/irreversible-routes.test.ts");
    expect(reason).toContain(
      "no second person stands between a user who proves themselves and the erasure they ask for. A single sign-on session cannot prove presence here, so its deletion is only recorded as a request"
    );
    expect(reason).not.toContain(
      "no second person may stand between a user and the erasure"
    );
  });

  it("the alert's list of what raises it names the deletion request (B-21)", () => {
    expect(flat("platform/observability/alert.ts")).toMatch(
      /Raised for: .*a person's request that their account be deleted, which staff answer \(`account\.deletion_requested`, TASK-232\)/
    );
  });
});

describe("the account page's comments (TASK-232, build review round 3)", () => {
  it("the account page claims no guard it lacks: a reload's late answer is ignored by React, not guarded (R3-A Nit-7)", () => {
    const page = flat("app/account/AccountClient.tsx");
    expect(page).toContain(
      "a reload's answer that comes after the page is gone sets state nothing shows (React ignores it) — no guard claims more (review R3-A Nit-7)"
    );
    expect(page).not.toMatch(/the page left[^.]*(?:covered|guarded)/);
  });
});

describe("the rate-limit register (TASK-232, build review round 2)", () => {
  it("AUTH_LOGIN is counted by address and by identity — the deletion's password check by the subject (R2-B N-2)", () => {
    const adr = flat("docs/adr/ADR-052-rate-limiting.md");
    expect(adr).toContain("| `AUTH_LOGIN` | 10 / 15 min | address; identity |");
    expect(adr).toContain(
      "by identity (the subject): every step-up of a signed-in account — the MFA routes, the account deletion's password check"
    );
    expect(flat("platform/rate-limit/README.md")).toContain(
      "| `AUTH_LOGIN` | 10 / 15 min | address; identity, for a signed-in step-up |"
    );
  });
});

describe("the two-approver floor's documents (TASK-232, build review rounds 6–9)", () => {
  it("the floor's paths are named by function, never by a line number that goes stale (R6-B Nit-1)", () => {
    const tasks = readFileSync(join(ROOT, TASKS), "utf8");
    const start = tasks.indexOf("**The two-approver floor's paths**");
    const end = tasks.indexOf("**Design check**", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const paths = tasks.slice(start, end);
    expect(paths).toContain(
      "named by function,\nnot line, so they stay right as the files change"
    );
    expect(paths).toContain("`platform/tenancy/admin.ts`");
    expect(paths).not.toMatch(/\.tsx?:\d+/);
  });

  it("one connection per deletion is said for a shared deployment too, as the code now does it (R6-B L-2)", () => {
    expect(flat("docs/RELEASE_NOTES.md")).toContain(
      "an account deletion uses one database connection, also at `DATABASE_POOL_MAX=1` and in a shared deployment"
    );
    expect(flat(ADR057)).toContain(
      "the floor never asks for a second pooled connection while it holds its lock, in a single-tenant and a shared deployment alike"
    );
  });

  it("the lock order is said as the code takes it — the floor's lock before catalog rows, a preview's read-only look-ups included (R6-A Nit-2, R7-B Nit-7)", () => {
    const adr = flat(ADR057);
    expect(adr).toContain(
      "on every path the application has — the floor's lock, then catalog rows (a catalog change, by the command bar or the entitlements route, takes the floor's lock before its role or group row), then account rows"
    );
    expect(adr).toContain(
      "read-only look-ups included (a role or group read before the change), so in a shared deployment a command-bar preview of a catalog change waits while an approver's erasure is under way"
    );
    expect(adr).not.toMatch(/one lock order \(floor lock, then rows\)/);
  });

  it("the runbook counts what the query counts — an entitlement without an end date, never a 'live' one (R6-B Nit-2)", () => {
    const runbook = flat(RUNBOOK);
    expect(runbook).toContain(
      "by role, inherited role or an entitlement without an end date"
    );
    expect(runbook).not.toMatch(/\blive\*{0,2} entitlement/);
  });

  it("ADR-057's floor heading names every round it holds, and a group turned on takes the lock (R6-B Nit-5, R7-B Nit-2)", () => {
    const adr = flat(ADR057);
    expect(adr).toContain(
      "**The two-approver floor (TASK-232, the owner's decision of 2026-11-21; batch 56e-3c-2 rounds 4–9).**"
    );
    expect(adr).toContain("except a catalog change, which always takes it");
    const tasks = flat(TASKS);
    expect(tasks).toContain(
      "a catalog change (a group turned on too) always takes the floor's lock"
    );
    expect(tasks).not.toContain("a grant too");
    expect(tasks).not.toContain("a grant included");
  });

  it("the staff reading's doc says a reading without the floor's flags is refused, never taken as its permissions (R7-A Nit-2)", () => {
    const doc = flat("platform/admin/eligible-approvers.ts");
    expect(doc).toContain("Absent: the floor refuses the reading (it fails closed");
    expect(doc).not.toContain("taken as `permissions`");
  });

  it("077's header and its rollback say what the rollback removes: the record, the five functions and their index (R7-B Nit-1, R8-B Nit-1)", () => {
    expect(flat(ROLLBACK)).toContain(
      "What this removes is 077's record, the five functions it added (the two-approver floor's readings) and their index"
    );
    expect(flat(M077)).toContain(
      "supabase/optional/077_rollback.sql removes this migration's record, its five functions and its index"
    );
    expect(flat("__tests__/db/migration-077.db.test.ts")).toContain(
      "supabase/optional/077_rollback.sql removes 077's record, the five functions and their index"
    );
    for (const doc of [M077, ROLLBACK, "__tests__/db/migration-077.db.test.ts"]) {
      expect(flat(doc)).not.toContain("removes only this migration's record");
      expect(flat(doc)).not.toContain("removes only 077's record");
      expect(flat(doc)).not.toContain("077's record and nothing else");
    }
  });

  it("what crosses tenants is said exactly — per other active tenant its id and two counts (R8-B L-2)", () => {
    expect(flat(M077)).toContain(
      "per other active tenant its id and two counts; never an account, a permission or a list of staff"
    );
    expect(flat(ADR053)).toContain(
      "answers, per active tenant other than the caller's, its **id and two numbers**"
    );
    expect(flat("docs/MIGRATION_v5_to_v6.md")).toMatch(/its id and two counts/);
    expect(flat(ADR057)).toContain("per other active workspace its id and two counts");
    for (const doc of [M077, ADR053, ADR057])
      expect(flat(doc)).not.toMatch(/No account, no permission, no list/);
  });

  it("ADR-053 A13 names three owner-rights functions without a tenant argument, and says the lock bounds use, not identity (R8-B Nit-5)", () => {
    const a13 = flat(ADR053);
    expect(a13).toContain("077 makes three that do not, each bounded instead");
    expect(a13).toContain("`public.erasure_floor_missing()` reads only the catalogue");
    expect(a13).toContain(
      "but it is not a credential: any `app_tenant` session able to run SQL of its choosing can take the key and be answered"
    );
    expect(a13).not.toContain("077's two are the one exception");
  });
});
