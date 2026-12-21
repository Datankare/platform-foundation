/**
 * app/api/auth/sso/callback/route.ts — Complete single sign-on (TASK-101)
 *
 * POST { code, state } from /auth/callback. Checks `state` against the attempt cookie set by
 * GET /api/auth/sso/[provider] (constant time), exchanges the code with the PKCE verifier, and
 * starts the session like sign-in: { success, userId, email, emailVerified } with the session
 * cookie — the provider's tokens stay on the server (sessionResponse, ADR-057). The attempt
 * cookie is cleared on every outcome — an attempt is used once. A completed sign-on also answers
 * `returnTo`: the page the attempt was asked to return to, checked again here as a page of this
 * site (TASK-222, E-113).
 */

import { NextRequest, NextResponse } from "next/server";
import {
  authResultResponse,
  callAuthProvider,
  sessionResponse,
} from "@/platform/auth/auth-response";
import { isFeatureAvailable } from "@/platform/features";
import { apiError, readJsonBody, type InputSchemaNode } from "@/platform/errors";
import { logger } from "@/lib/logger";
import {
  SSO_COOKIE,
  SSO_COOKIE_PATH,
  decodeSsoAttempt,
  idTokenIdentity,
  sameState,
  ssoRedirectUri,
} from "@/platform/auth/sso";
import { DEFAULT_RULES, enforceRateLimit } from "@/platform/rate-limit";
import { tenantRoute } from "@/platform/tenancy/route";
import { safeReturnPath } from "@/platform/auth/return-path";
import { sessionTenantRefusal } from "@/platform/tenancy/identity";
import type { ResponseSchema } from "@/platform/errors/response-schema";
import { authResultSchema } from "@/platform/auth/auth-response-schema";

/** The body this route reads (TASK-203, N-31): read against its schema — any other key refused. */
const CALLBACK_BODY_SCHEMA: InputSchemaNode = {
  type: "object",
  properties: {
    code: { type: "string" },
    state: { type: "string" },
  },
};

function endAttempt(response: NextResponse): NextResponse {
  response.cookies.set(SSO_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: SSO_COOKIE_PATH,
    maxAge: 0,
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

const POST_RESPONSE: ResponseSchema = authResultSchema({
  email: { type: "string" },
  emailVerified: { type: "boolean" },
  returnTo: { type: "string" },
});

export const POST = tenantRoute(async function POST(request: NextRequest) {
  // ADR-052: rate limited before any work.
  const limited = await enforceRateLimit(request, DEFAULT_RULES.AUTH_SESSION);
  if (limited) return limited;
  const read = await readJsonBody(request, CALLBACK_BODY_SCHEMA);
  if (!read.ok) return endAttempt(read.response);
  const body = read.body as { code?: unknown; state?: unknown };

  if (typeof body.code !== "string" || !body.code || typeof body.state !== "string") {
    return endAttempt(
      apiError("request.missing_fields", {
        params: { fields: ["code", "state"] },
        request,
      })
    );
  }

  const attempt = decodeSsoAttempt(request.cookies.get(SSO_COOKIE)?.value);
  if (!attempt || !sameState(attempt.state, body.state)) {
    // No attempt from this browser, an expired one, or a state that isn't ours: never exchange.
    logger.warn("SSO callback rejected: state mismatch or no attempt", {
      hasAttempt: attempt !== null,
    });
    return endAttempt(apiError("auth.sso_failed", { request }));
  }

  if (!isFeatureAvailable(`sso_${attempt.provider}`)) {
    return endAttempt(
      apiError("feature.not_configured", {
        params: { feature: `sso_${attempt.provider}` },
        request,
      })
    );
  }

  const code = body.code;
  const called = await callAuthProvider(
    (auth) =>
      auth.handleSsoCallback(
        attempt.provider,
        code,
        ssoRedirectUri(request.nextUrl.origin),
        // TASK-241: a Secret across the seam, revealed only into the provider's code exchange.
        { codeVerifier: attempt.verifier }
      ),
    { request, context: "SSO callback failed" }
  );
  if (!called.ok) return endAttempt(called.response);
  const result = called.result;

  if (!result.success || !result.accessToken) {
    logger.warn("SSO callback failed", {
      provider: attempt.provider,
      error: result.error,
    });
    return endAttempt(
      authResultResponse(
        { ...result, success: false, errorCode: result.errorCode ?? "auth.sso_failed" },
        { request, context: "SSO callback failed" }
      )
    );
  }

  // ADR-053 D2: the identity is this tenant's, or becomes it, or gets no session here.
  const refused = await sessionTenantRefusal(result, request);
  if (refused) return endAttempt(refused);

  const identity = idTokenIdentity(result.idToken);
  const returnTo = safeReturnPath(attempt.returnTo, request.nextUrl.origin);
  const response = await sessionResponse(
    {
      success: true,
      userId: result.userId,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresIn: result.expiresIn,
    },
    {
      request,
      context: "SSO callback failed",
      method: "sso",
      extra: {
        email: identity.email,
        emailVerified: identity.emailVerified,
        ...(returnTo ? { returnTo } : {}),
      },
    }
  );
  return endAttempt(response);
}, POST_RESPONSE);
