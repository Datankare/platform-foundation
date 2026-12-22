/**
 * @jest-environment node
 */
/**
 * __tests__/db/approver-floor.db.test.ts — the two-approver floor on Postgres: never fewer than two
 * people who can approve an erasure, whatever changes the roles (TASK-232; the owner's decision of
 * 2026-11-21; reviews R3-B M-1, L-1, L-2, N-3, N-4, R3-A L-1–L-4)
 *
 * platform/admin/erasure-approvers.ts keepApproverFloor, as the application runs it, through the
 * real paths: an account's own deletion (softDeleteUser), a demotion (assignUserRole), an
 * entitlement revoked (revokeEntitlement), a catalog change (the command bar's underApproverFloor),
 * a tenant suspended (suspendTenant), an operator's "make admin" (makeTenantAdmin), an entitlement
 * given again with a past expiry (grantEntitlement). The races are deterministic: the first change
 * is held inside its transaction (a gate) until the second is seen waiting on the floor's advisory
 * lock (pg_locks, its own key) or on a row — or has finished without waiting, which is the defect
 * the test then reports — never timing luck; a member's change runs only once the floor's lock is
 * seen held, and must finish without queuing on it (reviews R3-B N-4, R4-A L-4, R4-B N2). Round 5:
 * one count before and after (a suspended tenant's operators never count), every active workspace
 * weighed, a member promoted while it leaves, one lock order (a real erasure and a demotion of the
 * same account: never a deadlock).
 *
 * hostile:role a member's change never takes the lock; a safety approver and an entitlement holder
 *   count as a super admin does (by permission); a suspended tenant's operators stop counting
 * hostile:self the account leaving is never counted among those left
 * hostile:store-down 077's rule replaced (its readiness names it): every staff read refuses, in
 *   both modes (R8-B M-1); a database that fails is in approver-floor.test.ts
 *
 * @not-guard: it reads migration 077 to paste it again after replacing one of its functions, and
 *   scans nothing.
 * hostile:id-spelling the leaving account named in upper case is still itself
 *   (approver-floor.test.ts)
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req-test",
}));
/**
 * Holds an erasure inside its transaction once the floor has passed — its attempt recorded, the
 * account's row not yet locked: right after the erasure's record of its attempt (the gate that
 * stood here before is retired: TASK-231, ADR-060).
 */
const mockHold: { gate?: Promise<void>; arrived: number } = { arrived: 0 };
jest.mock("@/platform/auth/audit", () => {
  const actual = jest.requireActual("@/platform/auth/audit");
  return {
    ...actual,
    audited: (
      entry: { action?: string },
      act: (attempt: () => Promise<void>) => Promise<unknown>,
      options?: unknown
    ) =>
      actual.audited(
        entry,
        entry.action === "account_deleted"
          ? (attempt: () => Promise<void>) =>
              act(async () => {
                await attempt();
                if (mockHold.gate) {
                  mockHold.arrived++;
                  await mockHold.gate;
                }
              })
          : act,
        options
      ),
  };
});

import { randomUUID } from "node:crypto";
import { withOwnerTx, withTenantTx } from "@/platform/data";
import { runWithTenant, type TenantContext } from "@/platform/tenancy/context";
import { softDeleteUser } from "@/platform/auth/gdpr-deletion";
import { assignUserRole } from "@/platform/auth/role-assignment";
import { grantEntitlement, revokeEntitlement } from "@/platform/auth/entitlements";
import { makeTenantAdmin, suspendTenant } from "@/platform/tenancy/admin";
import { underApproverFloor } from "@/app/api/admin/ai/handlers/shared";
import { handleSetEntitlementGroupActive } from "@/app/api/admin/ai/handlers/entitlements";
import {
  ApproverFloorRefused,
  keepApproverFloor,
} from "@/platform/admin/erasure-approvers";
import type { VerifiedAdmin } from "@/platform/auth/role-governance";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";
import {
  entered,
  holdsAdvisoryLock,
  RACE_TEST_MS,
  until,
  waitsOnAdvisoryLock,
  waitsOnRowLock,
} from "../helpers/lock-wait";

const owner = <R extends Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  withOwnerTx("tenant-lifecycle", (tx) => tx.query<R>(sql, values));
/** A count read on the owner's connection (the race tests' lock watch). */
const count = async (sql: string, values: unknown[]) =>
  (await owner<{ n: number }>(sql, values)).rows[0]?.n ?? 0;

const closed = async (id: string) =>
  (
    await owner<{ c: boolean }>(
      "select deleted_at is not null as c from users where id = $1::uuid",
      [id]
    )
  ).rows[0]?.c === true;
