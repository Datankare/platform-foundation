/**
 * Auth API Routes — integrity tests.
 *
 * Tests all 9 auth routes: sign-in, sign-up, sign-out, forgot-password,
 * confirm-forgot-password, verify-email, resend-verification, mfa-challenge, guest.
 *
 * Each route is a thin server-side wrapper that calls AuthProvider.
 * Provider is mocked — these tests verify request validation, response
 * shape, cookie handling, and error paths.
 */

import { NextRequest } from "next/server";
import { Secret } from "@/platform/kernel/secret";

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  generateRequestId: () => "test-req-id",
}));

// Mock auth config to return our mock provider
const mockProvider = {
  signIn: jest.fn(),
  signUp: jest.fn(),
  signOut: jest.fn(),
  forgotPassword: jest.fn(),
  confirmForgotPassword: jest.fn(),
  confirmEmailVerification: jest.fn(),
  resendEmailVerification: jest.fn(),
  respondToMfaChallenge: jest.fn(),
  respondToNewPasswordChallenge: jest.fn(),
  createGuestToken: jest.fn(),
  verifyToken: jest.fn(),
  refreshToken: jest.fn(),
  changePassword: jest.fn(),
  setupMfa: jest.fn(),
  verifyMfaSetup: jest.fn(),
  disableMfa: jest.fn(),
  initiateSso: jest.fn(),
  handleSsoCallback: jest.fn(),
  verifyGuestToken: jest.fn(),
  listDevices: jest.fn(),
  forgetDevice: jest.fn(),
  getUserInfo: jest.fn(),
  deleteUser: jest.fn(),
};

jest.mock("@/platform/auth/config", () => ({
  getAuthProvider: () => mockProvider,
  hasAuthProvider: () => true,
  registerAuthProvider: jest.fn(),
}));

jest.mock("@/platform/auth/auth-init", () => ({
  initAuth: jest.fn(),
}));

jest.mock("@/platform/auth/audit", () => ({
  writeAuditLog: jest.fn(),
}));

jest.mock("@/platform/auth/password-policy", () => ({
  passwordRuleViolations: jest.fn().mockReturnValue([]),
  getGlobalPasswordPolicy: jest.fn().mockResolvedValue({
    rotationDays: 0,
    minLength: 16,
    requireUppercase: true,
    requireLowercase: true,
    requireNumber: true,
    requireSpecial: false,
    passwordHistoryCount: 0,
  }),
}));

