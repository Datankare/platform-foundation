/**
 * @jest-environment node
 */
/**
 * __tests__/db/approver-floor-entry.db.test.ts — the two-approver floor through the application's
 * own entry points, and its one lock order, on Postgres (TASK-232; reviews R6-A M-1, R6-B M-1)
 *
 * The entry points: the command bar's delete_role and assign_permissions (handleDeleteRole,
 * handleAssignPermissions), the entitlements route turning a group on or off (PATCH
 * /api/admin/entitlements), and the refusal each role change gives — the users route's PATCH (409
 * approvals.approver_floor) and the command bar's change_user_role (handleChangeUserRole). Each is
 * refused at two, nothing changed.
 *
 * One lock order (R6-A M-1, reproduced by the reviewer as a deadlock): the floor's lock, then the
 * catalog's rows, then the accounts' — on every catalog path (catalogTx, the entitlements route),
 * as on every account writer. Each race: a holder keeps the floor's lock; an account change that
 * waits for it is queued first (a demotion to role R, an entitlement g given), the catalog change
 * second (a permission of R changed, g turned on); the holder lets go. The catalog change that
 * locked its row before the floor (the defect) held what the account change's foreign key needs
 * while waiting for the floor that change now holds: Postgres's deadlock detector kills one (40P01,
 * a 503). In one order both finish, and pg_stat_database.deadlocks is unchanged.
 *
 * hostile:role a holder by inheritance, by role and by entitlement each counted; an operator's
 *   catalog change refused like anyone's
 * hostile:self n/a: no account changes itself here (approver-floor.db.test.ts)
 * hostile:store-down n/a: a live database cannot be made to fail here (approver-floor.test.ts)
 * hostile:id-spelling n/a: every account is named by the id the database gave it
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req-test",
}));
jest.mock("@/platform/auth/middleware", () =>
  require("@/__tests__/helpers/db-admin").mockTenantMiddleware()
);
jest.mock("@/platform/auth/permissions-cache", () =>
  require("@/__tests__/helpers/test-identities").mockPermissionsCache()
);
jest.mock("@/platform/auth/account-status-guard", () =>
  require("@/__tests__/helpers/test-identities").mockAccountStatus()
);
jest.mock("@/platform/rate-limit", () =>
  require("@/__tests__/helpers/test-identities").mockRateLimit()
);
// Changed at once, not held for a second admin: the floor is what is tested (dual control is
// admin-catalog.db.test.ts's).
jest.mock("@/app/api/admin/ai/command-bar", () => ({
  ...jest.requireActual("@/app/api/admin/ai/command-bar"),
  isDualControlledAction: jest.fn(async () => false),
}));

import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { withOwnerTx, withTenantTx } from "@/platform/data";
import { runWithTenant, type TenantContext } from "@/platform/tenancy/context";
import { assignUserRole } from "@/platform/auth/role-assignment";
import { grantEntitlement } from "@/platform/auth/entitlements";
import type { VerifiedAdmin } from "@/platform/auth/role-governance";
import {
  handleAssignPermissions,
  handleChangeUserRole,
  handleDeleteRole,
} from "@/app/api/admin/ai/handlers/roles";
import { handleSetEntitlementGroupActive } from "@/app/api/admin/ai/handlers/entitlements";
import { PATCH as entitlementsPATCH } from "@/app/api/admin/entitlements/route";
import { PATCH as usersPATCH } from "@/app/api/admin/users/route";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";
import { asCallerIn, newRun, suiteCaller } from "../helpers/db-admin";
import {
  ADVISORY_WAITERS_SQL,
  entered,
  holdsAdvisoryLock,
  RACE_TEST_MS,
  RACE_WAIT_MS,
  waitsOnAdvisoryLock,
} from "../helpers/lock-wait";

const RUN = newRun();
const owner = <R extends Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  withOwnerTx("tenant-lifecycle", (tx) => tx.query<R>(sql, values));
const count = async (sql: string, values: unknown[]) =>
  (await owner<{ n: number }>(sql, values)).rows[0]?.n ?? 0;

/** An admin the role rules allow everything (never one of the staff counted). */
const ACTOR: VerifiedAdmin = {
  userId: randomUUID(),
  sub: `actor-${randomUUID()}`,
  roleName: "super_admin",
  permissions: ["*"],
};
const ERASURE = ["admin_purge_user_data", "can_access_admin"];

/** Deadlocks Postgres has detected in this database so far. */
const deadlocks = async () =>
  Number(
    (
      await owner<{ n: string }>(
        "select deadlocks::text as n from pg_stat_database where datname = current_database()"
      )
    ).rows[0]?.n ?? 0
  );

/** Roles and groups this file made: removed after the tenants (whose users hold them). */
const madeRoles: string[] = [];
const madeGroups: string[] = [];

