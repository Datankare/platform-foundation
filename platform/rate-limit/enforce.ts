/**
 * platform/rate-limit/enforce.ts — one call to rate-limit a route (ADR-052)
 *
 * Every API route calls enforceRateLimit (or adminGuard, which does) before any work; a CI test
 * (__tests__/api-route-rate-limit.test.ts) fails any route that does not, unless it is listed as
 * exempt with a reason.
 *
 *   - Over the limit: 429 `rate.limited` with Retry-After and X-RateLimit-* headers.
 *   - The limiter's store fails: 503 `service.unavailable` — fail closed. Protection against
 *     abuse must not disappear silently when its store does (ADR-052 D4).
 *
 * The caller is identified by its verified actor id when the route has one (after
 * verification), otherwise by its network address — an IPv6 address by its /64, the block one
 * client is given (audit G-8) — always within its tenant (ADR-053 D6), so
 * one tenant's traffic never uses up another's allowance.
 *
 * Because every route runs this first, it is also where a request's tenant is first
 * established, from the address it was sent to (platform/tenancy/request.ts). A request for no
 * known tenant is refused here, before any other work — and before it is counted: the host is
 * looked up in the directory's in-memory snapshot of every address, so the refusal costs no
 * query, no limiter call and no state. It is deliberately not rate limited: counting it would
 * need a counter per source address (a store write each, or per-instance memory that grows with
 * every address an attacker uses) — more than the refusal itself costs, and the very per-request
 * cost the snapshot removes. Everything addressed to a tenant is counted in that tenant.
 *
 * A caller that may have to give its unit back passes a RateLimitCharge (TASK-235 R5): an audio
 * route counts its daily paid unit, and if its deadline passed during the limiter's round trip the
 * call is never sent, so the unit is refunded — once, the unit this check counted and no other, in
 * one atomic step of the store (RateLimiter.refund). The charge can also bound the check itself
 * (`checkWithinMs`, R6): a store that has not answered by then is not waited for — the count is
 * abandoned, the request is not sent, and a unit the store counts after all is given back when it
 * answers. R7 (review R6-B M1): the bound runs from the charge's creation and covers the whole
 * check — the request's tenant, the rule (a rule given as a function, such as the daily paid
 * quota's, which reads the stored configuration) and the limiter's round trip; the late give-back
 * runs under `after()`, so the function is kept alive for it once the response is sent.
 *
 * @module platform/rate-limit
 */

import { after, type NextResponse } from "next/server";
import { apiError } from "@/platform/errors";
import { logger } from "@/lib/logger";
import { getRateLimiter } from "./factory";
import { getClientBucket } from "./client-ip";
import { getSingleton } from "@/platform/kernel/singleton";
import { ensureRequestTenant, TENANCY_REFUSAL_CODES } from "@/platform/tenancy/request";
import type { RateLimitRule } from "./types";
import type { ErrorCode } from "@/platform/errors/registry";

/**
 * What the process knows of each charge, one set for every copy of this file (ADR-032, TASK-240): a
 * charge made by one copy and checked by another sees the same state, so it is counted, abandoned
 * and given back once whichever copy's code holds it.
 */
interface ChargeState {
  /** The give-back of each bound charge: set only by enforceRateLimit, when it counts the unit. */
  readonly refunds: WeakMap<RateLimitCharge, () => Promise<boolean>>;
  /** Every charge a check was started with, allowed or not (R6, review R5-B N1): one check each. */
  readonly used: WeakSet<RateLimitCharge>;
  /** Charges whose check did not answer within its bound (R6, review R5-B M1). */
  readonly abandoned: WeakSet<RateLimitCharge>;
}
const CHARGE_STATE_KEY = "platform.rate-limit.chargeState";
const chargeState = (): ChargeState =>
  getSingleton<ChargeState>(CHARGE_STATE_KEY, () => ({
    refunds: new WeakMap(),
    used: new WeakSet(),
    abandoned: new WeakSet(),
  }));

/** How a charge is made. */
export interface RateLimitChargeOptions {
  /**
   * The longest the check may take, in milliseconds, from the charge's creation (R6, review R5-B
   * M1; R7, R6-B M1: the tenant, the rule and the round trip all inside it). Past it the count is
   * abandoned (`charge.abandoned`): enforceRateLimit answers without waiting, the caller must not
   * send the request, and a unit the store counts after all is given back when it answers. Zero or
   * less: the check is not made at all.
   */
  readonly checkWithinMs?: number;
}

