/**
 * @jest-environment node
 */
/**
 * __tests__/db/migration-077.db.test.ts — migration 077's guards, its functions and its
 * rollback, as the owner pastes them (TASK-232; reviews R2-A N-4, R7-A, R7-B, R8-A, R8-B)
 *
 * @not-guard: it reads migration 077 and its rollback to paste them as the owner does, and scans
 *   nothing.
 *
 * 077 adds the audit action `account_deletion_requested` and the two-approver floor's five
 * functions; supabase/optional/077_rollback.sql removes 077's record, the five functions and their
 * index (an enum value cannot be removed). Each is pasted as one statement, sent as text, on this
 * worker's replayed database: 077 refuses a role that cannot see every row and a database without
 * 076's record — changing nothing either time; the rollback removes 077's record, its functions
 * and its index and records nothing else, twice changes nothing more, and 077 applies again after
 * it with its stamp. The rollback and re-paste run in a transaction rolled back after, as the
 * documented re-application (`platform.migration_reapply`), with a later migration recorded in it
 * first, so they prove the same thing whatever migration is recorded after 077 — never skipped,
 * never silently green once 078 lands (reviews R3-A Nit-8, R4-B N1; round 10b) — and a later
 * migration recorded in a transaction proves 064's order rule still refuses 077 pasted again
 * without it. Whatever a test leaves, afterAll applies 077 again, so the suites after this one in
 * the worker find the schema as the replay made it.
 *
 * hostile:role a role without BYPASSRLS is refused by name, before anything is read
 * hostile:self n/a: no account is involved
 * hostile:store-down n/a: 076 missing is the refusal tested; a failed run rolls back as one
 *   statement
 * hostile:id-spelling n/a: no id is read
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { STAFF_SQL } from "@/platform/admin/eligible-approvers";
import { floorState } from "@/platform/admin/erasure-approvers";
import { eligibleApprovers } from "@/platform/admin/eligible-approvers";
import {
  DB_ENABLED,
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";

const ROOT = join(__dirname, "..", "..");
const M077 = readFileSync(
  join(ROOT, "supabase", "migrations", "077_account_deletion_request_action.sql"),
  "utf8"
);
const ROLLBACK = readFileSync(
  join(ROOT, "supabase", "optional", "077_rollback.sql"),
  "utf8"
);
const FILE = "077_account_deletion_request_action.sql";
const STAMP = /'(sha256:[0-9a-f]{64})'/.exec(M077)![1];

let owner: Client;
let app: Client | undefined;
let t: TestTenant;

const one = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  (await owner.query(sql, values)).rows[0] as T;

/** 077's record: its checksum, or null when it has none. */
const record077 = async (): Promise<string | null> =>
  (
    await owner.query<{ checksum: string }>(
      "select checksum from public.applied_migrations where filename = $1",
      [FILE]
    )
  ).rows[0]?.checksum ?? null;

const valuePresent = async () =>
  (
    await one<{ present: boolean }>(
      "select 'account_deletion_requested' = any (enum_range(null::public.audit_action)::text[]) as present"
    )
  ).present;

/**
 * Run `fn` in a transaction rolled back after, as the documented re-application of 077 (064's
 * order rule lets a named file be applied again in that transaction): the database leaves as it
 * came, whatever is recorded after 077. A later migration is recorded first, in the same
 * transaction, so every proof here runs as it will once 078 lands — never returning early, never
 * red for it (reviews R3-A Nit-8, R4-B B4-N1; round 10b).
 */
async function reapplying(fn: () => Promise<void>): Promise<void> {
  await owner.query("begin");
  try {
    await owner.query("select set_config('platform.migration_reapply', $1, true)", [
      FILE,
    ]);
    await owner.query(
      "insert into public.applied_migrations (filename, confidence, note, recorded_at) values ('078_recorded_after_077.sql', 'assumed', 'migration-077.db.test', now() + interval '1 day') on conflict (filename) do nothing"
    );
    await fn();
  } finally {
    await owner.query("rollback");
  }
}

