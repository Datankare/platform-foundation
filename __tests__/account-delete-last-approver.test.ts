/**
 * __tests__/account-delete-last-approver.test.ts — an account's own deletion never leaves an
 * erasure without its two approvers (TASK-232, review R2-B L-8)
 *
 * Dual control is strict (the owner's decision, 2026-11-07): an erasure needs two different
 * people who hold admin_purge_user_data and the admin area — the requester and a different
 * approver; nobody approves the erasure of their own account. A super admin deleting their own
 * account could leave one such person, and no erasure could then be approved (a single sign-on
 * member's request among them, under GDPR's one-month clock). POST /api/account/delete refuses
 * that with `account.delete_last_approver` (409, said in the dialog, with how many would remain)
 * before any proof is asked; a single sign-on request is recorded all the same, marked for a
 * hand-over (review R3-B L-3); the erasure decides again under the floor's lock
 * (platform/admin/erasure-approvers.ts keepApproverFloor, in softDeleteUser). The guard, its lock
 * and every other path are proved on Postgres in __tests__/db/approver-floor.db.test.ts and unit by
 * unit in __tests__/approver-floor.test.ts.
 *
 * hostile:role an account that is not an approver is never refused here; one holding only one
 *   of the two permissions is not an approver; a suspended or deleted holder is not counted
 * hostile:self the leaving account is never counted among those left, by its id in any spelling
 *   or by its subject
 * hostile:store-down who could approve cannot be read: 503, nothing asked, nothing deleted
 * hostile:id-spelling the leaving account named in another case of its id is still itself
 */

import { NextRequest } from "next/server";

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));
jest.mock("@/platform/auth/permissions-cache", () =>
  require("@/__tests__/helpers/test-identities").mockPermissionsCache()
);
jest.mock("@/platform/rate-limit", () =>
  require("@/__tests__/helpers/test-identities").mockRateLimit()
);
jest.mock("@/platform/data", () =>
  require("@/__tests__/helpers/fake-data").fakeDataModule()
);
const mockActor: { method: string } = { method: "password" };
jest.mock("@/platform/auth/middleware", () => {
  const actual = jest.requireActual("@/platform/auth/middleware");
  const { apiError } = jest.requireActual("@/platform/errors");
  const ids = jest.requireActual("@/__tests__/helpers/test-identities");
  return {
    ...actual,
    requireActor: jest.fn(async (request: NextRequest) => {
      const cookie = request.headers.get("cookie") ?? "";
      const identity = Object.values(
        ids.CALLERS as Record<string, { sub: string; userId: string }>
      ).find((c) => cookie.includes(`${ids.TEST_CALLER_COOKIE}=${c.sub}`));
      if (!identity) return { error: apiError("auth.required", { request }) };
      return {
        actor: {
          kind: "user",
          id: identity.userId,
          tenantId: "t",
          user: { sub: identity.sub, email: "ann@x.com" },
        },
        session: { method: mockActor.method },
      };
    }),
  };
});
const mockTenant: { mode: "single" | "shared" } = { mode: "single" };
jest.mock("@/platform/tenancy/context", () => {
  const actual = jest.requireActual("@/platform/tenancy/context");
  return {
    ...actual,
    peekTenant: () => ({
      tenantId: "00000000-0000-4000-8000-000000000001",
      mode: mockTenant.mode,
    }),
  };
});
const mockSoftDelete = jest.fn();
jest.mock("@/platform/auth/gdpr-deletion", () => ({
  // One call (TASK-231): the close's answer is what the route reads.
  eraseAccount: async (...a: unknown[]) => ({
    closed: await mockSoftDelete(...a),
    recorded: true,
    purged: true,
    mentionsErased: true,
    pending: [],
  }),
}));
const mockConfirm = jest.fn();
jest.mock("@/platform/auth/config", () => ({
  getAuthProvider: () => ({
    deleteUser: jest.fn(),
    confirmCurrentFactor: (...a: unknown[]) => mockConfirm(...a),
  }),
  hasAuthProvider: () => true,
  registerAuthProvider: jest.fn(),
}));
jest.mock("@/platform/auth/auth-init", () => ({ initAuth: jest.fn() }));
const mockAlert = jest.fn();
jest.mock("@/platform/observability/alert", () => ({
  raiseAlert: (...a: unknown[]) => mockAlert(...a),
}));
const mockProvision = jest.fn();
jest.mock("@/platform/auth/user-provisioning", () => ({
  ...jest.requireActual("@/platform/auth/user-provisioning"),
  provisionAccount: (...args: unknown[]) => mockProvision(...args),
}));

