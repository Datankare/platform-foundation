/**
 * TASK-101 — SSO through the hosted sign-in: helpers, start route, callback route.
 * Security properties under test: state is required and compared exactly; the PKCE verifier
 * stays server-side and reaches the token exchange; the attempt is single-use; only configured
 * providers can be started; the ID token is not returned.
 */

import { NextRequest } from "next/server";

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  generateRequestId: () => "test-req-id",
}));

const mockProvider = {
  initiateSso: jest.fn(),
  handleSsoCallback: jest.fn(),
};

jest.mock("@/platform/auth/config", () => ({
  getAuthProvider: () => mockProvider,
  hasAuthProvider: () => true,
  registerAuthProvider: jest.fn(),
}));

jest.mock("@/platform/auth/auth-init", () => ({ initAuth: jest.fn() }));

import {
  SSO_COOKIE,
  decodeSsoAttempt,
  encodeSsoAttempt,
  idTokenIdentity,
  isSsoProvider,
  pkceChallenge,
  randomToken,
  sameState,
  ssoRedirectUri,
  type SsoAttempt,
} from "@/platform/auth/sso";
import { GET as start } from "@/app/api/auth/sso/[provider]/route";
import { POST as callback } from "@/app/api/auth/sso/callback/route";
import { secretWith } from "@/__tests__/helpers/secret-match";
import { Secret } from "@/platform/kernel/secret";
import { revealSecret } from "@/platform/kernel/secret-reveal";
import { revealMaybe } from "./helpers/reveal";

const ORIGIN = "https://staging.example.com";

/** A minted token's text, as the attempt cookie carries it (TASK-241: a Secret until then). */
const text = (s: Secret): string => revealSecret(s, "sso.state.cookie");

/** An attempt with its Secrets as text, to compare two attempts by value. */
const plainAttempt = (a: SsoAttempt | null) =>
  a && {
    ...a,
    state: text(a.state),
    verifier: revealSecret(a.verifier, "sso.pkce.cookie"),
  };
const SSO_ENV = {
  AUTH_PROVIDER: "cognito",
  NEXT_PUBLIC_COGNITO_USER_POOL_ID: "us-east-1_AbC123",
  NEXT_PUBLIC_COGNITO_CLIENT_ID: "client123",
  NEXT_PUBLIC_COGNITO_HOSTED_UI_DOMAIN: "pfx.auth.us-east-1.amazoncognito.com",
  SSO_PROVIDERS: "google",
};

const orig = { ...process.env };
beforeEach(() => {
  process.env = { ...orig, ...SSO_ENV };
  jest.clearAllMocks();
});
afterAll(() => {
  process.env = orig;
});

function b64url(o: unknown): string {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}

// ── helpers ──────────────────────────────────────────────────────────────

// hostile:role n/a: hosted sign-in is public by design: no role is needed to start or finish it
// hostile:self n/a: no route here names an account: the callback signs in whoever the provider answers for
// hostile:id-spelling n/a: no account id is read: the state and the verifier are compared exactly ('sameState is exact')

