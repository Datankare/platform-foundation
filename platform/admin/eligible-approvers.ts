/**
 * platform/admin/eligible-approvers.ts — who could approve a dual-controlled action (N-24, N-85)
 *
 * Every dual-controlled action — an erasure, a role change, a held setting, a tenant's deletion,
 * an erasure's attestation — waits for an approver who is not the requester and holds every
 * permission the approval needs (the rules are the decision's own: approval-decision.ts,
 * hold-authority.ts, erasure-attestation.ts, tenancy/admin.ts — strict, and unchanged here).
 * Nothing checked that such a person existed: a deployment with one super_admin accepted an
 * erasure, held it, and it lapsed unapproved while the erasure deadline ran (S3-E3).
 *
 * Two uses of one reading:
 *
 *   - the request path refuses a request up front when no account but the requester (and the
 *     account it acts on) could approve it: `approvals.no_eligible_approver`, naming the action and
 *     what its approver must hold — nothing is held (noApproverRefusal);
 *   - operator readiness reports every dual-controlled action no second account could approve
 *     (platform/admin/dual-control-readiness.ts).
 *
 * In a shared deployment an operator of any tenant may also decide a tenant's held change or hold
 * (holding platform_operate and every permission the approval needs): counted too (asOperator).
 *
 * "Could approve" is read as the permission engine resolves it (platform/auth/permissions.ts): an
 * account in good standing — not deleted; active or warned, or a restriction or suspension whose
 * end has passed — holding each permission by its role, a role it inherits or an active
 * entitlement. An action's own rules beyond its permissions (a role change needs every permission
 * of both roles) are checked per account by the caller's `rule`, the same function the decision
 * runs. Read-only; a read failure throws (the caller fails closed).
 *
 * @module platform/admin
 */

import { withOwnerTx, withTenantTx, type Tx } from "@/platform/data";
import { holds, type VerifiedAdmin } from "@/platform/auth/role-governance";
import { sameId } from "@/platform/auth/same-id";
import type { ErrorCode, ErrorParams } from "@/platform/errors";
import { peekTenant } from "@/platform/tenancy/context";
import { raiseAlert } from "@/platform/observability/alert";
import { recogniseAcrossCopies } from "@/platform/kernel/identity";
import { getSingleton } from "@/platform/kernel/singleton";

/** Who may reach the admin area at all (admin-guard's gate): every approver holds it. */
export const ADMIN_ACCESS = "can_access_admin";
/** An operator: the approver of an operator's dual-controlled action. */
export const OPERATOR_ACCESS = "platform_operate";

/** A staff account in good standing, with its effective permissions. */
export interface StaffAccount extends VerifiedAdmin {
  readonly tenantId: string;
  readonly email: string | null;
  /**
   * Whether the two-approver floor counts it (TASK-232): a lasting approver — holding
   * admin_purge_user_data and the admin area, both with no end date — and a lasting operator (an
   * approver also holding platform_operate with no end date). Decided ONCE, by migration 077's
   * `public.erasure_floor_lasting()`, which the staff read returns as these two flags; nothing
   * in the application decides it again (review R8-A M-2). Absent: the floor refuses the reading
   * (it fails closed — platform/admin/erasure-approvers.ts `counted`).
   */
  readonly floor?: { readonly approver: boolean; readonly operator: boolean };
}

interface StaffRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  sub: string | null;
  email: string | null;
  role_name: string | null;
  permissions: string[] | null;
  floor_approver?: boolean | null;
  floor_operator?: boolean | null;
}

/**
 * The staff accounts (holding can_access_admin or platform_operate) in good standing, each with
 * every permission it holds, and whether the two-approver floor counts it. Both come from
 * migration 077's two rules and nowhere else: what an account holds — by its role, an inherited
 * role or an active entitlement of an active group, in good standing — is
 * `public.erasure_floor_effective()`; who is a lasting approver or operator is
 * `public.erasure_floor_lasting()` (reviews R7-B M-1, R8-A M-2). Invoker's rights: under row-level
 * security they read the request's own tenant; on an owner transaction, every tenant. They read
 * only accounts holding one of the floor's three permissions (review R8-A M-1). Marked
 * `eligible-approvers` (__tests__/helpers/fake-data.ts answers it in unit tests).
 */
export const STAFF_SQL = `/* eligible-approvers */
  select e.id::text as id, e.tenant_id::text as tenant_id, u.cognito_sub as sub, u.email,
         r.name as role_name, array_agg(distinct e.code order by e.code) as permissions,
         f.approver as floor_approver, f.operator as floor_operator
    from public.erasure_floor_effective() e
    join public.erasure_floor_lasting() f on f.id = e.id
    join users u on u.id = e.id
    left join roles r on r.id = u.role_id
   group by e.id, e.tenant_id, u.cognito_sub, u.email, r.name, f.approver, f.operator
  having bool_or(e.code in ('${ADMIN_ACCESS}', '${OPERATOR_ACCESS}'))
   order by e.tenant_id, e.id`;

