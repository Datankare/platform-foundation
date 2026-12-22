/**
 * __tests__/account-data-rights.test.ts — A user's own export and erasure (GDPR Articles 15 and
 * 17; audit X-15, RR-23)
 *
 * GET /api/account/export and POST /api/account/delete did not exist: erasure was an admin purge
 * only, and no route exported anything. Hostile cases: anonymous and guest callers, a role
 * without the permission, a missing or wrong confirmation, a malformed body, a partial export
 * (refused whole), an audit outage, an account already erased, an identity provider that fails.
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
// requireActor: the test callers (a guest token is refused by the real route option).
jest.mock("@/platform/auth/middleware", () => {
  const actual = jest.requireActual("@/platform/auth/middleware");
  const { apiError } = jest.requireActual("@/platform/errors");
  const ids = jest.requireActual("@/__tests__/helpers/test-identities");
  return {
    ...actual,
    requireActor: jest.fn(async (request: NextRequest) => {
      // The test callers' own cookie (helpers/test-identities.ts): a guest, or a caller's subject.
      const cookie = request.headers.get("cookie") ?? "";
      if (cookie.includes("test_guest=1")) {
        return { error: apiError("auth.sign_in_required", { request }) };
      }
      const name = Object.values(ids.CALLERS as Record<string, { sub: string }>).find(
        (c) => cookie.includes(`${ids.TEST_CALLER_COOKIE}=${c.sub}`)
      );
      if (!name) return { error: apiError("auth.required", { request }) };
      const identity = name as { sub: string; userId: string };
      return {
        actor: {
          kind: "user",
          id: identity.userId,
          tenantId: "t",
          user: { sub: identity.sub, email: "x@test" },
        },
        // How the session signed in (TASK-232: the deletion's path is the session's).
        session: { method: "password" },
      };
    }),
  };
});
const mockExport = jest.fn();
jest.mock("@/platform/auth/data-export", () => ({
  EXPORT_TOO_LARGE: "export.too_large",
  exportUserData: (...a: unknown[]) => mockExport(...a),
}));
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
const mockDeleteIdentity = jest.fn();
jest.mock("@/platform/auth/config", () => ({
  getAuthProvider: () => ({
    deleteUser: mockDeleteIdentity,
    // The deletion's step-up (TASK-232): the provider confirms the password.
    confirmCurrentFactor: async () => ({ success: true }),
  }),
  hasAuthProvider: () => true,
  registerAuthProvider: jest.fn(),
}));
jest.mock("@/platform/auth/auth-init", () => ({ initAuth: jest.fn() }));
const mockProvision = jest.fn();
jest.mock("@/platform/auth/user-provisioning", () => ({
  ...jest.requireActual("@/platform/auth/user-provisioning"),
  provisionAccount: (...args: unknown[]) => mockProvision(...args),
}));

import { GET as exportGET } from "@/app/api/account/export/route";
import { POST as deletePOST } from "@/app/api/account/delete/route";
import { CALLERS, authAs, type CallerName } from "@/__tests__/helpers/test-identities";

const request = (
  path: string,
  caller: CallerName | "guest-token",
  init: { method?: string; body?: unknown; raw?: string } = {}
) =>
  new NextRequest(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(caller === "guest-token"
        ? { cookie: "test_guest=1" }
        : authAs(caller as CallerName)),
    },
    ...(init.raw !== undefined
      ? { body: init.raw }
      : init.body !== undefined
        ? { body: JSON.stringify(init.body) }
        : {}),
  });

const exportAs = (caller: CallerName | "guest-token") =>
  exportGET(request("/api/account/export", caller));
const deleteAs = (
  caller: CallerName | "guest-token",
  body: unknown = { confirm: "x@test", password: "the-password" }
) => deletePOST(request("/api/account/delete", caller, { method: "POST", body }));

beforeEach(() => {
  jest.clearAllMocks();
  mockExport.mockResolvedValue({
    data: { profile: { id: CALLERS.free.userId } },
    errors: [],
  });
  mockSoftDelete.mockResolvedValue({ success: true, errors: [] });
  mockDeleteIdentity.mockResolvedValue({ success: true });
  mockProvision.mockResolvedValue({
    outcome: "existing",
    accountId: CALLERS.free.userId,
  });
});

// TASK-225: the account page can be a new account's first page — its row is made first (as a
// guarded request makes it, TASK-117), so its permission is its role's.
describe.each([
  ["GET /api/account/export", () => exportAs("free"), () => mockExport],
  ["POST /api/account/delete", () => deleteAs("free"), () => mockSoftDelete],
] as const)("%s for an account not yet stored (TASK-225)", (_name, call, served) => {
  it("its row is made, then it is served", async () => {
    mockProvision.mockResolvedValue({
      outcome: "created",
      accountId: CALLERS.free.userId,
    });
    expect((await call()).status).toBe(200);
    expect(mockProvision).toHaveBeenCalledTimes(1);
    expect(served()).toHaveBeenCalled();
  });

  it("[hostile:erased] an erased identity is not stored again: account.not_found, nothing served", async () => {
    mockProvision.mockResolvedValue({ outcome: "erased" });
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("account.not_found");
    expect(served()).not.toHaveBeenCalled();
  });

  it("[hostile:store-down] a store that cannot answer refuses (retryable), nothing served", async () => {
    mockProvision.mockResolvedValue({ outcome: "failed" });
    const res = await call();
    expect((await res.json()).code).toBe("account.not_provisioned");
    expect(served()).not.toHaveBeenCalled();
  });
});

// hostile:id-spelling n/a: neither route reads an account id from the request: the account is the
//   signed-in caller's, from the verified token
describe("GET /api/account/export", () => {
  it("returns the caller's own data, uncached, as a download [hostile:self]", async () => {
    const res = await exportAs("free");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ profile: { id: CALLERS.free.userId } });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(/attachment/);
    // The platform's notes in it are in the requester's language (TASK-208): negotiated from
    // Accept-Language among the catalogs (English only: anything else is English).
    expect(mockExport).toHaveBeenCalledWith(CALLERS.free.userId, { locale: "en" });
  });

  it.each(["anonymous", "guest-token"] as const)("refuses %s", async (caller) => {
    const res = await exportAs(caller);
    expect(res.status).toBe(401);
    expect(mockExport).not.toHaveBeenCalled();
  });

  it("refuses a role without can_export_data [hostile:role]", async () => {
    const res = await exportAs("moderator");
    expect(res.status).toBe(403);
    expect(mockExport).not.toHaveBeenCalled();
  });

  it("gives nothing when any part could not be read (RR-23) [hostile:store-down]", async () => {
    mockExport.mockResolvedValue({ data: {}, errors: ["strikes store: down"] });
    const res = await exportAs("free");
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("service.unavailable");
    expect(JSON.stringify(body)).not.toContain("profile");
  });

  it("answers 503 audit when the export cannot be recorded", async () => {
    mockExport.mockResolvedValue({ data: {}, errors: ["audit unavailable"] });
    const res = await exportAs("free");
    expect(res.status).toBe(503);
    expect((await res.json()).params).toMatchObject({ service: "audit" });
  });

  it("answers account.not_found for an erased account", async () => {
    mockExport.mockResolvedValue({ data: {}, errors: ["users: no live user row"] });
    const res = await exportAs("free");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("account.not_found");
  });

  it("answers 413 account.export_too_large over the cap — no cut-off copy (review 7 M2)", async () => {
    mockExport.mockResolvedValue({ data: {}, errors: ["export.too_large"] });
    const res = await exportAs("free");
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.code).toBe("account.export_too_large");
    expect(body.params).toMatchObject({ limit: 100_000 });
  });
});

describe("POST /api/account/delete", () => {
  it("erases the caller's own account, deletes the identity, clears the session", async () => {
    const res = await deleteAs("free");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, identityDeleted: true });
    expect(mockSoftDelete).toHaveBeenCalledWith(CALLERS.free.userId, CALLERS.free.userId);
    // TASK-193 (B-8/D-9): the identity is deleted by the erasure itself, with the provider's
    // administrative credentials — never by this route with the caller's token, once.
    expect(mockDeleteIdentity).not.toHaveBeenCalled();
    // The browser leaves with no session: the session cookie and any legacy ones are cleared.
    expect(res.headers.get("set-cookie") ?? "").toMatch(/pf_session=;/);
    expect(res.headers.get("set-cookie") ?? "").toMatch(/pf_refresh=;/);
  });

  it.each([
    ["no body", undefined],
    ["no confirmation", {}],
    ["the wrong confirmation", { confirm: "delete" }],
    ["a non-text confirmation", { confirm: true }],
    ["an array", ["DELETE"]],
  ])("refuses %s and erases nothing", async (_label, body) => {
    const res = await deletePOST(
      request("/api/account/delete", "free", {
        method: "POST",
        ...(body === undefined ? { raw: "" } : { body }),
      })
    );
    expect(res.status).toBe(400);
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it.each(["anonymous", "guest-token"] as const)("refuses %s", async (caller) => {
    expect((await deleteAs(caller)).status).toBe(401);
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("refuses a role without can_delete_account", async () => {
    expect((await deleteAs("safety_approver")).status).toBe(403);
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("an erasure that did not complete answers 503 and deletes no identity", async () => {
    mockSoftDelete.mockResolvedValue({ success: false, errors: ["audit unavailable"] });
    const res = await deleteAs("free");
    expect(res.status).toBe(503);
    expect((await res.json()).params).toMatchObject({ service: "audit" });
    expect(mockDeleteIdentity).not.toHaveBeenCalled();
  });

  it("an account already gone answers account.not_found", async () => {
    mockSoftDelete.mockResolvedValue({ success: false, errors: ["users: no such user"] });
    const res = await deleteAs("free");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("account.not_found");
  });

  it("says so when the identity could not be deleted yet (the account is closed either way; the job retries it)", async () => {
    mockSoftDelete.mockResolvedValue({
      success: true,
      errors: [],
      externalPending: ["identity-provider"],
    });
    const res = await deleteAs("free");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, identityDeleted: false });
  });
});
