/**
 * platform/agents/effect-ledger.ts — External effect ledger (ADR-031 D7)
 *
 * External effects are the one stage the framework cannot make idempotent by itself. The
 * contract is explicit rather than assumed: write the ledger entry BEFORE the call, resolve
 * it after. A retry that finds an unresolved entry does not re-fire.
 *
 * `indeterminate` is a real terminal state. A downstream that times out mid-write has
 * neither confirmed nor denied, and guessing either way is a correctness violation with no
 * trace — at-most-once if the guess is failure, at-least-once if it is success.
 *
 * The in-memory ledger keeps each tenant's entries in its own partition, as row-level
 * security does for PostgresEffectLedger (ADR-053 D6), and applies the same checks to what it is
 * given (code review B-26: a stand-in answers as the real store does): a request over the
 * stored-JSON limits is refused by `begin`, coded; a receipt that cannot be kept is stored as the
 * "not kept" marker (receiptToStore — one rule for both ledgers).
 *
 * @module platform/agents
 */

import type {
  BeginEffectArgs,
  EffectLedger,
  EffectLedgerEntry,
  EffectStatus,
} from "@/platform/kernel";
import { generateUuid } from "./utils";
import { getSingleton, setSingleton } from "@/platform/kernel/singleton";
import { TenantPartitionedMap } from "@/platform/tenancy/partition";
import {
  asStoredKept,
  assertWithinDatabaseBound,
  effectReceiptViolation,
  omittedMarker,
} from "@/platform/errors/json-limits";
import { recordMetricEvent } from "@/platform/observability/metric-event";
import { storedFreeJson } from "@/platform/auth/stored-free-text";
import { logger } from "@/lib/logger";

export type {
  BeginEffectArgs,
  EffectLedger,
  EffectLedgerEntry,
  EffectStatus,
  ExternalEffectType,
} from "@/platform/kernel";

/** The idempotency key handed to a downstream, derived from the operation (D7). */
export function idempotencyKeyFor(operationId: string, effectKey: string): string {
  return `${operationId}:${effectKey}`;
}

/**
 * What a ledger stores for an effect's receipt (platform TASK-229; code reviews B-1, B-11):
 *   - the receipt itself when it can be kept — nested at most 64 levels, numbers in range, texts
 *     storable, printing at most EFFECT_RECEIPT_MAX_TEXT (6 MiB) in the database; a receipt that
 *     has the shape of the "not kept" marker is stored wrapped (asStoredKept), so no provider's
 *     answer is ever read as the platform's marker;
 *   - otherwise the "not kept" marker ({"_omitted": {code, max}}), logged and counted
 *     (`effect.receipt_not_kept`): the effect has happened, and what it returned is not kept.
 * `undefined` (no receipt) stays undefined.
 */
/**
 * What is kept of an effect's request: a record of the call, never its input (the call uses the
 * input in memory). A tool's input is built from a person's words, so it is free text and passes
 * the funnel (review L-7, ADR-060 E4); the stored-JSON bound is checked on what is stored.
 */
export function requestToStore(
  request: Record<string, unknown> | undefined
): Record<string, unknown> {
  const stored = storedFreeJson(request ?? {});
  assertWithinDatabaseBound(stored, "effect_ledger.request");
  return stored;
}

export function receiptToStore(
  receipt: Record<string, unknown> | undefined,
  operationId: string,
  effectKey: string
): Record<string, unknown> | undefined {
  if (receipt === undefined || receipt === null) return undefined;
  // Free text (review L-7): no address is kept in a receipt, and a replay returns what was kept.
  // Funnelled before the bound is checked: the replacement may lengthen a string (ADR-060, N-4).
  const stored = asStoredKept(storedFreeJson(receipt)) as Record<string, unknown>;
  const violation = effectReceiptViolation(stored);
  if (!violation) return stored;
  logger.warn("An effect's receipt cannot be kept; stored as not kept", {
    operationId,
    effectKey,
    code: violation.code,
    route: "platform/agents/effect-ledger",
  });
  recordMetricEvent("effect.receipt_not_kept", { count: 1 }, { code: violation.code });
  return omittedMarker(violation) as unknown as Record<string, unknown>;
}

