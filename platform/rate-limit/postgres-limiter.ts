/**
 * Postgres Rate Limiter — exact sliding window in the database (ADR-052, ADR-053 D4).
 *
 * Each check is one call to `rate_limit_hit` (migration 039), which serialises callers per bucket
 * with an advisory lock and uses the database clock, so every application instance sees the same
 * count and concurrent requests can never admit more than the limit. A refundable check (TASK-235
 * R5) also reads, in the same transaction, the id of the row it counted — the sequence's `currval`
 * in this session, which is that insert's own id whatever the sequence's cache or the ids other
 * rows carry (R6, review R5-B L1); `refund` deletes that row by its id.
 *
 * The functions run as the caller (security invoker) inside the current tenant's transaction,
 * so `rate_limit_events` is read and written under row-level security: the same bucket name in
 * two tenants is two counters, and with no tenant the check throws (TenantContextError) — which
 * enforceRateLimit turns into a refusal (fail closed, ADR-052 D4).
 *
 * Calls are never retried underneath: a retried check could count one request twice.
 *
 * @module platform/rate-limit
 */

import type {
  RateLimitCheckOptions,
  RateLimiter,
  RateLimitResult,
  RateLimitRule,
} from "./types";
import { withTenantTx } from "@/platform/data";

export interface PostgresRateLimiterConfig {
  /** Key namespace prefix. Default: "rl:" */
  namespace?: string;
}

interface HitRow {
  allowed: boolean;
  used: number;
  retry_after_seconds: number;
  /** bigint: pg returns it as a string. */
  reset_at: string | number;
}

export class PostgresRateLimiter implements RateLimiter {
  readonly name = "postgres";
  private readonly namespace: string;

  constructor(config: PostgresRateLimiterConfig = {}) {
    this.namespace = config.namespace ?? "rl:";
  }

  private bucket(identifier: string, rule: RateLimitRule): string {
    return `${this.namespace}${rule.id}:${identifier}`;
  }

  private async hit(
    identifier: string,
    rule: RateLimitRule,
    consume: boolean,
    refundable = false
  ): Promise<RateLimitResult> {
    const bucket = this.bucket(identifier, rule);
    const { row, unit } = await withTenantTx(async (tx) => {
      const { rows } = await tx.query<HitRow>(
        "select allowed, used, retry_after_seconds, reset_at from rate_limit_hit($1::text, $2::integer, $3::integer, $4::boolean)",
        [bucket, rule.maxRequests, rule.windowSeconds, consume]
      );
      const hitRow = rows[0];
      if (!consume || !refundable || hitRow?.allowed !== true) return { row: hitRow };
      // The unit counted is the row rate_limit_hit just inserted (TASK-235 R5): its id is the
      // sequence's currval in this session — this insert's own, whatever the sequence's cache or
      // the ids other rows of the bucket carry (R6, review R5-B L1).
      const { rows: units } = await tx.query<{ id: string | null }>(
        "select currval(pg_get_serial_sequence('public.rate_limit_events', 'id'))::text as id"
      );
      const id = units[0]?.id;
      // Raised inside the transaction, so a count that names no unit rolls back (R6, R5-B N2).
      if (typeof id !== "string")
        throw new Error("rate limit rate_limit_hit counted no row");
      return { row: hitRow, unit: id };
    });
    if (!row || typeof row.allowed !== "boolean") {
      throw new Error("rate limit rate_limit_hit returned no row");
    }
    const used = Number(row.used) || 0;
    return {
      allowed: row.allowed,
      limit: rule.maxRequests,
      remaining: Math.max(0, rule.maxRequests - used),
      resetAt: Number(row.reset_at),
      retryAfterSeconds: row.allowed
        ? 0
        : Math.max(1, Number(row.retry_after_seconds) || 1),
      ...(unit !== undefined ? { unit } : {}),
    };
  }

  check(
    identifier: string,
    rule: RateLimitRule,
    options: RateLimitCheckOptions = {}
  ): Promise<RateLimitResult> {
    return this.hit(identifier, rule, true, options.refundable === true);
  }

  peek(identifier: string, rule: RateLimitRule): Promise<RateLimitResult> {
    return this.hit(identifier, rule, false);
  }

  async reset(identifier: string, rule: RateLimitRule): Promise<void> {
    await withTenantTx((tx) =>
      tx.query("select rate_limit_reset($1::text)", [this.bucket(identifier, rule)])
    );
  }

  /**
   * One DELETE of the row the check inserted (TASK-235 R5), by its id and bucket, under this
   * tenant's row-level security: atomic, removes that row and no other, and deletes nothing once it
   * is gone — never below zero, never twice.
   */
  async refund(identifier: string, rule: RateLimitRule, unit: string): Promise<boolean> {
    if (!/^[1-9]\d{0,18}$/.test(unit))
      throw new Error("rate limit refund: not a unit of this store");
    const { rowCount } = await withTenantTx((tx) =>
      tx.query("delete from rate_limit_events where id = $1::bigint and bucket = $2", [
        unit,
        this.bucket(identifier, rule),
      ])
    );
    return rowCount > 0;
  }
}