function makeRequest(body: unknown, headers?: Record<string, string>): NextRequest {
  return new NextRequest("http://localhost/api/auth/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function makeEmptyRequest(headers?: Record<string, string>): NextRequest {
  return new NextRequest("http://localhost/api/auth/test", {
    method: "POST",
    headers: headers ?? {},
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

// ============================================================
// POST /api/auth/sign-in
// ============================================================
// hostile:role n/a: these routes are public by design: signing in, signing up and resetting a password need no role
// hostile:self n/a: no route here names another account: each acts on the credentials or the session presented
// hostile:store-down n/a: the session store failing at sign-in and at sign-out is auth-sessions.test's case, the provider failing is tested here as a coded 500
// hostile:id-spelling n/a: no account id is read from a request here: the provider names the user

describe("POST /api/auth/sign-in", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/sign-in/route");
    handler = mod.POST;
  });

  it("returns success, and no token, on a valid sign-in", async () => {
    mockProvider.signIn.mockResolvedValue({
      success: true,
      userId: "user-123",
      accessToken: Secret.of("tok"),
      refreshToken: Secret.of("ref"),
      expiresIn: 3600,
    });

    const res = await handler(
      makeRequest({ email: "test@example.com", password: "pass" })
    );
    const body = await res.json();

    expect(body).toEqual({ success: true, userId: "user-123" });
    // The tokens stay on the server (ADR-057): none in the body.
    expect(JSON.stringify(body)).not.toMatch(/tok|ref/);
  });

  it("sets session cookie on successful sign-in", async () => {
    mockProvider.signIn.mockResolvedValue({
      success: true,
      userId: "user-123",
      accessToken: Secret.of("tok"),
      expiresIn: 3600,
    });

    const res = await handler(
      makeRequest({ email: "test@example.com", password: "pass" })
    );
    const setCookie = res.headers.get("set-cookie");

    // The HttpOnly session cookie (ADR-057); the old script-readable indicator is only cleared.
    expect(setCookie).toMatch(
      /pf_session=[\w-]{43}; Path=\/; Expires=[^;]+; Max-Age=\d+; HttpOnly/i
    );
    expect(setCookie).not.toContain("pf_has_session=true");
  });

  it("returns 400 when email missing", async () => {
    const res = await handler(makeRequest({ password: "pass" }));
    expect(res.status).toBe(400);
  });

  it("returns 400 when password missing", async () => {
    const res = await handler(makeRequest({ email: "test@example.com" }));
    expect(res.status).toBe(400);
  });

  it("returns error on failed sign-in", async () => {
    mockProvider.signIn.mockResolvedValue({
      success: false,
      error: "Invalid credentials",
      errorCode: "auth.invalid_credentials",
    });

    const res = await handler(
      makeRequest({ email: "test@example.com", password: "wrong" })
    );
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.code).toBe("auth.invalid_credentials");
    expect(body.success).toBe(false);
    expect(JSON.stringify(body)).not.toContain("Invalid credentials");
  });

  it("an uncoded provider failure is a 500 with no provider text", async () => {
    mockProvider.signIn.mockResolvedValue({ success: false, error: "raw provider text" });
    const res = await handler(makeRequest({ email: "a@b.c", password: "x" }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("raw provider text");
  });

  it("an MFA challenge is not an error", async () => {
    mockProvider.signIn.mockResolvedValue({
      success: false,
      mfaRequired: true,
      mfaSession: "s",
    });
    const res = await handler(makeRequest({ email: "a@b.c", password: "x" }));
    expect(res.status).toBe(200);
    expect((await res.json()).mfaRequired).toBe(true);
  });
});

// ============================================================
// POST /api/auth/sign-up
// ============================================================
describe("POST /api/auth/sign-up", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/sign-up/route");
    handler = mod.POST;
  });

  it("returns success on valid sign-up", async () => {
    mockProvider.signUp.mockResolvedValue({
      success: true,
      userId: "new-user",
      emailVerificationRequired: true,
    });

    const res = await handler(
      makeRequest({
        email: "new@example.com",
        password: "SecurePass1!",
        dateOfBirth: "1990-01-01",
      })
    );
    const body = await res.json();

    expect(body.success).toBe(true);
    expect(body.emailVerificationRequired).toBe(true);
  });

  it("returns 400 when email missing", async () => {
    const res = await handler(makeRequest({ password: "pass" }));
    expect(res.status).toBe(400);
  });

  it("returns 400 when password violates policy", async () => {
    const { passwordRuleViolations } = await import("@/platform/auth/password-policy");
    (passwordRuleViolations as jest.Mock).mockReturnValueOnce(["min_length"]);

    const res = await handler(
      makeRequest({
        email: "new@example.com",
        password: "short",
        dateOfBirth: "1990-01-01",
      })
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe("auth.password_policy");
    expect(body.params.rules).toEqual(["min_length"]);
  });

  it("checks the password against the stored global policy, not a hard-coded one", async () => {
    const { passwordRuleViolations } = await import("@/platform/auth/password-policy");
    await handler(
      makeRequest({
        email: "new@example.com",
        password: "SecurePass1!",
        dateOfBirth: "1990-01-01",
      })
    );
    expect(passwordRuleViolations).toHaveBeenLastCalledWith(
      "SecurePass1!",
      expect.objectContaining({ minLength: 16, requireSpecial: false })
    );
  });
});

// ============================================================
// POST /api/auth/sign-out
// ============================================================
describe("POST /api/auth/sign-out", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/sign-out/route");
    handler = mod.POST;
  });

  it("clears session cookie", async () => {
    mockProvider.signOut.mockResolvedValue(undefined);

    const res = await handler(makeEmptyRequest());
    const body = await res.json();
    const setCookie = res.headers.get("set-cookie");

    expect(body.success).toBe(true);
    expect(setCookie).toMatch(/pf_session=;[^,]*Max-Age=0/);
  });

  it("succeeds even without token", async () => {
    const res = await handler(makeEmptyRequest());
    const body = await res.json();
    expect(body.success).toBe(true);
  });
});

// ============================================================
// POST /api/auth/forgot-password
// ============================================================
describe("POST /api/auth/forgot-password", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/forgot-password/route");
    handler = mod.POST;
  });

  it("returns success", async () => {
    mockProvider.forgotPassword.mockResolvedValue({
      success: true,
      deliveryMedium: "email",
    });

    const res = await handler(makeRequest({ email: "test@example.com" }));
    const body = await res.json();

    expect(body.success).toBe(true);
  });

  it("returns 400 when email missing", async () => {
    const res = await handler(makeRequest({}));
    expect(res.status).toBe(400);
  });
});

// ============================================================
// POST /api/auth/confirm-forgot-password
// ============================================================
describe("POST /api/auth/confirm-forgot-password", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/confirm-forgot-password/route");
    handler = mod.POST;
  });

  it("resets password", async () => {
    mockProvider.confirmForgotPassword.mockResolvedValue({ success: true });

    const res = await handler(
      makeRequest({ email: "test@example.com", code: "123456", newPassword: "NewPass1!" })
    );
    const body = await res.json();

    expect(body.success).toBe(true);
  });

  it("returns 400 when fields missing", async () => {
    const res = await handler(makeRequest({ email: "test@example.com" }));
    expect(res.status).toBe(400);
  });
});

