/**
 * platform/auth/entitlements.ts — Entitlements engine
 *
 * Manages entitlement groups and user-to-group assignments.
 * Entitlements are additive grants on top of the primary role —
 * they never remove permissions, only add.
 *
 * Assignments (user_entitlements) are the tenant's, read and written through platform/data in
 * the request's tenant (ADR-053 D4); the group catalog (entitlement_groups) is platform-owned
 * and only read here. Every mutation is audit-logged.
 *
 * Granting or revoking applies the role rules (platform/auth/role-governance.ts) itself, to the
 * verified admin it is given (release review RR-17: it was exported with no rule, so any future
 * caller could hand any group to anyone): no one changes their own entitlements, and no one
 * grants — or takes away — a group carrying a permission they do not hold. The group's
 * permissions are read in the transaction that writes the grant.
 *
 * Sprint 3, Task 3.3
 */

import { isFloorRefusal, keepApproverFloor } from "@/platform/admin/erasure-approvers";
import { withTenantTx } from "@/platform/data";
import { logger } from "@/lib/logger";
import { WRITE_FAILED, logCaught } from "@/platform/observability/caught-error";
import { AuditWriteError, audited } from "@/platform/auth/audit";
import {
  checkPermissionGrant,
  type RoleRefusal,
  type VerifiedAdmin,
} from "@/platform/auth/role-governance";
import type { Tx } from "@/platform/data";
import { hasCanonicalUuidShape, sameId } from "@/platform/auth/same-id";
import { recogniseAcrossCopies } from "@/platform/kernel/identity";

export interface EntitlementGrant {
  userId: string;
  entitlementGroupId: string;
  /** The verified admin granting it; the rules are applied to them. */
  grantedBy: VerifiedAdmin;
  expiresAt?: string;
}

export interface EntitlementRevoke {
  userId: string;
  entitlementGroupId: string;
  /** The verified admin revoking it; the rules are applied to them. */
  revokedBy: VerifiedAdmin;
}

/** A grant or revoke refused by a rule, with its coded reason. */
export class EntitlementRuleError extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.auth.EntitlementRuleError.v1");
  }

  constructor(readonly refusal: RoleRefusal) {
    super(refusal.code);
    this.name = "EntitlementRuleError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Apply the rules to `admin` changing `userId`'s membership of `groupId`, inside `tx`. */
async function checkRules(
  tx: Tx,
  admin: VerifiedAdmin,
  userId: string,
  groupId: string
): Promise<void> {
  // `userId` has the canonical UUID shape here: grantEntitlement and revokeEntitlement, its only
  // callers, refuse any other before anything runs (round 3, finding 4).
  if (sameId(userId, admin.userId)) {
    throw new EntitlementRuleError({ code: "auth.role_self_change", params: {} });
  }
  if (!UUID_RE.test(groupId)) return; // no such group: the write itself refuses it
  const { rows } = await tx.query<{ code: string }>(
    `select p.code from entitlement_permissions ep
       join permissions p on p.id = ep.permission_id
      where ep.entitlement_group_id = $1::uuid`,
    [groupId]
  );
  const refused = checkPermissionGrant(
    admin,
    rows.map((r) => r.code)
  );
  if (refused) throw new EntitlementRuleError(refused);
}

/** The two-approver floor's refusal (TASK-232). */
const FLOOR_REFUSAL = "approvals.approver_floor";

/**
 * Run a write: undefined when it succeeded; a rule's refusal, its code; any other error is
 * logged and the result says WRITE_FAILED (R-77: a store's text never leaves).
 */
async function failure(write: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await write();
    return undefined;
  } catch (err) {
    if (err instanceof EntitlementRuleError) return err.refusal.code;
    // The two-approver floor (TASK-232): nothing was changed.
    if (isFloorRefusal(err)) return FLOOR_REFUSAL;
    logCaught(logger, "Entitlement write failed", err, {
      route: "platform/auth/entitlements",
    });
    return WRITE_FAILED;
  }
}

/**
 * Grant an entitlement group to a user.
 * Idempotent — if the user already has the entitlement, updates expiry.
 */