/** How many of 077's floor readings (erasure_floor_*) exist. */
const floorFunctions = async () =>
  (
    await one<{ n: number }>(
      "select count(*)::int as n from pg_proc where pronamespace = 'public'::regnamespace and proname like 'erasure\\_floor\\_%'"
    )
  ).n;

/** The five, and whether each runs with its owner's rights. */
const FLOOR_FUNCTIONS: Record<string, boolean> = {
  erasure_floor_counts: true,
  erasure_floor_effective: false,
  erasure_floor_lasting: false,
  erasure_floor_missing: true,
  erasure_floor_settle: true,
};

/** A connection as the request role (app_tenant) in `tenant`'s scope, its transaction open. */
async function requestTx(tenant: string): Promise<Client> {
  const c = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  await c.query("begin");
  await c.query("select set_config('app.tenant_id', $1, true)", [tenant]);
  return c;
}
const lockKey = (c: Client, key: string) =>
  c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
const DEPLOYMENT_KEY = "erasure_approvers:deployment";

const records = async () =>
  (await one<{ n: number }>("select count(*)::int as n from public.applied_migrations"))
    .n;

// Once per file, for both groups below; nothing connects when the database is absent.
if (DB_ENABLED) {
  beforeAll(async () => {
    await connectTestDatabase();
    owner = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
    await owner.connect();
    t = await createTestTenant();
  });

  afterAll(async () => {
    await app?.end().catch(() => undefined);
    await owner.query("rollback").catch(() => undefined);
    // The worker's database leaves as the replay made it.
    if ((await record077()) !== STAMP) await owner.query(M077);
    await owner.end();
    await dropTestTenants();
    await disconnectTestDatabase();
  });
}

dbDescribe("migration 077 and its rollback, as the owner pastes them (TASK-232)", () => {
  it("as the replay left it: 077 recorded with its stamp, the value present", async () => {
    expect(await record077()).toBe(STAMP);
    expect(await valuePresent()).toBe(true);
  });

  it("a role that cannot see every row is refused by name; nothing changes [hostile:role]", async () => {
    app = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    await app.query("select set_config('app.tenant_id', $1, false)", [t.id]);
    const before = await records();
    await expect(app.query(M077)).rejects.toThrow(/077: .* cannot see every row/);
    await expect(app.query(ROLLBACK)).rejects.toThrow(
      /077 rollback: .* cannot see every row/
    );
    expect(await records()).toBe(before);
    expect(await record077()).toBe(STAMP);
  });

  it("076 not recorded: refused, nothing written (in a transaction rolled back, so 076's record stays)", async () => {
    await owner.query("begin");
    try {
      await owner.query(
        "delete from applied_migrations where filename in ('076_trajectory_steps_as_rows.sql', $1)",
        [FILE]
      );
      await expect(owner.query(M077)).rejects.toThrow(
        /077: migration 076 is not applied/
      );
    } finally {
      await owner.query("rollback");
    }
    expect(await record077()).toBe(STAMP);
  });

  it("the rollback removes 077's record (with its functions) and no other record; twice changes nothing more; the value stays", async () => {
    await reapplying(async () => {
      const before = await records();
      await owner.query(ROLLBACK);
      expect(await record077()).toBeNull();
      expect(await records()).toBe(before - 1);
      expect(await valuePresent()).toBe(true);
      await owner.query(ROLLBACK);
      expect(await records()).toBe(before - 1);
      // 076 is still recorded: of the records, the rollback removed only 077's.
      expect(
        await one(
          "select count(*)::int as n from public.applied_migrations where filename = '076_trajectory_steps_as_rows.sql'"
        )
      ).toEqual({ n: 1 });
    });
    expect(await record077()).toBe(STAMP);
  });

  it("077 applies again after the rollback, with its stamp; pasted again it changes nothing", async () => {
    await reapplying(async () => {
      await owner.query(ROLLBACK);
      await owner.query(M077);
      expect(await record077()).toBe(STAMP);
      const before = await records();
      await owner.query(M077);
      expect(await records()).toBe(before);
      expect(await record077()).toBe(STAMP);
      expect(await valuePresent()).toBe(true);
    });
    expect(await record077()).toBe(STAMP);
  });

  it("with a later migration recorded, 064 refuses 077 pasted again unless it is the named re-application (as 078 will find it)", async () => {
    await owner.query("begin");
    try {
      await owner.query(
        "insert into public.applied_migrations (filename, confidence, note, recorded_at) values ('078_later_than_077.sql', 'assumed', 'migration-077.db.test', now() + interval '1 day')"
      );
      await owner.query("savepoint plain");
      await expect(owner.query(M077)).rejects.toThrow(
        /re-applying an older migration out of order is refused/
      );
      await owner.query("rollback to savepoint plain");
      await owner.query("select set_config('platform.migration_reapply', $1, true)", [
        FILE,
      ]);
      await owner.query(M077);
      expect(await record077()).toBe(STAMP);
    } finally {
      await owner.query("rollback");
    }
    expect(await record077()).toBe(STAMP);
  });
});

