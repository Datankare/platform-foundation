/**
 * __tests__/mfa-step-up.test.ts — changing a second factor needs proof of the current one
 * (TASK-194, audit C-3)
 *
 * @guard an MFA route that changes a factor without step-up, or is not classified
 *
 * hostile:self n/a: every MFA route acts on the caller's own account; there is no other target
 * hostile:id-spelling n/a: the routes take no id; the account is the verified token's subject
 *
 * A bearer access token alone turned off a staff member's second factor (/api/auth/mfa/disable)
 * or re-enrolled it to another authenticator (/setup on an enrolled account), and with a phished
 * password an attacker then passed requireAdmin's MFA check for good. Every MFA route is listed:
 * a factor-changing one (FACTOR_CHANGING_ROUTES, platform/auth/mfa-routes.ts) or one that
 * changes no existing factor, with the reason. Each factor-changing route, called with a valid
 * token and no current code — or a wrong one — answers 4xx and changes nothing; a refused proof
 * is recorded; with the password and a current code, the change is made and recorded.
 */

import { readdirSync, statSync } from "node:fs";
import { sessionHeadersFor } from "@/__tests__/helpers/session";
import { join } from "node:path";
import { NextRequest } from "next/server";

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));

const provider = {
  verifyToken: jest.fn(),
  setupMfa: jest.fn(),
  verifyMfaSetup: jest.fn(),
  disableMfa: jest.fn(),
  confirmCurrentFactor: jest.fn(),
};
jest.mock("@/platform/auth/config", () => ({
  getAuthProvider: () => provider,
  hasAuthProvider: () => true,
  registerAuthProvider: jest.fn(),
}));
jest.mock("@/platform/auth/auth-init", () => ({ initAuth: jest.fn() }));
jest.mock("@/platform/data", () => ({
  ...jest.requireActual("@/platform/data"),
  hasDatabase: () => true,
}));
const mockRecordAudit = jest.fn();
jest.mock("@/platform/auth/audit", () => ({
  ...jest.requireActual("@/platform/auth/audit"),
  recordAudit: (...args: unknown[]) => mockRecordAudit(...args),
}));

import { resetRateLimiter } from "@/platform/rate-limit";
import { sanitizeAuditDetails } from "@/platform/auth/audit-details";
import { confirmStepUp, FACTOR_CHANGING_ROUTES } from "@/platform/auth/mfa-routes";
import { POST as setup } from "@/app/api/auth/mfa/setup/route";
import { POST as disable } from "@/app/api/auth/mfa/disable/route";
import { Secret } from "@/platform/kernel/secret";
import { secretWith } from "@/__tests__/helpers/secret-match";

const USER = "6f1c2d3e-4a5b-4c6d-8e7f-901234567890";

/** MFA routes that change no existing factor, and why. */
const NOT_FACTOR_CHANGING: Readonly<Record<string, string>> = {
  "app/api/auth/mfa/verify/route.ts":
    "Completes an enrolment /setup started: the provider verifies a code of the pending secret only, and /setup on an enrolled account already required the current factor.",
};

const ROUTES: Record<string, (r: NextRequest) => Promise<Response>> = {
  "app/api/auth/mfa/setup/route.ts": setup as (r: NextRequest) => Promise<Response>,
  "app/api/auth/mfa/disable/route.ts": disable as (r: NextRequest) => Promise<Response>,
};

/** The provider call each factor-changing route makes once allowed. */
const CHANGE: Record<string, jest.Mock> = {
  "app/api/auth/mfa/setup/route.ts": provider.setupMfa,
  "app/api/auth/mfa/disable/route.ts": provider.disableMfa,
};

