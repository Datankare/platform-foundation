/**
 * @jest-environment node
 */
/**
 * __tests__/db-serial/approver-floor-scale.serial.ts — the two-approver floor's readings at scale:
 * they read candidates only, never every account (TASK-232; reviews R8-A M-1, R9-B M-1) — the
 * serial pass.
 *
 * Another workspace holds 200 000 members (the default role, holding none of the floor's
 * permissions) and two operators. Under the floor's deployment lock, from a third workspace's
 * request transaction, 077's erasure_floor_counts() and erasure_floor_settle() each touch fewer
 * than a tenth of users' pages (R9's role branch, `role_id in (…)`, was a hash join over every
 * account: R10 reads the granting roles' holders through idx_users_role_id), and their own
 * statements read fewer than a tenth of the members, never by a full scan; the staff read over
 * every tenant (STAFF_SQL on an owner transaction: the catalog path and readiness), with 077's
 * readings inside it, reads the users table by its key, never by a full scan, and fewer than a
 * tenth of the rows the base's staff read reads (the query before this batch, kept below as
 * BASE_STAFF_SQL for this comparison only, which reads every account).
 *
 * The bound is the work done, read from the executed plans of every statement — each reading's own
 * statements included: the readings are SQL and PL/pgSQL functions with their own search_path,
 * which PostgreSQL never inlines, so the outer statement's plan shows only a Function Scan and
 * none of their reads (review R10-A Nit-2). auto_explain, loaded in the measuring transaction with
 * log_nested_statements, log_analyze and log_buffers, prints every statement's executed plan,
 * the functions' inner statements among them, as a notice to the measuring session. Each bound
 * is over all of them: the shared buffers the outer statement touched (its count includes the
 * work inside the functions it calls) against the pages of users, the rows of users every plan
 * node of every statement read, and how they read it (no Seq Scan) — none depends on how loaded
 * the machine is; each is planned on statistics from every row of users (D-15) (review R9-B M-1:
 * a wall-clock bound measured the box, and the base's query ran near the 10 s statement
 * timeout). The time is logged, with one generous ceiling as a backstop: BACKSTOP_MS, half the
 * request transactions' statement timeout (10 s by default, platform/providers/
 * environment-contract.ts). The base's read runs with no statement timeout (set local
 * statement_timeout = 0): it is the comparison, not the thing bounded. The measure is
 * PostgreSQL's own (its documentation: "auto_explain", log_nested_statements; "Using EXPLAIN":
 * a node's buffers including its children's); the transaction's pg_stat_get_xact_* tuple counts
 * are not used — an index-only scan of all-visible pages visits no heap tuple ("Index-Only Scans
 * and Covering Indexes"), so they read 0 for the base's full read.
 *
 * In the serial pass (npm run test:db-serial, after the parallel passes; jest's testMatch leaves
 * *.serial.ts out of them): writing and deleting 200 000 accounts would slow every suite running
 * beside it, the time-bounded race tests among them.
 *
 * hostile:role 200 000 members, none a candidate: the readings must not read them
 * hostile:self n/a: no account changes here
 * hostile:store-down n/a: the database is up; the work done is what is measured
 * hostile:id-spelling n/a: no id is compared
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req-test",
}));

import { Client } from "pg";
import { withOwnerTx } from "@/platform/data";
import { STAFF_SQL } from "@/platform/admin/eligible-approvers";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";

const MEMBERS = 200_000;
/** The most rows of users a reading may read: a tenth of the members it must not read. */
const ROWS_BOUND = MEMBERS / 10;
/** A backstop only (the bound is the work done): half the 10 s statement timeout. */
const BACKSTOP_MS = 5_000;

/** The staff read before this batch (base-3b2), for the comparison only. */
const BASE_STAFF_SQL = `
  with eff as (
    select u.id, u.tenant_id, u.cognito_sub, u.email, u.role_id, perm.code
      from users u
      join permissions perm on perm.id in (
        select rp.permission_id from role_permissions rp
         where rp.role_id = u.role_id
        union
        select rp.permission_id from role_permissions rp
          join role_inheritance ri on ri.inherits_from_id = rp.role_id
         where ri.role_id = u.role_id
        union
        select ep.permission_id
          from user_entitlements e
          join entitlement_groups g on g.id = e.entitlement_group_id
          join entitlement_permissions ep on ep.entitlement_group_id = g.id
         where e.user_id = u.id and e.revoked_at is null
           and (e.expires_at is null or e.expires_at > now()) and g.is_active)
     where u.deleted_at is null
       and (u.account_status in ('active', 'warned')
            or (u.account_status = 'restricted' and u.restricted_until < now())
            or (u.account_status = 'suspended' and u.suspended_until < now()))
  )
  select e.id::text as id, e.tenant_id::text as tenant_id, e.cognito_sub as sub, e.email,
         r.name as role_name, array_agg(distinct e.code order by e.code) as permissions
    from eff e
    left join roles r on r.id = e.role_id
   group by e.id, e.tenant_id, e.cognito_sub, e.email, r.name
  having bool_or(e.code in ('can_access_admin', 'platform_operate'))
   order by e.tenant_id, e.id`;