/** A role granting `codes` (and inheriting `from`, when given). */
async function role(
  codes: readonly string[],
  from?: string
): Promise<{ id: string; name: string }> {
  const name = `floor-${RUN}-${randomUUID().slice(0, 6)}`;
  const { rows } = await owner<{ id: string }>(
    "insert into roles (name, display_name, description) values ($1, $1, 'approver floor test') returning id",
    [name]
  );
  const id = rows[0]!.id;
  madeRoles.push(id);
  await owner(
    `insert into role_permissions (role_id, permission_id)
     select $1::uuid, p.id from permissions p where p.code = any($2::text[])`,
    [id, codes]
  );
  if (from)
    await owner(
      "insert into role_inheritance (role_id, inherits_from_id) values ($1::uuid, $2::uuid)",
      [id, from]
    );
  return { id, name };
}

/** An entitlement group granting `codes`, on or off. */
async function group(codes: readonly string[], active = true): Promise<string> {
  const id = randomUUID();
  madeGroups.push(id);
  await owner(
    "insert into entitlement_groups (id, code, display_name, is_active) values ($1::uuid, $2, $2, $3)",
    [id, `floor-${id.slice(0, 8)}`, active]
  );
  await owner(
    `insert into entitlement_permissions (entitlement_group_id, permission_id)
     select $1::uuid, p.id from permissions p where p.code = any($2::text[])`,
    [id, codes]
  );
  return id;
}

async function dropMade(): Promise<void> {
  for (const g of madeGroups.splice(0)) {
    await owner("delete from user_entitlements where entitlement_group_id = $1::uuid", [
      g,
    ]);
    await owner(
      "delete from entitlement_permissions where entitlement_group_id = $1::uuid",
      [g]
    );
    await owner("delete from entitlement_groups where id = $1::uuid", [g]);
  }
  for (const r of madeRoles.splice(0).reverse()) {
    await owner("update users set role_id = null where role_id = $1::uuid", [r]);
    await owner(
      "delete from role_inheritance where role_id = $1::uuid or inherits_from_id = $1::uuid",
      [r]
    );
    await owner("delete from role_permissions where role_id = $1::uuid", [r]);
    await owner("delete from roles where id = $1::uuid", [r]);
  }
}

const permsOf = async (roleId: string) =>
  (
    await owner<{ code: string }>(
      `select p.code from role_permissions rp join permissions p on p.id = rp.permission_id
        where rp.role_id = $1::uuid order by p.code`,
      [roleId]
    )
  ).rows.map((r) => r.code);
const roleIdOf = async (user: string) =>
  (
    await owner<{ r: string }>(
      "select role_id::text as r from users where id = $1::uuid",
      [user]
    )
  ).rows[0]?.r;
const isActive = async (g: string) =>
  (
    await owner<{ a: boolean }>(
      "select is_active as a from entitlement_groups where id = $1::uuid",
      [g]
    )
  ).rows[0]?.a;

/** A promise and the function that settles it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

/** Another transaction holding the floor's lock `key` until `release()`, seen granted first. */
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

/**
 * Until `n` backends wait on `key`'s advisory lock; refused by name if one of `others` settles
 * first.
 */
