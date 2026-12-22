/**
 * __tests__/coppa-expiry-floor.test.ts — a child's account past its consent period that the
 * two-approver floor keeps is reported as the floor's answer, never as a failed erasure
 * (TASK-232; review R6-B Nit)
 *
 * platform/auth/coppa.ts expireParentalConsent: softDeleteUser refuses at the floor (`floor` set,
 * nothing changed). The job counts it as not erased, logs it at info as the floor's — never the
 * error "could not be erased" a store failure gets — and raises moderation.approver_floor with the
 * hand-over (no end date; two when no one else holds the permission). A real failure is still an
 * error.
 *
 * hostile:role n/a: the floor's own rules are approver-floor.test.ts's
 * hostile:self n/a: the system erases here, never an account itself
 * hostile:store-down a failed erasure (no floor) is still logged as an error; the rate-limit store
 *   down: the alert is raised anyway (fail open: an alert repeated, never one lost — R9-B L-2)
 * hostile:id-spelling n/a: the ids are the query's own
 */

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};
jest.mock("@/lib/logger", () => ({
  logger: mockLogger,
  generateRequestId: () => "req-test",
}));
const mockAlert = jest.fn();
jest.mock("@/platform/observability/alert", () => ({
  raiseAlert: (...a: unknown[]) => mockAlert(...a),
}));
jest.mock("@/platform/auth/platform-config", () => ({
  getConfigNumber: async (_k: string, d: number) => d,
  getConfigBoolean: async () => true,
}));
jest.mock("@/platform/data", () => ({
  ...jest.requireActual("@/platform/data"),
  withTenantTx: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({ query: async () => ({ rows: [{ id: "child-1" }], rowCount: 1 }) }),
}));
const mockDelete = jest.fn();
jest.mock("@/platform/auth/gdpr-deletion", () => ({
  // One call (TASK-231): the close's answer is what the expiry reads.
  eraseAccount: async (...a: unknown[]) => ({
    closed: await mockDelete(...a),
    recorded: true,
    purged: true,
    mentionsErased: true,
    pending: [],
  }),
}));

import { expireParentalConsent } from "@/platform/auth/coppa";
import {
  DEFAULT_RULES,
  InMemoryRateLimiter,
  setRateLimiter,
  type RateLimiter,
} from "@/platform/rate-limit";

/** The deployment's rate-limit store, as every server instance shares it (one, here). */
let store: RateLimiter;
beforeEach(() => {
  jest.clearAllMocks();
  store = new InMemoryRateLimiter({ cleanupIntervalMs: 0 });
  setRateLimiter(store);
});

describe("the consent expiry at the two-approver floor (R6-B Nit)", () => {
  it("refused at the floor: not erased, logged at info as the floor's, staff alerted with the hand-over", async () => {
    mockDelete.mockResolvedValueOnce({
      success: false,
      errors: [],
      floor: { left: 1, counted: "tenant", workspace: "own" },
    });
    const r = await expireParentalConsent();
    expect(r).toMatchObject({ enabled: true, due: 1, erased: 0, failed: 1 });
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      "A child's account past its consent period not erased: the two-approver floor",
      expect.objectContaining({ userId: "child-1", left: 1 })
    );
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const alert = mockAlert.mock.calls[0]![0] as { name: string; message: string };
    expect(alert.name).toBe("moderation.approver_floor");
    expect(alert.message).toMatch(/no end date/);
    expect(alert.message).toMatch(/two when no one else holds it/);
  });

  it("a failed erasure (no floor) is still an error, and raises no floor alert [hostile:store-down]", async () => {
    mockDelete.mockResolvedValueOnce({
      success: false,
      errors: ["users is unavailable"],
    });
    const r = await expireParentalConsent();
    expect(r).toMatchObject({ erased: 0, failed: 1 });
    expect(mockLogger.error).toHaveBeenCalledWith(
      "A child's account past its consent period could not be erased",
      expect.objectContaining({ userId: "child-1" })
    );
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("the same account kept again on the next run: logged at info again, never alerted twice within a day (R7-B Nit-5)", async () => {
    const floor = {
      success: false,
      errors: [],
      floor: { left: 1, counted: "tenant", workspace: "own" },
    };
    mockDelete.mockResolvedValueOnce(floor).mockResolvedValueOnce(floor);
    await expireParentalConsent();
    await expireParentalConsent();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(
      mockLogger.info.mock.calls.filter(([m]) => /the two-approver floor/.test(String(m)))
    ).toHaveLength(2);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it("the once-a-day mark is the deployment's store, not this process: one already counted there (another instance's alert) is not alerted again (R8-B Nit-3)", async () => {
    // Another server instance alerted for child-1 today: its mark is in the shared store.
    await store.check("account:child-1", DEFAULT_RULES.ALERT_CONSENT_FLOOR);
    mockDelete.mockResolvedValueOnce({
      success: false,
      errors: [],
      floor: { left: 1, counted: "tenant", workspace: "own" },
    });
    await expireParentalConsent();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  const kept = {
    success: false,
    errors: [],
    floor: { left: 1, counted: "tenant", workspace: "own" },
  };

  it("the deployment's store cannot answer: alerted anyway — an alert repeated, never one lost (review R9-B L-2) [hostile:store-down]", async () => {
    const down = {
      name: "down",
      check: jest.fn(async () => {
        throw new Error("store unreachable");
      }),
    };
    setRateLimiter(down as unknown as RateLimiter);
    mockDelete.mockResolvedValueOnce(kept).mockResolvedValueOnce(kept);
    await expireParentalConsent();
    await expireParentalConsent();
    expect(down.check).toHaveBeenCalledTimes(2);
    // Each run alerts: the store that would say "already alerted today" cannot be asked.
    expect(mockAlert).toHaveBeenCalledTimes(2);
    expect((mockAlert.mock.calls[0]![0] as { name: string }).name).toBe(
      "moderation.approver_floor"
    );
  });

  it("the window is one day: a second inside it is not alerted again, a second past it is (review R9-B L-2)", async () => {
    const start = Date.UTC(2026, 11, 18, 9, 0, 0);
    const clock = jest.spyOn(Date, "now");
    try {
      mockDelete.mockResolvedValue(kept);
      clock.mockReturnValue(start);
      await expireParentalConsent();
      expect(mockAlert).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(start + 86_400_000 - 1_000);
      await expireParentalConsent();
      expect(mockAlert).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(start + 86_400_000 + 1_000);
      await expireParentalConsent();
      expect(mockAlert).toHaveBeenCalledTimes(2);
      expect(DEFAULT_RULES.ALERT_CONSENT_FLOOR).toMatchObject({
        maxRequests: 1,
        windowSeconds: 86_400,
      });
    } finally {
      clock.mockRestore();
      mockDelete.mockReset();
    }
  });
});
