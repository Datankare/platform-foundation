/**
 * enforceRateLimit and getClientIp (ADR-052 D1, D4, D5)
 */
import { NextRequest } from "next/server";

// R7 (review R6-B L4): what the late give-back hands to `after()` — kept, so a test can see it.
const handedToAfter: unknown[] = [];
jest.mock("next/server", () => {
  const actual = jest.requireActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (task: unknown) => {
      handedToAfter.push(task);
    },
  };
});
import {
  enforceRateLimit,
  getClientIp,
  RateLimitCharge,
  setRateLimiter,
  InMemoryRateLimiter,
  type RateLimiter,
  type RateLimitRule,
} from "@/platform/rate-limit";

const RULE: RateLimitRule = { id: "test:rule", maxRequests: 2, windowSeconds: 60 };

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/thing", { method: "POST", headers });
}

// Hostile cases (REVIEW.md 3):
// hostile:role n/a: the limiter counts every caller alike; which roles may call a route is that
// route's own guard
// hostile:self n/a: a limit names no account to act on, only the caller it counts
// hostile:id-spelling n/a: the caller's key is built here from the verified actor id or the
// address, never taken from the request

describe("enforceRateLimit", () => {
  beforeEach(() => {
    setRateLimiter(new InMemoryRateLimiter({ cleanupIntervalMs: 0 }));
  });

  it("lets a request under the limit through", async () => {
    await expect(
      enforceRateLimit(req({ "x-forwarded-for": "203.0.113.7" }), RULE)
    ).resolves.toBeNull();
  });

  it("refuses over the limit with a coded 429 and the limit headers", async () => {
    const r = () => req({ "x-forwarded-for": "203.0.113.7" });
    await enforceRateLimit(r(), RULE);
    await enforceRateLimit(r(), RULE);
    const res = await enforceRateLimit(r(), RULE);
    expect(res?.status).toBe(429);
    const body = (await res?.json()) as {
      code: string;
      params: { retryAfterSeconds: number };
    };
    expect(body.code).toBe("rate.limited");
    expect(body.params.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(res?.headers.get("Retry-After")).toBe(String(body.params.retryAfterSeconds));
    expect(res?.headers.get("X-RateLimit-Limit")).toBe("2");
    expect(res?.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(Number(res?.headers.get("X-RateLimit-Reset"))).toBeGreaterThan(0);
  });

  it("counts by address before verification, so different addresses are separate", async () => {
    for (let i = 0; i < 2; i++)
      await enforceRateLimit(req({ "x-forwarded-for": "198.51.100.1" }), RULE);
    await expect(
      enforceRateLimit(req({ "x-forwarded-for": "198.51.100.2" }), RULE)
    ).resolves.toBeNull();
  });

  it("counts by verified actor when given one, whatever the address", async () => {
    for (let i = 0; i < 2; i++) {
      await enforceRateLimit(req({ "x-forwarded-for": `198.51.100.${i}` }), RULE, {
        actorId: "user-1",
      });
    }
    const res = await enforceRateLimit(req({ "x-forwarded-for": "198.51.100.9" }), RULE, {
      actorId: "user-1",
    });
    expect(res?.status).toBe(429);
    await expect(
      enforceRateLimit(req(), RULE, { actorId: "user-2" })
    ).resolves.toBeNull();
  });

  it("[hostile:store-down] fails closed with a coded 503 when the store cannot answer", async () => {
    const broken: RateLimiter = {
      name: "broken",
      check: () => Promise.reject(new Error("db down")),
      peek: () => Promise.reject(new Error("db down")),
      reset: () => Promise.resolve(),
      refund: () => Promise.reject(new Error("db down")),
    };
    setRateLimiter(broken);
    const res = await enforceRateLimit(req(), RULE);
    expect(res?.status).toBe(503);
    const body = (await res?.json()) as { code: string; params: { service: string } };
    expect(body).toMatchObject({
      code: "service.unavailable",
      params: { service: "rate_limit" },
    });
    expect(JSON.stringify(body)).not.toContain("db down");
  });
});

describe("RateLimitCharge — the unit a check counted, given back once (TASK-235 R5)", () => {
  let limiter: InMemoryRateLimiter;
  const r = () => req({ "x-forwarded-for": "203.0.113.50" });
  beforeEach(() => {
    limiter = new InMemoryRateLimiter({ cleanupIntervalMs: 0 });
    setRateLimiter(limiter);
  });

  it("refund gives back the unit the check counted: the room returns", async () => {
    const charge = new RateLimitCharge();
    expect(charge.counted).toBe(false);
    await expect(
      enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge)
    ).resolves.toBeNull();
    expect(charge.counted).toBe(true);
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
    await expect(charge.refund()).resolves.toBe(true);
    expect(charge.counted).toBe(false);
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
    expect((await enforceRateLimit(r(), RULE, { actorId: "u-1" }))?.status).toBe(429);
  });

  it("the refund never double-applies: a second refund, or concurrent ones, give back nothing more", async () => {
    const charge = new RateLimitCharge();
    await enforceRateLimit(r(), RULE, { actorId: "u-1" });
    await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge);
    const refund = jest.spyOn(limiter, "refund");
    const given = await Promise.all([charge.refund(), charge.refund(), charge.refund()]);
    expect(given).toEqual([true, false, false]);
    await expect(charge.refund()).resolves.toBe(false);
    expect(refund).toHaveBeenCalledTimes(1);
    // The other request's unit is still counted: one room, not two.
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
    expect((await enforceRateLimit(r(), RULE, { actorId: "u-1" }))?.status).toBe(429);
  });

  it("a refused check counts nothing, so its charge has nothing to give back", async () => {
    for (let i = 0; i < 2; i++) await enforceRateLimit(r(), RULE, { actorId: "u-1" });
    const charge = new RateLimitCharge();
    expect((await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge))?.status).toBe(
      429
    );
    expect(charge.counted).toBe(false);
    const refund = jest.spyOn(limiter, "refund");
    await expect(charge.refund()).resolves.toBe(false);
    expect(refund).not.toHaveBeenCalled();
  });

  it("a refund that fails is not tried again — it may have been applied", async () => {
    const charge = new RateLimitCharge();
    await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge);
    const refund = jest
      .spyOn(limiter, "refund")
      .mockRejectedValueOnce(new Error("store down"));
    await expect(charge.refund()).rejects.toThrow("store down");
    await expect(charge.refund()).resolves.toBe(false);
    expect(refund).toHaveBeenCalledTimes(1);
  });

  it("a charge is for one check", async () => {
    const charge = new RateLimitCharge();
    await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge);
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge)).rejects.toThrow(
      /one check/
    );
  });

  it("a store that names no unit makes the refund fail, never give back another", async () => {
    const charge = new RateLimitCharge();
    const check = jest.spyOn(limiter, "check").mockResolvedValueOnce({
      allowed: true,
      limit: 2,
      remaining: 1,
      resetAt: 0,
      retryAfterSeconds: 0,
    });
    await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge);
    expect(check).toHaveBeenCalledWith(expect.any(String), RULE, { refundable: true });
    await expect(charge.refund()).rejects.toThrow(/named no unit/);
  });

  it("(R6, R5-B N1) a charge is for one check even when that check was refused", async () => {
    for (let i = 0; i < 2; i++) await enforceRateLimit(r(), RULE, { actorId: "u-1" });
    const charge = new RateLimitCharge();
    expect((await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge))?.status).toBe(
      429
    );
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-2" }, charge)).rejects.toThrow(
      /one check/
    );
  });

  it("(R6, R5-B M1) a check slower than its bound is abandoned at once; its late unit is given back", async () => {
    let release: () => void = () => undefined;
    const inner = limiter.check.bind(limiter);
    jest.spyOn(limiter, "check").mockImplementationOnce(async (id, rule, options) => {
      const result = await inner(id, rule, options);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return result;
    });
    const refund = jest.spyOn(limiter, "refund");
    const charge = new RateLimitCharge({ checkWithinMs: 30 });
    const started = Date.now();
    await expect(
      enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge)
    ).resolves.toBeNull();
    expect(["waited past the bound", Date.now() - started >= 1_000]).toEqual([
      "waited past the bound",
      false,
    ]);
    expect(charge.abandoned).toBe(true);
    expect(charge.counted).toBe(false);
    // The store answers after all: its unit is given back, and the room returns.
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(["late unit given back", refund.mock.calls.length]).toEqual([
      "late unit given back",
      1,
    ]);
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
  });

  it("(R6) a check that answers within its bound is not abandoned; no time left means no count", async () => {
    const charge = new RateLimitCharge({ checkWithinMs: 5_000 });
    await expect(
      enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge)
    ).resolves.toBeNull();
    expect(charge.abandoned).toBe(false);
    expect(charge.counted).toBe(true);
    const check = jest.spyOn(limiter, "check");
    const none = new RateLimitCharge({ checkWithinMs: 0 });
    await expect(
      enforceRateLimit(r(), RULE, { actorId: "u-1" }, none)
    ).resolves.toBeNull();
    expect(none.abandoned).toBe(true);
    expect(check).not.toHaveBeenCalled();
  });

  it("(R7, R6-B M1) the bound covers the whole check: a rule read slower than it (a stored quota) is abandoned too", async () => {
    const check = jest.spyOn(limiter, "check");
    const charge = new RateLimitCharge({ checkWithinMs: 300 });
    const slowRule = async (): Promise<RateLimitRule> => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return RULE;
    };
    const started = Date.now();
    await expect(
      enforceRateLimit(r(), slowRule, { actorId: "u-1" }, charge)
    ).resolves.toBeNull();
    const took = Date.now() - started;
    expect(["waited for the rule's read", took >= 1_500]).toEqual([
      "waited for the rule's read",
      false,
    ]);
    expect(charge.abandoned).toBe(true);
    // The rule arrives later, the store counts, and that unit is given back.
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    expect(check).toHaveBeenCalledTimes(1);
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
    await expect(enforceRateLimit(r(), RULE, { actorId: "u-1" })).resolves.toBeNull();
  }, 10_000);

  it("(R7, R6-B M1) the bound runs from the charge's creation, not from the check's start", async () => {
    const charge = new RateLimitCharge({ checkWithinMs: 200 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const check = jest.spyOn(limiter, "check");
    await expect(
      enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge)
    ).resolves.toBeNull();
    expect(["counted after its bound", check.mock.calls.length]).toEqual([
      "counted after its bound",
      0,
    ]);
    expect(charge.abandoned).toBe(true);
  });

  it("(R7, R6-B L4) the late give-back of an abandoned check runs under after()", async () => {
    handedToAfter.length = 0;
    let release: () => void = () => undefined;
    const inner = limiter.check.bind(limiter);
    jest.spyOn(limiter, "check").mockImplementationOnce(async (id, rule, options) => {
      const result = await inner(id, rule, options);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return result;
    });
    const charge = new RateLimitCharge({ checkWithinMs: 30 });
    await enforceRateLimit(r(), RULE, { actorId: "u-1" }, charge);
    expect(charge.abandoned).toBe(true);
    expect(["handed to after()", handedToAfter.length]).toEqual(["handed to after()", 1]);
    release();
    await expect(handedToAfter[0]).resolves.toBeUndefined();
  });

  it("without a charge the check is made as before: no unit asked for", async () => {
    const check = jest.spyOn(limiter, "check");
    await enforceRateLimit(r(), RULE, { actorId: "u-1" });
    expect(check.mock.calls[0]).toHaveLength(2);
  });
});

