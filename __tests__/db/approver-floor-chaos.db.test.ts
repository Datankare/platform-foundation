/**
 * @jest-environment node
 */
/**
 * __tests__/db/approver-floor-chaos.db.test.ts — the two-approver floor under every kind of change
 * at once, on Postgres: no deadlock, no 503, no timeout (TASK-232; review R7-A Q2, committed in
 * round 8 as BRIEF-R8 asks)
 *
 * Reviewer R7-A's chaos probe, kept and widened (reviews R8-A L-4, R8-B Nit-6): rounds of changes
 * started together — a role's permissions added and removed (the command bar's assign_permissions),
 * an entitlement group turned off and on (it grants the erasure's permissions), both of workspace
 * A's approvers demoted, one deleting its own account, a member promoted, an entitlement given and
 * revoked, a member's own deletion, another workspace suspended (then resumed) — while workspace
 * D's two lasting operators (counted by A in a shared deployment, so 077's settle holds them) leave
 * or are demoted. A starts at exactly two approvers of its own (in a shared deployment A counts D's
 * two operators too), so its changes contend for the last places. In a shared and a single-tenant
 * deployment, on pools of four and of one. Every outcome must be an answer: a success, or the
 * floor's coded refusal; Postgres's deadlock count (pg_stat_database) must not move; and after
 * every round neither A nor D counts fewer than two lasting approvers (the floor's own count; E,
 * suspended and resumed, never had two and is not asked) (review R9-B Nit-6).
 *
 * The rounds race by timing, so they cannot show that 077's settle is what keeps A at two: a
 * settle that held nothing would lose them only by chance. The last case forces the interleaving
 * (review R8-A L-4, round 10b): a transaction of D, which holds no floor lock, has written its
 * lasting operator's deletion and is held open by the test (a gate) while A's approver leaves.
 * 077's settle takes that operator's row for share, so A's change waits for D's (seen by state:
 * A's backend blocked by D's), and then counts it gone and is refused; a settle that held nothing
 * would count the operator still there, let A's approver go, and leave A at one when D commits.
 * No assertion depends on time: each wait is a state, bounded only to fail by name.
 *
 * hostile:race the point of the file: every floor path at once, in both lock scopes, at pool 1
 * hostile:role approvers, members and an operator all change at once
 * hostile:self a member deletes its own account while catalog changes run
 * hostile:store-down a pool of one: a second connection asked for under the floor's lock would
 *   time out
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req-test",
}));

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { withOwnerTx, withTenantTx } from "@/platform/data";
import { setDataPoolFactory } from "@/platform/data/pool";
import { runWithTenant } from "@/platform/tenancy/context";
import { softDeleteUser } from "@/platform/auth/gdpr-deletion";
import { assignUserRole } from "@/platform/auth/role-assignment";
import { grantEntitlement, revokeEntitlement } from "@/platform/auth/entitlements";
import { handleAssignPermissions } from "@/app/api/admin/ai/handlers/roles";
import { handleSetEntitlementGroupActive } from "@/app/api/admin/ai/handlers/entitlements";
import { resumeTenant, suspendTenant } from "@/platform/tenancy/admin";
import type { VerifiedAdmin } from "@/platform/auth/role-governance";
import { approversOf, countedState } from "@/platform/admin/erasure-approvers";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  testPoolConfig,
} from "../helpers/db";
import { RACE_TEST_MS, RACE_WAIT_MS } from "../helpers/lock-wait";

const owner = <R extends Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  withOwnerTx("tenant-lifecycle", (tx) => tx.query<R>(sql, values));

/** Deadlocks Postgres has detected in this database so far. */
const deadlocks = async () =>
  Number(
    (
      await owner<{ n: string }>(
        "select deadlocks::text as n from pg_stat_database where datname = current_database()"
      )
    ).rows[0]?.n ?? 0
  );

/** An admin the role rules allow everything, an operator (never one of the staff counted). */
const ACTOR: VerifiedAdmin = {
  userId: randomUUID(),
  sub: `actor-${randomUUID()}`,
  roleName: "super_admin",
  permissions: ["*"],
};

type Outcome = { readonly ok: unknown } | { readonly err: string };
const settled = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    (ok) => ({ ok }),
    (e: unknown) => ({
      err:
        e instanceof Error
          ? `${e.name}: ${e.message} ${(e as { code?: string }).code ?? ""}`
          : String(e),
    })
  );

/**
 * An outcome that is not an answer: a thrown error that is not the floor's refusal, or a result
 * that names a deadlock, a timeout, a store's failure or an unavailable service.
 */
function notAnAnswer(r: Outcome): boolean {
  if ("err" in r) return !/ApproverFloorRefused|approver_floor/.test(r.err);
  const text = JSON.stringify(r.ok ?? null);
  return /40P01|deadlock|service\.unavailable|did not complete|timeout|write_failed|action_failed|internal/i.test(
    text
  );
}