interface Querier {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };

/** What one statement did, every statement inside it included, from the executed plans. */
interface Work {
  /** Rows of users the plan nodes read, in every statement: returned and removed by a filter. */
  usersRows: number;
  /** How each plan node reading users reads it (Seq Scan, Index Scan, …), in every statement. */
  usersScans: string[];
  /** Shared buffers the outer statement touched, the functions it calls included. */
  buffers: number;
  /** How many statements' plans were read: the outer one and each statement inside a function. */
  plans: number;
  ms: number;
}

/**
 * A session on the owner's connection whose statements print their executed plans, nested
 * statements included, as notices (auto_explain: superuser-only settings, so set before any
 * `set local role`). `measure(sql)` runs `sql` and reads the work of it and of every statement
 * inside it.
 */
async function measuring(): Promise<{
  client: Client;
  measure: (sql: string, values?: unknown[]) => Promise<Work>;
}> {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
  const plans: { text: string; plan: PlanNode; ms: number }[] = [];
  client.on("notice", (n) => {
    const message = n.message ?? "";
    const at = message.indexOf("{");
    if (at < 0) return;
    const parsed = JSON.parse(message.slice(at)) as {
      "Query Text"?: string;
      Plan?: PlanNode;
    };
    if (parsed.Plan)
      plans.push({
        text: parsed["Query Text"] ?? "",
        plan: parsed.Plan,
        ms: Number(/duration: ([\d.]+) ms/.exec(message)?.[1] ?? 0),
      });
  });
  await client.connect();
  await client.query("begin");
  await client.query("load 'auto_explain'");
  for (const [k, v] of [
    ["auto_explain.log_min_duration", "0"],
    ["auto_explain.log_analyze", "on"],
    ["auto_explain.log_buffers", "on"],
    ["auto_explain.log_nested_statements", "on"],
    ["auto_explain.log_format", "json"],
    ["auto_explain.log_level", "notice"],
  ])
    await client.query("select set_config($1, $2, true)", [k, v]);
  const measure = async (sql: string, values?: unknown[]): Promise<Work> => {
    plans.length = 0;
    await client.query(sql, values);
    // The outer statement is printed last, after every statement inside it.
    const outer = plans[plans.length - 1];
    if (!outer || outer.text.trim() !== sql.trim())
      throw new Error(`auto_explain printed no plan for the statement measured: ${sql}`);
    let usersRows = 0;
    const usersScans: string[] = [];
    const walk = (node: PlanNode) => {
      if (node["Relation Name"] === "users") {
        const loops = Number(node["Actual Loops"] ?? 1);
        const read =
          Number(node["Actual Rows"] ?? 0) +
          Number(node["Rows Removed by Filter"] ?? 0) +
          Number(node["Rows Removed by Index Recheck"] ?? 0);
        usersRows += read * loops;
        usersScans.push(String(node["Node Type"]));
      }
      for (const child of node.Plans ?? []) walk(child);
    };
    for (const p of plans) walk(p.plan);
    const buffers =
      Number(outer.plan["Shared Hit Blocks"] ?? 0) +
      Number(outer.plan["Shared Read Blocks"] ?? 0);
    return { usersRows, usersScans, buffers, plans: plans.length, ms: outer.ms };
  };
  return { client, measure };
}

/** The pages of users, as ANALYZE left them: what one full scan touches. */
async function usersPages(q: Querier): Promise<number> {
  const { rows } = await q.query(
    "select relpages::int as pages from pg_class where oid = 'public.users'::regclass"
  );
  return Number(rows[0]?.pages);
}

