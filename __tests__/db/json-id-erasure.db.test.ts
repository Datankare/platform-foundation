/**
 * @jest-environment node
 */
/**
 * __tests__/db/json-id-erasure.db.test.ts — no account's id outlives its erasure inside stored JSON
 * (platform TASK-231, review M-1)
 *
 * @guard a json or jsonb column of the schema that no register entry claims (so its erasure runs
 * jsonb_erase_id_text over it) and JSON_COLUMNS_WITHOUT_ACCOUNT_IDS does not list with its reason;
 * and an approver's id kept in a platform note through a real writer
 *
 * - Every JSON column is claimed or listed, never both, and every name exists.
 * - Plant and dump: an approver's change is withdrawn as stale through the real writer
 *   (approveAndApply → withdrawUnapplied: config_pending_approvals.review_shown keeps
 *   `params.approvedBy`, review M-1's finding); the approver is erased in one call; then every
 *   table of the schema, every row, is read as JSON: the id is nowhere but where the security and
 *   erasure records keep it by design (audit_log.actor_id / target_id, user_deletions, purge_log).
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { Client } from "pg";
import { USER_DATA_TABLES, NO_USER_DATA_COLUMNS } from "@/platform/auth/user-data";
import { JSON_COLUMNS_WITHOUT_ACCOUNT_IDS } from "@/platform/auth/json-id-fields";
import { APP_JSON_COLUMNS_WITHOUT_ACCOUNT_IDS } from "@/platform/auth/app-json-columns";
import { approveAndApply, requestApproval } from "@/platform/admin/config-approval";
import { eraseAccount } from "@/platform/auth/gdpr-deletion";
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

if (DB_ENABLED) {
  beforeAll(async () => {
    await connectTestDatabase();
    owner = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
    await owner.connect();
    t = await createTestTenant();
  });
  afterAll(async () => {
    await dropTestTenants();
    await owner?.end();
    await disconnectTestDatabase();
  });
}

/** Where the id stays by design: the security record and the erasure's own records. */
const KEPT: Readonly<Record<string, readonly string[]>> = {
  audit_log: ["actor_id", "target_id"],
  user_deletions: ["user_id", "requested_by", "cognito_sub"],
  purge_log: ["user_id", "requested_by"],
};

