/**
 * @jest-environment node
 */
/**
 * __tests__/db/request-lifetime.db.test.ts — the database ends a request's transaction that would
 * outlive the request (platform TASK-231, review L-1)
 *
 * A request that began REQUEST_LIFETIME_SECONDS less 1.5 s ago opens a transaction that then waits
 * 3 s: PostgreSQL ends it (transaction_timeout) and nothing it wrote is kept. The same wait in a
 * job (no request lifetime) completes. The unit side (refused before a connection; the timeout's
 * value) is __tests__/request-lifetime.test.ts. The start is injected; the only wait is the
 * database's own.
 *
 * @not-guard: behaviour on a real database
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { withTenantTx, DataUnavailableError } from "@/platform/data";
import { RequestLifetimeExceeded } from "@/platform/data/tx";
import {
  REQUEST_LIFETIME_SECONDS,
  enterTenant,
  runRequestScope,
} from "@/platform/tenancy/context";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  DB_ENABLED,
  type TestTenant,
} from "../helpers/db";

let t: TestTenant;
if (DB_ENABLED) {
  beforeAll(async () => {
    await connectTestDatabase();
    t = await createTestTenant();
  });
  afterAll(async () => {
    await dropTestTenants();
    await disconnectTestDatabase();
  });
}

const count = (device: string) =>
  t.run(() =>
    withTenantTx(async (tx) =>
      Number(
        (
          await tx.query<{ n: number }>(
            "select count(*)::int as n from user_devices where device_id = $1",
            [device]
          )
        ).rows[0].n
      )
    )
  );

dbDescribe("review L-1: a request's transaction never outlives the request", () => {
  it("[hostile] ended by the database at the request's end; what it wrote is not kept", async () => {
    const user = await t.user("lifetime");
    const started = Date.now() - (REQUEST_LIFETIME_SECONDS * 1000 - 1500);
    const failed = await (
      runRequestScope(async () => {
        enterTenant({ tenantId: t.id, mode: "shared" });
        await withTenantTx(async (tx) => {
          await tx.query(
            "insert into user_devices (user_id, device_id) values ($1::uuid, 'late-write')",
            [user]
          );
          await tx.query("select pg_sleep(3)");
        });
      }, started) as Promise<unknown>
    ).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RequestLifetimeExceeded);
    expect(failed).toBeInstanceOf(DataUnavailableError);
    expect((failed as Error).cause).toMatchObject({ code: "25P04" });
    expect(await count("late-write")).toBe(0);
  }, 20_000);

  it("a job has no request lifetime: the same wait completes", async () => {
    const user = await t.user("lifetime-job");
    await t.run(() =>
      withTenantTx(async (tx) => {
        await tx.query(
          "insert into user_devices (user_id, device_id) values ($1::uuid, 'job-write')",
          [user]
        );
        await tx.query("select pg_sleep(2)");
      })
    );
    expect(await count("job-write")).toBe(1);
  }, 20_000);
});