/**
 * The unit one enforceRateLimit call counted, which its caller may give back once (TASK-235 R5).
 * Create one per check and pass it to enforceRateLimit (or enforceDailyPaidQuota); when the check
 * allowed the request, `refund()` gives that unit back. Idempotent per request: only the first
 * refund reaches the store — a second, or one made concurrently, answers false — and a refund that
 * fails is not tried again (the store may have applied it), so a unit is never given back twice.
 */
export class RateLimitCharge {
  #refunded = false;
  readonly checkWithinMs: number | undefined;
  /** When the check must have answered (performance.now()): its bound runs from here (R7). */
  readonly checkBy: number | undefined;

  constructor(options: RateLimitChargeOptions = {}) {
    this.checkWithinMs = options.checkWithinMs;
    this.checkBy =
      options.checkWithinMs === undefined
        ? undefined
        : performance.now() + options.checkWithinMs;
  }

  /** The check did not answer within `checkWithinMs`: nothing may be sent for this request. */
  get abandoned(): boolean {
    return chargeState().abandoned.has(this);
  }

  /** Whether a unit is counted against this charge and not yet given back. */
  get counted(): boolean {
    return chargeState().refunds.has(this) && !this.#refunded;
  }

  /**
   * Give the unit back. True when the store removed it; false when nothing was counted, it was
   * already refunded, or the store no longer had it. Throws when the store fails — the unit may
   * still be counted, and is not refunded again.
   */
  async refund(): Promise<boolean> {
    const give = chargeState().refunds.get(this);
    if (!give || this.#refunded) return false;
    this.#refunded = true;
    return give();
  }
}

/** Who a limit is counted against. Omit (or pass {}) to count by network address. */
export interface RateLimitSubject {
  /** A verified actor id (user or guest). Never a value taken from the request body. */
  readonly actorId?: string;
}

interface RequestLike {
  readonly headers: Headers;
  readonly nextUrl?: { readonly pathname: string };
}

/** A rule, or how to read it (a stored configuration: read inside a charge's bound, R7). */
export type RateLimitRuleSource = RateLimitRule | (() => Promise<RateLimitRule>);

/** What one check came to: a tenancy refusal, a limiter failure, or the limiter's answer. */
type Counted =
  | { readonly refused: NextResponse }
  | { readonly failed: unknown; readonly rule: RateLimitRule }
  | {
      readonly result: Awaited<ReturnType<ReturnType<typeof getRateLimiter>["check"]>>;
      readonly identifier: string;
      readonly rule: RateLimitRule;
      readonly limiter: ReturnType<typeof getRateLimiter>;
    };

/** The check itself: the request's tenant, the rule, the limiter's round trip. */
async function count(
  request: RequestLike,
  source: RateLimitRuleSource,
  subject: RateLimitSubject,
  refundable: boolean
): Promise<Counted> {
  const bound = await ensureRequestTenant(request);
  if (bound.error) return { refused: bound.error };
  const rule = typeof source === "function" ? await source() : source;
  // An address is counted by its bucket: an IPv6 client per /64 (audit G-8).
  const who = subject.actorId
    ? `actor:${subject.actorId}`
    : `ip:${getClientBucket(request)}`;
  const identifier = `t:${bound.tenant.tenantId}:${who}`;
  const limiter = getRateLimiter();
  try {
    const result = refundable
      ? await limiter.check(identifier, rule, { refundable: true })
      : await limiter.check(identifier, rule);
    return { result, identifier, rule, limiter };
  } catch (failed) {
    return { failed, rule };
  }
}

export async function enforceRateLimit(
  request: RequestLike,
  rule: RateLimitRuleSource,
  subject: RateLimitSubject = {},
  charge?: RateLimitCharge
): Promise<NextResponse | null> {
  if (charge) {
    // One check per charge, whatever its answer was (R6, review R5-B N1).
    if (chargeState().used.has(charge)) {
      throw new Error("enforceRateLimit: a RateLimitCharge is for one check");
    }
    chargeState().used.add(charge);
  }
  const route = request.nextUrl?.pathname;
  const by = charge?.checkBy;
  let counted: Counted;
  if (charge && by !== undefined) {
    // The bound covers the whole check, from the charge's creation (R7, review R6-B M1).
    const left = Math.floor(by - performance.now());
    if (left <= 0) {
      // No time left to count in: nothing is counted, and nothing may be sent.
      chargeState().abandoned.add(charge);
      return null;
    }
    const counting = count(request, rule, subject, true);
    const answered = await answerWithin(counting, left);
    if (answered === TOO_LATE) {
      abandonCharge(charge, counting, route);
      return null;
    }
    counted = answered;
  } else {
    counted = await count(request, rule, subject, charge !== undefined);
  }
  if ("refused" in counted) return counted.refused;
  if ("failed" in counted) {
    const err = counted.failed;
    logger.error("Rate limiter unavailable — refusing the request (fail closed)", {
      rule: counted.rule.id,
      route,
      error: err instanceof Error ? err.message : String(err),
    });
    return apiError("service.unavailable", {
      params: { service: "rate_limit" },
      request,
    });
  }
  const { result, identifier, limiter } = counted;
  const resolved = counted.rule;

  if (result.allowed) {
    if (charge) {
      const unit = result.unit;
      chargeState().refunds.set(charge, () =>
        unit === undefined
          ? Promise.reject(
              new Error(`rate limiter ${limiter.name} named no unit to refund`)
            )
          : limiter.refund(identifier, resolved, unit)
      );
    }
    return null;
  }

  logger.warn("Rate limit exceeded", { rule: resolved.id, identifier, route });
  return apiError("rate.limited", {
    params: { retryAfterSeconds: result.retryAfterSeconds },
    request,
    headers: {
      "X-RateLimit-Limit": String(result.limit),
      "X-RateLimit-Remaining": String(result.remaining),
      "X-RateLimit-Reset": String(result.resetAt),
    },
  });
}

/** What answerWithin resolves to when the bound passed first. */
const TOO_LATE = Symbol("too late");

/** `work`'s answer, or TOO_LATE when `ms` pass first (the timer never outlives the race). */
async function answerWithin<T>(
  work: Promise<T>,
  ms: number
): Promise<T | typeof TOO_LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof TOO_LATE>((resolve) => {
    timer = setTimeout(() => resolve(TOO_LATE), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The check did not answer in time (R6, review R5-B M1): the charge is abandoned — the caller sends
 * nothing — and if the store counts the unit after all, it is given back when it answers. That
 * give-back outlives the response, so it runs under `after()` (R7, review R6-B L4): on a serverless
 * host the function is kept alive for it (within its maxDuration) instead of being frozen with the
 * work half done.
 */
function abandonCharge(
  charge: RateLimitCharge,
  counting: Promise<Counted>,
  route: string | undefined
): void {
  chargeState().abandoned.add(charge);
  logger.warn("Rate limit check did not answer in time — the request is not sent", {
    route,
  });
  const giveBack = counting
    .then(async (late) => {
      if (!("result" in late) || !late.result.allowed || late.result.unit === undefined)
        return;
      const given = await late.limiter.refund(
        late.identifier,
        late.rule,
        late.result.unit
      );
      logger.warn(
        "Rate limit: a unit counted after its check was abandoned was given back",
        {
          rule: late.rule.id,
          route,
          given,
        }
      );
    })
    .catch((err: unknown) => {
      logger.error(
        "Rate limit: a unit counted after its check was abandoned could not be given back",
        {
          route,
          error: err instanceof Error ? err.message : String(err),
        }
      );
    });
  try {
    after(giveBack);
  } catch {
    // Outside a request scope (a test, a script): nothing freezes the process at a response, and
    // the give-back above runs as it is.
  }
}

// ── TASK-181: the refusals this guard can return ─────────────────────────────────────────────
// Read by __tests__/refusal-coverage.test.ts: each route that calls a guard named here can
// return its codes, and every screen calling that route must handle each one. The test also
// checks this module's own apiError literals are all listed.
// (`?? []`: a suite that jest.mocks a guard module without these lists still loads.)

/** What a rate-limited route can be refused with: the limit, the limiter down, or its tenant. */
export const RATE_LIMIT_REFUSAL_CODES = [
  "rate.limited",
  "service.unavailable",
  ...(TENANCY_REFUSAL_CODES ?? []),
] as const satisfies readonly ErrorCode[];

export const REFUSAL_GUARDS: Readonly<Record<string, readonly ErrorCode[]>> = {
  enforceRateLimit: RATE_LIMIT_REFUSAL_CODES,
  // platform/rate-limit/daily-quota.ts counts through enforceRateLimit.
  enforceDailyPaidQuota: RATE_LIMIT_REFUSAL_CODES,
};
