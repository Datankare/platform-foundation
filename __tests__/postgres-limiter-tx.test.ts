/**
 * __tests__/postgres-limiter-tx.test.ts — the Postgres limiter's refundable check, without a
 * database (platform TASK-235 R6; review R5-B N2): a count that names no unit is refused inside the
 * check's own transaction, so the transaction rolls back and nothing stays counted. The behaviour
 * against a real database is __tests__/db/rate-limiter.db.test.ts.
 *
 * hostile:role n/a: no caller; the limiter is driven directly
 * hostile:self n/a: no account
 * hostile:store-down n/a: the store's answer is what is planted here
 * hostile:id-spelling n/a: no id is read from a request
 */

let rolledBack = 0;
let currval: string | null = null;

jest.mock("@/platform/data", () => ({
  withTenantTx: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const tx = {
      tenantId: "00000000-0000-4000-8000-000000000001",
      query: async (text: string) => {
        if (text.includes("rate_limit_hit"))
          return {
            rows: [{ allowed: true, used: 1, retry_after_seconds: 0, reset_at: "0" }],
            rowCount: 1,
          };
        if (text.includes("currval")) return { rows: [{ id: currval }], rowCount: 1 };
        throw new Error(`unexpected query: ${text}`);
      },
    };
    try {
      return await fn(tx);
    } catch (e) {
      // What the real withTenantTx does on a callback that throws: roll back, rethrow.
      rolledBack++;
      throw e;
    }
  },
}));

import { PostgresRateLimiter } from "@/platform/rate-limit/postgres-limiter";

const RULE = { id: "tx:rule", maxRequests: 5, windowSeconds: 60 };

describe("PostgresRateLimiter — a refundable check's unit (R6, R5-B L1 / N2)", () => {
  beforeEach(() => {
    rolledBack = 0;
  });

  it("names the unit from the insert's own sequence value", async () => {
    currval = "42";
    await expect(
      new PostgresRateLimiter().check("ip:a", RULE, { refundable: true })
    ).resolves.toMatchObject({ allowed: true, unit: "42" });
    expect(rolledBack).toBe(0);
  });

  it("a count that names no unit is refused inside its transaction, so it rolls back", async () => {
    currval = null;
    await expect(
      new PostgresRateLimiter().check("ip:a", RULE, { refundable: true })
    ).rejects.toThrow(/counted no row/);
    expect(["rolled back", rolledBack]).toEqual(["rolled back", 1]);
  });
});
