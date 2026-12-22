/**
 * @jest-environment node
 */
/**
 * platform/jobs/duties.ts (ADR-056 D3): each core duty calls its domain function, reports its
 * counts, turns a partial failure into a failed attempt (so it retries and, at last, is
 * dead-lettered) and continues in a next part when its batch was full. The domain functions have
 * their own tests (and run for real in __tests__/db/jobs.db.test.ts); here they are stubbed.
 */

jest.mock("@/platform/moderation/review-service", () => ({
  reapOverdueEscalations: jest.fn(),
  releaseExpiredClaims: jest.fn(),
}));
jest.mock("@/platform/moderation/strikes", () => ({
  getStrikeStore: () => ({ expireStrikes: mockExpireStrikes }),
}));
jest.mock("@/platform/auth/account-status-guard", () => ({
  expireLapsedAccountStatuses: jest.fn(),
}));
jest.mock("@/platform/auth/gdpr-deletion", () => ({
  resumeErasures: jest.fn(),
  reconcileErasures: jest.fn(async () => 0),
  settleErasures: jest.fn(async () => ({
    due: 0,
    settled: 0,
    failed: 0,
    stopped: false,
  })),
  checkErasureDeadlines: jest.fn(async () => ({ overdue: 0, escalated: 0, byStep: {} })),
  retryExternalErasures: jest.fn(async () => ({
    due: 0,
    done: 0,
    pending: 0,
    stopped: false,
  })),
}));
jest.mock("@/platform/auth/coppa", () => ({
  expireParentalConsent: jest.fn(async () => ({
    enabled: false,
    due: 0,
    erased: 0,
    failed: 0,
    stopped: false,
    days: 14,
  })),
}));
jest.mock("@/platform/auth/user-provisioning", () => ({
  upgradeLegacyErasureHashes: jest.fn(async () => 0),
}));
jest.mock("@/platform/agents/trajectory-retention", () => ({
  applyTrajectoryRetention: jest.fn(),
}));
jest.mock("@/platform/agents/effect-settlement", () => ({
  settleStaleEffects: jest.fn(async () => ({ settled: 0, waiting: 0, more: false })),
}));
jest.mock("@/platform/jobs/retention", () => ({
  applyRetention: jest.fn(),
  deleteOrphanedSessionRuns: jest.fn(async () => ({ deleted: 0, more: false })),
}));
jest.mock("@/platform/admin/config-approval", () => ({
  expireStaleApprovals: jest.fn(),
}));
jest.mock("@/platform/tenancy/admin", () => ({ purgeDueTenants: jest.fn() }));
jest.mock("@/platform/auth/platform-config", () => ({
  getConfigNumber: jest.fn(async (_k: string, d: number) => d),
}));

const mockExpireStrikes = jest.fn();

import { CORE_JOBS, resolveJobRetentionDays } from "@/platform/jobs/duties";
import {
  InMemoryJobStore,
  JobFailure,
  resetJobStore,
  setJobStore,
} from "@/platform/jobs";
import type { JobContext } from "@/platform/jobs/types";
import {
  reapOverdueEscalations,
  releaseExpiredClaims,
} from "@/platform/moderation/review-service";
import { expireLapsedAccountStatuses } from "@/platform/auth/account-status-guard";
import {
  checkErasureDeadlines,
  resumeErasures,
  settleErasures,
} from "@/platform/auth/gdpr-deletion";
import { applyTrajectoryRetention } from "@/platform/agents/trajectory-retention";
import { applyRetention } from "@/platform/jobs/retention";
import { expireStaleApprovals } from "@/platform/admin/config-approval";
import { purgeDueTenants } from "@/platform/tenancy/admin";
import { getConfigNumber } from "@/platform/auth/platform-config";

const signal = new AbortController().signal;
const duty = (kind: string) => {
  const d = CORE_JOBS.find((j) => j.kind === kind);
  if (!d) throw new Error(`no duty ${kind}`);
  return (ctx: Partial<JobContext> = {}) =>
    d.handler({ agent: `job:${kind}`, payload: {}, signal, ...ctx } as JobContext);
};

beforeEach(() => jest.clearAllMocks());