const roleOf = async (id: string) =>
  (
    await owner<{ name: string }>(
      "select r.name from users u join roles r on r.id = u.role_id where u.id = $1::uuid",
      [id]
    )
  ).rows[0]?.name;

/** An admin the role rules allow everything (never one of the staff counted). */
const ACTOR: VerifiedAdmin = {
  userId: randomUUID(),
  sub: `actor-${randomUUID()}`,
  roleName: "super_admin",
  permissions: ["*"],
};

/** A promise and the function that settles it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

/** An entitlement group granting `codes`, removed (with its grants) by the returned function. */
async function group(
  codes: readonly string[]
): Promise<{ id: string; drop: () => Promise<void> }> {
  const id = randomUUID();
  await owner(
    "insert into entitlement_groups (id, code, display_name, is_active) values ($1::uuid, $2, $2, true)",
    [id, `floor-${id.slice(0, 8)}`]
  );
  await owner(
    `insert into entitlement_permissions (entitlement_group_id, permission_id)
     select $1::uuid, p.id from permissions p where p.code = any($2::text[])`,
    [id, codes]
  );
  return {
    id,
    drop: async () => {
      await owner("delete from user_entitlements where entitlement_group_id = $1::uuid", [
        id,
      ]);
      await owner(
        "delete from entitlement_permissions where entitlement_group_id = $1::uuid",
        [id]
      );
      await owner("delete from entitlement_groups where id = $1::uuid", [id]);
    },
  };
}
const ERASURE = ["admin_purge_user_data", "can_access_admin"];
const holding = (tenant: string, user: string, g: string) =>
  owner(
    "insert into user_entitlements (tenant_id, user_id, entitlement_group_id) values ($1::uuid, $2::uuid, $3::uuid)",
    [tenant, user, g]
  );

/**
 * Another transaction holding the floor's lock `key` until `release()`: returned once the lock is
 * seen granted in pg_locks — checked, never assumed (review R4-A L-4).
 */
async function floorLockHeld(
  run: <T>(fn: () => Promise<T>) => Promise<T>,
  key: string
): Promise<{ release: () => Promise<void> }> {
  const held = gate();
  const inside = gate();
  const holder = run(() =>
    withTenantTx(async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      inside.open();
      await held.wait;
    })
  );
  try {
    await entered(inside.wait, "the floor's lock taken by its holder", holder);
    expect(await holdsAdvisoryLock(count, key)).toBe(true);
  } catch (err) {
    held.open();
    await holder.catch(() => undefined);
    throw err;
  }
  return {
    release: async () => {
      held.open();
      await holder;
    },
  };
}

const leave = (id: string) => async () => {
  await owner("update users set deleted_at = now() where id = $1::uuid", [id]);
};