/** A POST from the browser whose session (USER's) holds the token "access-1" (ADR-057). */
async function req(path: string, body?: unknown): Promise<NextRequest> {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await sessionHeadersFor("access-1", { subject: USER })),
      "x-forwarded-for": "203.0.113.7",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const enrolled = (mfaEnabled: boolean | undefined) =>
  provider.verifyToken.mockResolvedValue({
    sub: USER,
    email: "a@b.c",
    emailVerified: true,
    iat: 0,
    exp: 9_999_999_999,
    ...(mfaEnabled === undefined ? {} : { mfaEnabled }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  resetRateLimiter();
  mockRecordAudit.mockResolvedValue(undefined);
  enrolled(true);
  provider.setupMfa.mockResolvedValue({
    success: true,
    secretCode: Secret.of("S"),
    qrCodeUri: Secret.of("otpauth://x"),
  });
  provider.disableMfa.mockResolvedValue({ success: true });
  provider.confirmCurrentFactor.mockImplementation(
    async (_t: string, password: string, code: string) =>
      password === "right" && code === "123456"
        ? { success: true }
        : { success: false, errorCode: "auth.code_invalid", error: "bad" }
  );
});

/** MFA routes neither factor-changing nor listed as not, and listed routes that are gone. */
function classificationFindings(found: readonly string[]): string[] {
  const listed = [
    ...Object.keys(FACTOR_CHANGING_ROUTES),
    ...Object.keys(NOT_FACTOR_CHANGING),
  ];
  return [
    ...found.filter((r) => !listed.includes(r)).map((r) => `${r}: not classified`),
    ...listed.filter((r) => !found.includes(r)).map((r) => `${r}: listed, not a route`),
  ];
}

describe("every MFA route is classified (self-test of the list)", () => {
  it("[self-test] reports a planted MFA route nobody classified", () => {
    const listed = [
      ...Object.keys(FACTOR_CHANGING_ROUTES),
      ...Object.keys(NOT_FACTOR_CHANGING),
    ];
    expect(
      classificationFindings([...listed, "app/api/auth/mfa/planted/route.ts"])
    ).toEqual(["app/api/auth/mfa/planted/route.ts: not classified"]);
  });

  it("lists each route under app/api/auth/mfa exactly once", () => {
    const dir = join(process.cwd(), "app/api/auth/mfa");
    const found = readdirSync(dir)
      .filter((d) => statSync(join(dir, d)).isDirectory())
      .map((d) => `app/api/auth/mfa/${d}/route.ts`)
      .sort();
    expect(found.length).toBeGreaterThan(2);
    expect(classificationFindings(found)).toEqual([]);
    expect(
      [...Object.keys(FACTOR_CHANGING_ROUTES), ...Object.keys(NOT_FACTOR_CHANGING)].sort()
    ).toEqual(found);
    expect(Object.keys(ROUTES).sort()).toEqual(
      Object.keys(FACTOR_CHANGING_ROUTES).sort()
    );
  });
});

describe.each(Object.keys(FACTOR_CHANGING_ROUTES))("%s (factor-changing)", (route) => {
  const call = async (body?: unknown) => ROUTES[route](await req(`/${route}`, body));

  it.each([
    ["no body", undefined],
    ["no current code", { password: "right" }],
    ["no password", { currentCode: "123456" }],
    ["a malformed code", { password: "right", currentCode: "12345" }],
    ["a code that is not a string", { password: "right", currentCode: 123456 }],
  ])("refuses a valid token with %s: 403 step-up, nothing changed", async (_l, body) => {
    const res = await call(body);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("auth.step_up_required");
    expect(CHANGE[route]).not.toHaveBeenCalled();
    expect(provider.confirmCurrentFactor).not.toHaveBeenCalled();
  });

  it("refuses a wrong current code, records the refused step-up, changes nothing", async () => {
    const res = await call({ password: "right", currentCode: "000000" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("auth.code_invalid");
    expect(CHANGE[route]).not.toHaveBeenCalled();
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "login_failed",
        details: expect.objectContaining({
          method: "mfa_step_up",
          // Why it was refused, as a sign-in records it (the provider's code).
          code: "auth.code_invalid",
        }),
      })
    );
    // …and the audit writer keeps it: `code` is a key login_failed's schema allows, as a code.
    const recorded = mockRecordAudit.mock.calls.find(
      ([e]) => (e as { action: string }).action === "login_failed"
    )![0] as { details: Record<string, unknown> };
    const kept = sanitizeAuditDetails("login_failed", recorded.details);
    expect(kept.dropped).toEqual([]);
    expect(kept.details).toMatchObject({ code: "auth.code_invalid" });
  });

  it("asks the provider for proof of the session's own user's factor, and then makes the change", async () => {
    const res = await call({ password: "right", currentCode: "123456" });
    expect(res.status).toBe(200);
    expect(provider.confirmCurrentFactor).toHaveBeenCalledWith(USER, "right", "123456");
    // Removal is an administrative call, by the session's subject; enrolment is the one call
    // made with the session's own access token (ADR-057 D7).
    expect(CHANGE[route]).toHaveBeenCalledWith(
      route.includes("/disable/") ? USER : secretWith("access-1", "cognito.access-token")
    );
  });

  it("[hostile:store-down] the identity provider failing during the step-up: coded, nothing changed", async () => {
    provider.confirmCurrentFactor.mockRejectedValueOnce(new Error("pool unreachable"));
    const res = await call({ password: "right", currentCode: "123456" });
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("internal.error");
    expect(CHANGE[route]).not.toHaveBeenCalled();
  });

  it("holds an account whose factor state is unknown to the step-up (fail closed)", async () => {
    enrolled(undefined);
    const res = await call();
    expect(res.status).toBe(403);
    expect(CHANGE[route]).not.toHaveBeenCalled();
  });

  if (FACTOR_CHANGING_ROUTES[route].whenEnrolled) {
    it("needs no step-up for a first enrolment (no factor yet)", async () => {
      enrolled(false);
      const res = await call();
      expect(res.status).toBe(200);
      expect(provider.confirmCurrentFactor).not.toHaveBeenCalled();
    });
  } else {
    it("needs the step-up whatever the account's factor state", async () => {
      enrolled(false);
      const res = await call();
      expect(res.status).toBe(403);
      expect(CHANGE[route]).not.toHaveBeenCalled();
    });
  }
});