dbDescribe(
  "migration 077's floor readings across tenants (TASK-232; reviews R7-A M-1, M-2, L-1–L-3, R7-B M-1, L-3)",
  () => {
    it("077's five floor readings: their rights, search_path pg_catalog, pg_temp, an owner that bypasses row-level security, and run by that owner and app_tenant alone — not PUBLIC, anon, authenticated or service_role (R7-A L-1, R7-B L-3) [hostile:role]", async () => {
      const rows = (
        await owner.query<{
          name: string;
          definer: boolean;
          config: string[] | null;
          acl: string[];
          bypass: boolean;
          others: string[];
        }>(
          `select p.proname as name, p.prosecdef as definer, p.proconfig as config,
                (select array_agg(case when a.grantee = 0 then 'PUBLIC'
                                       when a.grantee = p.proowner then 'OWNER'
                                       else a.grantee::regrole::text end || ':' || a.privilege_type
                                  order by 1)
                   from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a) as acl,
                (select r.rolsuper or r.rolbypassrls from pg_roles r where r.oid = p.proowner) as bypass,
                array(select x.role from (values ('anon'), ('authenticated'), ('service_role'), ('public')) x(role)
                       where (x.role = 'public' or to_regrole(x.role) is not null)
                         and has_function_privilege(x.role, p.oid, 'execute')) as others
           from pg_proc p
          where p.pronamespace = 'public'::regnamespace and p.proname like 'erasure\\_floor\\_%'
          order by p.proname`
        )
      ).rows;
      expect(rows.map((r) => r.name)).toEqual(Object.keys(FLOOR_FUNCTIONS));
      for (const r of rows) {
        expect(r).toMatchObject({
          definer: FLOOR_FUNCTIONS[r.name],
          config: ["search_path=pg_catalog, pg_temp"],
          acl: ["OWNER:EXECUTE", "app_tenant:EXECUTE"],
          bypass: true,
          others: [],
        });
      }
      // The roles the checks name exist here (the Supabase shim): "none of them" is a real answer.
      expect(
        (
          await one<{ n: number }>(
            "select count(*)::int as n from pg_roles where rolname in ('anon', 'authenticated', 'service_role')"
          )
        ).n
      ).toBe(3);
    });

    it("erasure_floor_missing names nothing as 077 makes them; a grant added, a body replaced or an owner without BYPASSRLS is named (each in a transaction rolled back) [hostile:store-down]", async () => {
      const named = async () =>
        (
          await owner.query<{ m: string }>(
            "select m from public.erasure_floor_missing() m"
          )
        ).rows.map((r) => r.m);
      expect(await named()).toEqual([]);
      for (const [change, says] of [
        [
          "grant execute on function public.erasure_floor_counts() to service_role",
          /^public\.erasure_floor_counts\(\): not as migration 077 makes it/,
        ],
        [
          "create or replace function public.erasure_floor_lasting() returns table (id uuid, tenant_id uuid, approver boolean, operator boolean) language sql stable security invoker set search_path = pg_catalog, pg_temp as $$ select null::uuid, null::uuid, false, false where false $$",
          /^public\.erasure_floor_lasting\(\): not as migration 077 makes it/,
        ],
        [
          "create role r8_no_bypass nologin; alter function public.erasure_floor_settle() owner to r8_no_bypass",
          /^public\.erasure_floor_settle\(\): its owner does not bypass row-level security$/,
        ],
      ] as const) {
        await owner.query("begin");
        try {
          await owner.query(change);
          expect(await named()).toEqual([expect.stringMatching(says)]);
        } finally {
          await owner.query("rollback");
        }
      }
      expect(await named()).toEqual([]);
    });

    it("the readings across tenants answer only a transaction holding the floor's deployment lock: refused without it, and under a tenant's own key (a single-tenant deployment never takes the deployment's) [hostile:role]", async () => {
      for (const fn of ["erasure_floor_counts()", "erasure_floor_settle()"]) {
        for (const key of [null, `erasure_approvers:${t.id.toLowerCase()}`]) {
          const c = await requestTx(t.id);
          try {
            if (key) await lockKey(c, key);
            await expect(c.query(`select * from public.${fn}`)).rejects.toThrow(
              /only under the floor's deployment lock/
            );
          } finally {
            await c.query("rollback").catch(() => undefined);
            await c.end();
          }
        }
      }
    });

    it("erasure_floor_counts answers counts only — per other active tenant, its lasting approvers and how many are operators; never an account, a permission or the caller's own tenant (R7-A M-1)", async () => {
      const other = await createTestTenant();
      await other.user("op", "super_admin");
      await other.user("sa", "safety_approver");
      await other.user("m");
      const gone = await createTestTenant();
      await gone.user("off", "super_admin");
      await owner.query("update tenants set status = 'suspended' where id = $1::uuid", [
        gone.id,
      ]);
      const c = await requestTx(t.id);
      try {
        await lockKey(c, DEPLOYMENT_KEY);
        const r = await c.query("select * from public.erasure_floor_counts()");
        expect(r.fields.map((f) => f.name)).toEqual([
          "tenant_id",
          "approvers",
          "operators",
        ]);
        const byTenant = new Map(r.rows.map((x) => [x.tenant_id, x]));
        expect(byTenant.get(other.id.toLowerCase())).toEqual({
          tenant_id: other.id.toLowerCase(),
          approvers: 2,
          operators: 1,
        });
        expect(byTenant.has(t.id.toLowerCase())).toBe(false);
        expect(byTenant.has(gone.id.toLowerCase())).toBe(false);
      } finally {
        await c.query("rollback");
        await c.end();
      }
    });
  }
);