dbDescribe("the two-approver floor, on Postgres", () => {
  let defaultRole: string;

  beforeAll(async () => {
    await connectTestDatabase();
    defaultRole = (
      await owner<{ name: string }>("select name from roles where is_default limit 1")
    ).rows[0]!.name;
  });
  afterEach(dropTestTenants);
  afterAll(disconnectTestDatabase);

  describe("a single-tenant deployment", () => {
    let t: TestTenant;
    let ctx: TenantContext;
    const as = <T>(fn: () => Promise<T>) => runWithTenant(ctx, fn);
    beforeEach(async () => {
      t = await createTestTenant();
      ctx = Object.freeze({ tenantId: t.id, mode: "single" as const });
    });

    it("a refused deletion closes nothing and leaves no account_deleted record (R3-B N-3) [hostile:self]", async () => {
      const a = await t.user("a", "safety_approver");
      await t.user("b", "safety_approver");
      const result = await as(() => softDeleteUser(a, a));
      expect(result).toMatchObject({
        success: false,
        floor: { left: 1, counted: "tenant" },
      });
      expect(await closed(a)).toBe(false);
      const records = await owner<{ n: number }>(
        "select count(*)::int as n from audit_log where action = 'account_deleted' and target_id = $1::uuid",
        [a]
      );
      expect(records.rows[0]?.n).toBe(0);
    });

    it("the only approver: refused, left 0", async () => {
      const a = await t.user("a", "safety_approver");
      expect(await as(() => softDeleteUser(a, a))).toMatchObject({ floor: { left: 0 } });
    });

    it("a demotion at the floor: refused, the role unchanged (R3-B L-1)", async () => {
      await t.user("a", "safety_approver");
      const b = await t.user("b", "safety_approver");
      const outcome = await as(() =>
        withTenantTx((tx) => assignUserRole(tx, ACTOR, b, { name: defaultRole }))
      );
      expect(outcome).toMatchObject({
        kind: "approver_floor",
        left: 1,
        counted: "tenant",
      });
      expect(await roleOf(b)).toBe("safety_approver");
    });

    it(
      "a demotion above the floor goes through; a member's role change takes no lock [hostile:role]",
      async () => {
        await t.user("a", "safety_approver");
        await t.user("b", "safety_approver");
        const c = await t.user("c", "safety_approver");
        const m = await t.user("m");
        expect(
          await as(() =>
            withTenantTx((tx) => assignUserRole(tx, ACTOR, c, { name: defaultRole }))
          )
        ).toMatchObject({ kind: "changed" });
        // The floor's lock seen held by another transaction: the member's change finishes without
        // ever queuing on it (decided by state, bounded and named; reviews R4-A L-4, R4-B N2).
        const key = `erasure_approvers:${t.id.toLowerCase()}`;
        const lock = await floorLockHeld(as, key);
        let waited: boolean;
        const member = as(() =>
          withTenantTx((tx) => assignUserRole(tx, ACTOR, m, { name: "moderator" }))
        );
        try {
          waited = await waitsOnAdvisoryLock(
            count,
            key,
            member,
            "the member's role change"
          );
        } finally {
          await lock.release();
        }
        expect(waited).toBe(false);
        expect(await member).toMatchObject({ kind: "changed" });
      },
      RACE_TEST_MS
    );

    it(
      "a member's own deletion never waits for the floor's lock (R3-A L-3, R3-B L-2) [hostile:role]",
      async () => {
        await t.user("a", "safety_approver");
        await t.user("b", "safety_approver");
        const m = await t.user("m");
        const key = `erasure_approvers:${t.id.toLowerCase()}`;
        const lock = await floorLockHeld(as, key);
        let waited: boolean;
        const deletion = as(() => softDeleteUser(m, m));
        try {
          waited = await waitsOnAdvisoryLock(
            count,
            key,
            deletion,
            "the member's deletion"
          );
        } finally {
          await lock.release();
        }
        expect(waited).toBe(false);
        expect(await deletion).toMatchObject({ success: true });
      },
      RACE_TEST_MS
    );

    it(
      "a self-deletion and a demotion at once, three approvers: exactly one goes through (deterministic) [hostile:race]",
      async () => {
        const a = await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        const held = gate();
        const inside = gate();
        // a leaves: passes the floor (3 → 2), then is held inside its transaction, lock taken.
        const deletion = as(() =>
          withTenantTx((tx) =>
            keepApproverFloor(tx, { affected: [a], how: "leaves" }, async () => {
              inside.open();
              await held.wait;
              await tx.query("update users set deleted_at = now() where id = $1::uuid", [
                a,
              ]);
            })
          )
        );
        let waited: boolean;
        let demotion: Promise<unknown> = Promise.resolve();
        try {
          await entered(inside.wait, "the self-deletion held inside the floor", deletion);
          demotion = as(() =>
            withTenantTx((tx) => assignUserRole(tx, ACTOR, b, { name: defaultRole }))
          );
          // The demotion must wait on the floor's lock; one that finishes first is the defect.
          waited = await waitsOnAdvisoryLock(
            count,
            `erasure_approvers:${t.id.toLowerCase()}`,
            demotion,
            "the demotion"
          );
        } finally {
          held.open();
        }
        await deletion;
        expect(waited).toBe(true);
        expect(await demotion).toMatchObject({ kind: "approver_floor", left: 1 });
        expect(await closed(a)).toBe(true);
        expect(await roleOf(b)).toBe("safety_approver");
      },
      RACE_TEST_MS
    );

    it(
      "an approver's real erasure and a demotion of the same approver at once: one lock order — clean answers, never a deadlock (R4-A L-3, R4-B L-2) [hostile:race]",
      async () => {
        const a = await t.user("a", "safety_approver");
        await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        // a's own deletion, held inside its transaction: the floor's lock taken, a's row not yet.
        let release: () => void = () => undefined;
        mockHold.gate = new Promise<void>((r) => (release = r));
        mockHold.arrived = 0;
        const deletion = as(() => softDeleteUser(a, a));
        let waited: boolean;
        let demotion: Promise<unknown> = Promise.resolve();
        try {
          await until(
            () => mockHold.arrived >= 1,
            "a's erasure held inside the floor",
            deletion
          );
          demotion = as(() =>
            withTenantTx((tx) => assignUserRole(tx, ACTOR, a, { name: defaultRole }))
          );
          // The demotion waits for the floor's lock — before a's row (the inverse order
          // deadlocked).
          waited = await waitsOnAdvisoryLock(
            count,
            `erasure_approvers:${t.id.toLowerCase()}`,
            demotion,
            "the demotion of a"
          );
        } finally {
          mockHold.gate = undefined;
          release();
        }
        expect(waited).toBe(true);
        expect(await deletion).toMatchObject({ success: true });
        // Then a is gone: the demotion finds no such account — an answer, not 40P01.
        await expect(demotion).resolves.toMatchObject({ kind: "not_found" });
        expect(await closed(a)).toBe(true);
      },
      RACE_TEST_MS
    );

    it(
      "a catalog grant racing a member's own deletion and another approver's: serialised in one order — the floor holds, never a deadlock (R6) [hostile:race]",
      async () => {
        const x = await t.user("x", "safety_approver");
        await t.user("y", "safety_approver");
        const m = await t.user("m");
        // g grants the erasure's permissions, held by m, still off: m is a member.
        const g = await group(ERASURE);
        await owner(
          "update entitlement_groups set is_active = false where id = $1::uuid",
          [g.id]
        );
        await holding(t.id, m, g.id);
        const key = `erasure_approvers:${t.id.toLowerCase()}`;
        let release: () => void = () => undefined;
        mockHold.gate = new Promise<void>((r) => (release = r));
        mockHold.arrived = 0;
        // m's own deletion: decided as a member, its row held, stopped inside its transaction.
        const deletion = as(() => softDeleteUser(m, m));
        let grant: Promise<unknown> = Promise.resolve();
        let xLeaves: Promise<unknown> = Promise.resolve();
        let grantWaited = false;
        let xWaited = false;
        try {
          await until(() => mockHold.arrived >= 1, "m's deletion held inside", deletion);
          // The grant — the command bar turning g on — takes the floor's lock and waits for m's row
          // before it counts.
          grant = as(() =>
            handleSetEntitlementGroupActive({ group_id: g.id, is_active: true }, ACTOR)
          );
          grantWaited = await waitsOnRowLock(count, grant, "the catalog grant");
          // x's own deletion waits for the floor's lock the grant holds.
          xLeaves = as(() => softDeleteUser(x, x));
          xWaited = await waitsOnAdvisoryLock(count, key, xLeaves, "x's deletion");
        } finally {
          mockHold.gate = undefined;
          release();
        }
        try {
          expect(grantWaited).toBe(true);
          expect(xWaited).toBe(true);
          expect(await deletion).toMatchObject({ success: true });
          expect(await grant).toMatchObject({ success: true });
          // m is gone before anyone counted it: x and y are the two, and x may not leave.
          expect(await xLeaves).toMatchObject({ floor: { left: 1, counted: "tenant" } });
          expect(await closed(m)).toBe(true);
          expect(await closed(x)).toBe(false);
        } finally {
          await g.drop();
        }
      },
      RACE_TEST_MS
    );

    it(
      "a member promoted while it deletes its account: read again with its row held, it takes the floor's lock and is refused at two (R4-A L-1) [hostile:race]",
      async () => {
        await t.user("a", "safety_approver");
        const m = await t.user("m");
        // The promotion, held inside its transaction after its write: m approves, not yet
        // committed.
        const held = gate();
        const inside = gate();
        const promotion = as(() =>
          withTenantTx(async (tx) => {
            const r = await assignUserRole(tx, ACTOR, m, { name: "safety_approver" });
            inside.open();
            await held.wait;
            return r;
          })
        );
        let waited: boolean;
        let deletion: Promise<unknown> = Promise.resolve();
        try {
          await entered(inside.wait, "the promotion held after its write", promotion);
          // m's deletion: its first read sees a member (uncommitted promotion); its row lock waits.
          deletion = as(() => softDeleteUser(m, m));
          waited = await waitsOnRowLock(count, deletion, "m's deletion");
        } finally {
          held.open();
        }
        expect(waited).toBe(true);
        expect(await promotion).toMatchObject({ kind: "changed" });
        // Read again with its row held, m approves: the floor's lock, and two would become one.
        expect(await deletion).toMatchObject({ floor: { left: 1, counted: "tenant" } });
        expect(await closed(m)).toBe(false);
      },
      RACE_TEST_MS
    );
  });

  it("the guard's refusal is an ApproverFloorRefused (the transaction rolls back)", async () => {
    const t = await createTestTenant();
    const a = await t.user("a", "safety_approver");
    await expect(
      runWithTenant({ tenantId: t.id, mode: "single" }, () =>
        withTenantTx((tx) =>
          keepApproverFloor(tx, { affected: [a], how: "leaves" }, leave(a))
        )
      )
    ).rejects.toBeInstanceOf(ApproverFloorRefused);
    expect(await closed(a)).toBe(false);
  });
});

