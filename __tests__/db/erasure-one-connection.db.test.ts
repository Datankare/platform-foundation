/**
 * @jest-environment node
 */
/**
 * __tests__/db/erasure-one-connection.db.test.ts — every account deletion needs ONE request
 * connection at a time: it works on a pool of one, and N at once on a pool of N do not starve
 * (TASK-232; reviews R4-A M-1, R4-B M1)
 *
 * The `account_deleted` attempt is written in the erasure's own transaction, on its connection
 * (platform/auth/audit.ts deferAttempt); before round 5 it took a second request connection while
 * the first was held, so on DATABASE_POOL_MAX=1 — the documented serverless size — every erasure
 * waited 5 s for a connection that never came and answered 503. Each path that deletes an account
 * runs here on the deployment's own pool settings (poolConfig, its 5 s connect timeout): an
 * account's own deletion (a member's, an approver's: password and single sign-on), the admin
 * erasure (the purge pipeline's handler), a consent's expiry.
 *
 * Round 7 (reviews R6-A M-2, R6-B L-2): the floor's reads of a shared deployment's other tenants —
 * read, settled, read again, under the floor's lock — run on the erasure's own transaction (077's
 * definer functions), never on a second pooled connection. On a pool of one, with a catalog change
 * waiting for the floor's lock on the only owner connection and a tenant's suspension and an
 * operator's "make admin" queued behind it, an approver's deletion that held the lock and then
 * asked for a second connection waited 5 s and answered 503; it now finishes, and so does each
 * change queued, with the floor's answer.
 *
 * Round 10b (review R7-B Nit-6): the queued "make admin" changes the role of one of D's approvers,
 * so it takes the floor's lock and decides on its one owner connection — its locked step. Until
 * then it promoted a member, which never takes the lock, so a second pooled connection asked for
 * in that step went unseen; on a pool of one it now waits 5 s and fails the case.
 *
 * hostile:role a member and an approver, each on one connection
 * hostile:self n/a: the paths' own rules are their tests'
 * hostile:store-down n/a: a pool too small is the failure tested
 * hostile:id-spelling n/a: no id is compared here
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req-test",
}));

import { Client, Pool } from "pg";
import { withOwnerTx } from "@/platform/data";
import { setDataPoolFactory } from "@/platform/data/pool";
import { eraseAccount, softDeleteUser } from "@/platform/auth/gdpr-deletion";
import { recordDeletionRequest } from "@/platform/auth/deletion-request";
import { PARENTAL_CONSENT_EXPIRY_ACTOR } from "@/platform/auth/coppa";
import { AccountErasureHandler } from "@/platform/gdpr";
import { runWithTenant } from "@/platform/tenancy/context";
import { makeTenantAdmin, suspendTenant } from "@/platform/tenancy/admin";
import { assignUserRole } from "@/platform/auth/role-assignment";
import { handleSetEntitlementGroupActive } from "@/app/api/admin/ai/handlers/entitlements";
import { withTenantTx } from "@/platform/data";
import type { VerifiedAdmin } from "@/platform/auth/role-governance";
import { randomUUID } from "node:crypto";
import { ADVISORY_WAITERS_SQL, RACE_TEST_MS, RACE_WAIT_MS } from "../helpers/lock-wait";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
  testPoolConfig,
} from "../helpers/db";

const closed = async (id: string) =>
  (
    await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<{ c: boolean }>(
        "select deleted_at is not null as c from users where id = $1::uuid",
        [id]
      )
    )
  ).rows[0]?.c === true;

const live = async (id: string) =>
  (
    await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<{ n: number }>(
        "select count(*)::int as n from users where id = $1::uuid and deleted_at is null",
        [id]
      )
    )
  ).rows[0]?.n ?? 0;

const roleOf = async (id: string) =>
  (
    await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<{ name: string }>(
        "select r.name from users u join roles r on r.id = u.role_id where u.id = $1::uuid",
        [id]
      )
    )
  ).rows[0]?.name;

const attempts = async (id: string) =>
  (
    await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<{ n: number }>(
        "select count(*)::int as n from audit_log where action = 'account_deleted' and target_id = $1::uuid and details->>'outcome' = 'attempted'",
        [id]
      )
    )
  ).rows[0]?.n ?? 0;

/** The pools made by `pools` (whose queues the race watches). */
const made: { owner?: Pool; request?: Pool } = {};
/** Callers waiting for a connection of either pool. */
const queued = () => (made.owner?.waitingCount ?? 0) + (made.request?.waitingCount ?? 0);

/** The deployment's own pools (poolConfig: its connect timeout), `max` connections each. */
async function pools(max: number): Promise<void> {
  process.env.DATABASE_POOL_MAX = String(max);
  await setDataPoolFactory((role) => {
    const pool = new Pool(testPoolConfig(role));
    made[role] = pool;
    return pool;
  });
}

