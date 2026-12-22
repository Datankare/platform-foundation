/**
 * platform/auth/coppa.ts — COPPA compliance service
 *
 * Handles age verification and parental consent tracking.
 * Schema in Phase 1, full implementation in Phase 4.
 *
 * COPPA requires:
 * - Age collection before account creation
 * - Parental consent for users under 13
 * - Restricted data collection for minors
 * - Content rating enforcement based on age
 *
 * The user row is updated in the request's tenant (platform/data, ADR-053 D4).
 *
 * Sprint 4, Tasks 4.5 + 4.6
 */

import type { SoftDeleteResult } from "@/platform/auth/gdpr-deletion";
import { withTenantTx } from "@/platform/data";
import { AuditWriteError, audited } from "@/platform/auth/audit";
import { logger } from "@/lib/logger";
import { raiseAlert } from "@/platform/observability/alert";
import { WRITE_FAILED, logCaught } from "@/platform/observability/caught-error";

export type ParentalConsentStatus = "not_required" | "pending" | "granted" | "denied";

export type { AgeVerificationResult } from "@/platform/auth/age";
export { calculateAge, evaluateAge } from "@/platform/auth/age";
import { evaluateAge, type AgeVerificationResult } from "@/platform/auth/age";
import { recogniseAcrossCopies } from "@/platform/kernel/identity";

/** A date of birth that is not a real, past calendar date: the result's `error` (R-77). */
export const INVALID_BIRTH_DATE = "the date of birth is not a real, past calendar date";

/** The age is recorded once: a second declaration changes nothing (`errorCode` below). */
export const AGE_ALREADY_RECORDED =
  "the age is already recorded, or there is no such user";

/** Parental consent recorded for an account that does not need it. */
export const CONSENT_NOT_NEEDED = "this account does not need parental consent";

/**
 * The update matched no row: the refusal its result names, never a store's text.
 *
 * @internal exported for __tests__/kernel-identity.test.ts only (TASK-240): not an API; thrown and
 * caught inside this module.
 */
export class NothingToUpdate extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.auth.NothingToUpdate.v1");
  }
}

/**
 * Record age verification for a user.
 * Updates the user record with DOB, age_verified, and content_rating_level.
 */
export async function recordAgeVerification(
  userId: string,
  dateOfBirth: string
): Promise<{
  success: boolean;
  result?: AgeVerificationResult;
  error?: string;
  /** Set when the refusal is one a caller answers with its own code (not a store failure). */
  errorCode?: "account.age_already_recorded";
}> {
  let evaluation: AgeVerificationResult;
  try {
    evaluation = evaluateAge(dateOfBirth);
  } catch (err) {
    // Not a real, past calendar date: nothing is recorded, and nothing is read as an adult.
    logCaught(
      logger,
      "Age verification refused: not a real, past date",
      err,
      {
        userId,
        route: "platform/auth/coppa",
      },
      "warn"
    );
    return { success: false, error: INVALID_BIRTH_DATE };
  }
  const consentStatus = evaluation.requiresParentalConsent ? "pending" : "not_required";

  try {
    // Recorded before the age data takes effect; no record, no change (Adversarial Validation, 6).
    return await audited(
      {
        action: "profile_updated",
        actorId: userId,
        targetId: userId,
        details: {
          field: "age_verification",
          contentRatingLevel: evaluation.contentRatingLevel,
          requiresParentalConsent: evaluation.requiresParentalConsent,
        },
      },
      async (): Promise<{
        success: boolean;
        result?: AgeVerificationResult;
        error?: string;
        errorCode?: "account.age_already_recorded";
      }> => {
        try {
          await withTenantTx(async (tx) => {
            const updated = await tx.query(
              // The gate's flag is set with the age it follows from (X-16): a child is
              // enforced until consent is granted. An age is recorded once; a second
              // declaration (a child re-declaring as an adult) changes nothing.
              `update users
                  set date_of_birth = $2::date, age_verified = true, age_verified_at = now(),
                      content_rating_level = $3,
                      parental_consent_status = $4::parental_consent_status,
                      coppa_enforcement_active = $5
                where id = $1::uuid and age_verified is not true`,
              [
                userId,
                dateOfBirth,
                evaluation.contentRatingLevel,
                consentStatus,
                evaluation.requiresParentalConsent,
              ]
            );
            if (updated.rowCount === 0) throw new NothingToUpdate();
          });
        } catch (err) {
          if (err instanceof NothingToUpdate) {
            logger.warn("Age verification refused: already recorded, or no such user", {
              userId,
              route: "platform/auth/coppa",
            });
            return {
              success: false,
              error: AGE_ALREADY_RECORDED,
              errorCode: "account.age_already_recorded",
            };
          }
          logCaught(logger, "Age verification failed", err, {
            userId,
            route: "platform/auth/coppa",
          });
          return { success: false, error: WRITE_FAILED };
        }

        return { success: true, result: evaluation };
      }
    );
  } catch (err) {
    if (err instanceof AuditWriteError)
      return { success: false, error: "audit unavailable" };
    throw err;
  }
}

