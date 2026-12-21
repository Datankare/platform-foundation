/**
 * Auth provider contract — PF reference Cognito arm (ADR-027).
 *
 * Runs the synced AuthProvider conformance kit against the real
 * CognitoAuthProvider, with the Cognito REST API stubbed by an action router.
 * This is the consumer-reimplemented abstraction, so a contract change in the
 * kit re-runs here and fails if the real impl no longer conforms — the tripwire
 * the whole convention exists for. Playform mirrors this with its own arm.
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  runAuthProviderContract,
  AUTH_CONTRACT,
  type AuthContractFixtures,
} from "./contract/auth-provider-contract";
import {
  CognitoAuthProvider,
  type CognitoConfig,
} from "@/platform/auth/cognito-provider";
import { mintGuestToken } from "@/platform/auth/guest-token";
import { TEST_JWKS, signJwt } from "./helpers/test-jwt";
import { Secret } from "@/platform/kernel/secret";
import { revealSecret } from "@/platform/kernel/secret-reveal";

const C = AUTH_CONTRACT;

const TEST_CONFIG: CognitoConfig = {
  region: "us-east-1",
  userPoolId: "us-east-1_TestPool",
  clientId: "test-client-id",
  // TASK-101: SSO needs the declared hosted sign-in domain.
  hostedUiDomain: "testpool.auth.us-east-1.amazoncognito.com",
  timeoutMs: 5000,
  jwks: TEST_JWKS,
  // ADR-057 D7: the user a token names is read, signed out everywhere and its factor removed
  // with the administrative key — never with the user's own token.
  adminCredentials: {
    accessKeyId: Secret.of("AKIAIOSFODNN7EXAMPLE"),
    secretAccessKey: Secret.of("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
  },
};

// Signed as the pool signs (review 8 M5: the provider checks the signature before GetUser).
function fakeJwt(payload: Record<string, unknown>): string {
  return signJwt(payload);
}

// An access token issued to this app client by this pool (audit A-3).
const VALID_ACCESS_TOKEN = fakeJwt({
  sub: "user-123",
  email: C.email,
  token_use: "access",
  client_id: TEST_CONFIG.clientId,
  iss: `https://cognito-idp.${TEST_CONFIG.region}.amazonaws.com/${TEST_CONFIG.userPoolId}`,
  iat: 1000,
  exp: 9_999_999_999,
});

// ADR-050 D4: a valid guest token is one the platform minted and signed — a hand-built
// payload is exactly the forgery TASK-098 closes. Minted in beforeAll (minting is async); the
// kit reads the fixture at test time.
let VALID_GUEST_TOKEN = "";
beforeAll(async () => {
  VALID_GUEST_TOKEN = revealSecret((await mintGuestToken()).token, "guest-token.verify");
  cognitoFixtures.validGuestToken = VALID_GUEST_TOKEN;
});

interface CognitoPayload {
  AuthFlow?: string;
  AuthParameters?: {
    PASSWORD?: string;
    USERNAME?: string;
    REFRESH_TOKEN?: string;
  };
  AccessToken?: string;
  Username?: string;
  PreviousPassword?: string;
  ChallengeName?: string;
  ChallengeResponses?: {
    SOFTWARE_TOKEN_MFA_CODE?: string;
    NEW_PASSWORD?: string;
    USERNAME?: string;
  };
}

function ok(body: Record<string, unknown>) {
  return { ok: true, status: 200, json: async () => body };
}

function errBody(type: string, message: string, status = 400) {
  return { ok: false, status, json: async () => ({ __type: type, message }) };
}

function authResult(sub = "user-123") {
  return {
    AuthenticationResult: {
      AccessToken: fakeJwt({ sub }),
      RefreshToken: "refresh-tok",
      IdToken: "id-tok",
      ExpiresIn: 3600,
    },
  };
}

function routeCognito(action: string, payload: CognitoPayload) {
  switch (action) {
    case "SignUp":
      return ok({ UserSub: "new-user-456", UserConfirmed: false });

    case "InitiateAuth": {
      if (payload.AuthFlow === "REFRESH_TOKEN_AUTH") {
        return ok({
          AuthenticationResult: {
            AccessToken: fakeJwt({ sub: "user-123" }),
            IdToken: "id-tok",
            ExpiresIn: 3600,
          },
        });
      }
      const pw = payload.AuthParameters?.PASSWORD;
      if (pw === C.mfaPassword) {
        return ok({ ChallengeName: "SOFTWARE_TOKEN_MFA", Session: "mfa-session-1" });
      }
      if (pw === C.newPasswordTrigger) {
        return ok({ ChallengeName: "NEW_PASSWORD_REQUIRED", Session: "newpw-session-1" });
      }
      if (pw === C.wrongPassword) {
        return errBody("NotAuthorizedException", "Incorrect username or password.");
      }
      return ok(authResult());
    }

    // The pool's record of the user a signed token names (ADR-057 D7): asked with the
    // administrative key, by username — the token itself is not presented.
    case "AdminGetUser":
      if (payload.Username === "user-123") {
        return ok({
          Username: "user-123",
          Enabled: true,
          UserAttributes: [
            { Name: "sub", Value: "user-123" },
            { Name: "email", Value: C.email },
            { Name: "email_verified", Value: "true" },
          ],
        });
      }
      return errBody("UserNotFoundException", "User does not exist.");

    case "GetUser":
      if (payload.AccessToken === VALID_ACCESS_TOKEN) {
        return ok({
          Username: "user-123",
          UserAttributes: [
            { Name: "sub", Value: "user-123" },
            { Name: "email", Value: C.email },
            { Name: "email_verified", Value: "true" },
          ],
        });
      }
      return errBody("NotAuthorizedException", "Invalid Access Token");

    case "ChangePassword":
      if (payload.PreviousPassword === C.wrongPassword) {
        return errBody("NotAuthorizedException", "Incorrect password");
      }
      return ok({});

    case "AssociateSoftwareToken":
      return ok({ SecretCode: "MOCKSECRET123" });

    case "RespondToAuthChallenge": {
      if (payload.ChallengeName === "SOFTWARE_TOKEN_MFA") {
        if (payload.ChallengeResponses?.SOFTWARE_TOKEN_MFA_CODE === C.totpCode) {
          return ok(authResult());
        }
        return errBody("CodeMismatchException", "Invalid code");
      }
      if (payload.ChallengeName === "NEW_PASSWORD_REQUIRED") {
        if (payload.ChallengeResponses?.NEW_PASSWORD === C.weakPassword) {
          return errBody(
            "InvalidPasswordException",
            "Password does not meet requirements"
          );
        }
        return ok(authResult());
      }
      return ok(authResult());
    }

    case "ListDevices":
      return ok({
        Devices: [
          {
            DeviceKey: "dev-1",
            DeviceAttributes: [{ Name: "device_name", Value: "Test Device" }],
            DeviceLastAuthenticatedDate: "2026-01-01T00:00:00Z",
          },
        ],
      });

    case "RevokeToken":
    case "AdminUserGlobalSignOut":
    case "AdminSetUserMFAPreference":
    case "ForgotPassword":
    case "ConfirmForgotPassword":
    case "ConfirmSignUp":
    case "ResendConfirmationCode":
    case "VerifySoftwareToken":
    case "SetUserMFAPreference":
    case "ForgetDevice":
    case "DeleteUser":
      return ok({});

    default:
      return ok({});
  }
}

const originalFetch = global.fetch;

beforeAll(() => {
  const fetchMock = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      // SSO token exchange uses the hosted-UI domain, not the cognito-idp endpoint.
      if (url.includes("/oauth2/token")) {
        return ok({
          access_token: fakeJwt({ sub: "sso-user" }),
          refresh_token: "sso-refresh",
          id_token: "sso-id",
          expires_in: 3600,
        }) as unknown as Response;
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      // A signed (administrative) call's header names are lower-case.
      const action =
        (headers["X-Amz-Target"] ?? headers["x-amz-target"] ?? "").split(".")[1] ?? "";
      const payload = init?.body
        ? (JSON.parse(String(init.body)) as CognitoPayload)
        : ({} as CognitoPayload);
      return routeCognito(action, payload) as unknown as Response;
    }
  );
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = originalFetch;
});

const cognitoFixtures: AuthContractFixtures = {
  makeProvider: () => new CognitoAuthProvider(TEST_CONFIG),
  validAccessToken: VALID_ACCESS_TOKEN,
  validUserId: "user-123",
  invalidAccessToken: "invalid-token",
  validRefreshToken: "valid-refresh-token",
  mfaSession: "mfa-session-1",
  newPasswordSession: "newpw-session-1",
  validGuestToken: VALID_GUEST_TOKEN,
  invalidGuestToken: "not-a-guest-token",
};

describe("AuthProvider contract — Cognito (PF reference impl)", () => {
  runAuthProviderContract(cognitoFixtures);
});