describe("getClientIp", () => {
  it("takes the entry the trusted proxies added, not what the caller supplied", () => {
    const r = req({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" });
    expect(getClientIp(r, 1)).toBe("203.0.113.7");
    expect(getClientIp(r, 2)).toBe("6.6.6.6");
  });

  it("uses the only entry when there are fewer entries than hops", () => {
    expect(getClientIp(req({ "x-forwarded-for": "203.0.113.7" }), 3)).toBe("203.0.113.7");
  });

  it("ignores empty entries and whitespace", () => {
    expect(getClientIp(req({ "x-forwarded-for": " , 203.0.113.7 , " }), 1)).toBe(
      "203.0.113.7"
    );
  });

  it("falls back to X-Real-IP, then to a shared 'unknown' bucket", () => {
    expect(getClientIp(req({ "x-real-ip": "192.0.2.4" }))).toBe("192.0.2.4");
    expect(getClientIp(req())).toBe("unknown");
  });

  it("reads TRUSTED_PROXY_HOPS by default", () => {
    const saved = process.env.TRUSTED_PROXY_HOPS;
    process.env.TRUSTED_PROXY_HOPS = "2";
    try {
      expect(getClientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }))).toBe(
        "6.6.6.6"
      );
      process.env.TRUSTED_PROXY_HOPS = "not-a-number";
      expect(getClientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }))).toBe(
        "203.0.113.7"
      );
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS;
      else process.env.TRUSTED_PROXY_HOPS = saved;
    }
  });
});

describe("routes are limited end to end", () => {
  beforeEach(() => {
    setRateLimiter(new InMemoryRateLimiter({ cleanupIntervalMs: 0 }));
  });

  it("sign-in refuses the eleventh attempt from one address within 15 minutes", async () => {
    const { POST } = await import("@/app/api/auth/sign-in/route");
    const attempt = () =>
      POST(
        new NextRequest("http://localhost/api/auth/sign-in", {
          method: "POST",
          headers: {
            "x-forwarded-for": "203.0.113.50",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        })
      );
    for (let i = 0; i < 10; i++) expect((await attempt()).status).not.toBe(429);
    const res = await attempt();
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe("rate.limited");
  });
});