/**
 * Record parental consent decision.
 */
export async function recordParentalConsent(
  userId: string,
  status: "granted" | "denied",
  parentEmail?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    return await audited(
      {
        action: status === "granted" ? "consent_granted" : "consent_denied",
        actorId: userId,
        targetId: userId,
        details: { type: "parental_consent", consentStatus: status },
      },
      async () => {
        try {
          await withTenantTx(async (tx) => {
            const updated = await tx.query(
              // Granted lifts the gate; denied keeps it — for an account that needed consent.
              `update users
                  set parental_consent_status = $2::parental_consent_status,
                      parental_consent_email = $3,
                      coppa_enforcement_active = ($2::parental_consent_status <> 'granted')
                where id = $1::uuid and age_verified
                  and parental_consent_status <> 'not_required'`,
              [userId, status, parentEmail || null]
            );
            if (updated.rowCount === 0) throw new NothingToUpdate();
          });
        } catch (err) {
          if (err instanceof NothingToUpdate) {
            logger.warn("Parental consent refused: the account does not need it", {
              userId,
              consentStatus: status,
              route: "platform/auth/coppa",
            });
            return { success: false, error: CONSENT_NOT_NEEDED };
          }
          logCaught(logger, "Parental consent recording failed", err, {
            userId,
            consentStatus: status,
            route: "platform/auth/coppa",
          });
          return { success: false, error: WRITE_FAILED };
        }

        return { success: true };
      }
    );
  } catch (err) {
    if (err instanceof AuditWriteError)
      return { success: false, error: "audit unavailable" };
    throw err;
  }
}

/** The oldest age accepted as a declared date of birth; anything older is a mistake or a probe. */
export const MAX_DECLARED_AGE = 120;

/**
 * A declared date of birth, checked as the server records it: a real, past calendar date
 * (YYYY-MM-DD) no more than MAX_DECLARED_AGE years ago. The evaluation, or null when refused.
 */
export function parseDeclaredBirthDate(value: unknown): AgeVerificationResult | null {
  if (typeof value !== "string") return null;
  try {
    const evaluation = evaluateAge(value);
    return evaluation.age <= MAX_DECLARED_AGE ? evaluation : null;
  } catch {
    return null;
  }
}

/** How long a child's account may wait for a parent's consent (TASK-193, audit B-10). */
export const PARENTAL_CONSENT_EXPIRY_KEY = "coppa.consent_expiry_days";
export const DEFAULT_PARENTAL_CONSENT_EXPIRY_DAYS = 14;
const MIN_CONSENT_DAYS = 1;
const MAX_CONSENT_DAYS = 90;

/** Who erases a child's account whose consent was not given in time. */
export const PARENTAL_CONSENT_EXPIRY_ACTOR = "system:parental-consent-expiry";

/** The period, in whole days: the tenant's value, else the platform default, clamped 1–90. */
export async function parentalConsentExpiryDays(): Promise<number> {
  try {
    const { getConfigNumber } = await import("@/platform/auth/platform-config");
    const v = await getConfigNumber(
      PARENTAL_CONSENT_EXPIRY_KEY,
      DEFAULT_PARENTAL_CONSENT_EXPIRY_DAYS
    );
    if (!Number.isFinite(v)) return DEFAULT_PARENTAL_CONSENT_EXPIRY_DAYS;
    return Math.min(MAX_CONSENT_DAYS, Math.max(MIN_CONSENT_DAYS, Math.floor(v)));
  } catch {
    return DEFAULT_PARENTAL_CONSENT_EXPIRY_DAYS;
  }
}

/**
 * Whether the consent expiry erases at all (review round 1, item 4; owner decision): it ships OFF
 * — `coppa.consent_expiry_enabled`, false, operator-only — and is turned on with the
 * parental-consent flow (a later batch), so no account waiting for a consent nobody can yet give
 * is erased. Unreadable is off.
 */
export const PARENTAL_CONSENT_EXPIRY_ENABLED_KEY = "coppa.consent_expiry_enabled";

export async function parentalConsentExpiryEnabled(): Promise<boolean> {
  try {
    const { getConfigBoolean } = await import("@/platform/auth/platform-config");
    return (await getConfigBoolean(PARENTAL_CONSENT_EXPIRY_ENABLED_KEY, false)) === true;
  } catch {
    return false;
  }
}

