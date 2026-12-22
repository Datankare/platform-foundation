/**
 * platform/auth/erasure-refusal.ts — an erasure refused by its caller's guard (TASK-232, review
 * R2-B L-8)
 *
 * eraseAccount (its first part, softDeleteUser) runs a caller's `guard` first in the transaction
 * that closes the account (platform/auth/gdpr-deletion.ts SoftDeleteOptions.guard). A guard that
 * throws ErasureRefused refuses the erasure with nothing written, and the result says so in its
 * errors as refusedErasure(reason) — the caller's own word, never a store's text. Its own module,
 * so a caller can match the result where the erasure itself is a test double.
 *
 * @module platform/auth
 */

import { recogniseAcrossCopies } from "@/platform/kernel/identity";

/** A guard's refusal: nothing was erased. */
export class ErasureRefused extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.auth.ErasureRefused.v1");
  }

  constructor(readonly reason: string) {
    super(`erasure refused: ${reason}`);
    this.name = "ErasureRefused";
  }
}

/** The erasure result's error for an erasure a guard refused with `reason`. */
export const refusedErasure = (reason: string) => `users: refused: ${reason}`;