describe("disable records the change with its step-up", () => {
  it("records mfa_disabled after the proof", async () => {
    await disable(await req("/x", { password: "right", currentCode: "123456" }));
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "mfa_disabled",
        details: expect.objectContaining({ stepUp: "password+current_code" }),
      })
    );
  });
});

// TASK-194 round 1, B1: the step-up other routes reuse (the delegation consent).
describe("the test double's step-up, as the identity provider's (TASK-232, review A-13)", () => {
  // Every mock account has a second factor (its token says mfaEnabled: true): a missing code is
  // refused first, as Cognito refuses it — the deletion route relies on the provider doing so.
  const mock = () =>
    jest
      .requireActual<typeof import("@/platform/auth/mock-provider")>(
        "@/platform/auth/mock-provider"
      )
      .createMockAuthProvider();

  it("a missing code is refused auth.step_up_required, whatever the password", async () => {
    for (const password of ["pw", "wrong-password"]) {
      expect(await mock().confirmCurrentFactor(USER, password, null)).toMatchObject({
        success: false,
        errorCode: "auth.step_up_required",
      });
    }
  });

  it("with a code: a right password passes, a wrong one or the code 000000 is refused", async () => {
    expect(await mock().confirmCurrentFactor(USER, "pw", "123456")).toEqual({
      success: true,
    });
    expect(
      await mock().confirmCurrentFactor(USER, "wrong-password", "123456")
    ).toMatchObject({
      errorCode: "auth.invalid_credentials",
    });
    expect(await mock().confirmCurrentFactor(USER, "pw", "000000")).toMatchObject({
      errorCode: "auth.code_invalid",
    });
  });
});

