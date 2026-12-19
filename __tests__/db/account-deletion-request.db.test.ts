/**
 * @jest-environment node
 */
/**
 * __tests__/db/account-deletion-request.db.test.ts — a member's own deletion request is stored
 * under its own audit action, every request recorded, the first in 24 hours alerted, two at once
 * serialised (TASK-232, migration 077; reviews B-22, A-8, R2-B L-1, L-2, R2-A N-5, N-6)
 *
 * A single sign-on account's deletion is a request staff answer (app/api/account/delete/route.ts).
 * Migration 077 adds `account_deletion_requested` to the audit_action enum. On the replayed
 * database, through the route's own function (platform/auth/deletion-request.ts
 * recordDeletionRequest — not a copy of its SQL, review L-2/N-6) as the application role runs it:
 * the record is accepted and keeps `via`; a request is recorded every time and alerted only when
 * it is the first of the account's in the last 24 hours — an older request, or another account's,
 * does not count — or when it is an approver's, which waits for a hand-over (alerted whatever is
 * in the window, review R10-A L-1); and requests sent at once all record, exactly one alerting
 * (the account's advisory lock, review L-1).
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
/**
 * The record of a request, held at a gate when one is set — after the count, inside the
 * transaction — so the race test decides by what waits on what, never by timing (review R3-B N-4).
 */
const mockHold: { gate?: Promise<void>; arrived: number } = { arrived: 0 };
jest.mock("@/platform/auth/audit", () => {
  const actual = jest.requireActual("@/platform/auth/audit");
  return {
    ...actual,
    recordAudit: async (...a: Parameters<typeof actual.recordAudit>) => {
      if (
        (a[0] as { action?: string } | undefined)?.action ===
          "account_deletion_requested" &&
        mockHold.gate
      ) {
        mockHold.arrived++;
        await mockHold.gate;
      }
      return actual.recordAudit(...a);
    },
  };
});

import { withOwnerTx, withTenantTx } from "@/platform/data";
import {
  deletionRequestLockKey,
  DELETION_REQUEST_ALERT_HOURS,
  PRIOR_DELETION_REQUESTS_SQL,
  recordDeletionRequest,
} from "@/platform/auth/deletion-request";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";
import { until, waitsOnAdvisoryLock } from "../helpers/lock-wait";

/** A count read on the owner's connection (the race test's lock watch). */
const count = async (sql: string, values: unknown[]) =>
  (await withOwnerTx("tenant-lifecycle", (tx) => tx.query<{ n: number }>(sql, values)))
    .rows[0]?.n ?? 0;

dbDescribe(
  "a member's deletion request has its own audit action (077), recorded every time",
  () => {
    let t: TestTenant;

    beforeAll(connectTestDatabase);
    afterAll(async () => {
      await dropTestTenants();
      await disconnectTestDatabase();
    });
    beforeEach(async () => {
      t = await createTestTenant();
    });

    const records = (account: string) =>
      t.run(() =>
        withTenantTx((tx) =>
          tx.query<{ action: string; actor_id: string; details: unknown }>(
            "select action::text as action, actor_id, details from audit_log where target_id = $1::uuid order by created_at",
            [account]
          )
        )
      );

    it("the enum accepts it: recorded as the application writes it, `via` kept; the first alerts", async () => {
      const account = await t.user("asks");
      await expect(t.run(() => recordDeletionRequest(account))).resolves.toEqual({
        alert: true,
      });
      expect((await records(account)).rows).toEqual([
        {
          action: "account_deletion_requested",
          actor_id: account,
          details: { via: "single_sign_on" },
        },
      ]);
    });

    it("asked again: recorded again, not alerted again; another account's request is its own", async () => {
      const account = await t.user("asks");
      const other = await t.user("other");
      await t.run(() => recordDeletionRequest(account));
      await expect(t.run(() => recordDeletionRequest(account))).resolves.toEqual({
        alert: false,
      });
      expect((await records(account)).rows).toHaveLength(2);
      await expect(t.run(() => recordDeletionRequest(other))).resolves.toEqual({
        alert: true,
      });
    });

    it("an approver's hand-over request after one in the window: recorded, and alerted all the same (review R10-A L-1)", async () => {
      const account = await t.user("asks-then-approves");
      await t.run(() => recordDeletionRequest(account));
      // The repeat that is not a hand-over is silent …
      await expect(t.run(() => recordDeletionRequest(account))).resolves.toEqual({
        alert: false,
      });
      // … the hand-over is not: staff must give the permission to a second person first.
      await expect(
        t.run(() => recordDeletionRequest(account, { handover: true }))
      ).resolves.toEqual({ alert: true });
      const rows = (await records(account)).rows;
      expect(rows).toHaveLength(3);
      expect(rows[2]).toEqual({
        action: "account_deletion_requested",
        actor_id: account,
        details: { via: "single_sign_on", handover: true },
      });
    });

    it("a request older than 24 hours does not count: the next one alerts", async () => {
      const account = await t.user("asks");
      await t.run(() => recordDeletionRequest(account));
      // Backdated by the owner (the application cannot rewrite an audit record).
      await withOwnerTx("tenant-lifecycle", (tx) =>
        tx.query(
          "update audit_log set created_at = now() - make_interval(hours => $2::int + 1) where target_id = $1::uuid",
          [account, DELETION_REQUEST_ALERT_HOURS]
        )
      );
      const prior = await t.run(() =>
        withTenantTx((tx) =>
          tx.query<{ n: number }>(PRIOR_DELETION_REQUESTS_SQL, [
            account,
            DELETION_REQUEST_ALERT_HOURS,
          ])
        )
      );
      expect(prior.rows).toEqual([{ n: 0 }]);
      await expect(t.run(() => recordDeletionRequest(account))).resolves.toEqual({
        alert: true,
      });
    });

    it("two requests at once: both recorded, exactly one alerts — the second waits on the account's lock (deterministic) [hostile:race]", async () => {
      const account = await t.user("asks-race");
      let open: () => void = () => undefined;
      mockHold.gate = new Promise<void>((r) => (open = r));
      mockHold.arrived = 0;
      try {
        const first = t.run(() => recordDeletionRequest(account));
        await until(
          () => mockHold.arrived >= 1,
          "the first request held at its record",
          first
        );
        // Either the second waits on the account's advisory lock (the fix), or it too reaches
        // its record having counted nothing (no lock): decided by state, not by a sleep, and
        // every wait bounded (a defect is a red test, never a hang).
        const reachedRecord = new Promise<void>((resolve, reject) => {
          until(() => mockHold.arrived >= 2, "the second request").then(resolve, reject);
        });
        const second = t.run(() => recordDeletionRequest(account));
        const waited = await waitsOnAdvisoryLock(
          count,
          deletionRequestLockKey(account),
          Promise.race([second, reachedRecord]),
          "the second request"
        );
        open();
        const results = await Promise.all([first, second]);
        expect(waited).toBe(true);
        expect(results.filter((r) => r.alert)).toHaveLength(1);
        expect((await records(account)).rows).toHaveLength(2);
      } finally {
        mockHold.gate = undefined;
        open();
      }
    });
  }
);