dbDescribe(
  "one counting rule: the staff read and 077's readings agree on every branch (R7-B M-1)",
  () => {
    it("ONE counting rule, every branch: what the staff read (STAFF_SQL, the floor's own count) and erasure_floor_counts say of another tenant agree — role, inherited role, entitlements with and without an end date, expired, revoked, a group off, standing (R7-B M-1)", async () => {
      const o = await createTestTenant();
      const q = (sql: string, v: unknown[] = []) => owner.query(sql, v);
      const roleId = async (name: string) =>
        (await q("select id from roles where name = $1", [name])).rows[0]!.id as string;
      const group = async (codes: string[], active = true) => {
        const id = (
          await q(
            "insert into entitlement_groups (code, display_name, is_active) values ($1, $1, $2) returning id",
            [`r8-${randomUUID().slice(0, 8)}`, active]
          )
        ).rows[0]!.id as string;
        await q(
          `insert into entitlement_permissions (entitlement_group_id, permission_id)
         select $1::uuid, id from permissions where code = any($2::text[])`,
          [id, codes]
        );
        return id;
      };
      const give = (user: string, g: string, extra = "", v: unknown[] = []) =>
        q(
          `insert into user_entitlements (tenant_id, user_id, entitlement_group_id${extra ? ", " + extra.split("=")[0] : ""})
         values ($1::uuid, $2::uuid, $3::uuid${extra ? ", $4" : ""})`,
          [o.id, user, g, ...v]
        );
      const ERASURE = ["admin_purge_user_data", "can_access_admin"];
      const inheriting = (
        await q(
          "insert into roles (name, display_name, description) values ($1, $1, 'r8') returning id",
          [`r8-inherits-${o.id.slice(0, 8)}`]
        )
      ).rows[0]!.id as string;
      await q(
        "insert into role_inheritance (role_id, inherits_from_id) values ($1::uuid, $2::uuid)",
        [inheriting, await roleId("safety_approver")]
      );
      const on = await group(ERASURE);
      const off = await group(ERASURE, false);
      const operate = await group(["platform_operate"]);
      const purgeGroup = await group(["admin_purge_user_data"]);
      const adminGroup = await group(["can_access_admin"]);
      // Roles granting one of the two approver permissions alone (review R8-A M-2).
      const oneRole = async (code: string) => {
        const id = (
          await q(
            "insert into roles (name, display_name, description) values ($1, $1, 'r9') returning id",
            [`r9-${code}-${o.id.slice(0, 8)}`]
          )
        ).rows[0]!.id as string;
        await q(
          "insert into role_permissions (role_id, permission_id) select $1::uuid, id from permissions where code = $2",
          [id, code]
        );
        return id;
      };
      const purgeRole = await oneRole("admin_purge_user_data");
      const adminRole = await oneRole("can_access_admin");
      const withRole = async (label: string, role: string) => {
        const u = await o.user(label);
        await q("update users set role_id = $2::uuid where id = $1::uuid", [u, role]);
        return u;
      };
      const inThirtyDays = new Date(Date.now() + 30 * 86_400_000).toISOString();
      try {
        // Counted (lasting approvers): by role; by an inherited role; by an entitlement with no end
        // date; restricted and suspended accounts whose end has passed; an operator by role.
        await o.user("role", "safety_approver");
        const inh = await o.user("inherited");
        await q("update users set role_id = $2::uuid where id = $1::uuid", [
          inh,
          inheriting,
        ]);
        await give(await o.user("lasting"), on);
        const rEnded = await o.user("restricted-ended", "safety_approver");
        await q(
          "update users set account_status = 'restricted', restricted_until = now() - interval '1 day' where id = $1::uuid",
          [rEnded]
        );
        const sEnded = await o.user("suspended-ended", "safety_approver");
        await q(
          "update users set account_status = 'suspended', suspended_until = now() - interval '1 day' where id = $1::uuid",
          [sEnded]
        );
        await o.user("operator", "super_admin");
        // An approver whose platform_operate expires: counted, not as an operator.
        const opExp = await o.user("operator-expiring", "safety_approver");
        await give(opExp, operate, "expires_at=", [
          new Date(Date.now() + 30 * 86_400_000).toISOString(),
        ]);
        // Not counted: an entitlement that expires, one expired, one revoked, a group turned off;
        // restricted or suspended now; deleted.
        await give(await o.user("expiring"), on, "expires_at=", [
          new Date(Date.now() + 30 * 86_400_000).toISOString(),
        ]);
        await give(await o.user("expired"), on, "expires_at=", [
          new Date(Date.now() - 86_400_000).toISOString(),
        ]);
        await give(await o.user("revoked"), on, "revoked_at=", [
          new Date().toISOString(),
        ]);
        await give(await o.user("group-off"), off);
        const rNow = await o.user("restricted-now", "safety_approver");
        await q(
          "update users set account_status = 'restricted', restricted_until = now() + interval '1 day' where id = $1::uuid",
          [rNow]
        );
        const sNow = await o.user("suspended-now", "safety_approver");
        await q(
          "update users set account_status = 'suspended', suspended_until = now() + interval '1 day' where id = $1::uuid",
          [sNow]
        );
        const del = await o.user("deleted", "safety_approver");
        await q("update users set deleted_at = now() where id = $1::uuid", [del]);
        // Not counted either (review R8-A M-2): one of the two approver permissions alone; or both,
        // one of them only by an entitlement that expires; and an expired grant is not held at all.
        await withRole("purge-only", purgeRole);
        await withRole("admin-area-only", adminRole);
        await give(
          await withRole("purge-by-role-admin-expiring", purgeRole),
          adminGroup,
          "expires_at=",
          [inThirtyDays]
        );
        await give(
          await withRole("admin-by-role-purge-expiring", adminRole),
          purgeGroup,
          "expires_at=",
          [inThirtyDays]
        );
        const expiredPurge = await withRole("admin-by-role-purge-expired", adminRole);
        await give(expiredPurge, purgeGroup, "expires_at=", [
          new Date(Date.now() - 86_400_000).toISOString(),
        ]);

        // The floor's own count, from the staff read on the owner's connection.
        const staff = (await q(STAFF_SQL)).rows
          .filter((r) => r.tenant_id === o.id.toLowerCase())
          .map((r) => ({
            userId: r.id as string,
            sub: "",
            tenantId: r.tenant_id as string,
            email: null,
            roleName: "x",
            permissions: r.permissions as string[],
            floor: {
              approver: r.floor_approver as boolean,
              operator: r.floor_operator as boolean,
            },
          }));
        // An expired grant is no permission at all: never in `permissions`, never eligible to
        // approve an erasure (dual control's own reading — review R8-A M-2 (e)).
        const expired = staff.find((x) => x.userId === expiredPurge)!;
        expect(expired.permissions).not.toContain("admin_purge_user_data");
        expect(
          eligibleApprovers(staff, { permissions: ERASURE }).map((a) => a.userId)
        ).not.toContain(expiredPurge);
        const counted = floorState(staff).approvers;
        const expected = { approvers: 7, operators: 1 };
        expect({
          approvers: counted.length,
          operators: counted.filter((a) => a.operator).length,
        }).toEqual(expected);
        // 077's reading of the same tenant, from another tenant's request under the floor's lock.
        const c = await requestTx(t.id);
        try {
          await lockKey(c, DEPLOYMENT_KEY);
          const row = (
            await c.query(
              "select * from public.erasure_floor_counts() where tenant_id = $1",
              [o.id.toLowerCase()]
            )
          ).rows[0];
          expect(row).toEqual({ tenant_id: o.id.toLowerCase(), ...expected });
        } finally {
          await c.query("rollback");
          await c.end();
        }
      } finally {
        await dropTestTenants();
        await q("delete from role_inheritance where role_id = $1::uuid", [inheriting]);
        await q("delete from roles where id = $1::uuid", [inheriting]);
        for (const r of [purgeRole, adminRole]) {
          await q("delete from role_permissions where role_id = $1::uuid", [r]);
          await q("delete from roles where id = $1::uuid", [r]);
        }
        for (const g of [on, off, operate, purgeGroup, adminGroup]) {
          await q("delete from user_entitlements where entitlement_group_id = $1::uuid", [
            g,
          ]);
          await q(
            "delete from entitlement_permissions where entitlement_group_id = $1::uuid",
            [g]
          );
          await q("delete from entitlement_groups where id = $1::uuid", [g]);
        }
        t = await createTestTenant();
      }
    });
  }
);

