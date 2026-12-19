/**
 * @jest-environment node
 */
/**
 * __tests__/db-serial/jobs-scale.serial.ts — the job queue at scale (ADR-056 D2, D3; the R4–R6
 * review's findings 5 and 6) — the serial pass.
 *
 * 300 000 due jobs a claim cannot take — a suspended tenant's, parked — and 300 000 of one busy
 * tenant leave a claim fast and fair: another tenant's one job is in the first batch (the claim
 * took 423 ms at 300 000 parked-able rows before). Bounded by the rows of jobs the claim reads,
 * never by time.
 *
 * In the serial pass (npm run test:db-serial, after the parallel passes): its 600 000 rows
 * written and deleted slowed every suite beside it (TASK-232, review R9-B M-1's class;
 * __tests__/db-suite-hygiene.test.ts D-19). Moved, unchanged, from __tests__/db/jobs.db.test.ts.
 */

import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";
import { withOwnerTx } from "@/platform/data";
import { PostgresJobStore, resetJobStore, setJobStore } from "@/platform/jobs";

let a: TestTenant;
let b: TestTenant;
const store = new PostgresJobStore();
const RUN = randomUUID().slice(0, 8);
const K = (name: string) => `dbtest.${name}${RUN}`;

const owner = <R extends Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  withOwnerTx("operator", (tx) => tx.query<R>(sql, values));

/** A plan node as auto_explain's JSON prints it (the fields read here). */
interface PlanNode {
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PlanNode[];
}

/**
 * How many rows of jobs one job_claim call reads — returned plus filtered out, over every
 * statement inside it — measured from the executed plans (auto_explain, rolled back so nothing
 * is claimed). A count of work, not a duration: the same on a loaded CI machine as on an idle
 * one, so the bound cannot be missed by a slow run or met by a fast one.
 *
 * Planned on statistics that are the same every run (TASK-198, D-15): `analyze` samples rows at
 * random, and autovacuum may analyze the shared table mid-test, so the plan — and the count —
 * could differ run to run. Here, in the measuring transaction, jobs is analyzed with a sample
 * larger than the table (every row is read: deterministic statistics), which also holds the
 * table's analyze lock (ShareUpdateExclusive, until the rollback), so autovacuum cannot change
 * them before the claim is planned.
 *
 * What it proves (round 1, L3): that the claim, planned on EXACT statistics of this table as the
 * test built it, reads a bounded number of rows. What it does not: that every plan the planner
 * could pick on SAMPLED statistics (a production table's) is bounded — a sample can still skew
 * an estimate; the index the claim relies on (CI run 40098437851's flip) is the code's guard,
 * this test the measurement of it. The rollback undoes the pg_statistic rows the analyze wrote;
 * pg_class.reltuples and relpages are written in place (not transactionally) and stay — exact
 * for the table at that moment, and set again by the test's own `vacuum analyze` at its end.
 */
async function rowsOfJobsAClaimReads(kinds: string[], limit: number): Promise<number> {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
  const plans: PlanNode[] = [];
  client.on("notice", (n) => {
    const at = n.message?.indexOf("{") ?? -1;
    if (at < 0) return;
    const parsed = JSON.parse(n.message!.slice(at)) as { Plan?: PlanNode };
    if (parsed.Plan) plans.push(parsed.Plan);
  });
  await client.connect();
  try {
    await client.query("begin");
    await client.query("set local default_statistics_target = 10000");
    await client.query("analyze jobs");
    await client.query("load 'auto_explain'");
    for (const [k, v] of [
      ["auto_explain.log_min_duration", "0"],
      ["auto_explain.log_analyze", "on"],
      ["auto_explain.log_nested_statements", "on"],
      ["auto_explain.log_format", "json"],
      ["auto_explain.log_level", "notice"],
    ]) {
      await client.query("select set_config($1, $2, true)", [k, v]);
    }
    await client.query("select 1 from public.job_claim('dbtest-plan', $1, $2, 60)", [
      kinds,
      limit,
    ]);
    await client.query("rollback");
  } finally {
    await client.end();
  }
  const read = (node: PlanNode): number =>
    (node["Relation Name"] === "jobs"
      ? ((node["Actual Rows"] ?? 0) +
          (node["Rows Removed by Filter"] ?? 0) +
          (node["Rows Removed by Index Recheck"] ?? 0)) *
        (node["Actual Loops"] ?? 1)
      : 0) + (node.Plans ?? []).reduce((sum, child) => sum + read(child), 0);
  // The function's own statements are logged as nested plans; the outer select is one more.
  expect(plans.length).toBeGreaterThan(1);
  return plans.reduce((sum, plan) => sum + read(plan), 0);
}

