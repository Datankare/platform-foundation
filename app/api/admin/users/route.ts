/**
 * app/api/admin/users/route.ts — Admin user management
 *
 * GET: List users — filtered, sorted and paged on the server (TASK-185); searched through
 *      POST /api/admin/users/search (./search/route.ts), which reads the same parameters from its
 *      body (TASK-215, audit A-17: a search text in a URL is kept by every proxy and access log)
 * PATCH: Update user role
 *
 * Users are the tenant's own data (ADR-053 D5): both run in the tenant's transaction, so a
 * tenant's administrator lists and changes only that tenant's users. The roles are the shared
 * catalog; assigning one to a user is a tenant change, under the role rules.
 *
 * GET ?sort=created|last_sign_in&dir=desc|asc&limit=&offset=
 *     &role=&status=&signed_in_within_days=&created_within_days= →
 *   (`q` or `text` in the URL: refused, request.field_not_accepted — POST …/search takes them)
 *   { users: [{ id, email, displayName, roleId, roleName, roleDisplayName, status, statusUntil,
 *               emailVerified, createdAt, lastSignInAt, entitlements: [{ code, name, expiresAt }] }],
 *     roles: [{ id, name, displayName }],
 *     page: { limit, offset, hasMore, sort, dir, total, totalCapped } }
 *
 *   - search (`q`): a substring of the address or the display name, a bound parameter matched as
 *     text — never filter syntax built from input (audit B-16); likeTerm escapes the LIKE
 *     metacharacters (`john_doe` finds john_doe, not johnXdoe), drops control characters and
 *     bounds the term to 100 characters. Not indexed: as the request role, under row-level
 *     security, `ilike` (not leakproof) is applied after the tenant policy, so a search reads the
 *     tenant's accounts (users_tenant_idx) — bounded by the statement timeout
 *     (DATABASE_STATEMENT_TIMEOUT_MS), the page size and the offset cap (900 with a search);
 *   - sort and direction: one of four fixed statements, chosen by name — an unknown name is
 *     refused (request.invalid_value), never written into SQL. Each is served by one index of
 *     migration 056, read forwards or backwards: the ascending orders break ties by `id desc` so
 *     the backward scan needs no sort;
 *   - filters (TASK-190 — one list, not two): the command bar's users-search filters, so the
 *     Users screen applies a search's filters to this list instead of drawing a second table.
 *     Each is checked by the search's own check (app/api/admin/ai/search-filters.ts
 *     parseUserListFilters): role ≤64 characters, matched on the role's name or display name in
 *     any case; status one of the standings; day windows 1–3650; text ≤100 characters, escaped by
 *     likeTerm as the search's. A bad value, or a filter given twice, is refused
 *     (request.invalid_value). Bound parameters only; the same bounded scan as a search;
 *   - paging: at most 100 a page, an offset of at most 10,000 (900 with a search or a filter); one row more is
 *     read to say whether there is a next page;
 *   - total (TASK-216, SF-admin-041 — the pager read "1–25" with no total): how many accounts
 *     match the search and the filters, counted in the same transaction by one statement with
 *     the list's own conditions. Bounded: at most USER_COUNT_CAP + 1 rows are counted, so a very
 *     large tenant's count costs no more than that scan — `totalCapped: true` then, and `total`
 *     is the cap ("more than 10,000"). Under the same statement timeout as the list;
 *   - status: the account's standing as the status guard reads it — an expired restriction or
 *     suspension is "active" — or "deleted" for an account erased and awaiting its purge;
 *   - email: NULL for an account whose address was never recorded — it is recorded from a
 *     trusted, verified claim at a later sign-in (TASK-185); an account that signs in through a
 *     provider that is not allow-listed, or does not verify the address, keeps NULL.
 *     lastSignInAt: users.last_login_at, NULL when no sign-in was recorded — the screen tells the
 *     two apart;
 *   - entitlements: the page's accounts' current grants — unrevoked, unexpired, of an active
 *     group, as platform/auth/entitlements.ts counts them (one bounded query for the page).
 *
 * What it does not show, and why: whether an authenticator is enrolled (the platform does not
 * record it — users.mfa_enabled is never written; the identity provider holds it), and whether an
 * identity belongs to a previous identity pool (users.cognito_sub does not say which pool issued
 * it; only the pool can answer, with operator credentials).
 */

