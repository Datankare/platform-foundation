/**
 * __tests__/contract/rate-limiter-contract.ts — RateLimiter conformance (ADR-027, ADR-052)
 *
 * What every rate-limit store must guarantee for a limit to hold:
 *   - it admits up to the limit and refuses after it, reporting how long to wait;
 *   - peeking never counts;
 *   - callers and rules are counted independently;
 *   - concurrent checks never admit more than the limit;
 *   - requests age out of the window; reset forgets a caller;
 *   - a refundable check names the unit it counted, and refund gives back that unit and no other
 *     — atomically, never below zero, never twice (TASK-235 R5: an audio route whose deadline
 *     passed during the limiter's round trip gives its daily paid unit back);
 *   - a store that answers wrongly fails closed (TASK-197, audit D-7): an error where a count
 *     should be — an Upstash `{ error }` item inside an HTTP 200 — throws (enforceRateLimit then
 *     refuses with 503), never admits. A store with such a failure mode supplies it.
 */

import type { RateLimiter, RateLimitRule } from "@/platform/rate-limit";

export interface RateLimiterContractFixtures {
  /** Fresh, empty limiter per test. */
  makeLimiter: () => RateLimiter | Promise<RateLimiter>;
  /**
   * The store keeps time by the database clock (the Postgres store), which fake timers cannot
   * move: the ageing-out test then uses a one-second window and waits it out.
   */
  databaseClock?: boolean;
  /**
   * Limiters whose store answers wrongly in the ways this store can (named), each fresh: every
   * check and peek must throw — fail closed — never admit or report room.
   */
  brokenStores?: Readonly<Record<string, () => RateLimiter | Promise<RateLimiter>>>;
}

const RULE: RateLimitRule = { id: "kit:rule", maxRequests: 3, windowSeconds: 60 };
const OTHER: RateLimitRule = { id: "kit:other", maxRequests: 3, windowSeconds: 60 };

