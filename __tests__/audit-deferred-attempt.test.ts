/**
 * __tests__/audit-deferred-attempt.test.ts — audited()'s deferred attempt: written in the act's own
 * transaction, on its connection; on file for every failure; absent only for a refusal that
 * changed nothing (TASK-232; reviews R3-B N-3, R4-A M-1, R4-B M1, R4-B N3)
 *
 * A stand-in data layer with real transaction semantics (joined writes commit or roll back with
 * the transaction; a separate transaction is counted — it is a second connection) runs
 * platform/auth/audit.ts as softDeleteUser and revokeEntitlement use it.
 *
 * hostile:role n/a: no role is read
 * hostile:self n/a: the act's own rules are its callers'
 * hostile:store-down the attempt cannot be written: the act's change does not stand, and the
 *   failure is said (AuditWriteError)
 * hostile:id-spelling n/a: no id is compared
 */

/** Committed audit rows, the rows of the open transaction, and separate transactions opened. */
const mockDb: {
  committed: Array<{ action: string; outcome?: string }>;
  open: Array<{ action: string; outcome?: string }> | null;
  hooks: Array<() => Promise<void>>;
  separate: number;
  refuseWrites: boolean;
} = { committed: [], open: null, hooks: [], separate: 0, refuseWrites: false };

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));
jest.mock("@/platform/data", () => {
  const tx = {
    query: async (sql: string, values?: unknown[]) => {
      if (/insert into audit_log/.test(sql)) {
        if (mockDb.refuseWrites) throw new Error("audit store down");
        const details = JSON.parse(String(values?.[3] ?? "{}")) as { outcome?: string };
        const row = { action: String(values?.[0]), outcome: details.outcome };
        (mockDb.open ?? mockDb.committed).push(row);
      }
      return { rows: [], rowCount: 1 };
    },
  };
  const run = async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> => {
    if (mockDb.open) return fn(tx); // joined
    mockDb.open = [];
    try {
      const r = await fn(tx);
      mockDb.committed.push(...mockDb.open);
      return r;
    } catch (err) {
      const hooks = mockDb.hooks.splice(0);
      mockDb.open = null;
      for (const h of hooks) await h();
      throw err;
    } finally {
      mockDb.open = null;
    }
  };
  return {
    withTenantTx: run,
    withSeparateTenantTx: async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> => {
      mockDb.separate++;
      const saved = mockDb.open;
      mockDb.open = null;
      try {
        return await run(fn);
      } finally {
        mockDb.open = saved;
      }
    },
    inTransaction: () => mockDb.open !== null,
    onRollback: (hook: () => Promise<void>) => {
      if (!mockDb.open) return false;
      mockDb.hooks.push(hook);
      return true;
    },
  };
});

import { withTenantTx } from "@/platform/data";
import { audited, AuditWriteError } from "@/platform/auth/audit";

const ENTRY = {
  action: "account_deleted" as const,
  actorId: "11111111-1111-4111-8111-111111111111",
  targetId: "22222222-2222-4222-8222-222222222222",
  details: { phase: "soft_delete" },
};
type Outcome = { success: boolean; refused?: boolean; errors?: string[] };
const OPTIONS = {
  deferAttempt: true,
  unrecorded: ({ result }: { result?: Outcome }) => result?.refused === true,
};
const outcomes = () => mockDb.committed.map((r) => r.outcome);

beforeEach(() => {
  mockDb.committed = [];
  mockDb.open = null;
  mockDb.hooks = [];
  mockDb.separate = 0;
  mockDb.refuseWrites = false;
});

describe("audited(…, { deferAttempt }) (R4-A M-1, R4-B M1, R4-B N3)", () => {
  it("the attempt is written in the act's own transaction — no second connection — and stands with it", async () => {
    const r = await audited(
      ENTRY,
      (attempt) =>
        withTenantTx(async (): Promise<Outcome> => {
          await attempt();
          return { success: true };
        }),
      OPTIONS
    );
    expect(r).toEqual({ success: true });
    expect(outcomes()).toEqual(["attempted"]);
    expect(mockDb.separate).toBe(0);
  });

  it("the act's transaction rolls back after the attempt: the attempt and its failure are on file after it", async () => {
    await expect(
      audited(
        ENTRY,
        (attempt) =>
          withTenantTx(async (): Promise<Outcome> => {
            await attempt();
            throw new Error("the erasure's write failed");
          }),
        OPTIONS
      )
    ).rejects.toThrow("the erasure's write failed");
    expect(outcomes()).toEqual(["attempted", "failed"]);
  });

  it("a failure before the attempt (an unreadable floor, a lock timeout) is still on file (R4-B N3)", async () => {
    await expect(
      audited(
        ENTRY,
        () =>
          withTenantTx(async (): Promise<Outcome> => {
            throw new Error("the floor's read timed out");
          }),
        OPTIONS
      )
    ).rejects.toThrow("the floor's read timed out");
    expect(outcomes()).toEqual(["attempted", "failed"]);
  });

  it("a reported failure whose transaction rolled back: attempted, then failed", async () => {
    const r = await audited(
      ENTRY,
      async (): Promise<Outcome> => ({ success: false, errors: ["users: refused"] }),
      OPTIONS
    );
    expect(r).toMatchObject({ success: false });
    expect(outcomes()).toEqual(["attempted", "failed"]);
  });

  it("a refusal that changed nothing (the floor's): no record at all (R3-B N-3)", async () => {
    const r = await audited(
      ENTRY,
      () =>
        withTenantTx(async (): Promise<Outcome> => ({ success: false, refused: true })),
      OPTIONS
    );
    expect(r).toMatchObject({ refused: true });
    expect(outcomes()).toEqual([]);
  });

  it("the attempt cannot be written: the act's change does not stand, and the failure is said [hostile:store-down]", async () => {
    mockDb.refuseWrites = true;
    let changed = false;
    await expect(
      audited(
        ENTRY,
        (attempt) =>
          withTenantTx(async (): Promise<Outcome> => {
            await attempt();
            changed = true;
            return { success: true };
          }),
        OPTIONS
      )
    ).rejects.toBeInstanceOf(AuditWriteError);
    expect(changed).toBe(false);
  });
});
