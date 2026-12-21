/**
 * __tests__/helpers/db.ts — tests against the replayed Postgres (ADR-053 D8)
 *
 * TEST_DATABASE_URL signs in as app_tenant, TEST_DATABASE_OWNER_URL as the owner (CI: the
 * migration-replay database; locally: `npm run test:db`, scripts/test-db.sh). Without them every
 * `dbDescribe` suite is skipped — unless REQUIRE_DB_TESTS=1, when a missing database is a failure,
 * so CI can never pass by skipping.
 *
 * Each jest worker has a database of its own, copied from that one (TASK-218,
 * helpers/db-workers.ts): suites run in parallel, but no two share a database while they run.
 * Within a worker suites run one after another, so each still works only in tenants it creates
 * (`createTestTenant`), with random ids, and removes them afterwards.
 */

import { randomUUID } from "node:crypto";
import { Pool, type PoolConfig } from "pg";
import { closeDataPools, setDataPoolFactory, withOwnerTx } from "@/platform/data";
import { poolConfig, type PoolRole } from "@/platform/data/pool";
import { runWithTenant, type TenantContext } from "@/platform/tenancy/context";
import { selectWorkerDatabase } from "./db-workers";

// This worker's own database, also for a consumer whose jest setup is its own (idempotent).
selectWorkerDatabase();
const URL = process.env.TEST_DATABASE_URL;
const OWNER = process.env.TEST_DATABASE_OWNER_URL;
export const DB_ENABLED = Boolean(URL && OWNER);

if (process.env.REQUIRE_DB_TESTS === "1" && !DB_ENABLED) {
  throw new Error(
    "REQUIRE_DB_TESTS=1 but TEST_DATABASE_URL / TEST_DATABASE_OWNER_URL are not set"
  );
}

/**
 * The bound on every test that uses the database (review 14 M-1): 30 s, not jest's default 5 s.
 * DB suites run in parallel workers on one Postgres server — under CI load (test:coverage,
 * test:core, the TZ rerun) a statement waits on the others, and a test well inside its work could
 * be failed by the clock. Set here, so every suite that imports this helper has it under any jest
 * configuration — a consumer's own included — and by path in jest.setup.ts for every file under
 * __tests__/db.
 */
export const DB_TEST_TIMEOUT_MS = 30_000;
jest.setTimeout(DB_TEST_TIMEOUT_MS);

/**
 * The bound on getting a connection from the test pool — a checkout queued behind a full pool, or
 * a new connection's connect (56e-3b R2, hang report §1.5): clearly under the test's own bound, so a
 * stuck connect fails as itself, named, and never as a test that "exceeded timeout of 30000 ms".
 * It still covers TASK-204's bursts (N-3: 40 transactions of 0.6 s on 4 connections, the last
 * waiting about 5.4 s), twice the deployment's 5 s.
 */
export const DB_TEST_CONNECT_TIMEOUT_MS = 10_000;

/** What a test pool's connect that timed out says: the bound by name, then the driver's words. */
export function connectTimeoutMessage(ms: number, cause: string): string {
  return `test database: no connection within ${ms} ms (DB_TEST_CONNECT_TIMEOUT_MS, __tests__/helpers/db.ts; the test's own bound is DB_TEST_TIMEOUT_MS, ${DB_TEST_TIMEOUT_MS} ms) — a checkout queued behind a full pool, or a connect the server did not answer: ${cause}`;
}

/** pg's two words for a connect that ran out of time (pg-pool's queue, and a new client's connect). */
const CONNECT_TIMED_OUT =
  /timeout exceeded when trying to connect|Connection terminated due to connection timeout/;

/**
 * A pool for the tests: `config`, with every checkout bounded by `connectMs` and a timed-out one
 * failing with connectTimeoutMessage (both of pg's call forms: promise and callback).
 */
export function testPool(
  config: PoolConfig,
  connectMs: number = DB_TEST_CONNECT_TIMEOUT_MS
): Pool {
  const pool = new Pool({ ...config, connectionTimeoutMillis: connectMs });
  const named = (e: unknown): unknown =>
    e instanceof Error && CONNECT_TIMED_OUT.test(e.message)
      ? new Error(connectTimeoutMessage(connectMs, e.message), { cause: e })
      : e;
  const connect = pool.connect.bind(pool) as (...a: unknown[]) => unknown;
  pool.connect = ((cb?: (err: unknown, ...rest: unknown[]) => void) =>
    cb
      ? connect((err: unknown, ...rest: unknown[]) => cb(err ? named(err) : err, ...rest))
      : (connect() as Promise<unknown>).catch((e: unknown) => {
          throw named(e);
        })) as typeof pool.connect;
  return pool;
}

/** describe() when a database is available, describe.skip() otherwise. */
export const dbDescribe: jest.Describe = DB_ENABLED ? describe : describe.skip;

/**
 * The deployment's pool options for `role` (poolConfig) with the test database's connection string
 * (TASK-241: poolConfig carries no URL — the platform's factory adds its Secret, revealed by name
 * inside the driver's call; a test pool adds the test URL, which is no secret, here).
 */