dbDescribe("the two-approver floor, on Postgres: a shared deployment", () => {
  beforeAll(connectTestDatabase);
  afterEach(dropTestTenants);
  afterAll(disconnectTestDatabase);

  describe("a shared deployment: one lock for the deployment; other tenants' operators counted (R3-B M-1, R3-A L-1, L-2)", () => {
    let A: TestTenant;
    let B: TestTenant;
    const inA = <T>(fn: () => Promise<T>) =>
      runWithTenant({ tenantId: A.id, mode: "shared" }, fn);
    const inB = <T>(fn: () => Promise<T>) =>
      runWithTenant({ tenantId: B.id, mode: "shared" }, fn);
    beforeEach(async () => {
      A = await createTestTenant();
      B = await createTestTenant();
    });

    it("an operator's own deletion that would leave another tenant one approver is refused, though its own tenant has three", async () => {
      await A.user("a1", "safety_approver");
      const x = await B.user("x", "super_admin");
      await B.user("b1", "safety_approver");
      await B.user("b2", "safety_approver");
      // A counts a1 and the operator x: 2. x leaving leaves A with 1.
      const result = await inB(() => softDeleteUser(x, x));
      expect(result).toMatchObject({ floor: { left: 1, counted: "tenant" } });
      expect(await closed(x)).toBe(false);
    });

    it(
      "two approvers of different tenants leaving at once, each alone allowed: exactly one goes through (deterministic) [hostile:race]",
      async () => {
        const a1 = await A.user("a1", "safety_approver");
        await A.user("a2", "safety_approver");
        const x = await B.user("x", "super_admin");
        await B.user("b1", "safety_approver");
        await B.user("b2", "safety_approver");
        // A counts a1, a2 and the operator x: 3. Either leaving leaves 2; both leave 1.
        const held = gate();
        const inside = gate();
        const first = inA(() =>
          withTenantTx((tx) =>
            keepApproverFloor(tx, { affected: [a1], how: "leaves" }, async () => {
              inside.open();
              await held.wait;
              await tx.query("update users set deleted_at = now() where id = $1::uuid", [
                a1,
              ]);
            })
          )
        );
        let waited: boolean;
        let second: Promise<unknown> = Promise.resolve();
        try {
          await entered(inside.wait, "A's approver held inside the floor", first);
          second = inB(() => softDeleteUser(x, x));
          waited = await waitsOnAdvisoryLock(
            count,
            "erasure_approvers:deployment",
            second,
            "B's operator leaving"
          );
        } finally {
          held.open();
        }
        await first;
        expect(waited).toBe(true);
        expect(await second).toMatchObject({ floor: { left: 1, counted: "tenant" } });
        expect(await closed(a1)).toBe(true);
        expect(await closed(x)).toBe(false);
      },
      RACE_TEST_MS
    );

    it("a tenant suspended whose operator another tenant counts: refused (its operators stop acting)", async () => {
      // A has staff but no approver of its own: it counts the operators x (B) and op (O) — 2.
      await A.user("m", "moderator");
      await B.user("x", "super_admin");
      await B.user("b1", "safety_approver");
      const O = await createTestTenant();
      const operator = await O.user("op", "super_admin");
      const r = await runWithTenant({ tenantId: O.id, mode: "shared" }, () =>
        suspendTenant({ userId: operator }, B.id, "a reason long enough to be accepted")
      );
      expect(r).toMatchObject({ ok: false, code: "approvals.approver_floor" });
    });

    /** A suspended tenant D with two operators (who cannot act, and never count). */
    async function suspendedOperators(): Promise<void> {
      const D = await createTestTenant();
      await D.user("o1", "super_admin");
      await D.user("o2", "super_admin");
      await owner("update tenants set status = 'suspended' where id = $1::uuid", [D.id]);
    }

    it("a catalog change, as the command bar makes it (owner transaction): the suspended tenant's operators count neither before nor after — refused (R4-A M-2, R4-B M-2) [hostile:role]", async () => {
      // A: e (by the group g) and the operator p of active B: 2.
      const e = await A.user("e");
      await B.user("p", "super_admin");
      await suspendedOperators();
      const g = await group(ERASURE);
      try {
        await holding(A.id, e, g.id);
        // The group loses the erasure's permission (a catalog change): A would keep p alone.
        const r = await inA(() =>
          withOwnerTx("operator", (tx) =>
            underApproverFloor(tx, async () => {
              await tx.query(
                `delete from entitlement_permissions where entitlement_group_id = $1::uuid
                   and permission_id = (select id from permissions where code = 'admin_purge_user_data')`,
                [g.id]
              );
              return { success: true };
            })
          )
        );
        expect(r).toMatchObject({
          code: "approvals.approver_floor",
          params: { left: 1, counted: "with_operators" },
        });
        // And the group turned off, the same: refused, still active.
        const off = await inA(() =>
          withOwnerTx("operator", (tx) =>
            underApproverFloor(tx, async () => {
              await tx.query(
                "update entitlement_groups set is_active = false where id = $1::uuid",
                [g.id]
              );
              return { success: true };
            })
          )
        );
        expect(off).toMatchObject({
          code: "approvals.approver_floor",
          params: { left: 1 },
        });
        expect(
          (
            await owner<{ a: boolean }>(
              "select is_active as a from entitlement_groups where id = $1::uuid",
              [g.id]
            )
          ).rows[0]?.a
        ).toBe(true);
      } finally {
        await g.drop();
      }
    });

    it("an operator's \"make admin\" that demotes an approver: the suspended tenant's operators do not count — refused (R4-A M-2, R4-B M-2)", async () => {
      // A: a1 (safety approver) and the operator p of active B: 2.
      const a1 = await A.user("a1", "safety_approver");
      const p = await B.user("p", "super_admin");
      await suspendedOperators();
      await owner(
        "update users set email = $2, email_verified = true where id = $1::uuid",
        [a1, `a1-${a1.slice(0, 8)}@example.test`]
      );
      const r = await inB(() =>
        makeTenantAdmin(
          { userId: p, admin: { ...ACTOR, userId: p } },
          A.id,
          `a1-${a1.slice(0, 8)}@example.test`
        )
      );
      expect(r).toMatchObject({ ok: false, reason: "approver_floor" });
      expect(await roleOf(a1)).toBe("safety_approver");
    });

    it("an approver whose approval expires is not counted in a shared deployment either: the other's going is refused (R6) [hostile:role]", async () => {
      const a1 = await A.user("a1", "safety_approver");
      const e = await A.user("e");
      const g = await group(ERASURE);
      try {
        await owner(
          "insert into user_entitlements (tenant_id, user_id, entitlement_group_id, expires_at) values ($1::uuid, $2::uuid, $3::uuid, now() + interval '30 days')",
          [A.id, e, g.id]
        );
        expect(await inA(() => softDeleteUser(a1, a1))).toMatchObject({
          floor: { left: 0, counted: "tenant", workspace: "own" },
        });
        expect(await closed(a1)).toBe(false);
      } finally {
        await g.drop();
      }
    });

    it("an operator whose platform_operate expires is not counted by another tenant: the lasting operator's going is refused (R6-A M-3) [hostile:role]", async () => {
      // A: a1 alone of its own. B: o1 approves by role but operates only by an entitlement that
      // expires; o2 is a super admin; b1, b2 approve. A counts a1 and o2 — o1 is not an operator
      // for good, so it is not counted.
      await A.user("a1", "safety_approver");
      const o1 = await B.user("o1", "safety_approver");
      const o2 = await B.user("o2", "super_admin");
      await B.user("b1", "safety_approver");
      await B.user("b2", "safety_approver");
      const g = await group(["platform_operate"]);
      try {
        await owner(
          "insert into user_entitlements (tenant_id, user_id, entitlement_group_id, expires_at) values ($1::uuid, $2::uuid, $3::uuid, now() + interval '30 days')",
          [B.id, o1, g.id]
        );
        // A would keep a1 alone: no operator of another tenant is counted for it any more.
        expect(await inB(() => softDeleteUser(o2, o2))).toMatchObject({
          floor: { left: 1, counted: "tenant", workspace: "another" },
        });
        expect(await closed(o2)).toBe(false);
      } finally {
        await g.drop();
      }
    });

    it("an expiring platform_operate in ANOTHER tenant is not counted for this one: its approver's going is refused — read through 077's erasure_floor_counts (R7-B M-1) [hostile:role]", async () => {
      // A: a1 and a2. B: o1, an approver by role whose platform_operate expires; b1, b2 approve.
      // A counts a1, a2 and no operator: a1 leaving leaves one. Were o1 counted, a1 would go.
      const a1 = await A.user("a1", "safety_approver");
      await A.user("a2", "safety_approver");
      const o1 = await B.user("o1", "safety_approver");
      await B.user("b1", "safety_approver");
      await B.user("b2", "safety_approver");
      const g = await group(["platform_operate"]);
      try {
        await owner(
          "insert into user_entitlements (tenant_id, user_id, entitlement_group_id, expires_at) values ($1::uuid, $2::uuid, $3::uuid, now() + interval '30 days')",
          [B.id, o1, g.id]
        );
        expect(await inA(() => softDeleteUser(a1, a1))).toMatchObject({
          floor: { left: 1, counted: "tenant", workspace: "own" },
        });
        expect(await closed(a1)).toBe(false);
      } finally {
        await g.drop();
      }
    });

    it("a workspace with only members, served by operators elsewhere: one of its two operators leaving is refused (R4-B L-1)", async () => {
      // O: operators x and y and approver z. C (active) has no staff of its own: x and y serve it.
      const O = await createTestTenant();
      const x = await O.user("x", "super_admin");
      await O.user("y", "super_admin");
      await O.user("z", "safety_approver");
      const C = await createTestTenant();
      await C.user("member");
      // x leaves (its deletion): O keeps y and z (2); C, weighed though it has no staff, falls to
      // y.
      const r = await runWithTenant({ tenantId: O.id, mode: "shared" }, () =>
        softDeleteUser(x, x)
      );
      expect(r).toMatchObject({
        floor: { left: 1, counted: "with_operators", workspace: "another" },
      });
      expect(await closed(x)).toBe(false);
    });
  });
});