describe("the core duties", () => {
  it("are ten, all recurring, each with a description", () => {
    expect(CORE_JOBS.map((j) => j.kind)).toEqual([
      "moderation.escalation-reaper",
      "moderation.release-claims",
      "moderation.expire-strikes",
      "accounts.expire-restrictions",
      "gdpr.retention-purge",
      "agents.trajectory-retention",
      "data.retention",
      "config.expire-approvals",
      "tenancy.purge-due",
      "jobs.prune",
    ]);
    expect(CORE_JOBS.every((j) => j.schedule && j.description.length > 20)).toBe(true);
  });

  it("declares the legal obligations as running for suspended tenants, and nothing else", () => {
    expect(
      CORE_JOBS.filter((j) => j.runsForSuspended)
        .map((j) => j.kind)
        .sort()
    ).toEqual(["agents.trajectory-retention", "data.retention", "gdpr.retention-purge"]);
  });

  it("data.retention (TASK-203, N-25): passes the job's signal, reports each table, continues on a full batch", async () => {
    (applyRetention as jest.Mock).mockResolvedValue({
      changed: { audit_log: 3, ai_metrics: 5000 },
      more: true,
    });
    const stop = new AbortController();
    expect(await duty("data.retention")({ signal: stop.signal })).toEqual({
      summary: {
        audit_log: 3,
        ai_metrics: 5000,
        effectsSettled: 0,
        effectsWaiting: 0,
        orphanedSessionRuns: 0,
      },
      continueWith: { part: "next" },
    });
    expect((applyRetention as jest.Mock).mock.calls[0][0]).toBe(stop.signal);
    (applyRetention as jest.Mock).mockResolvedValue({ changed: {}, more: false });
    expect(await duty("data.retention")()).toEqual({
      summary: { effectsSettled: 0, effectsWaiting: 0, orphanedSessionRuns: 0 },
    });
    // TASK-215 (audit B-12): a full batch of settled effects continues too.
    const { settleStaleEffects } = jest.requireMock(
      "@/platform/agents/effect-settlement"
    );
    (settleStaleEffects as jest.Mock).mockResolvedValueOnce({
      settled: 1000,
      waiting: 2,
      more: true,
    });
    expect(await duty("data.retention")()).toEqual({
      summary: { effectsSettled: 1000, effectsWaiting: 2, orphanedSessionRuns: 0 },
      continueWith: { part: "next" },
    });
    // TASK-215 (audit B-5): so does a full batch of orphaned session runs.
    const { deleteOrphanedSessionRuns } = jest.requireMock("@/platform/jobs/retention");
    (deleteOrphanedSessionRuns as jest.Mock).mockResolvedValueOnce({
      deleted: 1000,
      more: true,
    });
    expect(await duty("data.retention")()).toEqual({
      summary: { effectsSettled: 0, effectsWaiting: 0, orphanedSessionRuns: 1000 },
      continueWith: { part: "next" },
    });
  });

  // Review finding 3: a duty that works item by item is given the job's signal and, told to
  // stop (its time is up, or the instance is stopping), stops at the next item and continues
  // in a next part — it never keeps working beside its own retry.
  it("passes the job's signal to every item-by-item duty, and continues when it stopped early", async () => {
    const stop = new AbortController();
    stop.abort();
    const ctx = { signal: stop.signal };
    (reapOverdueEscalations as jest.Mock).mockResolvedValue({
      scanned: 9,
      blocked: 1,
      escalatedHigher: 0,
      slaHours: 24,
      cutoff: "x",
      stopped: true,
    });
    expect(await duty("moderation.escalation-reaper")(ctx)).toMatchObject({
      continueWith: { part: "next" },
    });
    expect((reapOverdueEscalations as jest.Mock).mock.calls[0][1]).toBe(stop.signal);
    (expireLapsedAccountStatuses as jest.Mock).mockResolvedValue({
      lapsed: 4,
      expired: 1,
      skipped: 0,
      stopped: true,
    });
    expect(await duty("accounts.expire-restrictions")(ctx)).toMatchObject({
      continueWith: { part: "next" },
    });
    expect((expireLapsedAccountStatuses as jest.Mock).mock.calls[0][2]).toBe(stop.signal);
    (resumeErasures as jest.Mock).mockResolvedValue({
      due: 3,
      purged: 1,
      failed: 0,
      stopped: true,
    });
    expect(await duty("gdpr.retention-purge")(ctx)).toMatchObject({
      continueWith: { part: "next" },
    });
    expect((resumeErasures as jest.Mock).mock.calls[0][2]).toBe(stop.signal);
    (purgeDueTenants as jest.Mock).mockResolvedValue({ ok: true, value: [] });
    expect(await duty("tenancy.purge-due")(ctx)).toMatchObject({
      continueWith: { part: "next" },
    });
    expect((purgeDueTenants as jest.Mock).mock.calls[0][1]).toEqual({
      signal: stop.signal,
    });
  });

  it("the reaper reports what it scanned and remedied", async () => {
    (reapOverdueEscalations as jest.Mock).mockResolvedValue({
      scanned: 3,
      blocked: 2,
      escalatedHigher: 0,
      slaHours: 24,
      cutoff: "x",
    });
    await expect(duty("moderation.escalation-reaper")()).resolves.toEqual({
      summary: { scanned: 3, blocked: 2, escalatedHigher: 0, slaHours: 24 },
    });
  });

  it("claim release and strike expiry report their counts; a failure propagates", async () => {
    (releaseExpiredClaims as jest.Mock).mockResolvedValue(4);
    mockExpireStrikes.mockResolvedValue(2);
    await expect(duty("moderation.release-claims")()).resolves.toEqual({
      summary: { released: 4 },
    });
    await expect(duty("moderation.expire-strikes")()).resolves.toEqual({
      summary: { expired: 2 },
    });
    mockExpireStrikes.mockRejectedValue(new Error("down"));
    await expect(duty("moderation.expire-strikes")()).rejects.toThrow("down");
  });

  it("lapsed restrictions act as the job and continue while a full batch changed something", async () => {
    (expireLapsedAccountStatuses as jest.Mock).mockResolvedValue({
      lapsed: 500,
      expired: 3,
      skipped: 497,
    });
    const r = await duty("accounts.expire-restrictions")();
    expect(expireLapsedAccountStatuses).toHaveBeenCalledWith(
      "job:accounts.expire-restrictions",
      500,
      signal
    );
    expect(r).toMatchObject({ continueWith: { part: "next" } });
    // A full batch of skips only (records unwritable): no next part, so no loop.
    (expireLapsedAccountStatuses as jest.Mock).mockResolvedValue({
      lapsed: 500,
      expired: 0,
      skipped: 500,
    });
    expect(await duty("accounts.expire-restrictions")()).not.toHaveProperty(
      "continueWith"
    );
  });

  // TASK-193 (audit B-7): a failed erasure no longer fails the run. It threw before the run could
  // continue, so erasures that always fail held every later one back; now each failure is
  // deferred with a growing interval and alerted once it keeps failing (resumeErasures), and
  // the run reports it and goes on.
  it("the GDPR purge reports erasures that did not complete, and continues a full batch", async () => {
    (resumeErasures as jest.Mock).mockResolvedValue({
      due: 3,
      purged: 1,
      failed: 2,
      stuck: 0,
    });
    await expect(duty("gdpr.retention-purge")()).resolves.toMatchObject({
      summary: { due: 3, purged: 1, failed: 2 },
    });
    void JobFailure;
    (resumeErasures as jest.Mock).mockResolvedValue({
      due: 100,
      purged: 100,
      failed: 0,
    });
    expect(await duty("gdpr.retention-purge")()).toMatchObject({
      summary: { due: 100, purged: 100, hashesUpgraded: 0 },
      continueWith: { part: "next" },
    });
  });

  // Review 8 L6: the retention job upgrades legacy address hashes first, and continues while a
  // full batch of them was upgraded.
  it("the GDPR purge upgrades legacy address hashes, and continues while there may be more", async () => {
    const { upgradeLegacyErasureHashes } = jest.requireMock(
      "@/platform/auth/user-provisioning"
    ) as { upgradeLegacyErasureHashes: jest.Mock };
    upgradeLegacyErasureHashes.mockResolvedValueOnce(500);
    (resumeErasures as jest.Mock).mockResolvedValue({ due: 0, purged: 0, failed: 0 });
    expect(await duty("gdpr.retention-purge")()).toMatchObject({
      summary: { due: 0, purged: 0, hashesUpgraded: 500 },
      continueWith: { part: "next" },
    });
    upgradeLegacyErasureHashes.mockResolvedValueOnce(3);
    expect(await duty("gdpr.retention-purge")()).toEqual({
      summary: {
        due: 0,
        purged: 0,
        failed: 0,
        stuck: undefined,
        settled: 0,
        settleFailed: 0,
        overdue: 0,
        escalated: 0,
        hashesUpgraded: 3,
        reconciled: 0,
        consentExpired: 0,
        externalDone: 0,
        externalPending: 0,
      },
    });
  });

  it("trajectory retention continues while there may be more", async () => {
    (applyTrajectoryRetention as jest.Mock).mockResolvedValue({
      deleted: 5000,
      retentionDays: 90,
      more: true,
    });
    expect(await duty("agents.trajectory-retention")()).toMatchObject({
      continueWith: {},
    });
    (applyTrajectoryRetention as jest.Mock).mockResolvedValue({
      deleted: 1,
      retentionDays: 90,
      more: false,
    });
    expect(await duty("agents.trajectory-retention")()).toEqual({
      summary: { deleted: 1, retentionDays: 90 },
    });
  });

  it("expires stale approvals — every tenant's: the job passes no scope (review 11 L-5)", async () => {
    (expireStaleApprovals as jest.Mock).mockResolvedValue(7);
    await expect(duty("config.expire-approvals")()).resolves.toEqual({
      summary: { expired: 7 },
    });
    expect(expireStaleApprovals).toHaveBeenCalledWith();
  });

  it("purges due tenants as the job — named as an agent, never as a user — and fails on refusal", async () => {
    (purgeDueTenants as jest.Mock).mockResolvedValue({
      ok: true,
      value: [
        { tenantId: "t1", rows: 10 },
        { tenantId: "t2", rows: 5 },
      ],
    });
    await expect(duty("tenancy.purge-due")()).resolves.toEqual({
      summary: { tenants: 2, rows: 15 },
    });
    expect(purgeDueTenants).toHaveBeenCalledWith(
      { agent: "job:tenancy.purge-due" },
      { signal }
    );
    (purgeDueTenants as jest.Mock).mockResolvedValue({
      ok: false,
      code: "audit.unavailable",
      reason: "audit_unavailable",
    });
    // Its reason token (TASK-206): recorded as reported:audit_unavailable, worded by the console.
    await expect(duty("tenancy.purge-due")()).rejects.toThrow("audit_unavailable");
  });

  it("prunes the job history by the governed retention, clamped", async () => {
    const store = new InMemoryJobStore({ activeTenants: async () => [] });
    setJobStore(store);
    const prune = jest.spyOn(store, "prune").mockResolvedValue(5000);
    try {
      const before = Date.now();
      expect(await duty("jobs.prune")()).toMatchObject({
        summary: { deleted: 5000, retentionDays: 30 },
        continueWith: {},
      });
      const after = Date.now();
      // Bracketed by the clock read before and after, not a tolerance (review 10 L11).
      const cutoff = prune.mock.calls[0][0].getTime();
      expect(cutoff).toBeGreaterThanOrEqual(before - 30 * 86_400_000);
      expect(cutoff).toBeLessThanOrEqual(after - 30 * 86_400_000);
      for (const [v, want] of [
        [0, 1],
        [9999, 365],
        [NaN, 30],
        [12.7, 12],
      ] as const) {
        (getConfigNumber as jest.Mock).mockResolvedValueOnce(v);
        expect(await resolveJobRetentionDays()).toBe(want);
      }
    } finally {
      resetJobStore();
    }
  });
});

