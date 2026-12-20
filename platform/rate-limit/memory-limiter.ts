/**
 * In-Memory Rate Limiter — Sliding Window.
 *
 * Uses a sorted list of timestamps per key to implement
 * an accurate sliding window. Auto-cleans expired entries.
 *
 * NOT suitable for multi-instance production (no shared state).
 * Use RedisRateLimiter for distributed rate limiting.
 *
 * Counters are kept per tenant (ADR-053 D6): every key carries the current tenant's partition,
 * as the Postgres store's rows are kept apart by row-level security, so the same identifier in
 * two tenants is two counters even when a caller passes an identifier without its tenant.
 * enforceRateLimit also puts the tenant in the identifier. Outside any tenant, keys fall in the
 * "no tenant" partition (platform/tenancy/partition.ts).
 *
 * @module platform/rate-limit
 */

import type {
  RateLimitCheckOptions,
  RateLimiter,
  RateLimitResult,
  RateLimitRule,
} from "./types";
import { memoryPartition } from "@/platform/tenancy/partition";

/** Each counted unit: its time, and its name (`units[i]` names `timestamps[i]`). */
interface WindowEntry {
  timestamps: number[];
  units: string[];
}

export class InMemoryRateLimiter implements RateLimiter {
  readonly name = "memory";
  private store = new Map<string, WindowEntry>();
  private readonly namespace: string;
  /** Names each unit counted, so a refund removes that unit and no other (TASK-235 R5). */
  private nextUnit = 0;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: { namespace?: string; cleanupIntervalMs?: number }) {
    this.namespace = options?.namespace ?? "rl:";

    // Periodic cleanup of expired windows
    const cleanupInterval = options?.cleanupIntervalMs ?? 60_000;
    if (cleanupInterval > 0) {
      this.cleanupTimer = setInterval(() => this.cleanup(), cleanupInterval);
      // Unref so it doesn't prevent process exit
      if (
        this.cleanupTimer &&
        typeof this.cleanupTimer === "object" &&
        "unref" in this.cleanupTimer
      ) {
        (this.cleanupTimer as NodeJS.Timeout).unref();
      }
    }
  }

  private buildKey(identifier: string, rule: RateLimitRule): string {
    return `${this.namespace}${memoryPartition()}:${rule.id}:${identifier}`;
  }

  private getWindow(key: string): WindowEntry {
    let entry = this.store.get(key);
    if (!entry) {
      entry = { timestamps: [], units: [] };
      this.store.set(key, entry);
    }
    return entry;
  }

  private pruneWindow(entry: WindowEntry, windowStart: number): void {
    const keep = entry.timestamps.map((ts) => ts > windowStart);
    entry.timestamps = entry.timestamps.filter((_, i) => keep[i]);
    entry.units = entry.units.filter((_, i) => keep[i]);
  }

  async check(
    identifier: string,
    rule: RateLimitRule,
    options: RateLimitCheckOptions = {}
  ): Promise<RateLimitResult> {
    const key = this.buildKey(identifier, rule);
    const now = Date.now();
    const windowStart = now - rule.windowSeconds * 1000;

    const entry = this.getWindow(key);
    this.pruneWindow(entry, windowStart);

    const resetAt = Math.ceil((now + rule.windowSeconds * 1000) / 1000);

    if (entry.timestamps.length >= rule.maxRequests) {
      const oldestInWindow = entry.timestamps[0] ?? now;
      const retryAfterMs = oldestInWindow + rule.windowSeconds * 1000 - now;
      return {
        allowed: false,
        limit: rule.maxRequests,
        remaining: 0,
        resetAt,
        retryAfterSeconds: Math.ceil(Math.max(retryAfterMs, 0) / 1000),
      };
    }

    // Consume: add timestamp
    const unit = `${now}:${this.nextUnit++}`;
    entry.timestamps.push(now);
    entry.units.push(unit);

    return {
      allowed: true,
      limit: rule.maxRequests,
      remaining: rule.maxRequests - entry.timestamps.length,
      resetAt,
      retryAfterSeconds: 0,
      ...(options.refundable ? { unit } : {}),
    };
  }

  async peek(identifier: string, rule: RateLimitRule): Promise<RateLimitResult> {
    const key = this.buildKey(identifier, rule);
    const now = Date.now();
    const windowStart = now - rule.windowSeconds * 1000;

    const entry = this.getWindow(key);
    this.pruneWindow(entry, windowStart);

    const resetAt = Math.ceil((now + rule.windowSeconds * 1000) / 1000);
    const remaining = Math.max(0, rule.maxRequests - entry.timestamps.length);

    return {
      allowed: remaining > 0,
      limit: rule.maxRequests,
      remaining,
      resetAt,
      retryAfterSeconds: remaining > 0 ? 0 : Math.ceil(rule.windowSeconds),
    };
  }

  async reset(identifier: string, rule: RateLimitRule): Promise<void> {
    this.store.delete(this.buildKey(identifier, rule));
  }

  /** The unit named, removed in one synchronous step: only that unit, and only once. */
  async refund(identifier: string, rule: RateLimitRule, unit: string): Promise<boolean> {
    const entry = this.store.get(this.buildKey(identifier, rule));
    const at = entry ? entry.units.indexOf(unit) : -1;
    if (!entry || at < 0) return false;
    entry.timestamps.splice(at, 1);
    entry.units.splice(at, 1);
    return true;
  }

  /** Remove expired windows */
  private cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      // If no timestamps remain after pruning with a generous window, delete
      if (
        entry.timestamps.length === 0 ||
        entry.timestamps.every((ts) => now - ts > 3600_000)
      ) {
        this.store.delete(key);
      }
    }
  }

  /** Stop the cleanup timer (for testing / shutdown) */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /** Test helper: get store size */
  get size(): number {
    return this.store.size;
  }
}