/** An admin the role rules allow everything, an operator (never one of the staff counted). */
const ACTOR: VerifiedAdmin = {
  userId: randomUUID(),
  sub: `actor-${randomUUID()}`,
  roleName: "super_admin",
  permissions: ["*"],
};

/**
 * The floor's lock `key`, held by a connection of its own (outside the deployment's pools, which
 * the race leaves to the application) — and the same connection to watch who waits.
 */
async function outsideHolder(key: string) {
  const c = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
  await c.connect();
  await c.query("begin");
  await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  const waiters = async () =>
    Number((await c.query<{ n: number }>(ADVISORY_WAITERS_SQL, [key])).rows[0]?.n ?? 0);
  return {
    waiters,
    release: async () => {
      await c.query("rollback").catch(() => undefined);
      await c.end().catch(() => undefined);
    },
  };
}

/** Until `check` holds; refused by name past the deadline or once one of `others` settled. */
async function until(
  check: () => Promise<boolean> | boolean,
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
    if (await check()) return;
    if (settled) throw new Error(`${what}: one side settled first`);
    if (Date.now() > deadline)
      throw new Error(`${what}: not reached in ${RACE_WAIT_MS} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** An inactive entitlement group no one holds (a catalog change's subject), and its removal. */
async function spareGroup(): Promise<{ id: string; drop: () => Promise<void> }> {
  const id = randomUUID();
  await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query(
      "insert into entitlement_groups (id, code, display_name, is_active) values ($1::uuid, $2, $2, false)",
      [id, `floor-${id.slice(0, 8)}`]
    )
  );
  return {
    id,
    drop: () =>
      withOwnerTx("tenant-lifecycle", (tx) =>
        tx.query("delete from entitlement_groups where id = $1::uuid", [id])
      ).then(() => undefined),
  };
}

/** An outcome that is an answer (success, or the floor's refusal) — never a store's failure. */
function answered(r: unknown): void {
  const text = JSON.stringify(r);
  expect(text).not.toMatch(/service\.unavailable|timeout|connection/i);
}

dbDescribe("an account deletion takes one request connection (R4-A M-1, R4-B M1)", () => {
  let t: TestTenant;
  const as = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: t.id, mode: "single" }, fn);

  beforeAll(connectTestDatabase);
  beforeEach(async () => {
    await pools(4);
    t = await createTestTenant();
  });
  afterEach(async () => {
    await pools(4);
    await dropTestTenants();
  });
  afterAll(disconnectTestDatabase);

  it("a pool of one: a member's own deletion, recorded once, in the erasure's own transaction [hostile:role]", async () => {
    const m = await t.user("m");
    await pools(1);
    expect(await as(() => softDeleteUser(m, m))).toMatchObject({ success: true });
    expect(await closed(m)).toBe(true);
    expect(await attempts(m)).toBe(1);
  }, 60_000);

  it("a pool of one: an approver's own deletion (three approvers: the floor's lock taken) [hostile:role]", async () => {
    const a = await t.user("a", "safety_approver");
    await t.user("b", "safety_approver");
    await t.user("c", "safety_approver");
    await pools(1);
    expect(await as(() => softDeleteUser(a, a))).toMatchObject({ success: true });
    expect(await closed(a)).toBe(true);
    expect(await attempts(a)).toBe(1);
  }, 60_000);

  it("a pool of one: a single sign-on account's request, recorded", async () => {
    const m = await t.user("m");
    await pools(1);
    await expect(as(() => recordDeletionRequest(m))).resolves.toEqual({ alert: true });
  }, 60_000);

  it("a pool of one: the admin erasure (the purge pipeline's handler: erasure, then purge)", async () => {
    const admin = await t.user("admin", "safety_approver");
    const m = await t.user("m");
    await pools(1);
    await as(() => new AccountErasureHandler(admin).execute(m, false));
    // Erased, then purged: no live account left (the purge removes the row itself).
    expect(await live(m)).toBe(0);
  }, 60_000);

  it("a pool of one: a consent's expiry (the system's erasure in one call: eraseAccount)", async () => {
    const child = await t.user("child");
    await pools(1);
    expect(
      await as(() =>
        eraseAccount(child, PARENTAL_CONSENT_EXPIRY_ACTOR, {
          system: true,
          trigger: "parental_consent_expired",
        })
      )
    ).toMatchObject({ recorded: true, purged: true });
    expect(await live(child)).toBe(0);
  }, 60_000);

  it("three deletions at once on a pool of three: none starves (each needs one connection)", async () => {
    const ids = [await t.user("m1"), await t.user("m2"), await t.user("m3")];
    await pools(3);
    const results = await Promise.all(ids.map((id) => as(() => softDeleteUser(id, id))));
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.success)).toBe(true);
    for (const id of ids) expect(await closed(id)).toBe(true);
  }, 60_000);
});

dbDescribe(
  "one connection under the floor's lock, with changes queued behind it (R6-A M-2, R6-B L-2)",
  () => {
    beforeAll(connectTestDatabase);
    afterEach(async () => {
      await pools(4);
      await dropTestTenants();
    });
    afterAll(disconnectTestDatabase);

    it(
      "shared, a pool of one: an approver's deletion holding the floor's lock, a catalog change, a tenant's suspension and a \"make admin\" queued — each answers [hostile:role]",
      async () => {
        const A = await createTestTenant();
        const B = await createTestTenant();
        const D = await createTestTenant();
        // Another workspace is suspended, so D stays active (suspending D first refused "make
        // admin" before its lock: review R7-B Nit-6, found in round 10).
        const S = await createTestTenant();
        const a1 = await A.user("a1", "safety_approver");
        await A.user("a2", "safety_approver");
        await A.user("a3", "safety_approver");
        const x = await B.user("x", "super_admin");
        await B.user("b1", "safety_approver");
        await B.user("b2", "safety_approver");
        // d approves in D, beside two more: "make admin" changes an approver's role (admin does
        // not approve), so it takes the floor's lock and runs its locked step on its one owner
        // connection — a promotion of a member never takes it (round 10's d was a member, so its
        // queued make-admin never reached the lock: review R7-B Nit-6, found in round 10b).
        const d = await D.user("d", "safety_approver");
        await D.user("d2", "safety_approver");
        await D.user("d3", "safety_approver");
        const email = `d-${d.slice(0, 8)}@example.test`;
        await withOwnerTx("tenant-lifecycle", (tx) =>
          tx.query(
            "update users set email = $2, email_verified = true where id = $1::uuid",
            [d, email]
          )
        );
        const g = await spareGroup();
        const inA = <T>(fn: () => Promise<T>) =>
          runWithTenant({ tenantId: A.id, mode: "shared" }, fn);
        const inB = <T>(fn: () => Promise<T>) =>
          runWithTenant({ tenantId: B.id, mode: "shared" }, fn);
        await pools(1);
        const holder = await outsideHolder("erasure_approvers:deployment");
        const started: Promise<unknown>[] = [];
        let deletion: Promise<unknown> = Promise.resolve();
        let catalog: Promise<unknown> = Promise.resolve();
        let suspension: Promise<unknown> = Promise.resolve();
        let admin: Promise<unknown> = Promise.resolve();
        try {
          deletion = inA(() => softDeleteUser(a1, a1));
          started.push(deletion);
          await until(
            async () => (await holder.waiters()) >= 1,
            "the deletion queued on the floor",
            started
          );
          // The catalog change takes the only owner connection, then waits for the floor's lock.
          catalog = inA(() =>
            handleSetEntitlementGroupActive({ group_id: g.id, is_active: true }, ACTOR)
          );
          started.push(catalog);
          await until(
            async () => (await holder.waiters()) >= 2,
            "the catalog change queued on the floor",
            started
          );
          suspension = inB(() =>
            suspendTenant({ userId: x }, S.id, "a reason long enough to be accepted")
          );
          admin = inB(() =>
            makeTenantAdmin({ userId: x, admin: { ...ACTOR, userId: x } }, D.id, email)
          );
          started.push(suspension, admin);
          // Each waits for a connection: the request one is the deletion's, the owner one the
          // catalog change's.
          await until(
            () => queued() >= 2,
            "the suspension and make-admin queued for a connection",
            started
          );
        } finally {
          await holder.release();
        }
        const [del, cat, sus, adm] = await Promise.allSettled([
          deletion,
          catalog,
          suspension,
          admin,
        ]);
        try {
          // The deletion held the lock first: it finishes on its one connection.
          expect(del).toMatchObject({ status: "fulfilled", value: { success: true } });
          expect(await closed(a1)).toBe(true);
          expect(cat).toMatchObject({ status: "fulfilled", value: { success: true } });
          // Each answers, and both succeed: "make admin" changed d's role under the floor's lock.
          // A rejection is said with its reason (a pool's timeout, say).
          for (const r of [sus, adm]) {
            expect(
              r.status === "rejected" ? `rejected: ${String(r.reason)}` : r.status
            ).toBe("fulfilled");
            expect(r).toMatchObject({ status: "fulfilled", value: { ok: true } });
            answered((r as PromiseFulfilledResult<unknown>).value);
          }
          expect(await roleOf(d)).toBe("admin");
        } finally {
          await pools(4);
          await g.drop();
        }
      },
      RACE_TEST_MS
    );

    it(
      "single, a pool of one: an approver's deletion holding the floor's lock; a catalog change, a demotion, a tenant's suspension and a \"make admin\" queued — each answers (R7-B Nit-6) [hostile:role]",
      async () => {
        const t = await createTestTenant();
        const a = await t.user("a", "safety_approver");
        const b = await t.user("b", "safety_approver");
        await t.user("c", "safety_approver");
        await t.user("e", "safety_approver");
        const x = await t.user("x", "super_admin");
        const D = await createTestTenant();
        // Another workspace is suspended, so D stays active (suspending D first refused "make
        // admin" before its lock: review R7-B Nit-6, found in round 10).
        const S = await createTestTenant();
        // d approves in D, beside two more: "make admin" changes an approver's role (admin does
        // not approve), so it takes the floor's lock and runs its locked step on its one owner
        // connection — a promotion of a member never takes it (round 10's d was a member, so its
        // queued make-admin never reached the lock: review R7-B Nit-6, found in round 10b).
        const d = await D.user("d", "safety_approver");
        await D.user("d2", "safety_approver");
        await D.user("d3", "safety_approver");
        const email = `d-${d.slice(0, 8)}@example.test`;
        await withOwnerTx("tenant-lifecycle", (tx) =>
          tx.query(
            "update users set email = $2, email_verified = true where id = $1::uuid",
            [d, email]
          )
        );
        const g = await spareGroup();
        const as = <T>(fn: () => Promise<T>) =>
          runWithTenant({ tenantId: t.id, mode: "single" }, fn);
        const fallback = (
          await withOwnerTx("tenant-lifecycle", (tx) =>
            tx.query<{ name: string }>("select name from roles where is_default limit 1")
          )
        ).rows[0]!.name;
        await pools(1);
        const holder = await outsideHolder(`erasure_approvers:${t.id.toLowerCase()}`);
        const started: Promise<unknown>[] = [];
        let deletion: Promise<unknown> = Promise.resolve();
        let catalog: Promise<unknown> = Promise.resolve();
        let demotion: Promise<unknown> = Promise.resolve();
        let suspension: Promise<unknown> = Promise.resolve();
        let admin: Promise<unknown> = Promise.resolve();
        try {
          deletion = as(() => softDeleteUser(a, a));
          started.push(deletion);
          await until(
            async () => (await holder.waiters()) >= 1,
            "the deletion queued on the floor",
            started
          );
          catalog = as(() =>
            handleSetEntitlementGroupActive({ group_id: g.id, is_active: true }, ACTOR)
          );
          started.push(catalog);
          await until(
            async () => (await holder.waiters()) >= 2,
            "the catalog change queued on the floor",
            started
          );
          // The demotion waits for the only request connection (the deletion's).
          demotion = as(() =>
            withTenantTx((tx) => assignUserRole(tx, ACTOR, b, { name: fallback }))
          );
          started.push(demotion);
          await until(
            () => queued() >= 1,
            "the demotion queued for a connection",
            started
          );
          suspension = as(() =>
            suspendTenant({ userId: x }, S.id, "a reason long enough to be accepted")
          );
          admin = as(() =>
            makeTenantAdmin({ userId: x, admin: { ...ACTOR, userId: x } }, D.id, email)
          );
          started.push(suspension, admin);
          await until(
            () => queued() >= 3,
            "the suspension and make-admin queued for a connection",
            started
          );
        } finally {
          await holder.release();
        }
        const [del, cat, dem, sus, adm] = await Promise.allSettled([
          deletion,
          catalog,
          demotion,
          suspension,
          admin,
        ]);
        try {
          expect(del).toMatchObject({ status: "fulfilled", value: { success: true } });
          expect(cat).toMatchObject({ status: "fulfilled", value: { success: true } });
          // Four approvers, a gone: b's demotion leaves two — the floor's answer is "changed".
          expect(dem).toMatchObject({ status: "fulfilled", value: { kind: "changed" } });
          // Each answers, and both succeed: "make admin" changed d's role under the floor's lock.
          // A rejection is said with its reason (a pool's timeout, say).
          for (const r of [sus, adm]) {
            expect(
              r.status === "rejected" ? `rejected: ${String(r.reason)}` : r.status
            ).toBe("fulfilled");
            expect(r).toMatchObject({ status: "fulfilled", value: { ok: true } });
            answered((r as PromiseFulfilledResult<unknown>).value);
          }
          expect(await roleOf(d)).toBe("admin");
        } finally {
          await pools(4);
          await g.drop();
        }
      },
      RACE_TEST_MS
    );
  }
);
