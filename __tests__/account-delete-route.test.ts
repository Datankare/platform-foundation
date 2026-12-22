/**
 * __tests__/account-delete-route.test.ts — deleting one's own account needs the account's address
 * typed and a fresh proof of presence (TASK-232, T-S1; OD-4, review CC2-1, C1, C4, C5, C7)
 *
 * POST /api/account/delete erased the account behind a tick-box and the word DELETE: anyone with
 * the app's cookie could erase it in two clicks. Now the body's `confirm` must be the account's
 * own address (compared as stored, both sides storedEmail — or DELETE for an account with no
 * address, never for one that has one), and a password session must prove itself through the
 * platform's step-up (confirmStepUp, allowPasswordOnly: the identity provider refuses a missing
 * code when a second factor is enrolled). Each refusal changes nothing: the erasure is never
 * called, and the provider only after the typed check passed. A wrong proof is recorded as a
 * failed sign-in with `purpose: account_delete`.
 *
 * hostile:role a role without can_delete_account is refused before the body is read
 * hostile:self the account deleted is always the session's own: no id is read from the body, and
 *   another account's address is refused
 * hostile:store-down the provider that cannot answer: the coded 503, nothing erased
 * hostile:id-spelling the typed address in another ASCII case or with spaces around it is the same
 *   address; DELETE in another case is not the word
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
/** The signed-in account the next request is from: its address and how its session signed in. */
const mockActor: { email: string; method: string } = {
  email: "ann@x.com",
  method: "password",
};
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
          user: { sub: identity.sub, email: mockActor.email },
        },
        session: { method: mockActor.method },
      };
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
const mockAuthEvent = jest.fn();
jest.mock("@/platform/auth/auth-events", () => ({
  ...jest.requireActual("@/platform/auth/auth-events"),
  recordAuthEvent: (...a: unknown[]) => mockAuthEvent(...a),
}));
const mockAudit = jest.fn();
jest.mock("@/platform/auth/audit", () => ({
  ...jest.requireActual("@/platform/auth/audit"),
  recordAudit: (...a: unknown[]) => mockAudit(...a),
}));
const mockProvision = jest.fn();
jest.mock("@/platform/auth/user-provisioning", () => ({
  ...jest.requireActual("@/platform/auth/user-provisioning"),
  provisionAccount: (...args: unknown[]) => mockProvision(...args),
}));

import { POST } from "@/app/api/account/delete/route";
import { CALLERS, authAs, type CallerName } from "@/__tests__/helpers/test-identities";
import { DEFAULT_RULES } from "@/platform/rate-limit";

/** What a provider that cannot answer gives (callAuthProvider's coded internal error). */
const PROVIDER_DOWN = { status: 500, code: "internal.error" };

const send = (body: unknown, caller: CallerName = "free") =>
  POST(
    new NextRequest("http://localhost/api/account/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authAs(caller) },
      body: JSON.stringify(body),
    })
  );

async function refusal(res: Response): Promise<{ status: number; code: string }> {
  return { status: res.status, code: ((await res.json()) as { code: string }).code };
}

/** Nothing happened: no erasure, no request recorded. */
function nothingChanged() {
  expect(mockSoftDelete).not.toHaveBeenCalled();
  expect(mockAudit).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockActor, { email: "ann@x.com", method: "password" });
  mockSoftDelete.mockResolvedValue({ success: true, errors: [], externalPending: [] });
  mockConfirm.mockResolvedValue({ success: true });
  mockProvision.mockResolvedValue({
    outcome: "existing",
    accountId: CALLERS.free.userId,
  });
});