dbDescribe("the job queue at scale (the R4–R6 review's findings 5 and 6)", () => {
  beforeAll(async () => {
    await connectTestDatabase();
    a = await createTestTenant();
    b = await createTestTenant();
    setJobStore(store);
  });

  afterAll(async () => {
    await owner("delete from jobs where kind like 'dbtest.%'");
    await dropTestTenants();
    resetJobStore();
    await disconnectTestDatabase();
  });

  it("findings 5 and 6: 300 000 parked jobs and 300 000 of one busy tenant leave the claim fast and fair", async () => {
    const kind = K("perf");
    const s = await createTestTenant();
    await owner("update tenants set status = 'suspended' where id = $1", [s.id]);
    // Bulk setup, past the owner connection's statement timeout.
    const bulk = (sql: string, values: unknown[]) =>
      withOwnerTx("operator", async (tx) => {
        await tx.query("set local statement_timeout = 0");
        await tx.query(sql, values);
      });
    try {
      await bulk(
        `insert into jobs (tenant_id, kind, idempotency_key)
           select $1::uuid, $2, 's' || i from generate_series(1, 300000) i`,
        [s.id, kind]
      );
      await bulk(
        `insert into jobs (tenant_id, kind, idempotency_key, run_at)
           select $1::uuid, $2, 'a' || i, now() from generate_series(1, 300000) i`,
        [a.id, kind]
      );
      await new Promise((r) => setTimeout(r, 20));
      await owner(
        "insert into jobs (tenant_id, kind, idempotency_key) values ($1::uuid, $2, 'b1')",
        [b.id, kind]
      );
      await bulk("analyze jobs", []);
      const parked = await owner<{ n: number }>(
        "select count(*)::int as n from jobs where kind = $1 and tenant_id = $2 and status = 'parked'",
        [kind, s.id]
      );
      expect(parked.rows[0].n).toBe(300_000);
      // Bounded: a claim of 10 reads a few dozen rows of jobs, whatever else is queued or
      // parked — it was every one of a tenant's 300 000 rows when the tenant probe could be
      // served by jobs_tenant_created_idx (CI run 40098437851), and 423 ms of scanning before
      // parking. The bound is tenants × kinds × limit with room for the suites' own rows.
      expect(await rowsOfJobsAClaimReads([kind], 10)).toBeLessThan(2_000);
      let firstBatch: (string | null)[] = [];
      for (let i = 0; i < 3; i++) {
        const claimed = await store.claim({
          workerId: `dbtest-perf-${i}`,
          kinds: [kind],
          limit: 10,
          leaseMs: 60_000,
        });
        if (i === 0) firstBatch = claimed.map((j) => j.tenantId);
        expect(claimed).toHaveLength(10);
      }
      // Fair: B's one job, enqueued after A's 300 000, is in the first batch.
      expect(firstBatch).toContain(b.id);
      expect(firstBatch).not.toContain(s.id);
    } finally {
      await bulk("delete from jobs where kind = $1", [kind]);
      // Leave the table as the other tests expect it: without its 600 000 dead rows, and with
      // statistics that no longer say one kind holds most of it (vacuum cannot run in a
      // transaction, so on its own connection).
      const maintenance = new Client({
        connectionString: process.env.TEST_DATABASE_OWNER_URL,
      });
      await maintenance.connect();
      try {
        await maintenance.query("vacuum analyze jobs");
      } finally {
        await maintenance.end();
      }
    }
  }, 120_000);
});