function keyOf(operationId: string, effectKey: string): string {
  return `${operationId}\u0000${effectKey}`;
}

export class InMemoryEffectLedger implements EffectLedger {
  private readonly parts = new TenantPartitionedMap<string, EffectLedgerEntry>();

  /** The current tenant's entries. */
  private get entries(): Map<string, EffectLedgerEntry> {
    return this.parts.current();
  }

  async begin(args: BeginEffectArgs): Promise<EffectLedgerEntry> {
    // As PostgresEffectLedger.begin: the request as stored (requestToStore), and refused here,
    // coded, when the database would refuse it.
    const request = requestToStore(args.request);
    const k = keyOf(args.operationId, args.effectKey);
    const existing = this.entries.get(k);
    if (existing) {
      // A retry. Return the EXISTING entry with attempts raised — never a second entry,
      // because a second entry is a second permission to fire (ADR-031 invariant 2).
      const bumped: EffectLedgerEntry = { ...existing, attempts: existing.attempts + 1 };
      this.entries.set(k, bumped);
      return bumped;
    }
    const entry: EffectLedgerEntry = {
      entryId: generateUuid(),
      operationId: args.operationId,
      effectKey: args.effectKey,
      effectType: args.effectType,
      status: "pending",
      idempotencyKey: idempotencyKeyFor(args.operationId, args.effectKey),
      request,
      attempts: 1,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(k, entry);
    return entry;
  }

  async resolve(
    operationId: string,
    effectKey: string,
    status: Exclude<EffectStatus, "pending">,
    detail?: { receipt?: Record<string, unknown>; error?: string }
  ): Promise<EffectLedgerEntry | undefined> {
    const k = keyOf(operationId, effectKey);
    const existing = this.entries.get(k);
    if (!existing) return undefined;
    // Only from pending. A second resolution is a no-op, so two racing reconcilers cannot
    // both claim the outcome.
    if (existing.status !== "pending") return undefined;

    const resolved: EffectLedgerEntry = {
      ...existing,
      status,
      receipt: receiptToStore(detail?.receipt, operationId, effectKey),
      error: detail?.error,
      resolvedAt: new Date().toISOString(),
    };
    this.entries.set(k, resolved);
    return resolved;
  }

  async get(
    operationId: string,
    effectKey: string
  ): Promise<EffectLedgerEntry | undefined> {
    return this.entries.get(keyOf(operationId, effectKey));
  }

  async listUnresolved(limit?: number): Promise<readonly EffectLedgerEntry[]> {
    const out = [...this.entries.values()]
      .filter((e) => e.status === "pending" || e.status === "indeterminate")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return limit && limit > 0 ? out.slice(0, limit) : out;
  }

  /** Forget every tenant's entries (tests). */
  clear(): void {
    this.parts.clearAll();
  }
}

/** ADR-032: anchored on globalThis — a module-scope `let` is duplicated per bundle entry. */
const EFFECTLEDGER_KEY = "platform.agents.effectLedger";
function readCurrentLedger(): EffectLedger {
  return getSingleton<EffectLedger>(EFFECTLEDGER_KEY, () => new InMemoryEffectLedger());
}
function writeCurrentLedger(next: EffectLedger): void {
  setSingleton<EffectLedger>(EFFECTLEDGER_KEY, next);
}

export function getEffectLedger(): EffectLedger {
  return readCurrentLedger();
}

export function setEffectLedger(ledger: EffectLedger): EffectLedger {
  const previous = readCurrentLedger();
  writeCurrentLedger(ledger);
  return previous;
}

export function resetEffectLedger(): void {
  writeCurrentLedger(new InMemoryEffectLedger());
}
