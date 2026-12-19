/**
 * platform/admin/dual-control-readiness.ts — does every dual-controlled action have someone to
 * approve it? (N-24, N-85; operator readiness)
 *
 * A dual-controlled action is approved by an account other than its requester that holds every
 * permission the approval needs. With one super_admin and no second holder, an erasure, a role
 * change or a held setting is accepted, held and lapses unapproved; readiness said nothing
 * (S3-E3). This check names each such action. It reads; it changes nothing; and it never loosens a
 * rule — the rules are the decisions' own (the owner's decision, 2026-11-07: they stay strict).
 *
 * The actions weighed:
 *
 *   - the platform's: every held setting (ALWAYS_DUAL_CONTROLLED and config.dual_control_keys) —
 *     its tier's permission (config_manage_standard or _safety) and the admin area; in a shared
 *     deployment a platform default's approver is also an operator, across tenants;
 *   - an operator's: an erasure's attestation (and, shared, a tenant's deletion) — two operators
 *     (platform_operate), across tenants;
 *   - an app's own holds, as it declares them (`extra`; PF's command bar: every action of
 *     admin.dual_control_actions and the always-held erasure, with each one's permission, the
 *     admin area and — a role change — every permission of the role it gives:
 *     app/api/admin/ai/command-bar.ts commandBarDualControlledActions).
 *
 * The rule (N-24): an action is ready when every account that could ask for it has another who
 * could approve it. Asking needs what approving needs (the same permission and the same rules), so
 * that is two eligible accounts — in each tenant that has staff, for a tenant's action; across the
 * deployment, for an operator's. One is not ready: the action is named, with what its approver
 * must hold.
 *
 * And the two-approver floor (TASK-232): every active tenant the floor counts below two — by the
 * floor's own count (countedState: approvals with no end date, active tenants, one with only
 * members included), so readiness and the floor never disagree (reviews R6-A L-1, R6-B L-3). A
 * tenant whose second approver holds an approval that expires is named here before it lapses.
 *
 * @module platform/admin
 */

import { shown, type ShownText } from "@/platform/errors/shown-text";
import { getConfigOrThrow, getPermissionTier } from "@/platform/auth/platform-config";
import { getTenancySettings } from "@/platform/providers/environment-contract";
import { PROTECTED_ROLES } from "@/platform/auth/role-governance";
import { withOwnerTx } from "@/platform/data";
import { sameId } from "@/platform/auth/same-id";
import { ALWAYS_DUAL_CONTROLLED } from "./config-handlers";
import {
  ERASURE_APPROVER_PERMISSIONS,
  countedState,
  floorReadingsMissing,
  floorShortfall,
} from "./erasure-approvers";
import {
  ADMIN_ACCESS,
  OPERATOR_ACCESS,
  asOperator,
  eligibleApprovers,
  staffOfDeployment,
  type ApproverNeeds,
  type StaffAccount,
} from "./eligible-approvers";

/** One dual-controlled action and what its approver must be. */
export interface DualControlledAction extends ApproverNeeds {
  /** How readiness names it: "purge_user_data", "setting jobs.gdpr.retention-purge.enabled"… */
  readonly action: string;
  /** Weighed within each tenant (a tenant's own action) or across the deployment (an operator's). */
  readonly across: "tenant" | "deployment";
}

/** A role an administrator may give (never a protected one), with every permission it grants. */
export interface AssignableRole {
  readonly name: string;
  readonly permissions: readonly string[];
}

/** The roles that can be given in the app, each with its permissions (inherited ones included). */
export async function assignableRoles(): Promise<AssignableRole[]> {
  const { rows } = await withOwnerTx("operator", (tx) =>
    tx.query<{ name: string; permissions: string[] | null }>(
      `select r.name,
              array(select distinct p.code
                      from permissions p
                     where p.id in (select rp.permission_id from role_permissions rp
                                     where rp.role_id = r.id
                                    union
                                    select rp.permission_id from role_permissions rp
                                      join role_inheritance ri on ri.inherits_from_id = rp.role_id
                                     where ri.role_id = r.id)
                     order by p.code) as permissions
         from roles r
        order by r.name`
    )
  );
  return rows
    .filter((r) => !PROTECTED_ROLES.includes(r.name))
    .map((r) => ({ name: r.name, permissions: r.permissions ?? [] }));
}

const tierPermission = (tier: string) =>
  tier === "standard" ? "config_manage_standard" : "config_manage_safety";

