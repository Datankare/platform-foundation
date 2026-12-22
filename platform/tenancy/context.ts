/**
 * platform/tenancy/context.ts — the tenant a request runs for (ADR-053 D3)
 *
 * `TenantContext { tenantId, mode }` is established once per request by the verifiers (or, for an
 * anonymous request, the rate limiter) and held in request-scoped AsyncLocalStorage, so every store, cache and limiter reads the same tenant without
 * it being passed through every call. Reading it where none is set throws — fail closed: work that
 * does not know its tenant must not touch tenant data.
 *
 * Server only (node:async_hooks). Anchored on globalThis like every platform singleton (ADR-032),
 * so a bundle that duplicates this module still shares one storage.
 *
 * @module platform/tenancy
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { DEFAULT_TENANT_ID, isTenantId } from "@/platform/providers/environment-contract";
import { sameId } from "@/platform/auth/same-id";
import { globalSlot, recogniseAcrossCopies } from "@/platform/kernel/identity";

export { DEFAULT_TENANT_ID, isTenantId };

export type TenancyMode = "single" | "shared";

export interface TenantContext {
  readonly tenantId: string;
  readonly mode: TenancyMode;
}

export class TenantContextError extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.tenancy.TenantContextError.v1");
  }

  readonly code = "tenant.context_missing";
  constructor(
    message = "No tenant context: this work ran outside a verified request or job"
  ) {
    super(message);
    this.name = "TenantContextError";
  }
}

/**
 * What the storage holds: a cell for one request or job. A job's cell holds its tenant from the
 * start (runWithTenant). A request's cell starts empty (runRequestScope) and is filled
 * once by the verifiers or the limiter (enterTenant), which run inside helpers the handler
 * awaits — a value set with AsyncLocalStorage.enterWith inside an awaited helper would not be
 * visible to the handler after the await, so the cell is created around the whole handler and
 * the helpers fill it.
 */
interface Cell {
  ctx: TenantContext | undefined;
  /**
   * A request's end (ms since the epoch): its start plus REQUEST_LIFETIME_SECONDS. No transaction
   * of the request begins after it, and none outlives it (platform/data/tx.ts). A job has none.
   */
  readonly deadline?: number;
}

/**
 * The longest a request runs (seconds), on any host (review L-1: only two routes declared a
 * maxDuration, and a container host bounds nothing): every transaction a request opens is refused
 * once this has passed since the request began, and is ended by the database
 * (`transaction_timeout`) when it would outlive it. An erasure's settling pass waits this long
 * after the purge (SETTLE_AFTER_SECONDS, platform/auth/gdpr-deletion.ts), so a request already
 * running when an account is erased cannot write under its id after the erasure is complete.
 * __tests__/request-lifetime.test.ts and __tests__/db/request-lifetime.db.test.ts hold it.
 */
export const REQUEST_LIFETIME_SECONDS = 300;

const KEY = Symbol.for("datankare.platform.tenancy.storage.v2");
function storage(): AsyncLocalStorage<Cell> {
  return globalSlot(KEY, () => new AsyncLocalStorage<Cell>());
}

function checked(ctx: TenantContext): TenantContext {
  if (typeof ctx !== "object" || ctx === null || !isTenantId(ctx.tenantId)) {
    throw new TenantContextError("Malformed tenant id");
  }
  if (ctx.mode !== "single" && ctx.mode !== "shared") {
    throw new TenantContextError("Malformed tenancy mode");
  }
  return Object.freeze({ tenantId: ctx.tenantId, mode: ctx.mode });
}

/** Run `fn` with `ctx` as the tenant — for jobs, tests and anything that is not a request. */
export function runWithTenant<T>(ctx: TenantContext, fn: () => T): T {
  return storage().run({ ctx: checked(ctx) }, fn);
}

/**
 * Run a request handler in its own, empty tenant scope (platform/tenancy/route.ts wraps every
 * route in this). The verifiers and the limiter fill it; until then there is no tenant. Its
 * transactions are bounded by REQUEST_LIFETIME_SECONDS from `startedAt` (a test's injected clock).
 */
export function runRequestScope<T>(fn: () => T, startedAt: number = Date.now()): T {
  return storage().run(
    { ctx: undefined, deadline: startedAt + REQUEST_LIFETIME_SECONDS * 1000 },
    fn
  );
}

/** The current request's end (ms since the epoch), or undefined outside a request (a job). */
export function requestDeadline(): number | undefined {
  return storage().getStore()?.deadline;
}

/** True inside a request scope or a job — where enterTenant can take effect. */
export function hasTenantScope(): boolean {
  return storage().getStore() !== undefined;
}

/**
 * Establish the tenant for the rest of the current request (the verifiers and the limiter call
 * this). A scope that already has a different tenant is refused: a tenant never changes within
 * a request or job. Outside any scope (a verifier called directly, as in a unit test) it only
 * validates and returns the context — nothing is stored, so tenant data stays unreadable there.
 */
export function enterTenant(ctx: TenantContext): TenantContext {
  const next = checked(ctx);
  const cell = storage().getStore();
  if (!cell) return next;
  const current = cell.ctx;
  if (current) {
    if (!sameId(current.tenantId, next.tenantId) || current.mode !== next.mode) {
      throw new TenantContextError("A request cannot change tenant");
    }
    return current;
  }
  cell.ctx = next;
  return next;
}

/** The current tenant; throws TenantContextError when there is none. */
export function currentTenant(): TenantContext {
  const ctx = storage().getStore()?.ctx;
  if (!ctx) throw new TenantContextError();
  return ctx;
}

/** The current tenant id; throws when there is none. */
export function currentTenantId(): string {
  return currentTenant().tenantId;
}

/** The current tenant, or undefined — only for code that reports, never for code that reads data. */
export function peekTenant(): TenantContext | undefined {
  return storage().getStore()?.ctx;
}

/**
 * Run `fn` with no tenant and no scope: what it reads is the platform's own, never a tenant's
 * override. For reading the recurring jobs' schedules as the scheduler does — the platform
 * defaults govern them: the scheduler taking due slots (jobs/runner.ts), the stale-schedule probe
 * (jobs/schedule-probe.ts), the operators' Jobs view (jobs/operator.ts describeSchedules) and the
 * approval-expiry job's interval in the settling bound (admin/approval-settle.ts) — and for tests
 * proving that work outside a tenant is refused. Never for reading or writing tenant data.
 */
export function runWithoutTenant<T>(fn: () => T): T {
  return storage().exit(fn);
}