dbDescribe(
  "077's settle and rollback, and the guide's owner checks (R7-A M-2, L-1–L-3)",
  () => {
    it("erasure_floor_settle holds only the other tenants' lasting operators: never a member's row, another approver's, or the caller's tenant's (R7-A M-2, L-3)", async () => {
      const other = await createTestTenant();
      const op = await other.user("op", "super_admin");
      const sa = await other.user("sa", "safety_approver");
      const m = await other.user("m");
      const mine = await t.user("mine", "super_admin");
      const c = await requestTx(t.id);
      try {
        await lockKey(c, DEPLOYMENT_KEY);
        const held = (
          await c.query<{ held: number }>("select public.erasure_floor_settle() as held")
        ).rows[0]!.held;
        expect(held).toBeGreaterThanOrEqual(1);
        const tryUpdate = async (id: string) => {
          await owner.query("begin");
          try {
            await owner.query("set local lock_timeout = '300ms'");
            await owner.query("update users set deleted_at = now() where id = $1::uuid", [
              id,
            ]);
            return "free";
          } catch (e) {
            return /lock timeout/.test(String(e)) ? "held" : String(e);
          } finally {
            await owner.query("rollback");
          }
        };
        expect(await tryUpdate(op)).toBe("held");
        expect(await tryUpdate(sa)).toBe("free");
        expect(await tryUpdate(m)).toBe("free");
        expect(await tryUpdate(mine)).toBe("free");
      } finally {
        await c.query("rollback");
        await c.end();
      }
    });

    it("the lock check is this backend's own exclusive lock: another session holding the key, or a shared lock, opens nothing (R8-A L-1, Nit-1) [hostile:role]", async () => {
      const holder = new Client({
        connectionString: process.env.TEST_DATABASE_OWNER_URL,
      });
      await holder.connect();
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        DEPLOYMENT_KEY,
      ]);
      try {
        for (const fn of ["erasure_floor_counts()", "erasure_floor_settle()"]) {
          const c = await requestTx(t.id);
          try {
            await expect(c.query(`select * from public.${fn}`)).rejects.toThrow(
              /only under the floor's deployment lock/
            );
          } finally {
            await c.query("rollback").catch(() => undefined);
            await c.end();
          }
        }
      } finally {
        await holder.query("rollback");
        await holder.end();
      }
      const shared = await requestTx(t.id);
      try {
        await shared.query(
          "select pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
          [DEPLOYMENT_KEY]
        );
        await expect(
          shared.query("select * from public.erasure_floor_counts()")
        ).rejects.toThrow(/only under the floor's deployment lock/);
      } finally {
        await shared.query("rollback").catch(() => undefined);
        await shared.end();
      }
    });

    it("erasure_floor_settle holds no suspended tenant's operator (only active tenants count: R8-A L-1)", async () => {
      const gone = await createTestTenant();
      const op = await gone.user("op", "super_admin");
      await owner.query("update tenants set status = 'suspended' where id = $1::uuid", [
        gone.id,
      ]);
      const c = await requestTx(t.id);
      try {
        await lockKey(c, DEPLOYMENT_KEY);
        await c.query("select public.erasure_floor_settle()");
        await owner.query("begin");
        try {
          await owner.query("set local lock_timeout = '300ms'");
          await expect(
            owner.query("update users set deleted_at = now() where id = $1::uuid", [op])
          ).resolves.toBeDefined();
        } finally {
          await owner.query("rollback");
        }
      } finally {
        await c.query("rollback");
        await c.end();
      }
    });

    it("erasure_floor_missing names an owner whose role loses BYPASSRLS, its fingerprint unchanged (R8-A L-1)", async () => {
      // 077's own readiness step (the fingerprints and erasure_floor_missing), taken from its text
      // and run again with the four owned by a role that bypasses row-level security; then that
      // role loses BYPASSRLS — owner, body and grants unchanged.
      const from = M077.indexOf(
        "  select pg_catalog.string_agg(pg_catalog.format('(%L, %L)'"
      );
      const to = M077.indexOf("  $ddl$, prints);") + "  $ddl$, prints);".length;
      expect(from).toBeGreaterThan(0);
      const step = M077.slice(from, to);
      const named = async () =>
        (
          await owner.query<{ m: string }>(
            "select m from public.erasure_floor_missing() m"
          )
        ).rows.map((r) => r.m);
      await owner.query("begin");
      try {
        await owner.query("create role r9_owner nologin bypassrls");
        for (const f of ["effective", "lasting", "counts", "settle"])
          await owner.query(
            `alter function public.erasure_floor_${f}() owner to r9_owner`
          );
        await owner.query("drop function public.erasure_floor_missing()");
        // As 077 runs it: search_path pg_catalog, pg_temp (names written schema-qualified).
        await owner.query("set local search_path = pg_catalog, pg_temp");
        await owner.query(`do $t$ declare prints text; begin\n${step}\nend $t$`);
        await owner.query("set local search_path = public, pg_catalog");
        expect(await named()).toEqual([]);
        await owner.query("alter role r9_owner nobypassrls");
        expect(await named()).toEqual(
          ["counts", "effective", "lasting", "settle"].map(
            (f) =>
              `public.erasure_floor_${f}(): its owner does not bypass row-level security`
          )
        );
      } finally {
        await owner.query("rollback");
      }
    });

    it("077 pasted again (the alert's remedy) makes the five afresh: a stray grant and a changed owner are gone, never carried into its fingerprints (R8-A L-3)", async () => {
      await reapplying(async () => {
        await owner.query("create role r9_stray nologin");
        await owner.query(
          "grant execute on function public.erasure_floor_counts() to r9_stray"
        );
        await owner.query(
          "alter function public.erasure_floor_settle() owner to service_role"
        );
        const before = (
          await owner.query<{ m: string }>(
            "select m from public.erasure_floor_missing() m"
          )
        ).rows.map((r) => r.m);
        expect(before).toEqual([
          expect.stringMatching(
            /^public\.erasure_floor_counts\(\): not as migration 077/
          ),
          expect.stringMatching(
            /^public\.erasure_floor_settle\(\): not as migration 077/
          ),
        ]);
        await owner.query(M077);
        expect(
          (await owner.query("select m from public.erasure_floor_missing() m")).rows
        ).toEqual([]);
        expect(
          await one<{ can: boolean; owner: string }>(
            `select has_function_privilege('r9_stray', 'public.erasure_floor_counts()', 'execute') as can,
                      (select proowner::regrole::text from pg_proc
                        where oid = 'public.erasure_floor_settle()'::regprocedure) as owner`
          )
        ).toEqual({ can: false, owner: "postgres" });
      });
    });

    it("the rollback drops the five readings; 077 pasted again makes them again", async () => {
      await reapplying(async () => {
        expect(await floorFunctions()).toBe(5);
        await owner.query(ROLLBACK);
        expect(await floorFunctions()).toBe(0);
        await owner.query(M077);
        expect(await floorFunctions()).toBe(5);
      });
      expect(await floorFunctions()).toBe(5);
    });

    it("077 pasted over R9's index name keeps one index, by the table's convention: user_entitlements_group_idx dropped (by the rollback too), idx_user_entitlements_group made (R9-B Nit-5)", async () => {
      const names = async () =>
        (
          await owner.query(
            `select indexname from pg_indexes where schemaname = 'public'
                and tablename = 'user_entitlements'
                and indexname in ('user_entitlements_group_idx', 'idx_user_entitlements_group')
              order by indexname`
          )
        ).rows.map((r) => r.indexname);
      await reapplying(async () => {
        await owner.query(ROLLBACK);
        expect(await names()).toEqual([]);
        // A database R9's 077 was pasted on: its index under the old name, which the rollback
        // drops too, and 077 pasted again replaces.
        const r9Index =
          "create index user_entitlements_group_idx on public.user_entitlements (entitlement_group_id)";
        await owner.query(r9Index);
        await owner.query(ROLLBACK);
        expect(await names()).toEqual([]);
        await owner.query(r9Index);
        await owner.query(M077);
        expect(await names()).toEqual(["idx_user_entitlements_group"]);
      });
      expect(await names()).toEqual(["idx_user_entitlements_group"]);
    });

    it("the migration guide's owner checks on this database: Step 2 as expected, 077's index there; after the rollback, Step 0 as on a re-landing, the index gone (R7-A L-1, L-2; R9-B Nit-4)", async () => {
      const guide = readFileSync(join(ROOT, "docs", "MIGRATION_v5_to_v6.md"), "utf8");
      const section = guide.slice(guide.indexOf("#### 077"));
      const sql = (step: string) =>
        new RegExp(`\\*\\*Step ${step} — [\\s\\S]*?\`\`\`sql\\n([\\s\\S]*?)\`\`\``).exec(
          section
        )?.[1] ?? "";
      const check = (await owner.query(sql("2"))).rows[0];
      expect(check).toEqual({
        value_present: true,
        recorded_077: "1",
        checksum_matches: true,
        floor_functions: "5",
        fingerprints_match: true,
        acl_exact: true,
        owner_bypasses_rls: true,
        floor_missing: "0",
        floor_index: "1",
      });
      await reapplying(async () => {
        await owner.query(ROLLBACK);
        expect((await owner.query(sql("0"))).rows[0]).toMatchObject({
          recorded_076: "1",
          recorded_077: "0",
          value_present: true,
          floor_functions: "0",
          floor_index: "0",
        });
      });
    });
  }
);