describe("the typed confirmation (C7)", () => {
  it("the account's own address, as stored (spaces and ASCII case ignored), is accepted [hostile:id-spelling]", async () => {
    const res = await send({ confirm: "  ANN@X.com ", password: "pw" });
    expect(res.status).toBe(200);
    expect(mockSoftDelete).toHaveBeenCalledWith(CALLERS.free.userId, CALLERS.free.userId);
  });

  it.each([
    ["DELETE, for an account that has an address", { confirm: "DELETE" }],
    ["a part of the address", { confirm: "ann@x" }],
    ["nothing", {}],
    ["an empty string", { confirm: "" }],
    ["a non-text value", { confirm: true }],
    ["only spaces", { confirm: "   " }],
    ["the address with a non-ASCII letter in another case", { confirm: "ÄNN@x.com" }],
  ])(
    "%s is refused account.delete_confirm_mismatch, before any proof is asked",
    async (_l, body) => {
      const res = await send({ ...body, password: "pw", currentCode: "123456" });
      expect(await refusal(res)).toEqual({
        status: 400,
        code: "account.delete_confirm_mismatch",
      });
      expect(mockConfirm).not.toHaveBeenCalled();
      nothingChanged();
    }
  );

  it("another account's address is refused: the deleted account is always the session's own [hostile:self]", async () => {
    const res = await send({ confirm: "joann@x.com", password: "pw" });
    expect(await refusal(res)).toEqual({
      status: 400,
      code: "account.delete_confirm_mismatch",
    });
    expect(mockConfirm).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("only ASCII case is ignored: an address with a non-ASCII letter matches only as written, NFC and NFD apart [hostile:id-spelling]", async () => {
    mockActor.email = "änn@x.com";
    for (const typed of ["ÄNN@x.com", "a\u0308nn@x.com"]) {
      expect((await refusal(await send({ confirm: typed, password: "pw" }))).code).toBe(
        "account.delete_confirm_mismatch"
      );
    }
    nothingChanged();
    expect((await send({ confirm: " änn@X.COM ", password: "pw" })).status).toBe(200);
  });

  it("an account with no address types DELETE (exactly) [hostile:id-spelling]", async () => {
    mockActor.email = "";
    expect((await refusal(await send({ confirm: "delete", password: "pw" }))).code).toBe(
      "account.delete_confirm_mismatch"
    );
    expect((await refusal(await send({ confirm: "", password: "pw" }))).code).toBe(
      "account.delete_confirm_mismatch"
    );
    // The word is exact: spaces are trimmed from an address, never from the word.
    expect(
      (await refusal(await send({ confirm: " DELETE ", password: "pw" }))).code
    ).toBe("account.delete_confirm_mismatch");
    nothingChanged();
    expect((await send({ confirm: "DELETE", password: "pw" })).status).toBe(200);
    expect(mockSoftDelete).toHaveBeenCalledTimes(1);
  });
});

describe("the step-up of a password session (§3.2, C4, C5)", () => {
  it.each([
    ["no password", {}],
    ["an empty password", { password: "" }],
    ["a malformed code", { password: "pw", currentCode: "12ab56" }],
    ["a password longer than 256 characters", { password: "p".repeat(257) }],
  ])(
    "%s: auth.step_up_required, the provider not asked, nothing erased",
    async (_l, proof) => {
      const res = await send({ confirm: "ann@x.com", ...proof });
      expect(await refusal(res)).toEqual({ status: 403, code: "auth.step_up_required" });
      expect(mockConfirm).not.toHaveBeenCalled();
      nothingChanged();
    }
  );

  it("a wrong password: the provider's refusal, recorded as a failed sign-in for account_delete, nothing erased", async () => {
    mockConfirm.mockResolvedValue({
      success: false,
      error: "Incorrect username or password.",
      errorCode: "auth.invalid_credentials",
    });
    const res = await send({ confirm: "ann@x.com", password: "wrong" });
    expect(await refusal(res)).toEqual({ status: 401, code: "auth.invalid_credentials" });
    expect(mockConfirm).toHaveBeenCalledWith(CALLERS.free.sub, "wrong", null);
    expect(mockAuthEvent).toHaveBeenCalledTimes(1);
    expect(mockAuthEvent.mock.calls[0][0]).toMatchObject({
      action: "login_failed",
      details: {
        method: "mfa_step_up",
        purpose: "account_delete",
        code: "auth.invalid_credentials",
      },
    });
    nothingChanged();
  });

  it("an enrolled second factor: the provider refuses a missing code, and accepts the current one", async () => {
    mockConfirm.mockImplementation(async (_s: string, _p: string, code: string | null) =>
      code === "123456"
        ? { success: true }
        : {
            success: false,
            error: "a second factor is enrolled: its code is needed",
            errorCode: "auth.step_up_required",
          }
    );
    const without = await send({ confirm: "ann@x.com", password: "pw" });
    expect(await refusal(without)).toEqual({
      status: 403,
      code: "auth.step_up_required",
    });
    nothingChanged();
    // A code the provider found missing is asked for again, not a failed sign-in (review B-9).
    expect(mockAuthEvent).not.toHaveBeenCalled();
    const withCode = await send({
      confirm: "ann@x.com",
      password: "pw",
      currentCode: "123456",
    });
    expect(withCode.status).toBe(200);
    expect(mockConfirm).toHaveBeenLastCalledWith(CALLERS.free.sub, "pw", "123456");
    expect(mockSoftDelete).toHaveBeenCalledTimes(1);
  });

  it("a wrong code: the provider's refusal, recorded as a failed sign-in, nothing erased", async () => {
    mockConfirm.mockResolvedValue({
      success: false,
      error: "Invalid code",
      errorCode: "auth.code_invalid",
    });
    const res = await send({
      confirm: "ann@x.com",
      password: "pw",
      currentCode: "000000",
    });
    expect(await refusal(res)).toEqual({ status: 400, code: "auth.code_invalid" });
    expect(mockAuthEvent.mock.calls[0][0]).toMatchObject({
      action: "login_failed",
      details: { purpose: "account_delete", code: "auth.code_invalid" },
    });
    nothingChanged();
  });

  it("the provider that cannot answer: the coded internal error, no failed sign-in, nothing erased [hostile:store-down]", async () => {
    mockConfirm.mockRejectedValue(new Error("network"));
    const res = await send({ confirm: "ann@x.com", password: "pw" });
    expect(await refusal(res)).toEqual(PROVIDER_DOWN);
    expect(mockAuthEvent).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("the right proof: erased, and the session's cookies cleared", async () => {
    const res = await send({
      confirm: "ann@x.com",
      password: "pw",
      currentCode: "123456",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, identityDeleted: true });
    expect(res.headers.get("set-cookie") ?? "").toMatch(/pf_session=;/);
  });
});

describe("the order of the checks (§3.1)", () => {
  const limiter = () =>
    jest.requireMock<{ enforceRateLimit: jest.Mock }>("@/platform/rate-limit")
      .enforceRateLimit;

  it("the deletion's own limit before the body, the credential bucket only just before the provider (reviews A-3, A-4, R2-B L-7)", async () => {
    await send({ confirm: "ann@x.com", password: "pw" });
    const rules = limiter().mock.calls.map((c) => [c[1], c[2]]);
    expect(rules).toEqual([
      [DEFAULT_RULES.API_GLOBAL, undefined],
      [DEFAULT_RULES.ACCOUNT_DELETE, { actorId: CALLERS.free.sub }],
      [DEFAULT_RULES.AUTH_LOGIN, { actorId: CALLERS.free.sub }],
    ]);
    // The credential bucket is spent before any proof is checked (A-3).
    expect(limiter().mock.invocationCallOrder[2]).toBeLessThan(
      mockConfirm.mock.invocationCallOrder[0]
    );
  });

  it.each([
    ["an address typo", { confirm: "joann@x.com", password: "pw" }],
    ["a body refused", { confirm: "ann@x.com", password: "pw", extra: true }],
  ])(
    "%s spends no credential try: only the deletion's own limit (R2-B L-7)",
    async (_l, body) => {
      await send(body);
      const rules = limiter().mock.calls.map((c) => c[1]);
      expect(rules).toEqual([DEFAULT_RULES.API_GLOBAL, DEFAULT_RULES.ACCOUNT_DELETE]);
      expect(rules).not.toContainEqual(DEFAULT_RULES.AUTH_LOGIN);
      expect(mockConfirm).not.toHaveBeenCalled();
    }
  );

  it("the deletion's own limit reached: refused before the body is read — an invalid body is answered 429, not its own refusal (R2-B N-7)", async () => {
    const { apiError } = jest.requireActual("@/platform/errors");
    limiter()
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async (request: NextRequest) =>
        apiError("rate.limited", { params: { retryAfterSeconds: 30 }, request })
      );
    const res = await send({ confirm: "ann@x.com", password: "pw", unknownKey: 1 });
    expect(await refusal(res)).toEqual({ status: 429, code: "rate.limited" });
    expect(limiter()).toHaveBeenCalledTimes(2);
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockAuthEvent).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("the credential bucket reached (the MFA routes spent it): refused, no provider asked, nothing erased", async () => {
    const { apiError } = jest.requireActual("@/platform/errors");
    limiter()
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async (request: NextRequest) =>
        apiError("rate.limited", { params: { retryAfterSeconds: 30 }, request })
      );
    const res = await send({ confirm: "ann@x.com", password: "pw" });
    expect(await refusal(res)).toEqual({ status: 429, code: "rate.limited" });
    expect(limiter().mock.calls[2]?.[1]).toEqual(DEFAULT_RULES.AUTH_LOGIN);
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockAuthEvent).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("an ended session is refused before anything: auth.required", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/account/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: "ann@x.com", password: "pw" }),
      })
    );
    expect(await refusal(res)).toEqual({ status: 401, code: "auth.required" });
    expect(mockConfirm).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("permission before the body: a role without can_delete_account is refused whatever it sends [hostile:role]", async () => {
    const res = await send(
      { confirm: "nonsense", operatorConfirmed: true },
      "safety_approver"
    );
    expect(res.status).toBe(403);
    expect(mockConfirm).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("the body before the confirmation: any other key is refused (E3: no operatorConfirmed)", async () => {
    const res = await send({
      confirm: "ann@x.com",
      password: "pw",
      operatorConfirmed: true,
    });
    expect(res.status).toBe(400);
    expect((await refusal(res)).code).toMatch(/^request\.unknown_input/);
    expect(mockConfirm).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("the confirmation before the step-up: a wrong address with a wrong password asks the provider nothing", async () => {
    mockConfirm.mockResolvedValue({
      success: false,
      errorCode: "auth.invalid_credentials",
    });
    const res = await send({ confirm: "joann@x.com", password: "wrong" });
    expect((await refusal(res)).code).toBe("account.delete_confirm_mismatch");
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockAuthEvent).not.toHaveBeenCalled();
  });

  it("the path is the session's, never the body's: a password session is stepped up even if it sends no password", async () => {
    const res = await send({ confirm: "ann@x.com" });
    expect((await refusal(res)).code).toBe("auth.step_up_required");
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
