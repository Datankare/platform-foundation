/**
 * __tests__/helpers/retired-address-rewrite.ts — the step statement of the address rewrite that
 * TASK-231 (ADR-060) retired: no address is stored in free text any more (storedFreeText), so the
 * erasure never rewrites one. Kept for two tests only, as a reference statement in the locking form
 * every step rewrite still uses (stepUpdateLockingTrajectories): 076's conversion compared with the
 * document form (__tests__/db/erasure-steps.db.test.ts) and two erasures of one trajectory
 * serialising (__tests__/db/trajectory-steps-concurrency.db.test.ts). Its function,
 * jsonb_erase_address_text, stays in the database (078 keeps it, for a build before 078). $1: the
 * address, $2: the account's id.
 */

import { stepUpdateLockingTrajectories } from "@/platform/auth/user-data";

export const RETIRED_STEP_ADDRESS_REWRITE = stepUpdateLockingTrajectories(
  "jsonb_may_mention_text(s.step, $1::text)",
  "jsonb_erase_address_text(s.step, $1::text, $2::text)"
);
