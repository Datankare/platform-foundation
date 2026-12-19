/**
 * app/api/admin/entitlements/route.ts — Admin entitlement management
 *
 * GET: List entitlement groups with this tenant's holders (null when they cannot be counted),
 *      what each grants, and every permission a group may grant (TASK-220)
 * PATCH: Turn a group on or off — refused unless the admin holds every permission it grants;
 *        under dual control (set_entitlement_group_active) held for a second admin (202)
 *
 * Entitlement groups are the platform catalog every tenant shares (ADR-053 D5). The list shows
 * them with this tenant's holders only (user_entitlements is tenant data). Turning a group on or
 * off changes it for every tenant, so it is allowed only when mayChangePlatformCatalog(admin) —
 * a single-tenant deployment's administrators, a shared deployment's operators — and runs on the
 * owner connection, where the group's permissions are read again, locked, before the change.
 */

import {
  isFloorRefusal,
  keepApproverFloor,
  takeFloorLock,
} from "@/platform/admin/erasure-approvers";
import { NextRequest, NextResponse } from "next/server";
import { withOwnerTx, withTenantTx } from "@/platform/data";
import { adminGuard, requireAdmin } from "@/platform/auth/admin-guard";
import {
  approverFloorRefusal,
  checkPermissionGrant,
  type RoleRefusal,
} from "@/platform/auth/role-governance";
import { mayChangePlatformCatalog } from "@/platform/admin/config-scope";
import { clearPermissionsCache } from "@/platform/auth/permissions-cache";
import { auditedResponse } from "@/platform/auth/audit";
import { logger } from "@/lib/logger";
import {
  apiError,
  internalError,
  readJsonBody,
  type InputSchemaNode,
  isErrorCode,
} from "@/platform/errors";
import { tenantRoute } from "@/platform/tenancy/route";
import { withTrajectory } from "@/platform/agents/trajectory-closure";
import { groupWithPermissions } from "@/app/api/admin/ai/handlers/entitlements";
import {
  COMMAND_BAR_ACTOR_ID,
  isDualControlledAction,
  runCommandBarAction,
} from "@/app/api/admin/ai/command-bar";
import type { ResponseSchema } from "@/platform/errors/response-schema";
import { negotiateLocale } from "@/platform/errors/messages";
import { permissionNameText } from "@/platform/errors/definitions";
import { comparePermissions, type ListedPermission } from "@/platform/auth/catalog-order";

/** The body this route reads (TASK-203, N-31): read against its schema — any other key refused. */
const ENTITLEMENT_BODY_SCHEMA: InputSchemaNode = {
  type: "object",
  properties: {
    groupId: { type: "string" },
    isActive: { type: "boolean" },
  },
};

type GroupRow = { id: string; code: string; display_name: string; is_active: boolean };
type PermissionRow = { id: string; code: string; display_name: string; category: string };

const GET_RESPONSE: ResponseSchema = {
  type: "object",
  properties: {
    groups: {
      type: "array",
      items: {
        type: "object",
        properties: {
          code: {
            type: "string",
          },
          displayName: {
            type: "string",
          },
          id: {
            type: "string",
          },
          isActive: {
            type: "boolean",
          },
          userCount: {
            type: ["null", "number"],
          },
          permissions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                category: {
                  type: "string",
                },
                code: {
                  type: "string",
                },
                displayName: {
                  type: "string",
                },
              },
            },
          },
        },
      },
    },
    availablePermissions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          category: {
            type: "string",
          },
          code: {
            type: "string",
          },
          displayName: {
            type: "string",
          },
        },
      },
    },
  },
};

