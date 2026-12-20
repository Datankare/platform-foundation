/**
 * Rate Limiter — Generic rate limiting abstraction.
 *
 * Supports sliding window algorithm for accurate rate limiting.
 * Interface-first: swap between in-memory (dev) and Redis (production)
 * via configuration.
 *
 * @module platform/rate-limit
 * @see ROADMAP.md Phase 2 Sprint 4 — rate limiter upgrade
 */

/** Result of a rate limit check */
export interface RateLimitResult {
  /** Whether the request is allowed */
  allowed: boolean;
  /** Total requests allowed in the window */
  limit: number;
  /** Remaining requests in the current window */
  remaining: number;
  /** When the current window resets (Unix timestamp in seconds) */
  resetAt: number;
  /** Retry-After value in seconds (0 if allowed) */
  retryAfterSeconds: number;
  /**
   * The unit this check counted, when it counted one and the caller asked for it
   * (`{ refundable: true }`): an opaque handle that `refund` takes to give that unit back (TASK-235
   * R5). Absent on a refusal and on a peek.
   */
  unit?: string;
}

/** How a check is made. */
export interface RateLimitCheckOptions {
  /**
   * The caller may give the unit back (`refund`): the result carries the unit counted. A store that
   * needs work to name its unit (the Postgres store: one more query in the same transaction) does
   * it only when asked.
   */
  readonly refundable?: boolean;
}

/** Configuration for a rate limit rule */
export interface RateLimitRule {
  /** Rule identifier (e.g., "api:global", "ai:per-user") */
  id: string;
  /** Maximum requests allowed in the window */
  maxRequests: number;
  /** Window size in seconds */
  windowSeconds: number;
}

/** Rate limiter configuration */
export interface RateLimitConfig {
  /** Where the shared counters live (ADR-052): "postgres" (= "supabase") | "upstash" | "memory" */
  provider: "postgres" | "supabase" | "upstash" | "memory";
  /** Key prefix for rate limit counters. Default: "rl:" */
  namespace?: string;
}

/**
 * Rate limiter interface.
 *
 * Implementations track request counts per identifier within
 * sliding time windows. Thread-safe in single-process (memory)
 * and distributed (Redis) environments.
 */
export interface RateLimiter {
  /** Provider name */
  readonly name: string;

  /**
   * Check and consume one request against the rate limit.
   *
   * @param identifier — Unique caller ID (user ID, IP, API key)
   * @param rule — The rate limit rule to apply
   * @returns Whether the request is allowed, with remaining quota info
   */
  check(
    identifier: string,
    rule: RateLimitRule,
    options?: RateLimitCheckOptions
  ): Promise<RateLimitResult>;

  /**
   * Check without consuming — peek at current usage.
   */
  peek(identifier: string, rule: RateLimitRule): Promise<RateLimitResult>;

  /**
   * Reset rate limit for an identifier + rule combination.
   */
  reset(identifier: string, rule: RateLimitRule): Promise<void>;

  /**
   * Give back the one unit a check counted (TASK-235 R5): the unit `check` named in its result
   * (`unit`), under the same identifier and rule. One atomic step in the store; it removes that
   * unit and nothing else, so the count never goes below zero and a second refund of the same unit
   * changes nothing. Resolves true when the unit was given back, false when it was no longer
   * counted (already refunded, or out of the window).
   */
  refund(identifier: string, rule: RateLimitRule, unit: string): Promise<boolean>;
}

/**
 * The core's rate limit rules. Module rules are not here: a module declares its own in its
 * definition (ADR-054 D4 — e.g. SONG_IDENTIFY_RULE, song-id) and the route that enforces one
 * imports it from its module; listRateRules() (./rules.ts) is the whole set, core first.
 */
export const DEFAULT_RULES = {
  /** Global API rate limit: 100 requests per minute */
  API_GLOBAL: { id: "api:global", maxRequests: 100, windowSeconds: 60 },
  /** AI endpoint: 20 requests per minute per user */
  AI_PER_USER: { id: "ai:per-user", maxRequests: 20, windowSeconds: 60 },
  /**
   * Credential attempts: 10 per 15 minutes — per IP for sign-in and its challenges; per identity
   * (the subject) for every step-up of a signed-in account: the MFA routes, the account
   * deletion's password check and an app's own (Playform's agent consent). Only a request that
   * goes on to the identity provider is counted per identity.
   */
  AUTH_LOGIN: { id: "auth:login", maxRequests: 10, windowSeconds: 900 },
  /**
   * An account's own deletion (POST /api/account/delete): 10 per hour per identity, before the
   * body is read — address typos and single sign-on requests are counted here, never in
   * AUTH_LOGIN (review R2-B L-7).
   */
  ACCOUNT_DELETE: { id: "account:delete", maxRequests: 10, windowSeconds: 3600 },
  /**
   * A child's account past its consent period that the two-approver floor keeps: its alert, once
   * a day per account across every server instance (the store is the deployment's; TASK-232,
   * review R8-B Nit-3). Not a route's limit.
   */
  ALERT_CONSENT_FLOOR: {
    id: "alert:consent-floor",
    maxRequests: 1,
    windowSeconds: 86400,
  },
  /** Account flows that send email or create accounts: 10 per hour per IP */
  AUTH_ACCOUNT: { id: "auth:account", maxRequests: 10, windowSeconds: 3600 },
  /** Guest token minting: 20 per hour per IP */
  AUTH_GUEST: { id: "auth:guest", maxRequests: 20, windowSeconds: 3600 },
  /**
   * Guests' paid requests from one address bucket, whatever guest token they carry: 20 per day
   * (audit A-6, X-20). Each guest token's own allowance still applies within it.
   */
  GUEST_PAID_PER_ADDRESS: {
    id: "guest:paid-address",
    maxRequests: 20,
    windowSeconds: 86400,
  },
  /** Session plumbing (hosted sign-in redirects, sign-out): 30 per minute per IP */
  AUTH_SESSION: { id: "auth:session", maxRequests: 30, windowSeconds: 60 },
  /**
   * The page's read of its own session (GET /api/auth/session, ADR-057 D1): once per page load,
   * and every 30 seconds for a staff tab — 120 per minute, counted for the session the request's
   * cookie names, or for the address when it names none. Not per address for a signed-in
   * browser: many people share one (an office, a school), and each page load of each of them
   * reads this once.
   */
  AUTH_SESSION_STATUS: { id: "auth:session-status", maxRequests: 120, windowSeconds: 60 },
  /** Admin operations: 30 per minute */
  ADMIN_OPS: { id: "admin:ops", maxRequests: 30, windowSeconds: 60 },
} satisfies Readonly<Record<string, RateLimitRule>>;