import { endSubjectSessions } from "@/platform/auth/session-revocation";
import { NextRequest, NextResponse } from "next/server";
import { withTenantTx } from "@/platform/data";
import { adminGuard, requireAdmin } from "@/platform/auth/admin-guard";
import {
  approverFloorRefusal,
  checkRoleAssignment,
  type RoleRefusal,
} from "@/platform/auth/role-governance";
import { assignUserRole } from "@/platform/auth/role-assignment";
import { findRole, findUser } from "@/platform/auth/role-lookup";
import { auditedResponse } from "@/platform/auth/audit";
import { invalidatePermissions } from "@/platform/auth/permissions-cache";
import { logger } from "@/lib/logger";
import {
  apiError,
  internalError,
  readJsonBody,
  type InputSchemaNode,
  isErrorCode,
} from "@/platform/errors";
import { tenantRoute } from "@/platform/tenancy/route";
import {
  COMMAND_BAR_ACTOR_ID,
  isDualControlledAction,
  runCommandBarAction,
} from "@/app/api/admin/ai/command-bar";
import { withTrajectory } from "@/platform/agents/trajectory-closure";
import { listUsers } from "@/app/api/admin/users/list-users";
import type { ResponseSchema } from "@/platform/errors/response-schema";

/** The body this route reads (TASK-203, N-31): read against its schema — any other key refused. */
const ROLE_CHANGE_BODY_SCHEMA: InputSchemaNode = {
  type: "object",
  properties: {
    userId: { type: "string" },
    roleId: { type: "string" },
  },
};

const GET_RESPONSE: ResponseSchema = {
  type: "object",
  properties: {
    page: {
      type: "object",
      properties: {
        dir: {
          type: "string",
        },
        hasMore: {
          type: "boolean",
        },
        limit: {
          type: "number",
        },
        offset: {
          type: "number",
        },
        sort: {
          type: "string",
        },
        total: {
          type: "number",
        },
        totalCapped: {
          type: "boolean",
        },
      },
    },
    roles: {
      type: "array",
      items: {
        type: "object",
        properties: {
          displayName: {
            type: "string",
          },
          id: {
            type: "string",
          },
          name: {
            type: "string",
          },
        },
      },
    },
    users: {
      type: "array",
      items: {
        type: "object",
        properties: {
          createdAt: {
            type: "string",
          },
          displayName: {
            type: ["null", "string"],
          },
          email: {
            type: ["null", "string"],
          },
          emailVerified: {
            type: "boolean",
          },
          entitlements: {
            type: "array",
            items: {
              type: "object",
              properties: {
                code: {
                  type: "string",
                },
                expiresAt: {
                  type: "null",
                },
                name: {
                  type: "string",
                },
              },
            },
          },
          id: {
            type: "string",
          },
          isDeleted: {
            type: "boolean",
          },
          lastSignInAt: {
            type: ["null", "string"],
          },
          roleDisplayName: {
            type: "string",
          },
          roleId: {
            type: "string",
          },
          roleName: {
            type: "string",
          },
          status: {
            type: "string",
          },
          statusUntil: {
            type: ["null", "string"],
          },
        },
      },
    },
  },
};