/** Every row of every table of the schema still naming `id`, outside KEPT: `table: count`. */
export async function dump(db: Client, id: string): Promise<string[]> {
  const { rows: tables } = await db.query<{ t: string }>(
    `select c.relname as t from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        and not c.relispartition order by 1`
  );
  const out: string[] = [];
  for (const { t: table } of tables) {
    const drop = (KEPT[table] ?? []).map((c) => ` - '${c}'`).join("");
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from public.${table} x where (to_jsonb(x)${drop})::text ~* $1::text`,
      [id]
    );
    if (rows[0].n > 0) out.push(`${table}: ${rows[0].n}`);
  }
  return out;
}

/** The findings of the register check: unclaimed, claimed and listed both, listed but absent. */
export function jsonRegisterFindings(
  all: readonly string[],
  claimed: ReadonlySet<string>,
  without: readonly string[]
): string[] {
  return [
    ...all
      .filter((c) => !claimed.has(c) && !without.includes(c))
      .map((c) => `unclaimed ${c}`),
    ...without.filter((c) => claimed.has(c)).map((c) => `claimed and listed ${c}`),
    ...without
      .filter((c) => !all.includes(c))
      .map((c) => `listed, not in the schema ${c}`),
  ];
}

describe("review M-1: the register check's decisions", () => {
  it("[self-test] reports an unclaimed column, one claimed and listed, and one listed but absent", () => {
    expect(
      jsonRegisterFindings(["a.x", "b.y"], new Set(["b.y"]), ["b.y", "c.z"])
    ).toEqual([
      "unclaimed a.x",
      "claimed and listed b.y",
      "listed, not in the schema c.z",
    ]);
    expect(jsonRegisterFindings(["a.x"], new Set(["a.x"]), [])).toEqual([]);
  });
});

dbDescribe("review M-1: an account's id inside stored JSON", () => {
  it("every json and jsonb column is claimed by an entry or listed without account ids, never both", async () => {
    const { rows } = await owner.query<{ c: string }>(
      `select r.relname || '.' || a.attname as c from pg_attribute a
         join pg_class r on r.oid = a.attrelid and r.relnamespace = 'public'::regnamespace
                        and r.relkind in ('r', 'p') and not r.relispartition
        where a.attnum > 0 and not a.attisdropped
          and a.atttypid in ('json'::regtype, 'jsonb'::regtype) order by 1`
    );
    const all = rows.map((r) => r.c);
    const claimed = new Set(USER_DATA_TABLES.flatMap((e) => e.columns));
    const without = Object.keys({
      ...JSON_COLUMNS_WITHOUT_ACCOUNT_IDS,
      ...APP_JSON_COLUMNS_WITHOUT_ACCOUNT_IDS,
    });
    expect(jsonRegisterFindings(all, claimed, without)).toEqual([]);
    // Listed without ids, the register's column list keeps it as unclaimed with its reason too (an
    // app's own column is sorted by the app's deletion module and manifest, which the coverage test
    // holds: user-data-coverage.db).
    expect(
      without.filter(
        (c) =>
          !(c in NO_USER_DATA_COLUMNS) && !(c in APP_JSON_COLUMNS_WITHOUT_ACCOUNT_IDS)
      )
    ).toEqual([]);
    for (const why of Object.values({
      ...JSON_COLUMNS_WITHOUT_ACCOUNT_IDS,
      ...APP_JSON_COLUMNS_WITHOUT_ACCOUNT_IDS,
    }))
      expect(why.length).toBeGreaterThan(10);
  });

  it("plant and dump: an approver's id kept by withdrawUnapplied (review_shown) is gone after their erasure, and nowhere else [hostile:second-path]", async () => {
    const requester = await t.user("m1-req");
    const reviewer = await t.user("m1-rev");
    // Someone else could approve (N-24), and the key exists.
    await t.user("m1-approver", "super_admin");
    const key = `m1.withdrawn.${t.id}`;
    await owner.query(
      `insert into platform_config
         (key, value, default_value, description, category, value_type, permission_tier, tenant_overridable)
       values ($1, '1', '1', 'review M-1 key', 'test', 'number', 'safety', true)`,
      [key]
    );
    const approval = await t.run(() =>
      requestApproval({
        configKey: key,
        currentValue: 1,
        proposedValue: 2,
        requestedBy: requester,
        changeComment: "m1",
        scope: "tenant",
      })
    );
    const out = await t.run(() =>
      approveAndApply(approval.record!.id, reviewer, "ok", async () => ({
        success: false,
        stale: true,
        error: "changed",
      }))
    );
    expect(out).toMatchObject({ errorCode: "approvals.stale", withdrawn: true });
    const planted = await owner.query(
      "select review_shown->'params'->>'approvedBy' as by from config_pending_approvals where id = $1::uuid",
      [approval.record!.id]
    );
    expect(planted.rows[0].by).toBe(reviewer);

    const r = await t.run(() => eraseAccount(reviewer, reviewer));
    expect(r).toMatchObject({ recorded: true, purged: true, mentionsErased: true });

    const after = await owner.query(
      "select review_shown->'params'->>'approvedBy' as by from config_pending_approvals where id = $1::uuid",
      [approval.record!.id]
    );
    expect(after.rows[0].by).toBe("erased");
    expect(await dump(owner, reviewer)).toEqual([]);
    await owner.query("delete from config_pending_approvals where config_key = $1", [
      key,
    ]);
    await owner.query("delete from platform_config where key = $1", [key]);
  });
});