/** 077's readiness: each of its functions not as it makes them (not applied: one line). */
export const FLOOR_MISSING_SQL = `/* approver-floor readings */
  select case when to_regprocedure('public.erasure_floor_missing()') is null
              then array['077_account_deletion_request_action.sql: not applied (public.erasure_floor_missing() is missing)']
              else (select coalesce(array_agg(m order by m), '{}') from public.erasure_floor_missing() m)
         end as missing`;

/**
 * Each path refused while 077's functions are not as it makes them, in the words every text uses
 * — every path that reads staff through the floor or dual control, members' changes too, since
 * the floor's fast path reads staff first (reviews R9-B L-1, R10-B Nit-2). The list is the code's:
 * __tests__/floor-readings-refused.test.ts finds every caller of the floor's readings and requires
 * each to be one of these, and each of these to have a caller.
 */
export const FLOOR_READINGS_PATHS = [
  "every account's own deletion (each answers 503, password and single sign-on alike; a request records nothing)",
  "every role change (the Users screen, the command bar, an operator's make-admin)",
  "every suspension and ban (the moderation agent's, a ban carried to a new address)",
  "every reviewer's overturn that restores an earlier standing (a restriction in force among them)",
  "every entitlement grant and revocation",
  "every role, permission and entitlement-group change in the catalog",
  "every tenant suspension and deletion",
  "every erasure (an administrator's, the command bar's purge, a child's past its consent period)",
  "every dual-controlled request",
] as const;

/** What readiness says while 077's functions are not as it makes them. */
export const FLOOR_READINGS_READINESS =
  "readiness reports dual control unknown and the floor not ready";

/**
 * What is refused while 077's functions are not as it makes them, whole. The alert says it; the
 * readiness line (messages `screens.readiness.floor_readings`), 077's header, the migration guide,
 * the owner procedure and Playform's promotion guide say it word for word (the test above).
 */
export const FLOOR_READINGS_REFUSED = `every change the two-approver floor guards is refused, members' too, nothing written: ${FLOOR_READINGS_PATHS.join("; ")}; and ${FLOOR_READINGS_READINESS}`;

/**
 * Migration 077's functions are not as it makes them (or 077 is not applied): who holds what, and
 * who the floor counts, cannot be read — every staff read refuses (reviews R7-A L-2, R8-B M-1).
 */
export class FloorReadingsMissing extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.admin.FloorReadingsMissing.v1");
  }

  /** What is wrong, by name. */
  readonly missing: readonly string[];
  constructor(missing: readonly string[]) {
    super(
      `who approves cannot be read: migration 077's functions are not as it makes them (${missing.join("; ")}); ${FLOOR_READINGS_REFUSED}, until 077 is pasted again (docs/MIGRATION_v5_to_v6.md)`
    );
    this.name = "FloorReadingsMissing";
    this.missing = missing;
  }
}

/** What is wrong with 077's functions (empty: as 077 makes them). */
export async function floorReadingsMissing(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query<{ missing: string[] | null }>(FLOOR_MISSING_SQL);
  return rows[0]?.missing ?? [];
}

/** At most one alert per this many ms per process for refused staff reads. */
export const FLOOR_READINGS_ALERT_EVERY_MS = 10 * 60 * 1000;
/** When the refusal was last alerted: one time per process (ADR-032's registry, TASK-240 R2). */
const floorAlert = getSingleton("platform.admin.eligible-approvers.floorAlert", () => ({
  at: Number.NEGATIVE_INFINITY,
}));

/** Tests: forget when the last refusal was alerted. */
export function resetFloorReadingsAlert(): void {
  floorAlert.at = Number.NEGATIVE_INFINITY;
}

/**
 * Refuse unless 077's functions are as it makes them: every staff read counts through them, so a
 * changed one (a body, an owner, a grant) is never read — the floor, dual control's eligibility
 * and readiness fail closed, in every mode, before the first account is read (review R8-B M-1).
 */
export async function requireFloorReadings(tx: Tx): Promise<void> {
  const missing = await floorReadingsMissing(tx);
  if (missing.length === 0) return;
  const now = Date.now();
  if (now - floorAlert.at >= FLOOR_READINGS_ALERT_EVERY_MS) {
    floorAlert.at = now;
    raiseAlert({
      name: "approvals.floor_readings_missing",
      message: `Who approves cannot be read: migration 077's functions are not as it makes them (${missing.slice(0, 5).join("; ")}). Until 077 is pasted again as postgres, ${FLOOR_READINGS_REFUSED}. Pasting it makes all five afresh, owned by postgres and run by app_tenant alone (docs/MIGRATION_v5_to_v6.md).`,
      count: missing.length,
    });
  }
  throw new FloorReadingsMissing(missing);
}