describe("the erasure duty on every tick (TASK-231, ADR-060 E2, E5)", () => {
  it("resumes, then settles, then checks the deadline — in that order, each once, with the run's signal", async () => {
    const order: string[] = [];
    (resumeErasures as jest.Mock).mockImplementation(async () => {
      order.push("resume");
      return { due: 0, purged: 0, failed: 0, stuck: 0, stopped: false };
    });
    (settleErasures as jest.Mock).mockImplementation(async () => {
      order.push("settle");
      return { due: 2, settled: 1, failed: 1, stopped: false };
    });
    (checkErasureDeadlines as jest.Mock).mockImplementation(async () => {
      order.push("deadline");
      return { overdue: 3, escalated: 1, byStep: { purge: 2, settle: 1 } };
    });
    const stop = new AbortController();
    const r = await duty("gdpr.retention-purge")({ signal: stop.signal });
    expect(order).toEqual(["resume", "settle", "deadline"]);
    expect((settleErasures as jest.Mock).mock.calls.at(-1)?.[2]).toBe(stop.signal);
    expect(r).toMatchObject({
      summary: { settled: 1, settleFailed: 1, overdue: 3, escalated: 1 },
    });
  });

  it("a full settling batch continues in a next part; a stopped one too", async () => {
    (resumeErasures as jest.Mock).mockResolvedValue({
      due: 0,
      purged: 0,
      failed: 0,
      stopped: false,
    });
    (settleErasures as jest.Mock).mockResolvedValueOnce({
      due: 100,
      settled: 100,
      failed: 0,
      stopped: false,
    });
    expect(await duty("gdpr.retention-purge")()).toMatchObject({
      continueWith: { part: "next" },
    });
    (settleErasures as jest.Mock).mockResolvedValueOnce({
      due: 1,
      settled: 0,
      failed: 0,
      stopped: true,
    });
    expect(await duty("gdpr.retention-purge")()).toMatchObject({
      continueWith: { part: "next" },
    });
  });

  it("[injected failure] a deadline check that cannot read fails the run after the erasures ran", async () => {
    (resumeErasures as jest.Mock).mockClear();
    (resumeErasures as jest.Mock).mockResolvedValue({
      due: 0,
      purged: 0,
      failed: 0,
      stopped: false,
    });
    (checkErasureDeadlines as jest.Mock).mockRejectedValueOnce(new Error("store down"));
    await expect(duty("gdpr.retention-purge")()).rejects.toThrow("store down");
    expect(resumeErasures).toHaveBeenCalledTimes(1);
  });

  it("the schedule runs every tick and may be slowed to an hour at most", () => {
    const d = CORE_JOBS.find((j) => j.kind === "gdpr.retention-purge");
    expect(d?.schedule).toMatchObject({
      defaultIntervalMinutes: 5,
      minIntervalMinutes: 5,
      maxIntervalMinutes: 60,
    });
  });
});