/** What one run of the consent expiry did. */
export interface ConsentExpiryResult {
  /** Whether coppa.consent_expiry_enabled is on; off, nothing was looked at. */
  readonly enabled: boolean;
  readonly due: number;
  readonly erased: number;
  readonly failed: number;
  readonly stopped: boolean;
  readonly days: number;
}

/**
 * Erase every child's account of the current tenant whose parental consent is still pending, or was
 * denied, `coppa.consent_expiry_days` after its age was recorded (TASK-193, audit B-10). COPPA
 * §312.5(c)(1) allows a child's (and parent's) contact details to be kept only to obtain consent,
 * and requires them deleted when consent is not obtained within a reasonable time; before, such an
 * account kept its date of birth and address for ever. The erasure is the full one, in one call
 * (eraseAccount, TASK-231: recorded, anonymised, the identity deleted, purged, its mentions
 * erased), by the system; what it cannot finish the same job resumes. At most `limit` per run;
 * `signal` is checked between accounts. Only while `coppa.consent_expiry_enabled` is on (off by
 * default).
 *
 * @scheduled gdpr.retention-purge
 */
export async function expireParentalConsent(
  limit = 100,
  signal?: AbortSignal
): Promise<ConsentExpiryResult> {
  const days = await parentalConsentExpiryDays();
  if (!(await parentalConsentExpiryEnabled())) {
    return { enabled: false, due: 0, erased: 0, failed: 0, stopped: false, days };
  }
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ id: string }>(
      `select id from users
        where parental_consent_status in ('pending', 'denied') and deleted_at is null
          and coalesce(age_verified_at, created_at) < now() - make_interval(days => $1::int)
        order by coalesce(age_verified_at, created_at), id
        limit $2::int`,
      [days, limit]
    )
  );
  // Loaded when needed: the deletion manifest imports the auth layer this module is part of.
  const { eraseAccount } = await import("@/platform/auth/gdpr-deletion");
  let erased = 0;
  let failed = 0;
  let stopped = false;
  const floorHeld: string[] = [];
  for (const { id } of rows) {
    if (signal?.aborted) {
      stopped = true;
      break;
    }
    const erasure = await eraseAccount(id, PARENTAL_CONSENT_EXPIRY_ACTOR, {
      system: true,
      trigger: "parental_consent_expired",
      signal,
    });
    // The account was already closed (a resumed erasure): nothing of the close to report.
    const r: SoftDeleteResult = erasure.closed ?? {
      success: erasure.recorded,
      errors: [],
    };
    if (r.success) erased++;
    else if (r.floor) {
      // Refused at the two-approver floor (TASK-232, review R6-B N-6): the account approves
      // erasures and too few others do — an answer, not a store failure, logged at info. Staff are
      // told once per account a day (below), not on every run while the hand-over is pending
      // (review R7-B Nit-5); the next run tries again once the permission is handed over.
      failed++;
      logger.info(
        "A child's account past its consent period not erased: the two-approver floor",
        {
          userId: id,
          left: r.floor.left,
          route: "platform/auth/coppa",
        }
      );
      if (await floorAlertDue(id)) floorHeld.push(id);
    } else {
      failed++;
      logger.error("A child's account past its consent period could not be erased", {
        userId: id,
        errors: r.errors,
        route: "platform/auth/coppa",
      });
    }
  }
  if (floorHeld.length > 0) {
    raiseAlert({
      name: "moderation.approver_floor",
      message: `${floorHeld.length === 1 ? "A child's account" : `${floorHeld.length} children's accounts`} past the consent period not erased: each approves erasures, and too few others do (the two-approver floor). Give the permission to approve erasures — by a role or an entitlement with no end date — to enough others (two when no one else holds it); the consent-expiry job erases them on its next run (docs/runbooks/accounts.md). Said once a day per account, by every server instance together.`,
      tags: { userIds: floorHeld.slice(0, 10).join(",") },
      count: floorHeld.length,
    });
  }
  return { enabled: true, due: rows.length, erased, failed, stopped, days };
}

/**
 * Whether an account the floor kept is due its alert: once a day per account, counted in the
 * deployment's rate-limit store (Postgres or Redis: shared by every server instance — review
 * R8-B Nit-3), as DEFAULT_RULES.ALERT_CONSENT_FLOOR. A store that cannot answer alerts anyway (an
 * alert repeated is better than one lost).
 */
async function floorAlertDue(id: string): Promise<boolean> {
  try {
    const { getRateLimiter, DEFAULT_RULES } = await import("@/platform/rate-limit");
    const r = await getRateLimiter().check(
      `account:${id}`,
      DEFAULT_RULES.ALERT_CONSENT_FLOOR
    );
    return r.allowed;
  } catch {
    return true;
  }
}
