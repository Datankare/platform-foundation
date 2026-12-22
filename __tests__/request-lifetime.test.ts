/**
 * __tests__/request-lifetime.test.ts — a request's transactions are bounded on any host (platform
 * TASK-231, review L-1)
 *
 * The erasure's settling pass waits SETTLE_AFTER_SECONDS after the purge, on the premise that no
 * request runs longer (LONGEST_REQUEST_SECONDS). The premise is enforced here, not assumed: inside
 * a request scope (runRequestScope, which tenantRoute wraps every route in) no transaction begins
 * once REQUEST_LIFETIME_SECONDS have passed since the request began — refused before a connection
 * is taken — and each one is given `transaction_timeout` = what is left, so the database ends it
 * rather than let it outlive the request (proved on Postgres:
 * __tests__/db/request-lifetime.db.test.ts). A job (runWithTenant) has no request lifetime. Clocks
 * injected, never slept.
 *
 * On a fake connection pool (setDataPoolFactory): what each transaction sends is exact.
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { closeDataPools, setDataPoolFactory } from "@/platform/data/pool";
import { DataUnavailableError, withTenantTx, withOwnerTx } from "@/platform/data";
import { RequestLifetimeExceeded } from "@/platform/data/tx";
import {
  REQUEST_LIFETIME_SECONDS,
  enterTenant,
  requestDeadline,
  runRequestScope,
  runWithTenant,
} from "@/platform/tenancy/context";
import {
  LONGEST_REQUEST_SECONDS,
  SETTLE_AFTER_SECONDS,
} from "@/platform/auth/gdpr-deletion";

const TENANT = Object.freeze({
  tenantId: "00000000-0000-4000-8000-0000000000e5",
  mode: "shared" as const,
});

const sent: { text: string; values?: unknown[] }[] = [];
let connects = 0;

beforeAll(async () => {
  await setDataPoolFactory(
    () =>
      ({
        async connect() {
          connects++;
          return {
            async query(text: string, values?: unknown[]) {
              sent.push({ text, values });
              return { rows: [], rowCount: 0 };
            },
            on() {},
            off() {},
            release() {},
          };
        },
        async end() {},
        on() {},
      }) as never
  );
});
afterAll(closeDataPools);
beforeEach(() => {
  sent.length = 0;
  connects = 0;
});

const timeouts = () =>
  sent
    .filter((s) => s.text.includes("'transaction_timeout'"))
    .map((s) => Number(s.values?.[0]));

describe("review L-1: no request's transaction begins after, or outlives, its lifetime", () => {
  it("the settling pass waits at least as long as a request may run", () => {
    expect(LONGEST_REQUEST_SECONDS).toBe(REQUEST_LIFETIME_SECONDS);
    expect(SETTLE_AFTER_SECONDS).toBeGreaterThanOrEqual(REQUEST_LIFETIME_SECONDS);
  });

  it("a fresh request's transaction is given what is left of its lifetime", async () => {
    await runRequestScope(async () => {
      enterTenant(TENANT);
      await withTenantTx((tx) => tx.query("select 1"));
    });
    const [ms] = timeouts();
    expect(ms).toBeGreaterThan(REQUEST_LIFETIME_SECONDS * 1000 - 5_000);
    expect(ms).toBeLessThanOrEqual(REQUEST_LIFETIME_SECONDS * 1000);
  });

  it("[hostile] a request that began 299 s ago: its transaction ends within the second left", async () => {
    await runRequestScope(
      async () => {
        enterTenant(TENANT);
        await withTenantTx((tx) => tx.query("select 1"));
        await withOwnerTx("erasure", (tx) => tx.query("select 1"));
      },
      Date.now() - (REQUEST_LIFETIME_SECONDS - 1) * 1000
    );
    const ms = timeouts();
    expect(ms).toHaveLength(2);
    for (const m of ms) {
      expect(m).toBeGreaterThanOrEqual(1);
      expect(m).toBeLessThanOrEqual(1000);
    }
  });

  it("[hostile] a request past its lifetime: refused before any connection, a tenant's or the owner's", async () => {
    await runRequestScope(
      async () => {
        enterTenant(TENANT);
        await expect(withTenantTx((tx) => tx.query("select 1"))).rejects.toBeInstanceOf(
          RequestLifetimeExceeded
        );
        await expect(
          withOwnerTx("erasure", (tx) => tx.query("select 1"))
        ).rejects.toBeInstanceOf(DataUnavailableError);
      },
      Date.now() - REQUEST_LIFETIME_SECONDS * 1000 - 1
    );
    expect(connects).toBe(0);
    expect(sent).toEqual([]);
  });

  it("a job (runWithTenant) has no request lifetime: no timeout is set", async () => {
    await runWithTenant(TENANT, async () => {
      expect(requestDeadline()).toBeUndefined();
      await withTenantTx((tx) => tx.query("select 1"));
    });
    expect(timeouts()).toEqual([]);
    expect(connects).toBe(1);
  });

  it("the request's deadline is its start plus the lifetime", () => {
    const start = 1_700_000_000_000;
    runRequestScope(() => {
      expect(requestDeadline()).toBe(start + REQUEST_LIFETIME_SECONDS * 1000);
    }, start);
  });
});