dbDescribe("the two-approver floor, on Postgres: entitlements", () => {
  let t: TestTenant;
  let ctx: TenantContext;
  const as = <T>(fn: () => Promise<T>) => runWithTenant(ctx, fn);
  beforeAll(connectTestDatabase);
  beforeEach(async () => {
    t = await createTestTenant();
    ctx = Object.freeze({ tenantId: t.id, mode: "single" as const });
  });
  afterEach(dropTestTenants);
  afterAll(disconnectTestDatabase);

  it("an entitlement revoked at the floor: refused, still held (R3-B L-1) [hostile:role]", async () => {
    await t.user("a", "safety_approver");
    const e = await t.user("e");
    const group = randomUUID();
    const code = `floor-${group.slice(0, 8)}`;
    await owner(
      "insert into entitlement_groups (id, code, display_name, is_active) values ($1::uuid, $2, $2, true)",
      [group, code]
    );
    try {
      await owner(
        `insert into entitlement_permissions (entitlement_group_id, permission_id)
           select $1::uuid, p.id from permissions p where p.code = any($2::text[])`,
        [group, ["admin_purge_user_data", "can_access_admin"]]
      );
      await owner(
        "insert into user_entitlements (tenant_id, user_id, entitlement_group_id) values ($1::uuid, $2::uuid, $3::uuid)",
        [t.id, e, group]
      );
      const r = await as(() =>
        revokeEntitlement({ userId: e, entitlementGroupId: group, revokedBy: ACTOR })
      );
      expect(r).toEqual({ success: false, error: "approvals.approver_floor" });
      const still = await owner<{ n: number }>(
        "select count(*)::int as n from user_entitlements where user_id = $1::uuid and revoked_at is null",
        [e]
      );
      expect(still.rows[0]?.n).toBe(1);

      // The catalog: the group turned off — the command bar's guard, in its owner transaction.
      const turnedOff = await as(() =>
        withOwnerTx("operator", (tx) =>
          underApproverFloor(tx, async () => {
            await tx.query(
              "update entitlement_groups set is_active = false where id = $1::uuid",
              [group]
            );
            return { success: true };
          })
        )
      );
      expect(turnedOff).toMatchObject({
        code: "approvals.approver_floor",
        params: { left: 1 },
      });
      const active = await owner<{ a: boolean }>(
        "select is_active as a from entitlement_groups where id = $1::uuid",
        [group]
      );
      expect(active.rows[0]?.a).toBe(true);
    } finally {
      await owner("delete from user_entitlements where entitlement_group_id = $1::uuid", [
        group,
      ]);
      await owner(
        "delete from entitlement_permissions where entitlement_group_id = $1::uuid",
        [group]
      );
      await owner("delete from entitlement_groups where id = $1::uuid", [group]);
    }
  });

  it("an entitlement given again with a past expiry is a change under the floor: refused, still held (R4-A L-2) [hostile:role]", async () => {
    await t.user("a", "safety_approver");
    const e = await t.user("e");
    const g = await group(ERASURE);
    try {
      await holding(t.id, e, g.id);
      const r = await as(() =>
        grantEntitlement({
          userId: e,
          entitlementGroupId: g.id,
          grantedBy: ACTOR,
          expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
        })
      );
      expect(r).toEqual({ success: false, error: "approvals.approver_floor" });
      const live = await owner<{ n: number }>(
        "select count(*)::int as n from user_entitlements where user_id = $1::uuid and revoked_at is null and (expires_at is null or expires_at > now())",
        [e]
      );
      expect(live.rows[0]?.n).toBe(1);
      // The grant refused leaves no record (TASK-232).
      const records = await owner<{ n: number }>(
        "select count(*)::int as n from audit_log where action = 'entitlement_granted' and target_id = $1::uuid",
        [e]
      );
      expect(records.rows[0]?.n).toBe(0);
    } finally {
      await g.drop();
    }
  });

  it("an approver whose approval expires is not counted: the other's going is refused (R6) [hostile:role]", async () => {
    const a = await t.user("a", "safety_approver");
    const e = await t.user("e");
    const g = await group(ERASURE);
    try {
      await owner(
        "insert into user_entitlements (tenant_id, user_id, entitlement_group_id, expires_at) values ($1::uuid, $2::uuid, $3::uuid, now() + interval '30 days')",
        [t.id, e, g.id]
      );
      // e approves until it expires — but a's going would leave no one who approves for good.
      expect(await as(() => softDeleteUser(a, a))).toMatchObject({
        floor: { left: 0, counted: "tenant" },
      });
      expect(await closed(a)).toBe(false);
    } finally {
      await g.drop();
    }
  });

  it("an entitlement given with an end date does not lift a tenant to two (R6)", async () => {
    const a = await t.user("a", "safety_approver");
    await t.user("b", "safety_approver");
    const m = await t.user("m");
    const g = await group(ERASURE);
    try {
      expect(
        await as(() =>
          grantEntitlement({
            userId: m,
            entitlementGroupId: g.id,
            grantedBy: ACTOR,
            expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          })
        )
      ).toEqual({ success: true });
      // a and b are the two that last; m, until its grant ends, is not counted: a may not go.
      const demoted = await as(() =>
        withTenantTx((tx) => assignUserRole(tx, ACTOR, a, { name: "moderator" }))
      );
      expect(demoted).toMatchObject({ kind: "approver_floor", left: 1 });
    } finally {
      await g.drop();
    }
  });
});