describe("sso helpers", () => {
  it("randomToken is 43 base64url characters and unique", () => {
    const a = randomToken();
    expect(String(a)).toBe("[redacted]");
    expect(JSON.stringify({ a })).toBe('{"a":"[redacted]"}');
    expect(text(a)).toMatch(/^[\w-]{43}$/);
    expect(text(randomToken())).not.toBe(text(a));
  });

  it("pkceChallenge is the RFC 7636 S256 transform (Appendix B vector)", async () => {
    expect(
      await pkceChallenge(Secret.of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("round-trips an attempt and rejects malformed cookies", () => {
    const attempt = {
      provider: "google" as const,
      state: randomToken(),
      verifier: randomToken(),
    };
    expect(plainAttempt(decodeSsoAttempt(encodeSsoAttempt(attempt)))).toEqual(
      plainAttempt(attempt)
    );
    for (const bad of [
      undefined,
      "",
      "google.short.short",
      `facebook.${token()}.${token()}`,
      `google.${token()}`,
      `google.${token()}.${token()}.x`,
    ]) {
      expect(decodeSsoAttempt(bad)).toBeNull();
    }
  });

  it("sameState is exact", () => {
    const s = randomToken();
    const t = revealSecret(s, "sso.state.cookie");
    expect(sameState(s, t)).toBe(true);
    expect(sameState(s, t.slice(0, -1) + (t.endsWith("A") ? "B" : "A"))).toBe(false);
    expect(sameState(s, t + "x")).toBe(false);
    expect(sameState(s, undefined)).toBe(false);
  });

  it("isSsoProvider and the redirect address", () => {
    expect(isSsoProvider("google")).toBe(true);
    expect(isSsoProvider("facebook")).toBe(false);
    expect(isSsoProvider(1)).toBe(false);
    expect(ssoRedirectUri(ORIGIN)).toBe(`${ORIGIN}/auth/callback`);
  });

  it("idTokenIdentity reads the email claims, safely", () => {
    const tok = `h.${b64url({ email: "r@x.com", email_verified: "true" })}.s`;
    expect(idTokenIdentity(Secret.of(tok))).toEqual({
      email: "r@x.com",
      emailVerified: true,
    });
    expect(
      idTokenIdentity(Secret.of(`h.${b64url({ email_verified: false })}.s`))
    ).toEqual({
      email: "",
      emailVerified: false,
    });
    expect(idTokenIdentity(undefined)).toEqual({ email: "", emailVerified: false });
    expect(idTokenIdentity(Secret.of("not.a+jwt.x"))).toEqual({
      email: "",
      emailVerified: false,
    });
  });
});

// ── GET /api/auth/sso/[provider] ─────────────────────────────────────────

function startReq(provider: string) {
  return start(new NextRequest(`${ORIGIN}/api/auth/sso/${provider}`), {
    params: Promise.resolve({ provider }),
  });
}

describe("GET /api/auth/sso/[provider]", () => {
  it("redirects to the hosted sign-in with state and a challenge, and sets the attempt cookie", async () => {
    mockProvider.initiateSso.mockResolvedValue({
      success: true,
      redirectUrl: "https://pfx.auth.us-east-1.amazoncognito.com/oauth2/authorize?x=1",
    });
    const res = await startReq("google");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("pfx.auth.us-east-1.amazoncognito.com");

    const [provider, redirectUri, options] = mockProvider.initiateSso.mock.calls[0];
    expect(provider).toBe("google");
    expect(redirectUri).toBe(`${ORIGIN}/auth/callback`);

    const cookie = res.cookies.get(SSO_COOKIE);
    const attempt = decodeSsoAttempt(cookie?.value);
    expect(attempt).not.toBeNull();
    // TASK-241 round 2: the state crosses the seam as a Secret, never its text.
    expect(options.state).toEqual(
      secretWith(revealSecret(attempt!.state, "sso.state.cookie"), "sso.state.redirect")
    );
    expect(options.codeChallenge).toBe(await pkceChallenge(attempt!.verifier));
    expect(options.codeChallenge).not.toBe(
      revealMaybe(attempt?.verifier, "sso.pkce.cookie")
    );
    expect(cookie).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/api/auth/sso",
    });
    expect(res.headers.get("location")).not.toContain(
      revealSecret(attempt!.verifier, "sso.pkce.cookie")
    );
  });

  it("refuses an unconfigured or unknown provider without calling the provider", async () => {
    for (const p of ["apple", "facebook"]) {
      const res = await startReq(p);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(
        `${ORIGIN}/auth?error=feature.not_configured`
      );
    }
    delete process.env.SSO_PROVIDERS;
    expect((await startReq("google")).headers.get("location")).toContain(
      "error=feature.not_configured"
    );
    expect(mockProvider.initiateSso).not.toHaveBeenCalled();
  });

  it("returns to sign-in with the provider's code when initiation fails", async () => {
    mockProvider.initiateSso.mockResolvedValue({ success: false, error: "x" });
    const res = await startReq("google");
    expect(res.headers.get("location")).toBe(`${ORIGIN}/auth?error=auth.sso_failed`);
    expect(res.cookies.get(SSO_COOKIE)).toBeUndefined();
  });

  it("returns to sign-in with auth.sso_failed when the provider throws (PR-16)", async () => {
    mockProvider.initiateSso.mockRejectedValue(new Error("network"));
    const res = await startReq("google");
    expect(res.headers.get("location")).toBe(`${ORIGIN}/auth?error=auth.sso_failed`);
    expect(res.cookies.get(SSO_COOKIE)).toBeUndefined();
  });
});

// ── POST /api/auth/sso/callback ──────────────────────────────────────────

function callbackReq(body: unknown, cookie?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cookie !== undefined) headers.cookie = `${SSO_COOKIE}=${cookie}`;
  return callback(
    new NextRequest(`${ORIGIN}/api/auth/sso/callback`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );
}

/** A fresh token's text (a forged cookie, a body field: what a browser would send). */
function token(): string {
  return text(randomToken());
}

function attemptCookie(state = randomToken(), verifier = randomToken()) {
  return {
    // The state as the browser sends it back in the callback's body.
    state: text(state),
    verifier,
    cookie: encodeSsoAttempt({ provider: "google", state, verifier }),
  };
}

function cleared(
  res: Response & {
    cookies: { get(n: string): { value: string; maxAge?: number } | undefined };
  }
) {
  const c = res.cookies.get(SSO_COOKIE);
  return c?.value === "" && c.maxAge === 0;
}

describe("POST /api/auth/sso/callback", () => {
  it("exchanges the code with the stored verifier and returns the session, not the ID token", async () => {
    const { state, verifier, cookie } = attemptCookie();
    mockProvider.handleSsoCallback.mockResolvedValue({
      success: true,
      userId: "u-1",
      accessToken: Secret.of("access"),
      refreshToken: Secret.of("refresh"),
      idToken: Secret.of(`h.${b64url({ email: "r@x.com", email_verified: true })}.s`),
      expiresIn: 3600,
    });

    const res = await callbackReq({ code: "the-code", state }, cookie);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      success: true,
      userId: "u-1",
      email: "r@x.com",
      emailVerified: true,
    });
    // No token reaches the browser (ADR-057): not in the body, not in a cookie. The session
    // cookie carries an opaque id, HttpOnly, and the old refresh cookie is only ever cleared.
    const raw = res.headers.get("set-cookie") ?? "";
    expect(JSON.stringify(body) + raw).not.toMatch(/access|refresh"|h\.[\w-]+\.s/);
    expect(res.cookies.get("pf_session")).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
    });
    expect(res.cookies.get("pf_session")?.value).toMatch(/^[\w-]{43}$/);
    expect(res.cookies.get("pf_refresh")?.value ?? "").toBe("");
    expect(mockProvider.handleSsoCallback).toHaveBeenCalledWith(
      "google",
      "the-code",
      `${ORIGIN}/auth/callback`,
      {
        codeVerifier: secretWith(
          revealSecret(verifier, "sso.pkce.cookie"),
          "sso.pkce.code-exchange"
        ),
      }
    );
    expect(cleared(res)).toBe(true);
  });

  it("refuses a state that doesn't match, and never exchanges", async () => {
    const { cookie } = attemptCookie();
    const res = await callbackReq({ code: "c", state: token() }, cookie);
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("auth.sso_failed");
    expect(mockProvider.handleSsoCallback).not.toHaveBeenCalled();
    expect(cleared(res)).toBe(true);
  });

  it("refuses when there is no attempt from this browser", async () => {
    for (const cookie of [undefined, "garbage"]) {
      const res = await callbackReq({ code: "c", state: token() }, cookie);
      expect((await res.json()).code).toBe("auth.sso_failed");
    }
    expect(mockProvider.handleSsoCallback).not.toHaveBeenCalled();
  });

  it("validates the body", async () => {
    const { cookie } = attemptCookie();
    expect((await (await callbackReq("{", cookie)).json()).code).toBe(
      "request.invalid_json"
    );
    expect((await (await callbackReq({ state: "s" }, cookie)).json()).code).toBe(
      "request.missing_fields"
    );
    expect(mockProvider.handleSsoCallback).not.toHaveBeenCalled();
  });

  it("refuses when the provider is no longer configured", async () => {
    const { state, cookie } = attemptCookie();
    delete process.env.SSO_PROVIDERS;
    const res = await callbackReq({ code: "c", state }, cookie);
    expect(res.status).toBe(501);
    expect(mockProvider.handleSsoCallback).not.toHaveBeenCalled();
  });

  it("maps a failed exchange to its code (default auth.sso_failed), no session cookie", async () => {
    const { state, cookie } = attemptCookie();
    mockProvider.handleSsoCallback.mockResolvedValue({ success: false, error: "400" });
    const res = await callbackReq({ code: "c", state }, cookie);
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("auth.sso_failed");
    expect(res.cookies.get("pf_session")).toBeUndefined();
    expect(cleared(res)).toBe(true);
  });

  it("[hostile:store-down] answers a provider that throws as a coded 500 and ends the attempt (PR-16)", async () => {
    const { state, cookie } = attemptCookie();
    mockProvider.handleSsoCallback.mockRejectedValue(new Error("network"));
    const res = await callbackReq({ code: "c", state }, cookie);
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("internal.error");
    expect(res.cookies.get("pf_session")).toBeUndefined();
    expect(cleared(res)).toBe(true);
  });
});