describe("confirmStepUp: a code the provider finds missing is asked for again, not a failed sign-in (review B-9)", () => {
  it("auth.step_up_required from the provider: refused so, nothing recorded", async () => {
    provider.confirmCurrentFactor.mockResolvedValue({
      success: false,
      error: "a second factor is enrolled: its code is needed",
      errorCode: "auth.step_up_required",
    });
    mockRecordAudit.mockClear();
    const r = await confirmStepUp({
      request: await req("/api/account/delete"),
      caller: { sub: USER },
      purpose: "account_delete",
      password: "pw",
      currentCode: undefined,
      allowPasswordOnly: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect((await r.response.json()).code).toBe("auth.step_up_required");
    expect(mockRecordAudit).not.toHaveBeenCalled();
  });

  it.each([
    [false, "not recorded: refused before any password was tried (R2-B N-9)", 0],
    [
      true,
      "recorded: a password was tried and refused — a linked account's may be wrong",
      1,
    ],
    [undefined, "recorded: the provider did not say (taken as tried)", 1],
  ] as const)(
    "auth.step_up_unavailable with passwordTried %s: %s",
    async (passwordTried, _l, records) => {
      provider.confirmCurrentFactor.mockResolvedValue({
        success: false,
        error: "a federated account has nothing to confirm",
        errorCode: "auth.step_up_unavailable",
        ...(passwordTried === undefined ? {} : { passwordTried }),
      });
      mockRecordAudit.mockClear();
      const r = await confirmStepUp({
        request: await req("/api/account/delete"),
        caller: { sub: USER },
        purpose: "account_delete",
        password: "pw",
        currentCode: undefined,
        allowPasswordOnly: true,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect((await r.response.json()).code).toBe("auth.step_up_unavailable");
      expect(
        mockRecordAudit.mock.calls.filter(
          ([e]) => (e as { action: string }).action === "login_failed"
        )
      ).toHaveLength(records);
    }
  );
});

describe("confirmStepUp, reused", () => {
  const caller = { sub: USER };
  const call = async (over: Record<string, unknown>) =>
    confirmStepUp({
      request: await req("/api/agent/delegation/authorize"),
      caller,
      purpose: "agent-consent",
      password: "pw",
      currentCode: undefined,
      ...over,
    });

  beforeEach(() => provider.confirmCurrentFactor.mockReset());

  it("without allowPasswordOnly a code is required: no proof, no provider call", async () => {
    const r = await call({});
    expect(r.ok).toBe(false);
    if (!r.ok) expect((await r.response.json()).code).toBe("auth.step_up_required");
    expect(provider.confirmCurrentFactor).not.toHaveBeenCalled();
  });

  it("allowPasswordOnly: a password alone is put to the provider with no code", async () => {
    provider.confirmCurrentFactor.mockResolvedValue({ success: true });
    expect(await call({ allowPasswordOnly: true })).toEqual({ ok: true });
    expect(provider.confirmCurrentFactor).toHaveBeenCalledWith(USER, "pw", null);
  });

  it("a code, when given, must be six digits, and is passed on", async () => {
    provider.confirmCurrentFactor.mockResolvedValue({ success: true });
    const bad = await call({ allowPasswordOnly: true, currentCode: "12ab56" });
    expect(bad.ok).toBe(false);
    expect(await call({ allowPasswordOnly: true, currentCode: "123456" })).toEqual({
      ok: true,
    });
    expect(provider.confirmCurrentFactor).toHaveBeenCalledWith(USER, "pw", "123456");
  });

  it("[hostile:role] no password, or no bearer: refused before the provider", async () => {
    for (const over of [
      { allowPasswordOnly: true, password: "" },
      { allowPasswordOnly: true, password: 5 },
    ]) {
      const r = await call(over);
      expect(r.ok).toBe(false);
    }
    const noSubject = await confirmStepUp({
      request: await req("/x"),
      caller: { sub: "" },
      purpose: "agent-consent",
      password: "pw",
      currentCode: undefined,
      allowPasswordOnly: true,
    });
    expect(noSubject.ok).toBe(false);
    expect(provider.confirmCurrentFactor).not.toHaveBeenCalled();
  });
});