// ============================================================
// POST /api/auth/verify-email
// ============================================================
describe("POST /api/auth/verify-email", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/verify-email/route");
    handler = mod.POST;
  });

  it("verifies email", async () => {
    mockProvider.confirmEmailVerification.mockResolvedValue({ success: true });

    const res = await handler(makeRequest({ email: "test@example.com", code: "123456" }));
    const body = await res.json();

    expect(body.success).toBe(true);
  });

  it("returns 400 when fields missing", async () => {
    const res = await handler(makeRequest({ email: "test@example.com" }));
    expect(res.status).toBe(400);
  });
});

// ============================================================
// POST /api/auth/resend-verification
// ============================================================
describe("POST /api/auth/resend-verification", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/resend-verification/route");
    handler = mod.POST;
  });

  it("resends code", async () => {
    mockProvider.resendEmailVerification.mockResolvedValue({ success: true });

    const res = await handler(makeRequest({ email: "test@example.com" }));
    const body = await res.json();

    expect(body.success).toBe(true);
  });

  it("returns 400 when email missing", async () => {
    const res = await handler(makeRequest({}));
    expect(res.status).toBe(400);
  });
});

// ============================================================
// POST /api/auth/mfa-challenge
// ============================================================
describe("POST /api/auth/mfa-challenge", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/mfa-challenge/route");
    handler = mod.POST;
  });

  it("responds to MFA challenge", async () => {
    mockProvider.respondToMfaChallenge.mockResolvedValue({
      success: true,
      userId: "user-123",
      accessToken: Secret.of("mfa-tok"),
    });

    const res = await handler(
      makeRequest({ session: "mfa-session", code: "123456", username: "a@b.c" })
    );
    const body = await res.json();

    expect(body.success).toBe(true);
  });

  it("returns 400 when fields missing", async () => {
    const res = await handler(makeRequest({ session: "mfa-session" }));
    expect(res.status).toBe(400);
  });
});

// ============================================================
// POST /api/auth/new-password-challenge
// ============================================================
describe("POST /api/auth/new-password-challenge", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/new-password-challenge/route");
    handler = mod.POST;
  });

  it("responds to new-password challenge", async () => {
    mockProvider.respondToNewPasswordChallenge.mockResolvedValue({
      success: true,
      userId: "user-123",
      accessToken: Secret.of("new-pass-tok"),
    });

    const res = await handler(
      makeRequest({
        session: "np-session",
        newPassword: "NewStrongPass123!",
        username: "test@example.com",
      })
    );
    const body = await res.json();

    expect(body.success).toBe(true);
  });

  it("returns 400 when fields missing", async () => {
    const res = await handler(makeRequest({ session: "np-session" }));
    expect(res.status).toBe(400);
  });
});

// ============================================================
// POST /api/auth/guest
// ============================================================
describe("POST /api/auth/guest", () => {
  let handler: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    const mod = await import("@/app/api/auth/guest/route");
    handler = mod.POST;
  });

  it("starts a guest session holding a platform-signed guest token, whatever the auth provider", async () => {
    const res = await handler(
      new NextRequest("http://localhost/api/auth/guest", { method: "POST" })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // The token stays on the server (ADR-057): the body names the guest, and no more.
    expect(body.token).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("guest.");
    // Never the provider: guests are the platform's (ADR-050 D4).
    expect(mockProvider.createGuestToken).not.toHaveBeenCalled();
    const id = /pf_session=([\w-]{43});/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    expect(id).toBeDefined();
    const { hashSessionId } = await import("@/platform/auth/session");
    const { getSessionStore } = await import("@/platform/auth/session-store");
    const { openIdentity } = await import("@/platform/auth/session-vault");
    const { DEFAULT_TENANT_ID, runWithTenant } =
      await import("@/platform/tenancy/context");
    const idHash = hashSessionId(id as string);
    const record = await runWithTenant(
      { tenantId: DEFAULT_TENANT_ID, mode: "single" },
      () => getSessionStore().find(idHash)
    );
    expect(record).toMatchObject({ kind: "guest", subject: body.guestId });
    const { verifyGuestToken } = await import("@/platform/auth/guest-token");
    if (!record) throw new Error("the guest session was not recorded");
    const held = openIdentity(record.sealedTokens, idHash);
    await expect(verifyGuestToken(held.token)).resolves.toMatchObject({
      valid: true,
      guestId: body.guestId,
    });
  });
});