// ── TASK-222 (E-113): the page asked for travels with the attempt, never through the browser ──
describe("single sign-on returns to the page asked for (TASK-222, E-113)", () => {
  const startAsked = (redirect: string) =>
    start(
      new NextRequest(
        `${ORIGIN}/api/auth/sso/google?redirect=${encodeURIComponent(redirect)}`
      ),
      { params: Promise.resolve({ provider: "google" }) }
    );
  const signedOn = () =>
    mockProvider.handleSsoCallback.mockResolvedValue({
      success: true,
      userId: "u-1",
      accessToken: Secret.of("access"),
      refreshToken: Secret.of("refresh"),
      idToken: Secret.of(`h.${b64url({ email: "r@x.com", email_verified: true })}.s`),
      expiresIn: 3600,
    });

  it("the start keeps a page of this site in the attempt's httpOnly cookie, and the callback answers it", async () => {
    mockProvider.initiateSso.mockResolvedValue({
      success: true,
      redirectUrl: "https://pfx.auth.us-east-1.amazoncognito.com/oauth2/authorize?x=1",
    });
    const res = await startAsked("/admin?section=users");
    const attempt = decodeSsoAttempt(res.cookies.get(SSO_COOKIE)?.value);
    expect(attempt?.returnTo).toBe("/admin?section=users");
    // Not in the provider's address: the path stays here.
    expect(res.headers.get("location")).not.toContain("section");
    signedOn();
    const done = await callbackReq(
      { code: "the-code", state: text(attempt!.state) },
      res.cookies.get(SSO_COOKIE)!.value
    );
    expect(await done.json()).toMatchObject({
      success: true,
      returnTo: "/admin?section=users",
    });
  });

  it.each([
    "//evil.example/",
    "https://evil.example/",
    "/\\evil.example",
    "/auth?view=two-step",
  ])(
    "hostile:open-redirect — the start keeps no page that is not this site's: %s",
    async (redirect) => {
      mockProvider.initiateSso.mockResolvedValue({
        success: true,
        redirectUrl: "https://pfx.auth.us-east-1.amazoncognito.com/oauth2/authorize?x=1",
      });
      const res = await startAsked(redirect);
      expect(
        decodeSsoAttempt(res.cookies.get(SSO_COOKIE)?.value)?.returnTo
      ).toBeUndefined();
    }
  );

  it("hostile:forged-cookie — an attempt cookie naming another site is never answered", async () => {
    const state = token();
    const forged = `google.${state}.${token()}.${Buffer.from("//evil.example/").toString("base64url")}`;
    signedOn();
    const res = await callbackReq({ code: "the-code", state }, forged);
    expect(res.status).toBe(200);
    expect((await res.json()).returnTo).toBeUndefined();
  });

  it("a failed start returns to sign-in still asking for the page", async () => {
    mockProvider.initiateSso.mockResolvedValue({ success: false, error: "x" });
    const res = await startAsked("/account");
    expect(res.headers.get("location")).toBe(
      `${ORIGIN}/auth?error=auth.sso_failed&redirect=%2Faccount`
    );
  });

  it("an attempt's kept path round-trips; one that is not a path is malformed", () => {
    const attempt = {
      provider: "google" as const,
      state: randomToken(),
      verifier: randomToken(),
      returnTo: "/a?b=c#d",
    };
    expect(plainAttempt(decodeSsoAttempt(encodeSsoAttempt(attempt)))).toEqual(
      plainAttempt(attempt)
    );
    expect(
      decodeSsoAttempt(
        `google.${token()}.${token()}.${Buffer.from("evil").toString("base64url")}`
      )
    ).toBeNull();
  });
});