import { POST } from "@/app/api/account/delete/route";
import { CALLERS, authAs } from "@/__tests__/helpers/test-identities";
import { fakeData, type FakeStaffRow } from "@/__tests__/helpers/fake-data";
import {
  ERASURE_APPROVER_PERMISSIONS,
  LAST_ERASURE_APPROVERS,
  floorState,
  previewApproverFloor,
  without,
} from "@/platform/admin/erasure-approvers";
import { refusedErasure } from "@/platform/auth/erasure-refusal";
import { ADMIN_TOOL_PERMISSIONS } from "@/app/api/admin/ai/tool-permissions";
import { ADMIN_ACCESS } from "@/platform/admin/eligible-approvers";

const TENANT = "00000000-0000-4000-8000-000000000001";
const ME = CALLERS.free;

const staff = (over: Partial<FakeStaffRow> & { id: string }): FakeStaffRow => ({
  tenant_id: TENANT,
  sub: `${over.id}-sub`,
  email: `${over.id}@example.test`,
  role_name: "super_admin",
  permissions: ["*"],
  ...over,
});
/** The account deleting itself, as staff. */
const me = (over: Partial<FakeStaffRow> = {}) =>
  staff({ id: ME.userId, sub: ME.sub, email: "ann@x.com", ...over });
const other = (n: number, over: Partial<FakeStaffRow> = {}) =>
  staff({ id: `b0b0b0b0-0000-4000-8000-00000000000${n}`, ...over });

const send = (
  body: unknown = { confirm: "ann@x.com", password: "pw", currentCode: "123456" }
) =>
  POST(
    new NextRequest("http://localhost/api/account/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authAs("free") },
      body: JSON.stringify(body),
    })
  );

async function refusal(res: Response) {
  return { status: res.status, code: ((await res.json()) as { code: string }).code };
}

beforeEach(() => {
  jest.clearAllMocks();
  fakeData().reset();
  // The account lookup the route's storeOwnAccount makes: the session's own account.
  fakeData().answer = (sql) =>
    /from users where cognito_sub/.test(sql)
      ? [
          {
            id: ME.userId,
            cognito_sub: ME.sub,
            email: "ann@x.com",
            email_verified: true,
            account_status: "active",
            deleted: false,
          },
        ]
      : [];
  mockActor.method = "password";
  mockTenant.mode = "single";
  mockSoftDelete.mockResolvedValue({ success: true, errors: [], externalPending: [] });
  mockConfirm.mockResolvedValue({ success: true });
  mockProvision.mockResolvedValue({ outcome: "existing", accountId: ME.userId });
});