/** The platform's own dual-controlled actions: held settings and operators' attestations. */
export async function platformDualControlledActions(): Promise<DualControlledAction[]> {
  const shared = getTenancySettings().mode === "shared";
  const listed = await getConfigOrThrow<unknown>("config.dual_control_keys");
  const keys = [
    ...new Set([
      ...ALWAYS_DUAL_CONTROLLED,
      ...(Array.isArray(listed) ? listed.filter((k) => typeof k === "string") : []),
    ]),
  ].sort();
  const actions: DualControlledAction[] = [];
  for (const key of keys) {
    const permission = tierPermission(await getPermissionTier(key));
    actions.push({
      action: `setting ${key}`,
      permissions: [permission, ADMIN_ACCESS],
      across: "tenant",
    });
    // A shared deployment's platform default is an operator's to approve (ADR-053 D5).
    if (shared) {
      actions.push({
        action: `setting ${key} (platform default)`,
        permissions: [permission, ADMIN_ACCESS, OPERATOR_ACCESS],
        across: "deployment",
      });
    }
  }
  actions.push({
    action: "erasure attestation",
    permissions: [OPERATOR_ACCESS],
    across: "deployment",
  });
  if (shared) {
    actions.push({
      action: "tenant deletion",
      permissions: [OPERATOR_ACCESS],
      across: "deployment",
    });
  }
  return actions;
}

/** The two-approver floor's line: approvers counted toward it (no end date) below two. */
export const FLOOR_ACTION =
  "two-approver floor (purge_user_data, approvals with no end date)";

/** One action no second account could approve, where. */
export interface UnapprovableAction {
  readonly action: string;
  readonly permissions: readonly string[];
  /** The tenant (slug, else id) for a tenant's action; absent for an operator's. */
  readonly tenant?: string;
  /** How many accounts could ask for it (0 or 1). */
  readonly eligible: number;
}

/**
 * The actions without a second eligible approver: for a tenant's action, in every tenant that has
 * staff (an account holding the admin area) — with, in a shared deployment (`shared`), the other
 * tenants' operators who could decide it (asOperator); for an operator's, across the deployment.
 */
export function unapprovable(
  actions: readonly DualControlledAction[],
  staff: readonly StaffAccount[],
  tenantNames: ReadonlyMap<string, string> = new Map(),
  shared = false
): UnapprovableAction[] {
  const byTenant = new Map<string, StaffAccount[]>();
  for (const s of staff)
    byTenant.set(s.tenantId, [...(byTenant.get(s.tenantId) ?? []), s]);
  const staffed = [...byTenant.entries()]
    .filter(([, members]) =>
      members.some(
        (m) => m.permissions.includes(ADMIN_ACCESS) || m.permissions.includes("*")
      )
    )
    .sort(([a], [b]) => a.localeCompare(b));
  const out: UnapprovableAction[] = [];
  for (const a of actions) {
    if (a.across === "deployment") {
      const n = eligibleApprovers(staff, a).length;
      if (n < 2) out.push({ action: a.action, permissions: a.permissions, eligible: n });
      continue;
    }
    for (const [tenantId, members] of staffed) {
      // A shared deployment's operators of other tenants decide a tenant's holds too.
      const operators = shared
        ? eligibleApprovers(
            staff.filter((s) => !sameId(s.tenantId, tenantId)),
            asOperator(a)
          )
        : [];
      const n = eligibleApprovers(members, a).length + operators.length;
      if (n < 2)
        out.push({
          action: a.action,
          permissions: a.permissions,
          tenant: tenantNames.get(tenantId) ?? tenantId,
          eligible: n,
        });
    }
  }
  return out;
}

export interface DualControlReadiness {
  /** Ready only when every held action has a second approver and the floor holds. */
  readonly state: "ready" | "not_ready" | "unknown";
  /** The held actions' own line (dual control). */
  readonly detail: ShownText;
  /** The held actions alone (operator readiness's `dual_control` check). */
  readonly dualState: "ready" | "not_ready" | "unknown";
  /** The two-approver floor's own check (`approver_floor`), in its own words. */
  readonly floor: {
    readonly state: "ready" | "not_ready" | "unknown";
    readonly detail: ShownText;
  };
  readonly unapprovable: readonly UnapprovableAction[];
}

/**
 * The actions without an approver, as the catalog's key and values (TASK-206, N-102): each
 * action's own line, then what to do. The two-approver floor's lines are not among them: they
 * are the floor's own check, in its own words (describeFloor; review R7-B L-1).
 */
