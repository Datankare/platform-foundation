/**
 * @jest-environment node
 */
/**
 * __tests__/db/erasure-one-stage.db.test.ts — an account's erasure in one call, resumed by the tick
 * after any failure, settled, and watched against its deadline (platform TASK-231, ADR-060 E1, E2,
 * E5; DESIGN §4 proofs 2 and 4)
 *
 * - One call (eraseAccount) erases: the account's row is gone, its erasure recorded purged, its
 *   mentions and its attribution in another tenant erased — no 30-day period.
 * - A failure injected at each step — the purge's statements, an app module's purge, a store
 * outside
 *   the database, the pass over other tenants, the settling pass — leaves the erasure recorded and
 *   not complete; the tick (resumeErasures, settleErasures) then brings it to the SAME end state as
 *   a run with no failure.
 * - The deadline (checkErasureDeadlines) on an injected clock, never slept: 24 hours raises
 *   gdpr.erasure_overdue naming the step, 72 escalates, completion clears both.
 * - Abuse: an administrator of tenant A cannot erase an account of tenant B (nothing of B changes);
 *   the two-approver floor refuses the erasure of a tenant's second-last approver through the same
 *   call.
 */

const FAULTS: RegExp[] = [];
jest.mock("@/platform/data", () => {
  const actual = jest.requireActual(
    "@/platform/data"
  ) as typeof import("@/platform/data");
  const faulty = (tx: import("@/platform/data").Tx): import("@/platform/data").Tx => ({
    tenantId: tx.tenantId,
    async query(text: string, values?: unknown[]) {
      const faults =
        (globalThis as { __oneStageFaults?: RegExp[] }).__oneStageFaults ?? [];
      if (faults.some((f) => f.test(text))) throw new Error("injected fault");
      return tx.query(text, values) as never;
    },
  });
  return {
    ...actual,
    withTenantTx: <T>(fn: (tx: import("@/platform/data").Tx) => Promise<T>) =>
      actual.withTenantTx((tx) => fn(faulty(tx))),
    withOwnerTx: <T>(
      purpose: Parameters<typeof actual.withOwnerTx>[0],
      fn: (tx: import("@/platform/data").Tx) => Promise<T>
    ) => actual.withOwnerTx(purpose, (tx) => fn(faulty(tx))),
  };
});
(globalThis as { __oneStageFaults?: RegExp[] }).__oneStageFaults = FAULTS;

const mockAlerts: { name: string; count?: number; tags?: Record<string, string> }[] = [];
jest.mock("@/platform/observability/alert", () => ({
  raiseAlert: (a: { name: string; count?: number }) => mockAlerts.push(a),
}));
jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { Client } from "pg";
import {
  checkErasureDeadlines,
  ERASURE_DEADLINE_ALERTS,
  eraseAccount,
  registerDeletionModule,
  resumeErasures,
  settleErasures,
} from "@/platform/auth/gdpr-deletion";
import { runWithTenant } from "@/platform/tenancy/context";
import {
  registerExternalErasure,
  resetExternalErasures,
} from "@/platform/gdpr/external-erasure";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  DB_ENABLED,
  type TestTenant,
} from "../helpers/db";

let owner: Client;
let t: TestTenant;
let b: TestTenant;
const failingModuleFor = new Set<string>();
const externalDownFor = new Set<string>();

const one = async (text: string, values: unknown[] = []) =>
  (await owner.query(text, values)).rows[0];
const LATER = () => new Date(Date.now() + 10 * 60_000);

/** The end state an erasure must reach, read as the owner. */
async function endState(user: string) {
  const d = await one(
    `select purged_at is not null as purged, mentions_erased_at is not null as mentions,
            settled_at is not null as settled, requested_at is not null as requested
       from user_deletions where user_id = $1::uuid`,
    [user]
  );
  const { live } = await one(
    "select count(*)::int as live from users where id = $1::uuid",
    [user]
  );
  const { attributed } = await one(
    "select count(*)::int as attributed from tenants where status_changed_by = $1::text",
    [user]
  );
  const { mentioned } = await one(
    "select count(*)::int as mentioned from audit_log where tenant_id = $2::uuid and details::text ~* $1::text",
    [user, b.id]
  );
  return { ...d, live, attributed, mentioned };
}
const COMPLETE = {
  purged: true,
  mentions: true,
  settled: true,
  requested: true,
  live: 0,
  attributed: 0,
  mentioned: 0,
};

