/**
 * app/api/auth/sso/[provider]/route.ts — Start single sign-on (TASK-101)
 *
 * GET /api/auth/sso/google — a browser navigation from the sign-in screen. Creates the attempt
 * (state + PKCE verifier) in an httpOnly cookie and redirects to the identity provider's hosted
 * sign-in. The provider returns the browser to /auth/callback, which completes the exchange
 * through POST /api/auth/sso/callback.
 *
 * This is a navigation, not a fetch, so a failure redirects to /auth?error=<code> (the sign-in
 * screen renders the catalog message) rather than showing a JSON body.
 *
 * `?redirect=<path>`: the page sign-in was asked to return to (TASK-222, E-113) — kept in the
 * attempt's cookie when it is a page of this site (platform/auth/return-path.ts), answered by the
 * callback route once the session has started, and kept on a failure's way back to sign-in.
 */

import { NextRequest, NextResponse } from "next/server";
import { initAuth } from "@/platform/auth/auth-init";
import { getAuthProvider } from "@/platform/auth/config";
import type { AuthProvider } from "@/platform/auth/provider";
import { isFeatureAvailable } from "@/platform/features";
import type { ErrorCode } from "@/platform/errors";
import { logger } from "@/lib/logger";
import {
  SSO_COOKIE,
  SSO_COOKIE_MAX_AGE_SECONDS,
  SSO_COOKIE_PATH,
  encodeSsoAttempt,
  isSsoProvider,
  pkceChallenge,
  randomToken,
  ssoRedirectUri,
} from "@/platform/auth/sso";
import { DEFAULT_RULES, enforceRateLimit } from "@/platform/rate-limit";
import { tenantRoute } from "@/platform/tenancy/route";
import { RETURN_PARAM, safeReturnPath } from "@/platform/auth/return-path";
import { type ResponseSchema, NOT_JSON } from "@/platform/errors/response-schema";

/** The page sign-in was asked to return to, if it is a page of this site (TASK-222, E-113). */
function askedFor(request: NextRequest): string | null {
  return safeReturnPath(
    request.nextUrl.searchParams.get("redirect"),
    request.nextUrl.origin
  );
}

function backToSignIn(request: NextRequest, code: ErrorCode): NextResponse {
  const url = new URL("/auth", request.nextUrl.origin);
  url.searchParams.set("error", code);
  // Back at sign-in, still asked to return to the same page.
  const returnTo = askedFor(request);
  if (returnTo) url.searchParams.set(RETURN_PARAM, returnTo);
  const response = NextResponse.redirect(url, 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** A redirect to the identity provider's sign-in page. */
const GET_RESPONSE: ResponseSchema = NOT_JSON;

export const GET = tenantRoute(async function GET(
  request: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  // ADR-052: rate limited before any work.
  const limited = await enforceRateLimit(request, DEFAULT_RULES.AUTH_SESSION);
  if (limited) return limited;
  const { provider } = await context.params;

  // ADR-050 D3: only configured providers are offered — and only they can be started.
  if (!isSsoProvider(provider) || !isFeatureAvailable(`sso_${provider}`)) {
    return backToSignIn(request, "feature.not_configured");
  }

  const state = randomToken();
  const verifier = randomToken();
  let result: Awaited<ReturnType<AuthProvider["initiateSso"]>>;
  try {
    initAuth();
    result = await getAuthProvider().initiateSso(
      provider,
      ssoRedirectUri(request.nextUrl.origin),
      // TASK-241: the state is a Secret across the seam; the provider reveals it only into the
      // identity provider's redirect.
      { state, codeChallenge: await pkceChallenge(verifier) }
    );
  } catch (err) {
    // A replaceable provider may throw, a misconfigured server register none: back to sign-in
    // with a code, never an uncoded 500.
    logger.error("SSO initiation threw", {
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
    return backToSignIn(request, "auth.sso_failed");
  }

  if (!result.success || !result.redirectUrl) {
    logger.warn("SSO initiation failed", { provider, error: result.error });
    return backToSignIn(request, result.errorCode ?? "auth.sso_failed");
  }

  const response = NextResponse.redirect(result.redirectUrl, 302);
  response.headers.set("Cache-Control", "no-store");
  const returnTo = askedFor(request);
  const attempt = { provider, state, verifier, ...(returnTo ? { returnTo } : {}) };
  response.cookies.set(SSO_COOKIE, encodeSsoAttempt(attempt), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: SSO_COOKIE_PATH,
    maxAge: SSO_COOKIE_MAX_AGE_SECONDS,
  });
  return response;
}, GET_RESPONSE);