export function testPoolConfig(role: PoolRole): PoolConfig {
  return { ...poolConfig(role), connectionString: role === "request" ? URL : OWNER };
}

const saved = { ...process.env };

/** Point platform/data at the test database. Call in beforeAll; undo with disconnectTestDatabase. */
export async function connectTestDatabase(): Promise<void> {
  process.env.DATABASE_URL = URL;
  process.env.DATABASE_OWNER_URL = OWNER;
  process.env.DATABASE_SSL = "disable";
  process.env.DATABASE_POOL_MAX = "4";
  process.env.DATABASE_STATEMENT_TIMEOUT_MS = "10000";
  // TASK-204 (N-3): the budget suites put 20-24 transactions at once on these 4 connections. A
  // queued checkout waits up to DB_TEST_CONNECT_TIMEOUT_MS (10 s), not the deployment's 5 s
  // connect timeout, so a burst under CI load waits its turn instead of failing; and a connect
  // that hangs fails at 10 s, named, inside the test's 30 s (56e-3b R2).
  await setDataPoolFactory((role) => testPool(testPoolConfig(role)));
}

export async function disconnectTestDatabase(): Promise<void> {
  await closeDataPools();
  for (const k of [
    "DATABASE_URL",
    "DATABASE_OWNER_URL",
    "DATABASE_SSL",
    "DATABASE_POOL_MAX",
    "DATABASE_STATEMENT_TIMEOUT_MS",
  ]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

export interface TestTenant {
  readonly id: string;
  readonly ctx: TenantContext;
  /** Run `fn` as this tenant (a job-style scope). */
  run<T>(fn: () => T): T;
  /**
   * A user of this tenant (created on first use), by label: the default role's, or `role`'s — an
   * account another admin's dual-controlled change can be approved by (TASK-203, N-24: a change
   * no one else could approve is refused up front).
   */
  user(label?: string, role?: string): Promise<string>;
}

const created = new Set<string>();

/** A new, empty tenant with a random id. Removed by dropTestTenants(). */
export async function createTestTenant(): Promise<TestTenant> {
  const id = randomUUID();
  const slug = `t-${id.slice(0, 8)}`;
  await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query("insert into tenants (id, slug, name) values ($1, $2, $3)", [
      id,
      slug,
      `Test ${slug}`,
    ])
  );
  created.add(id);
  const ctx: TenantContext = Object.freeze({ tenantId: id, mode: "shared" });
  const users = new Map<string, string>();
  return {
    id,
    ctx,
    run: (fn) => runWithTenant(ctx, fn),
    async user(label = "default", role?: string) {
      const existing = users.get(label);
      if (existing) return existing;
      const uid = randomUUID();
      const { rowCount } = await withOwnerTx("tenant-lifecycle", (tx) =>
        tx.query(
          `insert into users (id, cognito_sub, email, role_id, tenant_id)
           select $1::uuid, $1::uuid, $2, r.id, $3::uuid from roles r
            where case when $4::text is null then r.is_default else r.name = $4::text end`,
          [uid, `${label}-${uid.slice(0, 8)}@test.example`, id, role ?? null]
        )
      );
      if (rowCount !== 1) throw new Error(`no role ${role ?? "(default)"}`);
      users.set(label, uid);
      return uid;
    },
  };
}

/**
 * Remove every tenant this file created and all their rows, child tables first. The owner
 * bypasses row-level security, so this sees what the tenants wrote.
 */
export async function dropTestTenants(): Promise<void> {
  if (created.size === 0) return;
  const ids = [...created];
  await withOwnerTx("tenant-lifecycle", async (tx) => {
    const { rows } = await tx.query<{ table_name: string }>(
      `select c.relname as table_name from pg_class c
         join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
        where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
          and c.relname not in ('tenants', 'tenant_domains')`
    );
    // Delete until nothing is left: foreign keys decide the order, so retry what a key blocked.
    let remaining = rows.map((r) => r.table_name);
    for (let pass = 0; pass < 10 && remaining.length > 0; pass++) {
      const blocked: string[] = [];
      for (const t of remaining) {
        await tx.query("savepoint d");
        try {
          await tx.query(
            `delete from public.${quoteIdent(t)} where tenant_id = any($1::uuid[])`,
            [ids]
          );
          await tx.query("release savepoint d");
        } catch {
          await tx.query("rollback to savepoint d");
          blocked.push(t);
        }
      }
      remaining = blocked;
    }
    if (remaining.length > 0)
      throw new Error(`could not clear test rows in: ${remaining.join(", ")}`);
    await tx.query("delete from tenant_domains where tenant_id = any($1::uuid[])", [ids]);
    await tx.query("delete from tenants where id = any($1::uuid[])", [ids]);
  });
  created.clear();
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unexpected table name: ${name}`);
  return `"${name}"`;
}

/**
 * The store with every method run as `tenant` — so a conformance kit written without tenancy
 * exercises the store inside one tenant.
 */
export function inTenant<S extends object>(store: S, tenant: TestTenant): S {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        tenant.run(() => (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}