async function pools(max: number): Promise<void> {
  process.env.DATABASE_POOL_MAX = String(max);
  await setDataPoolFactory((role) => new Pool(testPoolConfig(role)));
}

dbDescribe(
  "the two-approver floor under every change at once (reviews R7-A Q2, R8-A L-4)",
  () => {
    beforeAll(connectTestDatabase);
    afterEach(async () => {
      await pools(4);
      await dropTestTenants();
    });
    afterAll(disconnectTestDatabase);

    for (const mode of ["shared", "single"] as const) {
      for (const max of [4, 1]) {
        it(`${mode}, a pool of ${max}: every change at once, three rounds — each answered, no deadlock, no workspace below two [hostile:race]`, async () => {
          await pools(max);
          const A = await createTestTenant();
          const D = await createTestTenant();
          const E = await createTestTenant();
          const inA = <T>(fn: () => Promise<T>) =>
            runWithTenant({ tenantId: A.id, mode }, fn);
          const inD = <T>(fn: () => Promise<T>) =>
            runWithTenant({ tenantId: D.id, mode }, fn);
          // A: exactly two approvers of its own. D: an approver and two lasting operators.
          const a1 = await A.user("a1", "safety_approver");
          const a2 = await A.user("a2", "safety_approver");
          await D.user("d1", "safety_approver");
          const dop1 = await D.user("dop1", "super_admin");
          const dop2 = await D.user("dop2", "super_admin");
          await E.user("e1", "safety_approver");
          const g = randomUUID();
          await owner(
            "insert into entitlement_groups (id, code, display_name, is_active) values ($1::uuid, $2, $2, true)",
            [g, `chaos-${g.slice(0, 8)}`]
          );
          await owner(
            `insert into entitlement_permissions (entitlement_group_id, permission_id)
           select $1::uuid, id from permissions where code in ('admin_purge_user_data', 'can_access_admin')`,
            [g]
          );
          const before = await deadlocks();
          const failures: unknown[] = [];
          const below: unknown[] = [];
          try {
            for (let i = 0; i < 3; i++) {
              const m = await A.user(`m${i}`);
              const n = await A.user(`n${i}`);
              const changes: Promise<unknown>[] = [
                inA(() =>
                  handleAssignPermissions(
                    { role_name: "moderator", add: ["can_view_reports"] },
                    ACTOR
                  )
                ),
                inA(() =>
                  handleAssignPermissions(
                    { role_name: "moderator", remove: ["can_view_reports"] },
                    ACTOR
                  )
                ),
                inA(() =>
                  handleSetEntitlementGroupActive(
                    { group_id: g, is_active: i % 2 === 1 },
                    ACTOR
                  )
                ),
                inA(() =>
                  handleSetEntitlementGroupActive({ group_id: g, is_active: true }, ACTOR)
                ),
                inA(() =>
                  withTenantTx((tx) =>
                    assignUserRole(tx, ACTOR, a1, { name: "moderator" })
                  )
                ),
                inA(() =>
                  withTenantTx((tx) =>
                    assignUserRole(tx, ACTOR, a2, { name: "moderator" })
                  )
                ),
                inA(() => softDeleteUser(a2, a2)),
                inA(() =>
                  withTenantTx((tx) =>
                    assignUserRole(tx, ACTOR, n, { name: "safety_approver" })
                  )
                ),
                inA(() =>
                  grantEntitlement({ userId: m, entitlementGroupId: g, grantedBy: ACTOR })
                ),
                inA(() =>
                  revokeEntitlement({
                    userId: m,
                    entitlementGroupId: g,
                    revokedBy: ACTOR,
                  })
                ),
                inA(() => softDeleteUser(m, m)),
                // D's lasting operators, counted by A in a shared deployment (077 settles them).
                inD(() => softDeleteUser(dop1, dop1)),
                inD(() =>
                  withTenantTx((tx) =>
                    assignUserRole(tx, ACTOR, dop2, { name: "moderator" })
                  )
                ),
                inD(() =>
                  suspendTenant(
                    { userId: dop2 },
                    E.id,
                    "a reason long enough to be accepted"
                  )
                ),
              ];
              const outcomes = await Promise.all(changes.map(settled));
              outcomes.forEach((r, k) => {
                if (notAnAnswer(r)) failures.push({ round: i, change: k, r });
              });
              // Neither A nor D below two, by the floor's own count (owner transaction, every
              // tenant); E never had two (R9-B Nit-6).
              const state = await withOwnerTx("operator", (tx) =>
                countedState(tx, "deployment", mode === "shared")
              );
              for (const t of [A.id, D.id]) {
                const counted = approversOf(
                  state.approvers,
                  t.toLowerCase(),
                  mode === "shared"
                ).count;
                if (counted < 2)
                  below.push({ round: i, tenant: t === A.id ? "A" : "D", counted });
              }
              await inD(() =>
                resumeTenant(
                  { userId: dop2 },
                  E.id,
                  "a reason long enough to be accepted"
                )
              ).catch(() => undefined);
              // The next round starts as this one did.
              await owner(
                "update users set role_id = (select id from roles where name = 'safety_approver'), deleted_at = null where id = any($1::uuid[])",
                [[a1, a2]]
              );
              await owner(
                "update users set role_id = (select id from roles where name = 'super_admin'), deleted_at = null where id = any($1::uuid[])",
                [[dop1, dop2]]
              );
              await owner(
                "update entitlement_groups set is_active = true where id = $1::uuid",
                [g]
              );
            }
            // A deadlock's count is flushed when its backend goes idle: given that moment
            // (bounded).
            await new Promise((r) => setTimeout(r, 1_200));
            expect(failures).toEqual([]);
            expect(below).toEqual([]);
            expect((await deadlocks()) - before).toBe(0);
          } finally {
            await owner(
              "delete from user_entitlements where entitlement_group_id = $1::uuid",
              [g]
            );
            await owner(
              "delete from entitlement_permissions where entitlement_group_id = $1::uuid",
              [g]
            );
            await owner("delete from entitlement_groups where id = $1::uuid", [g]);
          }
        }, 600_000);
      }
    }

    it(
      "the race forced (review R8-A L-4): D's lasting operator's deletion written and held open while A's approver leaves — 077's settle waits for it and A is refused, every round; A never below two [hostile:race]",
      async () => {
        await pools(4);
        const A = await createTestTenant();
        const D = await createTestTenant();
        const inA = <T>(fn: () => Promise<T>) =>
          runWithTenant({ tenantId: A.id, mode: "shared" }, fn);
        const inD = <T>(fn: () => Promise<T>) =>
          runWithTenant({ tenantId: D.id, mode: "shared" }, fn);
        // A counts its two approvers and D's lasting operator: 3. a1 leaving leaves 2 — only while
        // dop stays; with dop gone it leaves 1, and is refused.
        const a1 = await A.user("a1", "safety_approver");
        await A.user("a2", "safety_approver");
        const dop = await D.user("dop", "super_admin");
        const countedA = async () =>
          approversOf(
            (await withOwnerTx("operator", (tx) => countedState(tx, "deployment", true)))
              .approvers,
            A.id.toLowerCase(),
            true
          ).count;
        const seen: { waited: boolean; refused: boolean; countedA: number }[] = [];
        for (let round = 0; round < 5; round++) {
          // The gate: D's transaction (no floor lock) writes dop's deletion, says which backend it
          // is, and waits — open, uncommitted — until the test lets it go.
          let pid = 0;
          let written!: () => void;
          const inside = new Promise<void>((r) => (written = r));
          let release!: () => void;
          const held = new Promise<void>((r) => (release = r));
          const deleting = inD(() =>
            withTenantTx(async (tx) => {
              await tx.query("update users set deleted_at = now() where id = $1::uuid", [
                dop,
              ]);
              pid = Number(
                (await tx.query<{ pid: number }>("select pg_backend_pid() as pid"))
                  .rows[0]?.pid
              );
              written();
              await held;
            })
          );
          let leaving: Promise<unknown> = Promise.resolve();
          let waited: boolean;
          try {
            await Promise.race([
              inside,
              deleting.then(() => {
                throw new Error("D's transaction ended before the gate");
              }),
            ]);
            leaving = inA(() => softDeleteUser(a1, a1));
            // By state: A's backend blocked by D's (077's settle on dop's row), or A answered
            // first (it did not wait). Bounded only to fail by name.
            let done = false;
            void leaving.then(
              () => (done = true),
              () => (done = true)
            );
            const deadline = Date.now() + RACE_WAIT_MS;
            for (;;) {
              if (done) {
                waited = false;
                break;
              }
              const n = Number(
                (
                  await owner<{ n: number }>(
                    "select count(*)::int as n from pg_stat_activity where $1::int = any (pg_blocking_pids(pid))",
                    [pid]
                  )
                ).rows[0]?.n ?? 0
              );
              if (n > 0) {
                waited = true;
                break;
              }
              if (Date.now() > deadline)
                throw new Error(
                  `round ${round}: A's leaving neither waited on D nor answered in ${RACE_WAIT_MS} ms`
                );
              await new Promise((r) => setTimeout(r, 5));
            }
          } finally {
            release();
          }
          await deleting;
          const r = (await leaving) as { floor?: { left?: number } };
          seen.push({ waited, refused: r.floor?.left === 1, countedA: await countedA() });
          // The next round as this one began: dop and a1 back.
          await owner("update users set deleted_at = null where id = any($1::uuid[])", [
            [a1, dop],
          ]);
        }
        // Every round the same: A waited for D's write (the settle), counted dop gone and was
        // refused at one, and A kept its two.
        expect(seen).toEqual(
          Array.from({ length: 5 }, () => ({ waited: true, refused: true, countedA: 2 }))
        );
      },
      RACE_TEST_MS
    );
  }
);