export const GET = tenantRoute(async function GET(request: NextRequest) {
  const denied = await adminGuard(request, "admin_manage_entitlements");
  if (denied) return denied;

  let groups: GroupRow[];
  let granted: { entitlement_group_id: string; permission_id: string }[];
  let allPermissions: PermissionRow[];
  try {
    ({ groups, granted, allPermissions } = await withTenantTx(async (tx) => ({
      groups: (
        await tx.query<GroupRow>(
          "select id, code, display_name, is_active from entitlement_groups order by code"
        )
      ).rows,
      // What each group grants, and every permission a new group may grant (TASK-220: the screen
      // names them, and creates a group with them).
      granted: (
        await tx.query<{ entitlement_group_id: string; permission_id: string }>(
          "select entitlement_group_id, permission_id from entitlement_permissions"
        )
      ).rows,
      allPermissions: (
        await tx.query<PermissionRow>(
          "select id, code, display_name, category from permissions order by category, code"
        )
      ).rows,
    })));
  } catch (error) {
    logger.error("Admin entitlements list failed", {
      error: error instanceof Error ? error.message : String(error),
      route: "api/admin/entitlements",
    });
    return internalError(error, { request, context: "Admin entitlements query failed" });
  }

  // This tenant's active holders per group; unreadable, they are unknown — null, never a 0 that
  // was not counted (TASK-220, SF-admin-055).
  const userCounts = new Map<string, number>();
  let counted = true;
  try {
    const { rows } = await withTenantTx((tx) =>
      tx.query<{ entitlement_group_id: string; n: number }>(
        `select entitlement_group_id, count(*)::int as n from user_entitlements
          where revoked_at is null
          group by entitlement_group_id`
      )
    );
    for (const r of rows) userCounts.set(r.entitlement_group_id, r.n);
  } catch (error) {
    counted = false;
    logger.warn("Admin entitlement holder counts unreadable", {
      error: error instanceof Error ? error.message : String(error),
      route: "api/admin/entitlements",
    });
  }

  // A permission's name is the catalog's, by its code, in the request's language (TASK-209).
  const locale = negotiateLocale(request.headers.get("accept-language"));
  const named = new Map(
    allPermissions.map((p): [string, ListedPermission] => [
      p.id,
      {
        code: p.code,
        displayName: permissionNameText(p.code, locale),
        category: p.category,
      },
    ])
  );
  const grants = new Map<string, ListedPermission[]>();
  for (const g of granted) {
    const perm = named.get(g.permission_id);
    if (!perm) continue;
    const list = grants.get(g.entitlement_group_id) ?? [];
    list.push(perm);
    grants.set(g.entitlement_group_id, list);
  }

  const result = groups.map((g) => ({
    id: g.id,
    code: g.code,
    displayName: g.display_name,
    isActive: g.is_active,
    userCount: counted ? (userCounts.get(g.id) ?? 0) : null,
    permissions: (grants.get(g.id) ?? []).sort(comparePermissions),
  }));

  return NextResponse.json({
    groups: result,
    availablePermissions: [...named.values()].sort(comparePermissions),
  });
}, GET_RESPONSE);

const PATCH_RESPONSE: ResponseSchema = {
  type: "object",
  properties: {
    held: {
      type: "boolean",
    },
    proposalId: {
      type: "string",
    },
    success: {
      type: "boolean",
    },
  },
};