dbDescribe("the floor's readings at scale: candidates only (R8-A M-1, R9-B M-1)", () => {
  let big: TestTenant;
  let caller: TestTenant;

  beforeAll(async () => {
    await connectTestDatabase();
    big = await createTestTenant();
    caller = await createTestTenant();
    await big.user("op1", "super_admin");
    await big.user("op2", "super_admin");
    await withOwnerTx("tenant-lifecycle", async (tx) => {
      await tx.query("set local statement_timeout = 0");
      await tx.query(
        `insert into users (id, cognito_sub, email, role_id, tenant_id)
         select gen_random_uuid(), 'scale-' || $1::text || '-' || g, 'm' || g || '@scale.test',
                (select id from roles where is_default limit 1), $1::uuid
           from generate_series(1, ${MEMBERS}) g`,
        [big.id]
      );
      await tx.query("analyze users");
    });
  }, 300_000);
  afterAll(async () => {
    // The members first, with no statement timeout: 200 000 rows are more than the shared
    // clean-up's per-statement bound.
    await withOwnerTx("tenant-lifecycle", async (tx) => {
      await tx.query("set local statement_timeout = 0");
      await tx.query(
        "delete from users where tenant_id = $1::uuid and cognito_sub like 'scale-%'",
        [big.id]
      );
    });
    await dropTestTenants();
    await disconnectTestDatabase();
  }, 300_000);

  it(`counts and settle, under the floor's lock from another workspace, each read fewer than ${ROWS_BOUND} rows of users, never by a full scan, and touch fewer than a tenth of its pages, with ${MEMBERS} members elsewhere`, async () => {
    // The owner's connection, analyzing users in the transaction it measures (D-15: statistics
    // from every row, the same each run, and the analyze lock held against autovacuum), then the
    // request role's, as a third workspace's request transaction is.
    const { client: c, measure } = await measuring();
    try {
      await c.query("set local default_statistics_target = 10000");
      await c.query("analyze users");
      await c.query("set local role app_tenant");
      await c.query("select set_config('app.tenant_id', $1, true)", [caller.id]);
      await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        "erasure_approvers:deployment",
      ]);
      const { rows } = await c.query(
        "select * from public.erasure_floor_counts() where tenant_id = $1",
        [big.id.toLowerCase()]
      );
      expect(rows).toEqual([
        { tenant_id: big.id.toLowerCase(), approvers: 2, operators: 2 },
      ]);
      const pages = await usersPages(c);
      const counts = await measure("select * from public.erasure_floor_counts()");
      const settle = await measure("select public.erasure_floor_settle()");
      console.log(
        `scale: users is ${pages} pages; erasure_floor_counts read ${counts.usersRows} rows of users (${counts.usersScans.join(", ")}) in ${counts.plans} statements, ${counts.buffers} buffers, in ${counts.ms.toFixed(0)} ms; erasure_floor_settle ${settle.usersRows} rows (${settle.usersScans.join(", ")}) in ${settle.plans} statements, ${settle.buffers} buffers, in ${settle.ms.toFixed(0)} ms`
      );
      for (const reading of [counts, settle]) {
        // The measure sees inside: each function's own statements were read, and they read users.
        expect(reading.plans).toBeGreaterThan(1);
        expect(reading.usersScans.length).toBeGreaterThan(0);
        // How users is read, inside the functions: by its key, never a full scan.
        expect(reading.usersScans).not.toContain("Seq Scan");
        expect(reading.usersRows).toBeLessThan(ROWS_BOUND);
      }
      // The measure means something: a full scan of users touches at least this many pages.
      expect(pages).toBeGreaterThanOrEqual(1_000);
      expect(counts.buffers * 10).toBeLessThan(pages);
      expect(settle.buffers * 10).toBeLessThan(pages);
      expect(counts.ms).toBeLessThan(BACKSTOP_MS);
      expect(settle.ms).toBeLessThan(BACKSTOP_MS);
    } finally {
      await c.query("rollback").catch(() => undefined);
      await c.end();
    }
  }, 120_000);

  it(`the staff read over every tenant (the catalog path, readiness), 077's readings inside it, reads users by its key, fewer than ${ROWS_BOUND} rows — a tenth of what the base's read reads`, async () => {
    const read = async (sql: string) => {
      const { client, measure } = await measuring();
      try {
        // The comparison is not the thing bounded: the base's read may take as long as it takes.
        await client.query("set local statement_timeout = 0");
        // Planned on statistics from every row, the same each run (D-15).
        await client.query("set local default_statistics_target = 10000");
        await client.query("analyze users");
        return { ...(await measure(sql)), pages: await usersPages(client) };
      } finally {
        await client.query("rollback").catch(() => undefined);
        await client.end();
      }
    };
    const now = await read(STAFF_SQL);
    const base = await read(BASE_STAFF_SQL);
    console.log(
      `scale: users is ${now.pages} pages; STAFF_SQL read ${now.usersRows} rows of users (${now.usersScans.join(", ")}) in ${now.plans} statements, ${now.buffers} buffers, in ${now.ms.toFixed(0)} ms; the base's ${base.usersRows} (${base.usersScans.join(", ")}) in ${base.plans} statements, ${base.buffers} buffers, in ${base.ms.toFixed(0)} ms`
    );
    // The measure works: the base's read reads every account.
    expect(base.usersRows).toBeGreaterThanOrEqual(MEMBERS);
    // The measure sees inside the staff read: 077's readings (effective(), lasting()) are
    // statements of their own, and their reads of users are counted with the outer one's.
    expect(now.plans).toBeGreaterThan(1);
    expect(now.usersScans.length).toBeGreaterThan(1);
    expect(now.usersScans).not.toContain("Seq Scan");
    expect(now.usersRows).toBeLessThan(ROWS_BOUND);
    expect(now.buffers * 10).toBeLessThanOrEqual(base.buffers);
    // The whole read touches less than half the pages one scan of users does, every other
    // table it reads included.
    expect(now.pages).toBeGreaterThanOrEqual(1_000);
    expect(now.buffers * 2).toBeLessThan(now.pages);
    expect(now.ms).toBeLessThan(BACKSTOP_MS);
  }, 300_000);
});