/** An account with a mention in tenant B and its id on tenant B's standing. */
async function account(name: string): Promise<string> {
  const user = await t.user(name);
  await owner.query(
    `insert into audit_log (tenant_id, action, details) values ($1::uuid, 'admin_action', jsonb_build_object('about', $2::text))`,
    [b.id, user]
  );
  await owner.query("update tenants set status_changed_by = $2 where id = $1::uuid", [
    b.id,
    user,
  ]);
  return user;
}

/** The job's tick, on an injected clock for the settling pass (never slept). */
async function tick(): Promise<void> {
  await owner.query(
    "update user_deletions set purge_retry_at = null where purged_at is null"
  );
  await t.run(() => resumeErasures("job:test", 100));
  await t.run(() => settleErasures("job:test", 100, undefined, LATER()));
}

if (DB_ENABLED) {
  beforeAll(async () => {
    await connectTestDatabase();
    owner = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
    await owner.connect();
    t = await createTestTenant();
    b = await createTestTenant();
    registerDeletionModule({
      moduleName: "one-stage-app",
      description: "an app's own table, failing for some accounts",
      tables: [],
      softDelete: async () => ({ success: true }),
      hardPurge: async (id) =>
        failingModuleFor.has(id)
          ? { success: false, error: "app table down" }
          : { success: true },
    });
    registerExternalErasure({
      name: "identity-provider",
      holds: "the sign-in identity (a test double)",
      async erase(subject) {
        return externalDownFor.has(subject.userId)
          ? { done: false, error: "down" }
          : { done: true };
      },
    });
  });
  afterAll(async () => {
    resetExternalErasures();
    await dropTestTenants();
    await owner?.end();
    await disconnectTestDatabase();
  });
  beforeEach(() => {
    FAULTS.length = 0;
    failingModuleFor.clear();
    externalDownFor.clear();
    mockAlerts.length = 0;
  });
}

dbDescribe("ADR-060 E1: one call erases the account, here and in other tenants", () => {
  it("no 30-day period: gone in the call; the settling pass completes it", async () => {
    const user = await account("clean");
    const r = await t.run(() => eraseAccount(user, user));
    expect(r).toMatchObject({
      recorded: true,
      purged: true,
      mentionsErased: true,
      pending: [],
    });
    expect(await endState(user)).toEqual({ ...COMPLETE, settled: false });
    // The settling pass waits SETTLE_AFTER_SECONDS: not before (clock injected), then once.
    expect(
      (await t.run(() => settleErasures("job:test", 100, undefined, new Date()))).settled
    ).toBe(0);
    await t.run(() => settleErasures("job:test", 100, undefined, LATER()));
    expect(await endState(user)).toEqual(COMPLETE);
  });

  it("the single tenancy mode: the same one call reaches the same end state (DESIGN §4 proof 2)", async () => {
    const user = await account("single-mode");
    const single = <T>(fn: () => Promise<T>) =>
      runWithTenant({ tenantId: t.id, mode: "single" }, fn);
    const r = await single(() => eraseAccount(user, user));
    expect(r).toMatchObject({ recorded: true, purged: true, mentionsErased: true });
    await single(() => settleErasures("job:test", 100, undefined, LATER()));
    expect(await endState(user)).toEqual(COMPLETE);
  });

  it("called again for an erased account: nothing is closed again, nothing fails", async () => {
    const user = await account("twice");
    await t.run(() => eraseAccount(user, user));
    const again = await t.run(() => eraseAccount(user, user));
    expect(again).toMatchObject({ recorded: true, purged: true, mentionsErased: true });
    expect(again.closed).toBeUndefined();
  });
});