// TASK-206 (N-102): the Jobs console showed each kind's description and its last error as the
// server wrote them. A kind is worded by the catalog (screens.jobs.kinds), a failure is recorded
// as a code the console words (screens.jobs.errors).
describe("the Jobs console's words come from the catalog (TASK-206)", () => {
  it("every core job kind has its description in the catalog (the social module's: social-jobs)", () => {
    const { CORE_JOBS } = jest.requireActual("@/platform/jobs/duties");
    const { jobDescription } = jest.requireActual("@/platform/jobs/operator");
    const missing = [...CORE_JOBS]
      .map((d: { kind: string }) => d.kind)
      .filter((k: string) => jobDescription(k) === null);
    expect(missing).toEqual([]);
  });

  it("a failure is recorded as a code, and the console words each one", () => {
    const { describeJobError, JobFailure, JobTimeoutError } = jest.requireActual(
      "@/platform/jobs/errors"
    );
    const { DataUnavailableError } = jest.requireActual("@/platform/data");
    const { jobErrorText } = jest.requireActual("@/components/admin/JobsPanels");
    const sql = Object.assign(new Error("relation x"), { code: "42P01" });
    const recorded = [
      describeJobError(new JobFailure("no_tenant")),
      describeJobError(new JobFailure("Some sentence a handler wrote.")),
      describeJobError(new JobTimeoutError(5000)),
      describeJobError(new DataUnavailableError("down")),
      describeJobError(sql),
      describeJobError(new TypeError("x")),
      describeJobError(null),
      describeJobError(7),
    ];
    expect(recorded).toEqual([
      "reported:no_tenant",
      "reported",
      "timeout:5000",
      "database_unavailable",
      "sqlstate:42P01",
      "unexpected:TypeError",
      "threw:null",
      "threw:number",
    ]);
    for (const r of recorded) {
      const text = jobErrorText(r);
      expect([r, text === r, /screens\.jobs/.test(text)]).toEqual([r, false, false]);
    }
    // A record from before the codes is said to be one, from the catalog (N-108) — never its
    // stored English; an unknown code the same.
    const { renderMessage } = jest.requireActual("@/platform/errors/messages");
    for (const stored of ["The database was unavailable.", "nocode_known:x"])
      expect(jobErrorText(stored)).toBe(renderMessage("screens.jobs.errors.uncoded"));
  });
});