export function runRateLimiterContract(fx: RateLimiterContractFixtures): void {
  let limiter: RateLimiter;

  beforeEach(async () => {
    limiter = await fx.makeLimiter();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("admits up to the limit, counting down what remains", async () => {
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await limiter.check("ip:a", RULE));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true]);
    expect(results.map((r) => r.remaining)).toEqual([2, 1, 0]);
    expect(results.every((r) => r.limit === 3 && r.retryAfterSeconds === 0)).toBe(true);
  });

  it("refuses after the limit and says how long to wait", async () => {
    for (let i = 0; i < 3; i++) await limiter.check("ip:a", RULE);
    const refused = await limiter.check("ip:a", RULE);
    expect(refused.allowed).toBe(false);
    expect(refused.remaining).toBe(0);
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(RULE.windowSeconds);
  });

  it("peeking never counts", async () => {
    const before = await limiter.peek("ip:a", RULE);
    expect(before).toMatchObject({ allowed: true, remaining: 3 });
    await limiter.peek("ip:a", RULE);
    await limiter.check("ip:a", RULE);
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({ remaining: 2 });
  });

  it("counts callers independently", async () => {
    for (let i = 0; i < 3; i++) await limiter.check("ip:a", RULE);
    await expect(limiter.check("ip:b", RULE)).resolves.toMatchObject({ allowed: true });
  });

  it("counts rules independently for one caller", async () => {
    for (let i = 0; i < 3; i++) await limiter.check("ip:a", RULE);
    await expect(limiter.check("ip:a", OTHER)).resolves.toMatchObject({ allowed: true });
  });

  it("concurrent checks never admit more than the limit", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => limiter.check("ip:race", RULE))
    );
    const admitted = results.filter((r) => r.allowed).length;
    expect(admitted).toBeGreaterThanOrEqual(1);
    expect(admitted).toBeLessThanOrEqual(3);
  });

  if (fx.databaseClock) {
    it("requests age out of the window (database clock)", async () => {
      const short: RateLimitRule = { id: "kit:short", maxRequests: 3, windowSeconds: 1 };
      for (let i = 0; i < 3; i++) await limiter.check("ip:a", short);
      await expect(limiter.check("ip:a", short)).resolves.toMatchObject({
        allowed: false,
      });
      await new Promise((r) => setTimeout(r, 1100));
      await expect(limiter.check("ip:a", short)).resolves.toMatchObject({
        allowed: true,
      });
    });
  } else {
    it("requests age out of the window", async () => {
      jest.useFakeTimers({ now: new Date("2026-10-20T12:00:00Z") });
      for (let i = 0; i < 3; i++) await limiter.check("ip:a", RULE);
      await expect(limiter.check("ip:a", RULE)).resolves.toMatchObject({
        allowed: false,
      });
      jest.setSystemTime(new Date("2026-10-20T12:01:01Z"));
      await expect(limiter.check("ip:a", RULE)).resolves.toMatchObject({ allowed: true });
    });
  }

  it("reset forgets a caller for that rule", async () => {
    for (let i = 0; i < 3; i++) await limiter.check("ip:a", RULE);
    await limiter.reset("ip:a", RULE);
    await expect(limiter.check("ip:a", RULE)).resolves.toMatchObject({
      allowed: true,
      remaining: 2,
    });
  });

  it("a refundable check names the unit it counted; any other check, and a refusal, name none", async () => {
    const plain = await limiter.check("ip:a", RULE);
    expect(plain.unit).toBeUndefined();
    const units = [];
    for (let i = 0; i < 2; i++) {
      units.push((await limiter.check("ip:a", RULE, { refundable: true })).unit);
    }
    expect(units).toHaveLength(2);
    expect(units.every((u) => typeof u === "string" && u.length > 0)).toBe(true);
    expect(new Set(units).size).toBe(2);
    const refused = await limiter.check("ip:a", RULE, { refundable: true });
    expect(refused).toMatchObject({ allowed: false });
    expect(refused.unit).toBeUndefined();
  });

  it("refund gives back the unit counted: the count drops by one and the room returns", async () => {
    await limiter.check("ip:a", RULE);
    const { unit } = await limiter.check("ip:a", RULE, { refundable: true });
    await limiter.check("ip:a", RULE);
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({ remaining: 0 });
    await expect(limiter.refund("ip:a", RULE, unit as string)).resolves.toBe(true);
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({
      allowed: true,
      remaining: 1,
    });
    await expect(limiter.check("ip:a", RULE)).resolves.toMatchObject({ allowed: true });
    await expect(limiter.check("ip:a", RULE)).resolves.toMatchObject({ allowed: false });
  });

  it("a refund is never applied twice and never takes the count below zero", async () => {
    await limiter.check("ip:a", RULE);
    const { unit } = await limiter.check("ip:a", RULE, { refundable: true });
    await expect(limiter.refund("ip:a", RULE, unit as string)).resolves.toBe(true);
    await expect(limiter.refund("ip:a", RULE, unit as string)).resolves.toBe(false);
    // One unit given back, not two: the other request is still counted.
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({ remaining: 2 });
    await limiter.reset("ip:a", RULE);
    await expect(limiter.refund("ip:a", RULE, unit as string)).resolves.toBe(false);
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({ remaining: 3 });
  });

  it("concurrent refunds of one unit give it back once", async () => {
    await limiter.check("ip:a", RULE);
    const { unit } = await limiter.check("ip:a", RULE, { refundable: true });
    const given = await Promise.all(
      Array.from({ length: 5 }, () => limiter.refund("ip:a", RULE, unit as string))
    );
    expect(given.filter(Boolean)).toHaveLength(1);
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({ remaining: 2 });
  });

  it("a refund removes only its own caller's and rule's unit", async () => {
    const { unit } = await limiter.check("ip:a", RULE, { refundable: true });
    await limiter.check("ip:b", RULE);
    await limiter.check("ip:a", OTHER);
    await expect(limiter.refund("ip:b", RULE, unit as string)).resolves.toBe(false);
    await expect(limiter.refund("ip:a", OTHER, unit as string)).resolves.toBe(false);
    await expect(limiter.peek("ip:a", RULE)).resolves.toMatchObject({ remaining: 2 });
    await expect(limiter.peek("ip:b", RULE)).resolves.toMatchObject({ remaining: 2 });
    await expect(limiter.peek("ip:a", OTHER)).resolves.toMatchObject({ remaining: 2 });
  });

  it("concurrent refundable checks each name their own unit, and each refund gives back one", async () => {
    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        limiter.check("ip:race", RULE, { refundable: true })
      )
    );
    const units = results.map((r) => r.unit as string);
    expect(new Set(units).size).toBe(3);
    for (const unit of units) {
      await expect(limiter.refund("ip:race", RULE, unit)).resolves.toBe(true);
    }
    await expect(limiter.peek("ip:race", RULE)).resolves.toMatchObject({ remaining: 3 });
  });

  for (const [failure, make] of Object.entries(fx.brokenStores ?? {})) {
    it(`fails closed when the store answers wrongly: ${failure}`, async () => {
      const broken = await make();
      await expect(broken.check("ip:broken", RULE)).rejects.toThrow();
      await expect(broken.peek("ip:broken", RULE)).rejects.toThrow();
      // A refund the store cannot confirm throws: the caller logs it, never reads it as done.
      await expect(broken.refund("ip:broken", RULE, "1")).rejects.toThrow();
    });
  }
}