dbDescribe(
  "the two-approver floor, on Postgres: 077's rule replaced — every staff read refuses, in both modes (R8-B M-1, R8-A L-2)",
  () => {
    const M077_PATH = "supabase/migrations/077_account_deletion_request_action.sql";
    beforeAll(connectTestDatabase);
    afterEach(dropTestTenants);
    afterAll(disconnectTestDatabase);

    /**
     * Runs `fn` with erasure_floor_effective() replaced by one that holds nothing, then 077 again.
     */
    async function withRuleReplaced(fn: () => Promise<void>): Promise<void> {
      const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
      const m077 = readFileSync(`${process.cwd()}/${M077_PATH}`, "utf8");
      await owner(
        "create or replace function public.erasure_floor_effective() returns table (id uuid, tenant_id uuid, code text, lasting boolean) language sql stable security invoker set search_path = pg_catalog, pg_temp as $$ select null::uuid, null::uuid, null::text, false where false $$"
      );
      try {
        await fn();
      } finally {
        await withOwnerTx("tenant-lifecycle", async (tx) => {
          await tx.query("select set_config('platform.migration_reapply', $1, true)", [
            M077_PATH.split("/").pop(),
          ]);
          await tx.query(m077);
        });
      }
    }

    for (const mode of ["single", "shared"] as const) {
      it(`${mode}: with two approvers, one's own deletion is refused and a demotion to one is refused — nothing changed [hostile:store-down]`, async () => {
        const t = await createTestTenant();
        const a = await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        const inT = <T>(fn: () => Promise<T>) =>
          runWithTenant({ tenantId: t.id, mode }, fn);
        const fallback = (
          await owner<{ name: string }>("select name from roles where is_default limit 1")
        ).rows[0]!.name;
        await withRuleReplaced(async () => {
          expect(await inT(() => softDeleteUser(a, a))).toMatchObject({ success: false });
          expect(await closed(a)).toBe(false);
          await expect(
            inT(() =>
              withTenantTx((tx) => assignUserRole(tx, ACTOR, b, { name: fallback }))
            )
          ).rejects.toThrow(/migration 077's functions are not as it makes them/);
          expect(await roleOf(b)).toBe("safety_approver");
        });
      });
    }
  }
);