export const GET = tenantRoute(async function GET(request: NextRequest) {
  const denied = await adminGuard(request, "admin_manage_users");
  if (denied) return denied;

  const params = new URL(request.url).searchParams;
  // TASK-215 (audit A-17): what an administrator types in the search box — part of an address or
  // a name — never travels in a URL, where proxies and access logs keep it. It is sent in a body,
  // to POST /api/admin/users/search; here a search text is refused, never read.
  for (const name of ["q", "text"] as const) {
    if (params.has(name))
      return apiError("request.field_not_accepted", { params: { field: name }, request });
  }
  return listUsers(request, params);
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
  const verified = await requireAdmin(request, "admin_manage_users");
  if (verified.error) return verified.error;
  const { admin } = verified;

  const read = await readJsonBody(request, ROLE_CHANGE_BODY_SCHEMA);
  if (!read.ok) return read.response;
  const body = read.body as { userId?: unknown; roleId?: unknown };
  const { userId, roleId } = body ?? {};

  if (typeof userId !== "string" || typeof roleId !== "string" || !userId || !roleId) {
    return apiError("request.missing_fields", {
      params: { fields: ["userId", "roleId"] },
      request,
    });
  }

  // TASK-145: the role rules apply before any change — no self-change, no protected role, no
  // granting or removing permissions the admin does not hold.
  // A lookup that cannot be answered stops the change (503) — an unread role would otherwise
  // pass the rules as a role with no permissions (release review, Sprint 7X).
  let target: Awaited<ReturnType<typeof findUser>>;
  let newRole: Awaited<ReturnType<typeof findRole>>;
  let currentRole: Awaited<ReturnType<typeof findRole>> = null;
  try {
    ({ target, newRole, currentRole } = await withTenantTx(async (tx) => {
      const user = await findUser(tx, userId);
      return {
        target: user,
        newRole: await findRole(tx, { id: roleId }),
        currentRole: user?.roleId ? await findRole(tx, { id: user.roleId }) : null,
      };
    }));
  } catch (err) {
    logger.error("Role change lookup failed", {
      route: "api/admin/users",
      error: err instanceof Error ? err.message : String(err),
    });
    return apiError("service.unavailable", { params: { service: "roles" }, request });
  }
  if (!target) {
    return apiError("admin.target_not_found", { params: { target: "user" }, request });
  }
  if (!newRole) {
    return apiError("admin.target_not_found", { params: { target: "role" }, request });
  }
  // A user whose current role cannot be found is not changed: the protected-role rule could
  // not be applied to it.
  if (target.roleId && !currentRole) {
    return apiError("admin.target_not_found", { params: { target: "role" }, request });
  }
  const refused = checkRoleAssignment(admin, target.id, newRole, currentRole);
  if (refused) return apiError(refused.code, { params: refused.params, request });

  // A role change under dual control (admin.dual_control_actions, change_user_role) is held for
  // a second admin here as in the command bar — this page is not the weaker second path
  // (audit X-10). The hold runs the same governed action when it is approved.
  if (await isDualControlledAction("change_user_role")) {
    try {
      // Ended with the request (TASK-193) — unless held, when the hold's decision ends it.
      const outcome = await withTrajectory(
        {
          subject: { kind: "agent", id: COMMAND_BAR_ACTOR_ID },
          trigger: "admin-users:change_user_role",
          scopeType: "platform",
        },
        (trajectoryId) =>
          runCommandBarAction({
            tool: "change_user_role",
            input: { user_identifier: target.id, new_role: newRole.name },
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
        : apiError("service.unavailable", { params: { service: "roles" }, request });
    } catch (err) {
      return internalError(err, { request, context: "Role change hold failed" });
    }
  }

  return auditedResponse(
    {
      action: "role_changed",
      actorId: admin.userId,
      targetId: target.id,
      details: {
        oldRoleId: currentRole?.id ?? null,
        oldRole: currentRole?.name ?? null,
        newRoleId: newRole.id,
        newRole: newRole.name,
      },
    },
    async () => {
      // The user is locked and the rules applied again to what the update changes.
      let outcome: "changed" | "gone" | RoleRefusal;
      try {
        outcome = await withTenantTx(
          async (tx): Promise<"changed" | "gone" | RoleRefusal> => {
            // The one role writer (platform/auth/role-assignment.ts, audit C-5): the user
            // locked, the rules applied to what the update changes.
            const now = await assignUserRole(tx, admin, target.id, { id: newRole.id });
            // "stale" only answers a held change's expected role, which this does not pass.
            if (now.kind === "not_found" || now.kind === "stale") return "gone";
            if (now.kind === "refused") return now.refusal;
            // The two-approver floor (TASK-232): it would leave fewer than two who approve
            // erasures.
            if (now.kind === "approver_floor") return approverFloorRefusal(now);
            return "changed";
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
            context: "Admin users query failed",
          }),
        };
      }
      if (outcome === "gone") {
        return {
          success: false,
          error: "admin.target_not_found",
          response: apiError("admin.target_not_found", {
            params: { target: "user" },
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
      if (target.cognitoSub) await invalidatePermissions(target.cognitoSub);
      // A session opened under the old role does not carry on under the new one (ADR-057 D6).
      await endSubjectSessions(target.cognitoSub, "role_changed");
      return { success: true, response: NextResponse.json({ success: true }) };
    },
    () => apiError("service.unavailable", { params: { service: "audit" }, request })
  );
}, PATCH_RESPONSE);