async function waitersOn(
  key: string,
  n: number,
  what: string,
  others: readonly Promise<unknown>[]
): Promise<void> {
  let settled = false;
  for (const o of others)
    o.then(
      () => (settled = true),
      () => (settled = true)
    );
  const deadline = Date.now() + RACE_WAIT_MS;
  for (;;) {
    if ((await count(ADVISORY_WAITERS_SQL, [key])) >= n) return;
    if (settled)
      throw new Error(`${what}: one side settled before ${n} waited on ${key}`);
    if (Date.now() > deadline) throw new Error(`${what}: ${n} never waited on ${key}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

dbDescribe(
  "the two-approver floor through its entry points, on Postgres (R6-B M-1)",
  () => {
    let t: TestTenant;
    let ctx: TenantContext;
    const as = <T>(fn: () => Promise<T>) => runWithTenant(ctx, fn);
    let defaultRole: { id: string; name: string };

    beforeAll(async () => {
      await connectTestDatabase();
      defaultRole = (
        await owner<{ id: string; name: string }>(
          "select id::text as id, name from roles where is_default limit 1"
        )
      ).rows[0]!;
    });
    beforeEach(async () => {
      t = await createTestTenant();
      ctx = Object.freeze({ tenantId: t.id, mode: "single" as const });
    });
    afterEach(async () => {
      await dropTestTenants();
      await dropMade();
    });
    afterAll(disconnectTestDatabase);

    it("delete_role (handleDeleteRole): a role another inherits, its holder one of two — refused, the role kept [hostile:role]", async () => {
      await t.user("a", "safety_approver");
      const p = await role(ERASURE);
      const q = await role([], p.id);
      const holder = await t.user("q");
      await owner("update users set role_id = $2::uuid where id = $1::uuid", [
        holder,
        q.id,
      ]);
      const r = await as(() => handleDeleteRole({ role_name: p.name }, ACTOR));
      expect(r).toMatchObject({
        success: false,
        code: "approvals.approver_floor",
        params: { left: 1, counted: "tenant" },
      });
      expect(await permsOf(p.id)).toEqual([...ERASURE].sort());
    });

    it("assign_permissions (handleAssignPermissions) removing the erasure's permission from a role one of two holds: refused, kept", async () => {
      await t.user("a", "safety_approver");
      const r = await role(ERASURE);
      const holder = await t.user("r");
      await owner("update users set role_id = $2::uuid where id = $1::uuid", [
        holder,
        r.id,
      ]);
      const out = await as(() =>
        handleAssignPermissions(
          { role_name: r.name, remove: ["admin_purge_user_data"] },
          ACTOR
        )
      );
      expect(out).toMatchObject({ success: false, code: "approvals.approver_floor" });
      expect(await permsOf(r.id)).toEqual([...ERASURE].sort());
    });

    it("assign_permissions adding and removing together, refused at the floor: neither applied", async () => {
      await t.user("a", "safety_approver");
      const r = await role(ERASURE);
      const holder = await t.user("r");
      await owner("update users set role_id = $2::uuid where id = $1::uuid", [
        holder,
        r.id,
      ]);
      const out = await as(() =>
        handleAssignPermissions(
          {
            role_name: r.name,
            add: ["can_translate"],
            remove: ["admin_purge_user_data"],
          },
          ACTOR
        )
      );
      expect(out).toMatchObject({ success: false, code: "approvals.approver_floor" });
      expect(await permsOf(r.id)).toEqual([...ERASURE].sort());
    });

    it("the entitlements route turning off a group one of two approves by: 409 approvals.approver_floor, still on", async () => {
      await t.user("a", "safety_approver");
      const e = await t.user("e");
      const g = await group(ERASURE);
      await owner(
        "insert into user_entitlements (tenant_id, user_id, entitlement_group_id) values ($1::uuid, $2::uuid, $3::uuid)",
        [t.id, e, g]
      );
      const res = await entitlementsPATCH(
        new NextRequest("http://localhost/api/admin/entitlements", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...asCallerIn(suiteCaller("super_admin", RUN), t, "single"),
          },
          body: JSON.stringify({ groupId: g, isActive: false }),
        })
      );
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("approvals.approver_floor");
      expect(await isActive(g)).toBe(true);
    });

    it(
      "the entitlements route turning a group on waits for the floor's lock (R6): it can make approvers",
      async () => {
        await t.user("a", "safety_approver");
        await t.user("b", "safety_approver");
        const g = await group(ERASURE, false);
        const key = `erasure_approvers:${t.id.toLowerCase()}`;
        const lock = await floorLockHeld(as, key);
        let waited: boolean;
        const on = entitlementsPATCH(
          new NextRequest("http://localhost/api/admin/entitlements", {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              ...asCallerIn(suiteCaller("super_admin", RUN), t, "single"),
            },
            body: JSON.stringify({ groupId: g, isActive: true }),
          })
        );
        try {
          waited = await waitsOnAdvisoryLock(count, key, on, "the group turned on");
        } finally {
          await lock.release();
        }
        expect(waited).toBe(true);
        expect((await on).status).toBe(200);
        expect(await isActive(g)).toBe(true);
      },
      RACE_TEST_MS
    );

    it("the users route's role change at the floor: 409 approvals.approver_floor, the role unchanged", async () => {
      await t.user("a", "safety_approver");
      const b = await t.user("b", "safety_approver");
      const before = await roleIdOf(b);
      const res = await usersPATCH(
        new NextRequest("http://localhost/api/admin/users", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...asCallerIn(suiteCaller("super_admin", RUN), t, "single"),
          },
          body: JSON.stringify({ userId: b, roleId: defaultRole.id }),
        })
      );
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("approvals.approver_floor");
      expect(await roleIdOf(b)).toBe(before);
    });

    it("change_user_role (handleChangeUserRole) at the floor: the floor's coded refusal, the role unchanged", async () => {
      await t.user("a", "safety_approver");
      const b = await t.user("b", "safety_approver");
      const before = await roleIdOf(b);
      const r = await as(() =>
        handleChangeUserRole({ user_identifier: b, new_role: defaultRole.name }, ACTOR)
      );
      expect(r).toMatchObject({
        success: false,
        code: "approvals.approver_floor",
        params: { left: 1 },
      });
      expect(await roleIdOf(b)).toBe(before);
    });
  }
);

dbDescribe(
  "one lock order: the floor's, then the catalog's, then the accounts' (R6-A M-1)",
  () => {
    let t: TestTenant;
    let ctx: TenantContext;
    const as = <T>(fn: () => Promise<T>) => runWithTenant(ctx, fn);

    beforeAll(connectTestDatabase);
    beforeEach(async () => {
      t = await createTestTenant();
      ctx = Object.freeze({ tenantId: t.id, mode: "single" as const });
    });
    afterEach(async () => {
      await dropTestTenants();
      await dropMade();
    });
    afterAll(disconnectTestDatabase);

    /**
     * The account change `first` queued on the floor's lock, then the catalog change `second`; the
     * holder lets go. Both must finish, and Postgres must have detected no deadlock.
     */
    async function race(
      first: () => Promise<unknown>,
      second: () => Promise<unknown>
    ): Promise<{ first: unknown; second: unknown; deadlocks: number }> {
      const key = `erasure_approvers:${t.id.toLowerCase()}`;
      const before = await deadlocks();
      const lock = await floorLockHeld(as, key);
      let a: Promise<unknown> = Promise.resolve();
      let b: Promise<unknown> = Promise.resolve();
      try {
        a = first();
        await waitersOn(key, 1, "the account change", [a]);
        b = second();
        await waitersOn(key, 2, "the catalog change", [a, b]);
      } finally {
        await lock.release();
      }
      const [x, y] = await Promise.allSettled([a, b]);
      // A deadlock's count is flushed when its backend goes idle: given that moment (bounded).
      await new Promise((r) => setTimeout(r, 1_200));
      return {
        first: x.status === "fulfilled" ? x.value : x.reason,
        second: y.status === "fulfilled" ? y.value : y.reason,
        deadlocks: (await deadlocks()) - before,
      };
    }

    it(
      "an approver demoted to role R while R's permissions are changed (assign_permissions): both finish, no deadlock [hostile:race]",
      async () => {
        await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        const r = await role(["can_access_admin"]);
        const out = await race(
          () =>
            as(() =>
              withTenantTx((tx) => assignUserRole(tx, ACTOR, b, { name: r.name }))
            ),
          () =>
            as(() =>
              handleAssignPermissions(
                { role_name: r.name, add: ["can_translate"] },
                ACTOR
              )
            )
        );
        expect(out.first).toMatchObject({ kind: "changed" });
        expect(out.second).toMatchObject({ success: true });
        expect(out.deadlocks).toBe(0);
        expect(await roleIdOf(b)).toBe(r.id);
      },
      RACE_TEST_MS
    );

    it(
      "an approver given group g while g is turned on (the command bar): both finish, no deadlock [hostile:race]",
      async () => {
        await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        const g = await group(["can_translate"], false);
        const out = await race(
          () =>
            as(() =>
              grantEntitlement({ userId: b, entitlementGroupId: g, grantedBy: ACTOR })
            ),
          () =>
            as(() =>
              handleSetEntitlementGroupActive({ group_id: g, is_active: true }, ACTOR)
            )
        );
        expect(out.first).toEqual({ success: true });
        expect(out.second).toMatchObject({ success: true });
        expect(out.deadlocks).toBe(0);
        expect(await isActive(g)).toBe(true);
      },
      RACE_TEST_MS
    );

    it(
      "an approver given group g while g is turned on (the entitlements route): both finish, no deadlock [hostile:race]",
      async () => {
        await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        const g = await group(["can_translate"], false);
        const out = await race(
          () =>
            as(() =>
              grantEntitlement({ userId: b, entitlementGroupId: g, grantedBy: ACTOR })
            ),
          async () => {
            const res = await entitlementsPATCH(
              new NextRequest("http://localhost/api/admin/entitlements", {
                method: "PATCH",
                headers: {
                  "content-type": "application/json",
                  ...asCallerIn(suiteCaller("super_admin", RUN), t, "single"),
                },
                body: JSON.stringify({ groupId: g, isActive: true }),
              })
            );
            return { status: res.status };
          }
        );
        expect(out.first).toEqual({ success: true });
        expect(out.second).toEqual({ status: 200 });
        expect(out.deadlocks).toBe(0);
        expect(await isActive(g)).toBe(true);
      },
      RACE_TEST_MS
    );

    it(
      "a role others inherit deleted (delete_role) while an approver is demoted to the inheriting role: both finish, no deadlock [hostile:race]",
      async () => {
        await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        const p = await role(["can_translate"]);
        const q = await role([], p.id);
        const out = await race(
          () =>
            as(() =>
              withTenantTx((tx) => assignUserRole(tx, ACTOR, b, { name: q.name }))
            ),
          () => as(() => handleDeleteRole({ role_name: p.name }, ACTOR))
        );
        expect(out.first).toMatchObject({ kind: "changed" });
        expect(out.second).toMatchObject({ success: true });
        expect(out.deadlocks).toBe(0);
      },
      RACE_TEST_MS
    );
  }
);