/**
 * The staff of the tenant `tx` is in (row-level security), read inside that transaction — for a
 * check that must hold until the transaction commits (platform/admin/erasure-approvers.ts).
 */
export async function staffIn(tx: Tx): Promise<StaffAccount[]> {
  return readStaff(tx);
}

async function readStaff(tx: Tx): Promise<StaffAccount[]> {
  await requireFloorReadings(tx);
  const { rows } = await tx.query<StaffRow>(STAFF_SQL);
  return rows.map((r) => ({
    userId: r.id,
    tenantId: r.tenant_id,
    sub: r.sub ?? "",
    email: r.email,
    roleName: r.role_name ?? "unknown",
    permissions: r.permissions ?? [],
    ...(typeof r.floor_approver === "boolean" && typeof r.floor_operator === "boolean"
      ? { floor: { approver: r.floor_approver, operator: r.floor_operator } }
      : {}),
  }));
}

/** The staff of the request's tenant (row-level security keeps it to that tenant). */
export function staffOfTenant(): Promise<StaffAccount[]> {
  return withTenantTx(readStaff);
}

/** The staff of every tenant: for operators' actions and operator readiness. */
export function staffOfDeployment(): Promise<StaffAccount[]> {
  return withOwnerTx("operator", readStaff);
}

/** Whether `account` is one of `ids`: its id (any spelling), its subject or its address. */
export function isOneOf(
  account: StaffAccount,
  ids: readonly (string | null | undefined)[]
): boolean {
  return ids.some(
    (x) =>
      typeof x === "string" &&
      x.length > 0 &&
      (sameId(x, account.userId) ||
        (account.sub !== "" && sameId(x, account.sub)) ||
        (account.email !== null &&
          x.trim().toLowerCase() === account.email.toLowerCase()))
  );
}

/** What an approver of one action must be. */
export interface ApproverNeeds {
  /** Every permission the approval needs (the action's own, the admin area, an operator's…). */
  readonly permissions: readonly string[];
  /** Who may not approve: the requester (by any of its ids) and the account the action acts on. */
  readonly excluded?: readonly (string | null | undefined)[];
  /** The action's own rule for an approver (the decision's), refusing with anything truthy. */
  readonly rule?: (approver: VerifiedAdmin) => unknown;
}

/** The accounts of `staff` that could approve: every permission, not excluded, the rule passed. */
export function eligibleApprovers(
  staff: readonly StaffAccount[],
  needs: ApproverNeeds
): StaffAccount[] {
  return staff.filter(
    (s) =>
      needs.permissions.every((p) => holds(s, p)) &&
      !isOneOf(s, needs.excluded ?? []) &&
      !(needs.rule && needs.rule(s))
  );
}

/** The refusal of a request no one else could approve. */
export interface NoApproverRefusal {
  readonly code: ErrorCode & "approvals.no_eligible_approver";
  readonly params: ErrorParams & {
    readonly action: string;
    readonly permissions: readonly string[];
  };
  readonly message: string;
}

/** The refusal for `action`, naming what its approver must hold. */
export function noApprover(
  action: string,
  permissions: readonly string[]
): NoApproverRefusal {
  return {
    code: "approvals.no_eligible_approver",
    params: { action, permissions: [...permissions] },
    message: `No one else can approve ${action}: it needs another active account holding ${permissions.join(", ")}. Nothing was held.`,
  };
}

/**
 * The approvers of a tenant's action an operator also is (a shared deployment): an operator of any
 * tenant decides a tenant's held change or hold under the same rules — every permission the
 * approval needs, and platform_operate (the operators' approval routes; ADR-053 D5, round 7 I-3).
 */
export function asOperator(needs: ApproverNeeds): ApproverNeeds {
  return { ...needs, permissions: [...needs.permissions, OPERATOR_ACCESS] };
}

/**
 * Refuse a request up front when no account but the requester (and the account it acts on) could
 * approve it (N-24): the refusal, or null when someone could. `across: "deployment"` weighs every
 * tenant's staff (an operator's action); otherwise the request's tenant — and, when the request
 * runs in a shared deployment (its tenant context's mode), every tenant's operators too
 * (asOperator). A read failure throws.
 */
export async function noApproverRefusal(
  action: string,
  needs: ApproverNeeds,
  across: "tenant" | "deployment" = "tenant"
): Promise<NoApproverRefusal | null> {
  if (across === "deployment")
    return eligibleApprovers(await staffOfDeployment(), needs).length > 0
      ? null
      : noApprover(action, needs.permissions);
  if (eligibleApprovers(await staffOfTenant(), needs).length > 0) return null;
  if (
    peekTenant()?.mode === "shared" &&
    eligibleApprovers(await staffOfDeployment(), asOperator(needs)).length > 0
  )
    return null;
  return noApprover(action, needs.permissions);
}