dbDescribe(
  "ADR-060 E2: a failure at each step, resumed by the tick to the same end state [hostile:store-down]",
  () => {
    it.each([
      ["the purge's statements", "none", /^\s*delete from user_devices/i],
      ["an app module's purge", "module", null],
      ["a store outside the database", "external", null],
      ["the pass over other tenants", "none", /update tenants set status_changed_by/i],
    ] as const)("%s", async (_label, inject, fault) => {
      const user = await account(`fault-${_label.length}`);
      if (inject === "module") failingModuleFor.add(user);
      if (inject === "external") externalDownFor.add(user);
      if (fault) FAULTS.push(fault);
      const r = await t.run(() => eraseAccount(user, user));
      expect(r.recorded).toBe(true);
      expect(r.pending.length).toBeGreaterThan(0);
      const mid = await endState(user);
      expect(mid).not.toEqual(COMPLETE);
      // Resumed: the fault gone, the next tick (and the one after, for the settling pass).
      FAULTS.length = 0;
      failingModuleFor.clear();
      externalDownFor.clear();
      await owner.query(
        `update user_deletions set external_erasures = (select coalesce(jsonb_object_agg(k, v - 'retryAt'), '{}'::jsonb) from jsonb_each(external_erasures) e(k, v)) where user_id = $1::uuid`,
        [user]
      );
      await tick();
      await tick();
      expect(await endState(user)).toEqual(COMPLETE);
    });

    it("the close itself (review L-4): recorded pending, alerted, counted by the deadline, closed and completed by the tick", async () => {
      const user = await account("close-fault");
      FAULTS.push(/^\s*update users\s+set email = null/i);
      const r = await t.run(() => eraseAccount(user, user));
      expect(r.recorded).toBe(false);
      expect(mockAlerts.map((a) => a.name)).toContain("gdpr.erasure_close_failed");
      const pending = await one(
        `select close_pending, purge_after = 'infinity' as never_due, requested_by, requested_at,
                last_purge_error, purge_attempts
           from user_deletions where user_id = $1::uuid`,
        [user]
      );
      expect(pending).toMatchObject({
        close_pending: true,
        never_due: true,
        requested_by: user,
        last_purge_error: "close",
        purge_attempts: 1,
      });
      expect(
        (await one("select deleted_at from users where id = $1::uuid", [user])).deleted_at
      ).toBeNull();
      const h = (n: number) =>
        new Date(new Date(pending.requested_at).getTime() + n * 3_600_000);
      expect(await t.run(() => checkErasureDeadlines(h(25)))).toMatchObject({
        byStep: expect.objectContaining({ close: 1 }),
      });
      // A second failed attempt counts, and backs off.
      await owner.query(
        "update user_deletions set purge_retry_at = null where user_id = $1::uuid",
        [user]
      );
      await t.run(() => resumeErasures("job:test", 100));
      expect(
        (
          await one(
            "select purge_attempts from user_deletions where user_id = $1::uuid",
            [user]
          )
        ).purge_attempts
      ).toBe(2);
      FAULTS.length = 0;
      await tick();
      await tick();
      expect(await endState(user)).toEqual(COMPLETE);
      // Who asked stays who asked, not the job that retried it.
      expect(
        await one(
          "select requested_by, close_pending from user_deletions where user_id = $1::uuid",
          [user]
        )
      ).toEqual({ requested_by: user, close_pending: false });
    });

    it("the settling pass: a failure is retried at the next tick", async () => {
      const user = await account("settle-fault");
      await t.run(() => eraseAccount(user, user));
      FAULTS.push(/update user_deletions set settled_at/i);
      const first = await t.run(() =>
        settleErasures("job:test", 100, undefined, LATER())
      );
      expect(first.failed).toBeGreaterThanOrEqual(1);
      expect((await endState(user)).settled).toBe(false);
      FAULTS.length = 0;
      await tick();
      expect(await endState(user)).toEqual(COMPLETE);
    });
  }
);