export async function grantEntitlement(
  grant: EntitlementGrant
): Promise<{ success: boolean; error?: string }> {
  // A user id with the canonical UUID shape (any case), before anything is recorded (round 3,
  // finding 4).
  if (!hasCanonicalUuidShape(grant.userId))
    return { success: false, error: "request.invalid_value" };
  try {
    // Recorded before the grant takes effect; no record, no grant (Adversarial Validation, 6).
    return await audited(
      {
        action: "entitlement_granted",
        actorId: grant.grantedBy.userId,
        targetId: grant.userId,
        details: {
          entitlementGroupId: grant.entitlementGroupId,
          expiresAt: grant.expiresAt || null,
        },
      },
      async (attempt) => {
        const error = await failure(() =>
          withTenantTx(async (tx) => {
            await checkRules(tx, grant.grantedBy, grant.userId, grant.entitlementGroupId);
            // A grant given again overwrites its expiry: an earlier or past one takes what the
            // group granted away — under the two-approver floor (TASK-232, review R4-A L-2). The
            // account's row is locked first: a deletion of it under way reads the grant, or the
            // grant waits.
            await keepApproverFloor(
              tx,
              { affected: [grant.userId], how: "changes" },
              async () => {
                await attempt();
                await tx.query("select 1 from users where id = $1::uuid for update", [
                  grant.userId,
                ]);
                await tx.query(
                  `insert into user_entitlements
                 (user_id, entitlement_group_id, granted_by, expires_at, revoked_at)
               values ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, null)
               on conflict (user_id, entitlement_group_id) do update
                 set granted_by = excluded.granted_by,
                     expires_at = excluded.expires_at,
                     revoked_at = null`,
                  [
                    grant.userId,
                    grant.entitlementGroupId,
                    grant.grantedBy.userId,
                    grant.expiresAt || null,
                  ]
                );
              }
            );
          })
        );

        if (error) {
          // The floor's refusal is an answer, not a failure (review R4-A Nit-1).
          if (error === FLOOR_REFUSAL)
            logger.info("Entitlement not granted: the two-approver floor", {
              error,
              route: "platform/auth/entitlements",
            });
          else
            logger.error("Entitlement not granted", {
              error,
              route: "platform/auth/entitlements",
            });
          return { success: false, error };
        }

        return { success: true };
      },
      // Recorded in the grant's own transaction (one connection); a grant the floor refused
      // changed nothing and leaves no record (TASK-232).
      { deferAttempt: true, unrecorded: ({ result }) => result?.error === FLOOR_REFUSAL }
    );
  } catch (err) {
    if (err instanceof AuditWriteError)
      return { success: false, error: "audit unavailable" };
    logCaught(logger, "Entitlement grant error", err, {
      route: "platform/auth/entitlements",
    });
    return { success: false, error: "Grant failed" };
  }
}

/**
 * Revoke an entitlement group from a user.
 * Sets revoked_at — does not delete the record (audit trail preserved).
 */
export async function revokeEntitlement(
  revoke: EntitlementRevoke
): Promise<{ success: boolean; error?: string }> {
  // A user id with the canonical UUID shape (any case), before anything is recorded (round 3,
  // finding 4).
  if (!hasCanonicalUuidShape(revoke.userId)) {
    return { success: false, error: "request.invalid_value" };
  }
  try {
    return await audited(
      {
        action: "entitlement_revoked",
        actorId: revoke.revokedBy.userId,
        targetId: revoke.userId,
        details: {
          entitlementGroupId: revoke.entitlementGroupId,
        },
      },
      async (attempt) => {
        const error = await failure(() =>
          withTenantTx(async (tx) => {
            await checkRules(
              tx,
              revoke.revokedBy,
              revoke.userId,
              revoke.entitlementGroupId
            );
            // What the group granted the account goes: under the two-approver floor (TASK-232).
            await keepApproverFloor(
              tx,
              { affected: [revoke.userId], how: "changes" },
              async () => {
                await attempt();
                return tx.query(
                  `update user_entitlements set revoked_at = now(), revoked_by = $3::uuid
                    where user_id = $1::uuid and entitlement_group_id = $2::uuid
                      and revoked_at is null`,
                  [revoke.userId, revoke.entitlementGroupId, revoke.revokedBy.userId]
                );
              }
            );
          })
        );

        if (error) {
          // The floor's refusal is an answer, not a failure (review R4-A Nit-1).
          if (error === FLOOR_REFUSAL)
            logger.info("Entitlement not revoked: the two-approver floor", {
              error,
              route: "platform/auth/entitlements",
            });
          else
            logger.error("Entitlement not revoked", {
              error,
              route: "platform/auth/entitlements",
            });
          return { success: false, error };
        }

        return { success: true };
      },
      // Recorded in the revoke's own transaction (one connection); a revoke the floor refused
      // changed nothing and leaves no `entitlement_revoked` record (review R4-A Nit-1).
      { deferAttempt: true, unrecorded: ({ result }) => result?.error === FLOOR_REFUSAL }
    );
  } catch (err) {
    if (err instanceof AuditWriteError)
      return { success: false, error: "audit unavailable" };
    logCaught(logger, "Entitlement revoke error", err, {
      route: "platform/auth/entitlements",
    });
    return { success: false, error: "Revoke failed" };
  }
}

/**
 * Get all active entitlements for a user: grants that are not revoked and not expired, in
 * groups that are active. An unreadable store reads as none.
 */
export async function getUserEntitlements(
  userId: string
): Promise<{ entitlementGroupId: string; code: string; expiresAt: string | null }[]> {
  let rows: { id: string; code: string; expires_at: Date | null }[];
  try {
    ({ rows } = await withTenantTx((tx) =>
      tx.query<{ id: string; code: string; expires_at: Date | null }>(
        `select g.id, g.code, e.expires_at
           from user_entitlements e
           join entitlement_groups g on g.id = e.entitlement_group_id
          where e.user_id = $1::uuid and e.revoked_at is null
            and (e.expires_at is null or e.expires_at > now())
            and g.is_active`,
        [userId]
      )
    ));
  } catch {
    return [];
  }

  return rows.map((g) => ({
    entitlementGroupId: g.id,
    code: g.code,
    expiresAt: g.expires_at ? g.expires_at.toISOString() : null,
  }));
}