describe("the rule: an approver's deletion that would leave fewer than two is refused", () => {
  it("one of exactly two approvers: 409 account.delete_last_approver, before any proof; nothing deleted", async () => {
    fakeData().approvers = [me(), other(1)];
    const res = await send();
    const body = (await res.json()) as { code: string; params: unknown; message: string };
    expect(res.status).toBe(409);
    expect(body.code).toBe("account.delete_last_approver");
    expect(body.params).toEqual({ left: 1, counted: "tenant", workspace: "own" });
    expect(body.message).toMatch(/^Deleting your account would leave only one person/);
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("the only approver: refused, said as no one left (review R3-A Nit-3, R3-B N-5)", async () => {
    fakeData().approvers = [me()];
    const body = (await (await send()).json()) as { params: unknown; message: string };
    expect(body.params).toEqual({ left: 0, counted: "tenant", workspace: "own" });
    expect(body.message).toMatch(/^Deleting your account would leave no one/);
    expect(body.message).not.toMatch(/one of the last two/);
  });

  it("one of three: deleted, the erasure guarded where it closes the account", async () => {
    fakeData().approvers = [me(), other(1), other(2)];
    const res = await send();
    expect(res.status).toBe(200);
    // The erasure decides again under the floor's lock (softDeleteUser always applies it).
    expect(mockSoftDelete).toHaveBeenCalledWith(ME.userId, ME.userId);
  });

  it("a single sign-on approver's request is recorded and alerted all the same, marked for a hand-over (review R3-B L-3)", async () => {
    mockActor.method = "sso";
    fakeData().approvers = [me(), other(1)];
    const res = await send({ confirm: "ann@x.com" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ requested: true, handover: true });
    expect(fakeData().audit).toEqual([
      expect.objectContaining({
        action: "account_deletion_requested",
        details: { via: "single_sign_on", handover: true },
      }),
    ]);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toMatchObject({
      name: "account.deletion_requested",
      tags: { handover: "true" },
    });
    // The hand-over said to staff: no end date, two when no one else holds it (R6-B L-4).
    expect(mockAlert.mock.calls[0][0].message).toMatch(/with no end date/);
    expect(mockAlert.mock.calls[0][0].message).toMatch(/two when no one else holds it/);
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("an approver's hand-over request is alerted even with a request already in the window — the 24-hour rule never silences it (review R10-A L-1)", async () => {
    mockActor.method = "sso";
    fakeData().approvers = [me(), other(1)];
    const account = fakeData().answer;
    // One request of this account already recorded in the last 24 hours (as a member before a
    // promotion, say): a repeat that is not a hand-over is recorded and not alerted.
    fakeData().answer = (sql, values) =>
      /from audit_log/.test(sql) ? [{ n: 1 }] : account(sql, values);
    const res = await send({ confirm: "ann@x.com" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ requested: true, handover: true });
    expect(
      fakeData().statements.some((s) => /account_deletion_requested/.test(s.sql))
    ).toBe(true);
    expect(fakeData().audit).toEqual([
      expect.objectContaining({
        action: "account_deletion_requested",
        details: { via: "single_sign_on", handover: true },
      }),
    ]);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toMatchObject({
      name: "account.deletion_requested",
      tags: { handover: "true" },
    });
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("the hand-over's words say what to give and to how many: no end date, two people when no one else has it (R6-B L-4)", () => {
    // What the approver is shown (screens.account.data.delete_requested_handover) and the staff's
    // alert: an expiring permission is not counted, and no one else holding it needs two.
    const en = jest.requireActual("@/messages/en.json") as unknown as {
      screens: { account: { data: Record<string, string> } };
    };
    const shown = en.screens.account.data.delete_requested_handover;
    expect(shown).toMatch(/with no end date/);
    expect(shown).toMatch(/two when no one else has it/);
  });

  it("an account that is not an approver is never refused here, even with one approver left [hostile:role]", async () => {
    fakeData().approvers = [
      me({ role_name: "member", permissions: ["can_access_admin"] }),
      other(1),
    ];
    expect((await send()).status).toBe(200);
  });

  it.each([
    ["admin_purge_user_data without the admin area", ["admin_purge_user_data"]],
    [
      "the admin area without admin_purge_user_data",
      ["can_access_admin", "admin_manage_users"],
    ],
  ])(
    "an account holding %s is not an approver: not refused [hostile:role]",
    async (_l, permissions) => {
      fakeData().approvers = [me({ role_name: "admin", permissions }), other(1)];
      expect((await send()).status).toBe(200);
    }
  );

  it("an approver holding the two permissions by name (not *) counts as one", async () => {
    fakeData().approvers = [
      me({
        role_name: "safety_approver",
        permissions: [...ERASURE_APPROVER_PERMISSIONS],
      }),
      other(1),
    ];
    expect((await refusal(await send())).code).toBe("account.delete_last_approver");
  });

  it("the erasure approver's permissions are the command bar's purge_user_data approval's", () => {
    expect([...ERASURE_APPROVER_PERMISSIONS]).toEqual([
      ADMIN_TOOL_PERMISSIONS.purge_user_data,
      ADMIN_ACCESS,
    ]);
  });

  it("an account that is gone or suspended is not in the staff read (the eligible-approvers statement filters it): only those it returns count", async () => {
    // The statement returns accounts in good standing only (proved on Postgres); here the other
    // super admin is suspended, so it is not returned: one approver, refused.
    fakeData().approvers = [me()];
    expect((await refusal(await send())).code).toBe("account.delete_last_approver");
  });
});

describe("who is the leaving account", () => {
  const read = (rows: FakeStaffRow[]) => floorState(rows.map(toStaff));
  it("named by its id in upper case: still itself, never counted among those left [hostile:id-spelling]", () => {
    const state = read([me(), other(1)]);
    expect(
      without(state.approvers, [ME.userId.toUpperCase()]).map((a) => a.userId)
    ).toEqual([other(1).id]);
  });

  it("named only by its subject: still itself, never counted among those left [hostile:self]", () => {
    const state = read([me(), other(1)]);
    expect(without(state.approvers, [ME.sub])).toHaveLength(1);
  });

  it("not among the approvers: no refusal (its going changes nothing)", async () => {
    fakeData().approvers = [other(1), other(2)];
    const tx = {
      // The staff read as Postgres answers it: what is held with no end date included (R7).
      query: jest.fn(async () => ({
        rows: (fakeData().approvers as FakeStaffRow[]).map((r) => ({
          ...r,
          floor_approver:
            r.permissions.includes("*") ||
            (r.permissions.includes("admin_purge_user_data") &&
              r.permissions.includes("can_access_admin")),
          floor_operator: r.permissions.includes("*"),
        })),
        rowCount: 2,
      })),
    };
    expect(await previewApproverFloor(tx as never, [ME.userId])).toBeNull();
  });
});

describe("a shared deployment: other tenants' operators may decide this tenant's erasure", () => {
  it("one approver left here, and an operator elsewhere: not refused", async () => {
    mockTenant.mode = "shared";
    fakeData().approvers = [
      me(),
      other(1),
      staff({
        id: "c0c0c0c0-0000-4000-8000-000000000001",
        tenant_id: "00000000-0000-4000-8000-000000000002",
        permissions: [...ERASURE_APPROVER_PERMISSIONS, "platform_operate"],
      }),
    ];
    expect((await send()).status).toBe(200);
  });

  it("another tenant's staff who is not an operator does not count: refused", async () => {
    mockTenant.mode = "shared";
    fakeData().approvers = [
      me(),
      other(1),
      staff({
        id: "c0c0c0c0-0000-4000-8000-000000000002",
        tenant_id: "00000000-0000-4000-8000-000000000002",
        permissions: [...ERASURE_APPROVER_PERMISSIONS],
      }),
    ];
    expect((await refusal(await send())).code).toBe("account.delete_last_approver");
  });
});

describe("the second check, where the account is closed", () => {
  it("another approver's deletion went first: the erasure refuses at the floor, answered as the same 409 with its count — logged as information, not an error (review R3-A Nit-2)", async () => {
    fakeData().approvers = [me(), other(1), other(2)];
    mockSoftDelete.mockResolvedValue({
      success: false,
      errors: [refusedErasure(LAST_ERASURE_APPROVERS)],
      floor: { left: 1, counted: "tenant" },
    });
    const res = await send();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { params: unknown }).params).toEqual({
      left: 1,
      counted: "tenant",
    });
    const { logger } = jest.requireMock<{
      logger: { error: jest.Mock; info: jest.Mock };
    }>("@/lib/logger");
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringMatching(/two-approver floor/),
      expect.objectContaining({ left: 1 })
    );
  });
});

describe("who could approve cannot be read [hostile:store-down]", () => {
  it("503 (accounts), logged; nothing asked, nothing deleted", async () => {
    fakeData().approvers = "fail";
    const res = await send();
    expect(await refusal(res)).toEqual({ status: 503, code: "service.unavailable" });
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });
});

function toStaff(row: FakeStaffRow) {
  return {
    userId: row.id,
    tenantId: row.tenant_id,
    sub: row.sub ?? "",
    email: row.email,
    roleName: row.role_name ?? "unknown",
    permissions: row.permissions,
    // Held with no end date, as the fake staff read answers (helpers/fake-data.ts).
    // The staff read's flags, as the fake read answers them (helpers/fake-data.ts).
    floor: {
      approver:
        row.floor_approver ??
        (row.permissions.includes("*") ||
          (row.permissions.includes("admin_purge_user_data") &&
            row.permissions.includes("can_access_admin"))),
      operator:
        row.floor_operator ??
        (row.permissions.includes("*") || row.permissions.includes("platform_operate")),
    },
  };
}