dbDescribe("ADR-060 E5: the deadline, on an injected clock", () => {
  it("24 h raises gdpr.erasure_overdue naming the step, 72 h escalates, completion clears both", async () => {
    const user = await account("deadline");
    failingModuleFor.add(user);
    await t.run(() => eraseAccount(user, user));
    const { at } = await one(
      "select requested_at as at from user_deletions where user_id = $1::uuid",
      [user]
    );
    const h = (n: number) => new Date(new Date(at).getTime() + n * 3_600_000);

    mockAlerts.length = 0;
    expect((await t.run(() => checkErasureDeadlines(h(23)))).overdue).toBe(0);
    expect(mockAlerts).toEqual([]);

    const day = await t.run(() => checkErasureDeadlines(h(25)));
    expect(day).toMatchObject({ overdue: 1, escalated: 0, byStep: { purge: 1 } });
    expect(mockAlerts.map((a) => a.name)).toEqual([ERASURE_DEADLINE_ALERTS.overdue]);
    expect(mockAlerts[0].tags).toEqual({ steps: "purge" });

    mockAlerts.length = 0;
    const late = await t.run(() => checkErasureDeadlines(h(73)));
    expect(late).toMatchObject({ overdue: 1, escalated: 1 });
    expect(mockAlerts.map((a) => a.name)).toEqual([
      ERASURE_DEADLINE_ALERTS.overdue,
      ERASURE_DEADLINE_ALERTS.escalated,
    ]);

    failingModuleFor.clear();
    await tick();
    await tick();
    mockAlerts.length = 0;
    expect(await t.run(() => checkErasureDeadlines(h(80)))).toMatchObject({
      overdue: 0,
      escalated: 0,
    });
    expect(mockAlerts).toEqual([]);
  });
});

dbDescribe("review N-6: an erasure recorded before 078 (no requested_at)", () => {
  it("is never counted overdue, and is still retried to completion", async () => {
    const user = await account("before-078");
    failingModuleFor.add(user);
    await t.run(() => eraseAccount(user, user));
    await owner.query(
      "update user_deletions set requested_at = null where user_id = $1::uuid",
      [user]
    );
    const far = new Date(Date.now() + 365 * 24 * 3_600_000);
    const before = (await t.run(() => checkErasureDeadlines(far))).overdue;
    mockAlerts.length = 0;
    // Its own row adds nothing: the count is the other rows' (none of them is this one).
    const { n } = await one(
      "select count(*)::int as n from user_deletions where tenant_id = $1::uuid and settled_at is null and requested_at is not null",
      [t.id]
    );
    expect(before).toBe(n);
    failingModuleFor.clear();
    await tick();
    await tick();
    expect(await endState(user)).toEqual({ ...COMPLETE, requested: false });
  });
});

dbDescribe("abuse per role through the one call [hostile:role]", () => {
  it("an administrator of tenant A cannot erase tenant B's account: nothing of B changes", async () => {
    const victim = await b.user("victim");
    const admin = await t.user("admin-a", "safety_approver");
    const r = await t.run(() => eraseAccount(victim, admin));
    expect(r).toMatchObject({ recorded: false, purged: false });
    const { live } = await one(
      "select count(*)::int as live from users where id = $1::uuid and deleted_at is null",
      [victim]
    );
    expect(live).toBe(1);
    const { recorded } = await one(
      "select count(*)::int as recorded from user_deletions where user_id = $1::uuid",
      [victim]
    );
    expect(recorded).toBe(0);
  });

  it("the floor: a tenant's second-last approver is not erased, by any entry point's call", async () => {
    const f = await createTestTenant();
    const a1 = await f.user("ap1", "safety_approver");
    await f.user("ap2", "safety_approver");
    const r = await f.run(() => eraseAccount(a1, a1));
    expect(r.recorded).toBe(false);
    expect(r.closed?.floor).toBeDefined();
    const { live } = await one(
      "select count(*)::int as live from users where id = $1::uuid and deleted_at is null",
      [a1]
    );
    expect(live).toBe(1);
  });
});
