/**
 * __tests__/approver-floor-paths.test.ts — each path that can take an erasure approver away answers
 * the two-approver floor's refusal in its own coded words, nothing changed (TASK-232; the owner's
 * decision of 2026-11-21; review R3-B L-1, R3-A L-4)
 *
 * The guard is platform/admin/erasure-approvers.ts keepApproverFloor (and its advisory reading,
 * previewApproverFloor); here it refuses, and each path is held to its answer: the admin erasure
 * (said before anything runs, and a race lost in the erasure itself answered the same), a
 * catalog change (underApproverFloor), a role change's refusal (approverFloorRefusal, as the
 * Users screen, the command bar and the operators' "make admin" say it), a tenant's deletion, and
 * the operators' HTTP answer. The guard's own rules and the paths on Postgres:
 * __tests__/approver-floor.test.ts, __tests__/db/approver-floor.db.test.ts (self-deletion, admin
 * erasure through softDeleteUser, demotion, entitlement revoked, catalog change, tenant
 * suspended), platform/moderation/__tests__/sentinel.test.ts (an automatic suspension),
 * platform/auth/__tests__/email-verification.test.ts (a ban carried to an address).
 *
 * hostile:role the refusal is the same for every role; nothing runs after it
 * hostile:self n/a: the paths' own self rules are their tests'
 * hostile:store-down n/a: a refusal, not a failure
 * hostile:id-spelling n/a: the guard's (approver-floor.test.ts)
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));
jest.mock("@/platform/data", () =>
  require("@/__tests__/helpers/fake-data").fakeDataModule()
);
const mockFloor: { refuse: boolean; preview: unknown[] } = { refuse: true, preview: [] };
jest.mock("@/platform/admin/erasure-approvers", () => {
  const actual = jest.requireActual("@/platform/admin/erasure-approvers");
  return {
    ...actual,
    keepApproverFloor: async (
      _tx: unknown,
      _change: unknown,
      write: () => Promise<unknown>
    ) => {
      if (mockFloor.refuse)
        throw new actual.ApproverFloorRefused("t", 1, "with_operators");
      return write();
    },
    previewApproverFloor: async () =>
      mockFloor.preview.length > 0 ? mockFloor.preview.shift() : null,
  };
});
const mockPipeline = jest.fn();
jest.mock("@/platform/gdpr", () => ({
  ...jest.requireActual("@/platform/gdpr"),
  createPlatformPurgePipeline: () => ({
    execute: (...a: unknown[]) => mockPipeline(...a),
  }),
}));

import { NextRequest } from "next/server";
import { fakeData } from "@/__tests__/helpers/fake-data";
import { ApproverFloorRefused } from "@/platform/admin/erasure-approvers";
import {
  approverFloorRefusal,
  type VerifiedAdmin,
} from "@/platform/auth/role-governance";
import { underApproverFloor } from "@/app/api/admin/ai/handlers/shared";
import { handlePurgeUserData } from "@/app/api/admin/ai/handlers/purge";
import { decideTenantDeletion } from "@/platform/tenancy/admin";
import { operatorError } from "@/platform/tenancy/operator-http";
import { revokeEntitlement } from "@/platform/auth/entitlements";
import { logger } from "@/lib/logger";
import { renderMessage } from "@/platform/errors/messages";

const ADMIN: VerifiedAdmin = {
  userId: "aaaaaaaa-0000-4000-8000-000000000001",
  sub: "admin-sub",
  roleName: "super_admin",
  permissions: ["*"],
};
const TARGET = "bbbbbbbb-0000-4000-8000-000000000002";

beforeEach(() => {
  fakeData().reset();
  mockFloor.refuse = true;
  mockFloor.preview = [];
  mockPipeline.mockReset();
});

describe("the admin erasure (purge_user_data)", () => {
  const input = { userId: TARGET, reason: "user-request" };
  beforeEach(() => {
    fakeData().answer = (sql) =>
      /select role_id from users/.test(sql) ? [{ role_id: null }] : [];
  });

  it("said before anything runs: approvals.approver_floor with its count; no pipeline", async () => {
    mockFloor.preview = [new ApproverFloorRefused("t", 1, "tenant")];
    const r = await handlePurgeUserData(input, ADMIN);
    expect(r).toMatchObject({
      success: false,
      code: "approvals.approver_floor",
      params: { left: 1, counted: "tenant" },
    });
    expect(mockPipeline).not.toHaveBeenCalled();
  });

  it("a race lost in the erasure itself: the same refusal, with the guard's own numbers (R4-A Nit-2)", async () => {
    // The first reading allowed it; a fresh reading now would say otherwise — never asked.
    mockFloor.preview = [null, new ApproverFloorRefused("t", 1, "tenant")];
    mockPipeline.mockResolvedValue({
      status: "failed",
      steps: [
        {
          handler: "platform:account",
          success: false,
          deletedCount: 0,
          error: "approvals.approver_floor",
          refusal: {
            code: "approvals.approver_floor",
            params: { left: 0, counted: "with_operators", workspace: "another" },
          },
          durationMs: 1,
        },
      ],
    });
    const r = await handlePurgeUserData(input, ADMIN);
    expect(r).toMatchObject({
      code: "approvals.approver_floor",
      params: { left: 0, counted: "with_operators", workspace: "another" },
    });
    expect(mockFloor.preview).toHaveLength(1);
  });

  it("a dry run (it erases nothing) is never refused", async () => {
    mockFloor.preview = [new ApproverFloorRefused("t", 1, "tenant")];
    mockPipeline.mockResolvedValue({ status: "completed", steps: [] });
    const r = await handlePurgeUserData({ ...input, dryRun: true }, ADMIN);
    expect(r).toMatchObject({ success: true });
  });
});

describe("a catalog change (delete_role, assign_permissions, an entitlement group turned off)", () => {
  it("approvals.approver_floor with its params; the write's result never returned", async () => {
    const write = jest.fn(async () => ({ success: true as const }));
    const r = await underApproverFloor({ query: jest.fn() } as never, write);
    expect(r).toMatchObject({
      success: false,
      code: "approvals.approver_floor",
      params: { left: 1, counted: "with_operators" },
    });
    expect(write).not.toHaveBeenCalled();
  });
});

describe("a role change (the Users screen, change_user_role, make tenant admin)", () => {
  it("said as the role rule that refused: approvals.approver_floor, its numbers kept as numbers", () => {
    expect(approverFloorRefusal({ left: 0, counted: "tenant" })).toEqual({
      code: "approvals.approver_floor",
      params: { left: 0, counted: "tenant", workspace: "own" },
    });
    // Another workspace's case is named as such (R4-A Nit-3, R4-B N-5).
    expect(
      approverFloorRefusal({ left: 1, counted: "with_operators", workspace: "another" })
        .params
    ).toEqual({ left: 1, counted: "with_operators", workspace: "another" });
  });
});

describe("a tenant's deletion (and the operators' answer)", () => {
  it("approved: refused at the floor, the tenant left as it was, the request pending", async () => {
    const statements: string[] = [];
    fakeData().answer = (sql) => {
      statements.push(sql);
      if (/from tenant_lifecycle_requests where id/.test(sql))
        return [
          {
            id: "cccccccc-0000-4000-8000-000000000003",
            tenant_id: "dddddddd-0000-4000-8000-000000000004",
            requested_by: "eeeeeeee-0000-4000-8000-000000000005",
            reason: "closing",
            status: "pending",
            created_at: new Date(),
            expires_at: new Date(Date.now() + 86_400_000),
          },
        ];
      return [];
    };
    const r = await decideTenantDeletion(
      { userId: ADMIN.userId },
      "cccccccc-0000-4000-8000-000000000003",
      true,
      "approved"
    );
    expect(r).toMatchObject({
      ok: false,
      code: "approvals.approver_floor",
      params: { left: "1", counted: "with_operators" },
    });
    expect(statements.some((s) => /update tenants/.test(s))).toBe(false);
    expect(statements.some((s) => /update tenant_lifecycle_requests/.test(s))).toBe(
      false
    );
  });

  it("the operators' HTTP answer: 409 approvals.approver_floor, `left` a number", async () => {
    const res = operatorError(
      "approvals.approver_floor",
      { reason: "approver_floor", params: { left: "1", counted: "with_operators" } },
      new NextRequest("http://localhost/api/operator/tenants")
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; params: unknown; message: string };
    expect(body.code).toBe("approvals.approver_floor");
    expect(body.params).toEqual({ left: 1, counted: "with_operators", workspace: "own" });
    expect(body.message).toMatch(
      /^This would leave only one person counted among those who can approve deleting an account's data \(operators of other workspaces included\): that always takes two different people, and a permission to approve that expires is not counted\. Give a second person the permission to approve erasures, by a role or an entitlement with no end date, first\./
    );
  });
});

describe("the purge pipeline carries a handler's coded refusal (R4-A Nit-2)", () => {
  it("a refusal is an answer: its code and params kept, logged at info, no later handler started", async () => {
    const { PurgePipeline } = jest.requireActual("@/platform/gdpr/hard-purge");
    const { PurgeStepRefused } = jest.requireActual("@/platform/gdpr/types");
    const later = jest.fn(async () => 1);
    const pipeline = new PurgePipeline({ continueOnError: true });
    pipeline.register({
      name: "platform:account",
      priority: 10,
      execute: async () => {
        throw new PurgeStepRefused("approvals.approver_floor", {
          left: 0,
          counted: "tenant",
          workspace: "own",
        });
      },
    });
    pipeline.register({ name: "app:later", priority: 20, execute: later });
    const result = await pipeline.execute({
      userId: TARGET,
      requestedBy: ADMIN.userId,
      reason: "user-request",
      dryRun: false,
    });
    expect(result.steps[0]).toMatchObject({
      handler: "platform:account",
      success: false,
      refusal: {
        code: "approvals.approver_floor",
        params: { left: 0, counted: "tenant", workspace: "own" },
      },
    });
    expect(later).not.toHaveBeenCalled();
  });

  it("the account's handler: an erasure refused at the floor is that coded refusal, with its numbers", async () => {
    let handler: { execute: (u: string, d: boolean) => Promise<number> } | undefined;
    jest.isolateModules(() => {
      jest.doMock("@/platform/auth/gdpr-deletion", () => ({
        // The one call (TASK-231): refused where it closes the account, nothing recorded.
        eraseAccount: async () => ({
          closed: {
            success: false,
            errors: ["users: refused: last erasure approvers"],
            floor: { left: 1, counted: "tenant", workspace: "own" },
          },
          recorded: false,
          purged: false,
          mentionsErased: false,
          pending: [],
        }),
      }));
      const { AccountErasureHandler } = jest.requireActual(
        "@/platform/gdpr/account-erasure"
      );
      handler = new AccountErasureHandler(ADMIN.userId);
    });
    await expect(handler!.execute(TARGET, false)).rejects.toMatchObject({
      name: "PurgeStepRefused",
      code: "approvals.approver_floor",
      params: { left: 1, counted: "tenant", workspace: "own" },
    });
  });
});

describe("an entitlement revoked at the floor (R4-A Nit-1)", () => {
  it("an answer, not a failure: logged at info, no entitlement_revoked record, nothing revoked", async () => {
    jest.clearAllMocks();
    const statements: string[] = [];
    fakeData().answer = (sql) => {
      statements.push(sql);
      return [];
    };
    const r = await revokeEntitlement({
      userId: TARGET,
      entitlementGroupId: "ffffffff-0000-4000-8000-000000000006",
      revokedBy: ADMIN,
    });
    expect(r).toEqual({ success: false, error: "approvals.approver_floor" });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Entitlement not revoked: the two-approver floor",
      expect.objectContaining({ error: "approvals.approver_floor" })
    );
    expect(fakeData().audit).toEqual([]);
    expect(statements.some((s) => /insert into audit_log/.test(s))).toBe(false);
    expect(statements.some((s) => /update user_entitlements/.test(s))).toBe(false);
  });
});

describe("the refusal's words (R4-B N-5, R4-A Nit-3)", () => {
  it("no one left: two people need the permission; one left: one more; another workspace named", () => {
    expect(
      renderMessage("errors.account.delete_last_approver", {
        left: 0,
        counted: "tenant",
        workspace: "own",
      })
    ).toMatch(
      /no one counted among those who can approve .* Give two other people the permission to approve erasures, by a role or an entitlement with no end date, first/
    );
    expect(
      renderMessage("errors.approvals.approver_floor", {
        left: 1,
        counted: "tenant",
        workspace: "another",
      })
    ).toMatch(
      /^This would leave only one person counted among those who can approve deleting an account's data in another workspace: .* Give a second person the permission to approve erasures, by a role or an entitlement with no end date, first\./
    );
  });
});