export function describeUnapprovable(
  missing: readonly UnapprovableAction[],
  single: boolean
): ShownText {
  const dual = missing.filter((m) => m.action !== FLOOR_ACTION);
  if (dual.length === 0) return shown("screens.readiness.dual_ready");
  return shown("screens.readiness.dual_not_ready", {
    actions: dual.map((m) =>
      shown("screens.readiness.dual_action", {
        action: m.action,
        where: m.tenant && !single ? "tenant" : "here",
        tenant: m.tenant ?? "",
        permissions: [...m.permissions],
        holders: m.eligible === 0 ? "none" : "requester",
      })
    ),
  });
}

/**
 * The two-approver floor's check, in its own words (review R7-B L-1): two people counted,
 * approvals with no end date. 077's functions not as 077 makes them come first, in every mode:
 * every staff read asks them, so until they are, every change the floor guards is refused,
 * members' too (reviews R7-A L-2, R8-B M-1, R9-B L-1), and the counts it would report rest on them.
 */
export function describeFloor(
  missing: readonly UnapprovableAction[],
  single: boolean,
  readings: readonly string[] = []
): { readonly state: "ready" | "not_ready"; readonly detail: ShownText } {
  if (readings.length > 0)
    return {
      state: "not_ready",
      detail: shown("screens.readiness.floor_readings", { missing: [...readings] }),
    };
  const floor = missing.filter((m) => m.action === FLOOR_ACTION);
  if (floor.length === 0)
    return { state: "ready", detail: shown("screens.readiness.floor_ready") };
  return {
    state: "not_ready",
    detail: shown("screens.readiness.floor_short", {
      workspaces: floor.map((m) =>
        shown("screens.readiness.floor_workspace", {
          where: m.tenant && !single ? "tenant" : "here",
          tenant: m.tenant ?? "",
          counted: m.eligible,
        })
      ),
    }),
  };
}

/**
 * Whether every dual-controlled action has a second eligible approver. `extra`: an app's own held
 * actions (the routes pass PF's command bar). Never throws: a read failure is `unknown`.
 */
export async function checkDualControlReadiness(
  extra: () => Promise<readonly DualControlledAction[]> = async () => []
): Promise<DualControlReadiness> {
  try {
    const shared = getTenancySettings().mode === "shared";
    // 077's functions first: every staff read counts through them and refuses while one is not as
    // 077 makes it (reviews R7-A L-2, R8-B M-1) — named here, in the floor's words, and dual
    // control is unknown until they are.
    const readings = await withOwnerTx("operator", (tx) => floorReadingsMissing(tx));
    if (readings.length > 0) {
      return {
        state: "not_ready",
        detail: shown("screens.readiness.dual_unknown", {
          error: "FloorReadingsMissing",
        }),
        dualState: "unknown",
        floor: describeFloor([], !shared, readings),
        unapprovable: [],
      };
    }
    const [platform, app, staff, names, floor] = await Promise.all([
      platformDualControlledActions(),
      extra(),
      staffOfDeployment(),
      withOwnerTx("operator", (tx) =>
        tx.query<{ id: string; slug: string | null }>(
          "select id::text as id, slug from tenants"
        )
      ),
      withOwnerTx("operator", (tx) => countedState(tx, "deployment", shared)),
    ]);
    const tenantNames = new Map(
      names.rows.map((r) => [r.id.toLowerCase(), r.slug ?? r.id])
    );
    const missing = [
      ...unapprovable([...app, ...platform], staff, tenantNames, shared),
      ...floorShortfall(floor, shared).map((f): UnapprovableAction => ({
        action: FLOOR_ACTION,
        permissions: [...ERASURE_APPROVER_PERMISSIONS],
        tenant: tenantNames.get(f.tenantId) ?? f.tenantId,
        eligible: f.counted,
      })),
    ];
    return {
      state: missing.length === 0 ? "ready" : "not_ready",
      detail: describeUnapprovable(missing, !shared),
      dualState: missing.some((m) => m.action !== FLOOR_ACTION) ? "not_ready" : "ready",
      floor: describeFloor(missing, !shared),
      unapprovable: missing,
    };
  } catch (err) {
    return {
      state: "unknown",
      detail: shown("screens.readiness.dual_unknown", {
        error: err instanceof Error ? err.name : "error",
      }),
      dualState: "unknown",
      floor: {
        state: "unknown",
        // The floor's own words when its count could not be read (review R8-B Nit-4).
        detail: shown("screens.readiness.floor_unknown", {
          error: err instanceof Error ? err.name : "error",
        }),
      },
      unapprovable: [],
    };
  }
}