export const PATCH = tenantRoute(async function PATCH(request: NextRequest) {
  const verified = await requireAdmin(request, "admin_manage_entitlements");
  if (verified.error) return verified.error;
  const { admin } = verified;

  const read = await readJsonBody(request, ENTITLEMENT_BODY_SCHEMA);
  if (!read.ok) return read.response;
  const body = read.body as { groupId?: unknown; isActive?: unknown };
  const { groupId, isActive } = body ?? {};

  if (typeof groupId !== "string" || !groupId || typeof isActive !== "boolean") {
    return apiError("request.missing_fields", {
      params: { fields: ["groupId", "isActive"] },
      request,
    });
  }

  // A group is shared by every tenant: only those who may change the catalog turn it on or off.
  if (!mayChangePlatformCatalog(admin)) {
    return apiError("admin.operator_only", { request });
  }

  // An active group grants its permissions to everyone who holds it, so turning one on or off
  // is granting or removing those permissions (TASK-145): the admin must hold every one.
  // An unread permission list is not an empty one: it stops the change (release review).
  let group: Awaited<ReturnType<typeof groupWithPermissions>>;
  try {
    group = await withOwnerTx("operator", (tx) =>
      groupWithPermissions(tx, groupId, false)
    );
  } catch (error) {
    logger.error("Entitlement group permissions unreadable", {
      route: "api/admin/entitlements",
      error: error instanceof Error ? error.message : String(error),
    });
    return apiError("service.unavailable", {
      params: { service: "entitlements" },
      request,
    });
  }
  if (!group) {
    return apiError("admin.target_not_found", {
      params: { target: "entitlement" },
      request,
    });
  }
  const refused = checkPermissionGrant(admin, group.permissions);
  if (refused) return apiError(refused.code, { params: refused.params, request });
  const groupIdChecked = group.id;

  // Under dual control (admin.dual_control_actions, set_entitlement_group_active) the change is
  // held for a second admin, as a role change is on the users page (review 7 M6: one admin alone
  // could turn on a group granting its permissions to everyone holding it). The hold runs the
  // same governed action when it is approved.
  if (await isDualControlledAction("set_entitlement_group_active")) {
    try {
      // Ended with the request (TASK-193) — unless held, when the hold's decision ends it.
      const outcome = await withTrajectory(
        {
          subject: { kind: "agent", id: COMMAND_BAR_ACTOR_ID },
          trigger: "admin-entitlements:set_entitlement_group_active",
          scopeType: "platform",
        },
        (trajectoryId) =>
          runCommandBarAction({
            tool: "set_entitlement_group_active",
            input: { group_id: groupIdChecked, is_active: isActive },
            admin,
            trajectoryId,
            stepIndex: 0,
          }),
        (o) =>
          o.kind === "ran" && (o.result.success || o.result.held) ? "completed" : "failed"
      );
      if (outcome.kind === "held") {
        return NextResponse.json(
          { success: false, held: true, proposalId: outcome.proposalId },
          { status: 202 }
        );
      }
      // Ran, but what it wrote is itself waiting for an approval: held, never success.
      if (outcome.result.held) {
        return NextResponse.json(
          {
            success: false,
            held: true,
            ...(outcome.result.proposalId
              ? { proposalId: outcome.result.proposalId }
              : {}),
          },
          { status: 202 }
        );
      }
      if (outcome.result.success) return NextResponse.json({ success: true });
      // Refused before it was held — no one else could approve it (TASK-203, N-24), say — as its
      // own coded answer; an uncoded failure as the service being unavailable.
      const { code, params } = outcome.result;
      return code && isErrorCode(code)
        ? apiError(code, { params: params ?? {}, request })
        : apiError("service.unavailable", {
            params: { service: "entitlements" },
            request,
          });
    } catch (err) {
      return internalError(err, { request, context: "Entitlement change hold failed" });
    }
  }

  return auditedResponse(
    {
      action: "admin_action",
      actorId: admin.userId,
      details: {
        type: "entitlement_toggle",
        groupId: group.id,
        code: group.code,
        isActive,
      },
    },
    async () => {
      let outcome: "changed" | "gone" | RoleRefusal;
      try {
        outcome = await withOwnerTx(
          "operator",
          async (tx): Promise<"changed" | "gone" | RoleRefusal> => {
            // The floor's lock before the group's row (one lock order: TASK-232, review R6-A M-1).
            await takeFloorLock(tx);
            // Locked and checked again: the permissions granted are the ones just checked.
            const now = await groupWithPermissions(tx, groupIdChecked, true);
            if (!now) return "gone";
            const refusedNow = checkPermissionGrant(admin, now.permissions);
            if (refusedNow) return refusedNow;
            const turn = async () => {
              await tx.query(
                "update entitlement_groups set is_active = $2 where id = $1::uuid",
                [now.id, isActive]
              );
              return "changed" as const;
            };
            // On or off, under the two-approver floor (TASK-232): turned off, its holders lose what
            // it grants; turned on, it can make approvers, so it takes the floor's lock too (R6).
            try {
              return await keepApproverFloor(
                tx,
                { affected: "all", how: "changes", scope: "deployment" },
                turn
              );
            } catch (err) {
              if (isFloorRefusal(err)) return approverFloorRefusal(err);
              throw err;
            }
          }
        );
      } catch (error) {
        // The audit record's reason is fixed text; the error's own is logged by internalError
        // (round 14, item 12).
        return {
          success: false,
          error: "admin.action_failed",
          response: internalError(error, {
            request,
            context: "Admin entitlements query failed",
          }),
        };
      }
      if (outcome === "gone") {
        return {
          success: false,
          error: "admin.target_not_found",
          response: apiError("admin.target_not_found", {
            params: { target: "entitlement" },
            request,
          }),
        };
      }
      if (outcome !== "changed") {
        return {
          success: false,
          error: outcome.code,
          response: apiError(outcome.code, { params: outcome.params, request }),
        };
      }
      // Holders' cached permissions change with the group.
      await clearPermissionsCache();
      return { success: true, response: NextResponse.json({ success: true }) };
    },
    () => apiError("service.unavailable", { params: { service: "audit" }, request })
  );
}, PATCH_RESPONSE);
