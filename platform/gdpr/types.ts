/**
 * GDPR Hard Purge — Complete data deletion pipeline.
 *
 * Orchestrates deletion of all user data across:
 * - Database tables (the current tenant's rows)
 * - Storage buckets
 * - Cache entries
 * - Rate limit entries
 * - Audit trail (anonymized, not deleted — regulatory requirement)
 *
 * Interface-first: PurgeHandler abstraction allows consumers
 * to register app-specific deletion steps.
 *
 * @module platform/gdpr
 * @see ROADMAP.md Phase 2 Sprint 4 — GDPR hard purge
 */

import { recogniseAcrossCopies } from "@/platform/kernel/identity";

/**
 * Status of a purge operation. `indeterminate` (N-27): the time limit ran out while a handler was
 * running — the pipeline stopped waiting and started no further handler, but the one running may
 * still finish, so the purge neither failed nor completed as far as anyone knows. Every step is
 * safe to repeat: run it again.
 */
export type PurgeStatus =
  "pending" | "in-progress" | "completed" | "failed" | "partial" | "indeterminate";

/** Individual step result in the purge pipeline */
export interface PurgeStepResult {
  /** Handler name (e.g., "db:profiles", "cache:user-data") */
  handler: string;
  /** Whether this step succeeded */
  success: boolean;
  /** Number of records/items deleted */
  deletedCount: number;
  /** Error message if failed */
  error?: string;
  /**
   * A step that refused with a coded answer and changed nothing (the two-approver floor: TASK-232,
   * review R4-A Nit-2) — its code and params, as the handler gave them.
   */
  refusal?: { readonly code: string; readonly params: Record<string, string | number> };
  /** Duration in ms */
  durationMs: number;
}

/** A handler's refusal: coded, nothing changed (not a failure of the store). */
export class PurgeStepRefused extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.gdpr.PurgeStepRefused.v1");
  }

  constructor(
    readonly code: string,
    readonly params: Record<string, string | number>
  ) {
    super(`purge step refused: ${code}`);
    this.name = "PurgeStepRefused";
  }
}

/** Complete purge operation result */
export interface PurgeResult {
  /** Unique purge operation ID */
  purgeId: string;
  /** User ID being purged */
  userId: string;
  /** Overall status */
  status: PurgeStatus;
  /** Individual step results */
  steps: PurgeStepResult[];
  /** When the purge was requested (ISO string) */
  requestedAt: string;
  /** When the purge completed (ISO string) */
  completedAt: string | null;
  /** Total records deleted across all steps */
  totalDeleted: number;
}

/**
 * The reasons an erasure may be recorded under: a listed code, never free text (round 9, I-3 —
 * the erasure of an account keeps an erasure hold's reason only when it is one of these).
 */
export const PURGE_REASONS = [
  "user-request",
  "admin-action",
  "account-deletion",
  "legal-order",
] as const satisfies readonly PurgeRequest["reason"][];

/** Purge request input */
export interface PurgeRequest {
  /** User ID to purge */
  userId: string;
  /** Who requested the purge (admin ID or "self") */
  requestedBy: string;
  /** Reason for purge (audit trail) */
  reason: "user-request" | "admin-action" | "account-deletion" | "legal-order";
  /** If true, perform a dry run — report what would be deleted without deleting */
  dryRun?: boolean;
}

/**
 * A purge handler deletes data from one specific system.
 * Consumers register handlers for their app-specific data stores.
 */
export interface PurgeHandler {
  /** Handler name — must be unique across the pipeline */
  readonly name: string;
  /** Execution order priority (lower = earlier). Default: 100. */
  readonly priority: number;
  /**
   * Execute deletion for the given user. `signal` aborts when the pipeline's time limit runs out
   * (N-27): a handler of several steps checks it between them and stops; a step already sent is
   * not undone.
   * @returns Number of records/items deleted
   */
  execute(userId: string, dryRun: boolean, signal?: AbortSignal): Promise<number>;
}

/** Configuration for the purge pipeline */
export interface PurgeConfig {
  /** Maximum time for the entire purge operation in ms. Default: 30000. */
  timeoutMs?: number;
  /** Whether to continue on individual step failure. Default: true. */
  continueOnError?: boolean;
}

/** Purge audit log entry (stored in purge_log table) */
export interface PurgeAuditEntry {
  purge_id: string;
  user_id: string;
  requested_by: string;
  reason: string;
  status: PurgeStatus;
  steps_json: string;
  total_deleted: number;
  requested_at: string;
  completed_at: string | null;
}
