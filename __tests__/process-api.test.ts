import { POST } from "@/app/api/process/route";
import { sessionHeadersFor } from "@/__tests__/helpers/session";
import { NextRequest } from "next/server";
import { registerAuthProvider } from "@/platform/auth/config";
import { createMockAuthProvider } from "@/platform/auth/mock-provider";
import { mintGuestToken } from "@/platform/auth/guest-token";
import {
  MemoryGuestUsageStore,
  setGuestUsageStore,
  type GuestUsageStore,
} from "@/platform/auth/guest-allowance";
import { checkOutputSafety, checkSafety } from "@/lib/safety";
import { textToSpeech } from "@/lib/tts";
import { getConfig } from "@/platform/auth/platform-config";
import { InMemoryRateLimiter, setRateLimiter } from "@/platform/rate-limit";
import { revealSecret } from "@/platform/kernel/secret-reveal";
import { revealMaybe } from "./helpers/reveal";

jest.mock("@/lib/safety", () => ({
  checkSafety: jest.fn().mockResolvedValue({ safe: true }),
  checkOutputSafety: jest.fn().mockResolvedValue({ safe: true }),
}));

jest.mock("@/lib/translate", () => ({
  translateToAllLanguages: jest.fn().mockResolvedValue([
    { code: "en", language: "English", flag: "🇺🇸", translated: "Hello world" },
    { code: "hi", language: "Hindi", flag: "🇮🇳", translated: "नमस्ते दुनिया" },
    { code: "es", language: "Spanish", flag: "🇪🇸", translated: "Hola mundo" },
  ]),
}));

jest.mock("@/lib/tts", () => ({
  textToSpeech: jest.fn().mockResolvedValue("base64audio=="),
}));

jest.mock("@/platform/auth/account-status-guard", () => ({
  checkAccountStatus: jest
    .fn()
    .mockResolvedValue({ allowed: true, accountStatus: "active", feature: "translate" }),
}));

jest.mock("@/platform/auth/platform-config", () => ({
  getConfig: jest.fn(),
}));
// The feature's permission (translate → can_translate, TASK-194): the caller's role has it.
jest.mock("@/platform/auth/permissions-cache", () => ({
  ...jest.requireActual("@/platform/auth/permissions-cache"),
  hasCachedPermission: async () => true,
  // By the account and, for a guest, the guest role (TASK-194 round 1, C2/C3).
  hasAccountPermission: async () => true,
  hasGuestPermission: async () => true,
  accountPermissionStanding: async () => "held",
}));

const mockGetConfig = getConfig as jest.MockedFunction<typeof getConfig>;

/** Governed settings for a test: the guest allowance, and the daily paid-request quota (X-12). */
function settings(allowance: number, dailyQuota = 200): void {
  mockGetConfig.mockImplementation((async (key: string) =>
    key === "ai.daily_paid_requests_per_actor" ? dailyQuota : allowance) as never);
}
let userToken = "";

beforeAll(async () => {
  const mock = createMockAuthProvider();
  registerAuthProvider(mock);
  userToken =
    revealMaybe((await mock.signIn("a@b.c", "x")).accessToken, "mock-provider.token") ??
    "";
});

beforeEach(() => {
  setGuestUsageStore(new MemoryGuestUsageStore());
  mockGetConfig.mockReset();
  settings(5);
  setRateLimiter(new InMemoryRateLimiter({ cleanupIntervalMs: 0 }));
  (checkSafety as jest.Mock).mockClear();
});

/** A POST from a browser whose session holds `token` (ADR-057); null: no session. */
async function makeRequest(
  body: unknown,
  token: string | null = userToken
): Promise<NextRequest> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(token ? await sessionHeadersFor(token, { origin: "http://localhost:3000" }) : {}),
  };
  return new NextRequest("http://localhost:3000/api/process", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

// Hostile cases (REVIEW.md 3):
// hostile:self n/a: a translation names no account, so there is no self to act on
// hostile:id-spelling n/a: the route takes no id, only the text to translate

describe("POST /api/process", () => {
  it.each([
    ["malformed JSON", "{not json", "request.invalid_json"],
    ["null", "null", "request.invalid_body"],
  ])(
    "answers %s with a coded 400 before any paid call (audit I-5)",
    async (_l, raw, code) => {
      const res = await POST(
        new NextRequest("http://localhost:3000/api/process", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(await sessionHeadersFor(userToken, { origin: "http://localhost:3000" })),
          },
          body: raw,
        })
      );
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(code);
      expect(checkSafety).not.toHaveBeenCalled();
    }
  );

  it("returns 400 for missing text", async () => {
    const res = await POST(await makeRequest({}));
    expect(res.status).toBe(400);
  });

  it("returns 400 for empty text", async () => {
    const res = await POST(await makeRequest({ text: "   " }));
    expect(res.status).toBe(400);
  });

  it("returns 400 for text over 100 chars", async () => {
    const res = await POST(await makeRequest({ text: "a".repeat(101) }));
    expect(res.status).toBe(400);
  });

  it("returns 200 with translations for valid text", async () => {
    const res = await POST(await makeRequest({ text: "hello world" }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.translations).toHaveLength(3);
    expect(res.headers.get("X-Guest-Translations-Remaining")).toBeNull();
  });

  it("returns error when safety check fails", async () => {
    (checkSafety as jest.Mock).mockResolvedValueOnce({
      safe: false,
      reason: "inappropriate content",
      decision: "block",
    });
    const res = await POST(await makeRequest({ text: "unsafe content" }));
    expect(res.status).toBe(422);
    const data = await res.json();
    expect(data.code).toBe("content.rejected");
    expect(JSON.stringify(data)).not.toContain("inappropriate content");
  });

  // TASK-211 (N-119): only a block is content.rejected (the decision the screen links to appeal).
  it.each([
    ["escalate", 422, "content.held_for_review"],
    ["unjudged", 503, "service.unavailable"],
  ])(
    "input screened %s: %d %s, nothing translated",
    async (decision, status, expected) => {
      (checkSafety as jest.Mock).mockResolvedValueOnce({ safe: false, decision });
      const res = await POST(await makeRequest({ text: "held content" }));
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(expected);
    }
  );

  // TASK-204 (N-47, audit D-17): the translations are screened before speech or the response.
  it("screens the translations once, before any speech is made", async () => {
    (checkOutputSafety as jest.Mock).mockClear();
    (textToSpeech as jest.Mock).mockClear();
    const res = await POST(await makeRequest({ text: "hello" }));
    expect(res.status).toBe(200);
    expect(checkOutputSafety).toHaveBeenCalledTimes(1);
    expect((checkOutputSafety as jest.Mock).mock.calls[0][0]).toBe(
      "Hello world\nनमस्ते दुनिया\nHola mundo"
    );
    expect((checkOutputSafety as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (textToSpeech as jest.Mock).mock.invocationCallOrder[0]
    );
  });

  it("[hostile] withholds every translation the output screen refuses: coded, no speech made", async () => {
    (checkOutputSafety as jest.Mock).mockResolvedValueOnce({
      safe: false,
      reason: "slur x",
    });
    (textToSpeech as jest.Mock).mockClear();
    const res = await POST(await makeRequest({ text: "hello" }));
    expect(res.status).toBe(422);
    const body = await res.json();
    // The model's output, not the user's content: withheld, nothing to appeal (TASK-211).
    expect(body.code).toBe("content.withheld");
    expect(JSON.stringify(body)).not.toContain("slur");
    expect(JSON.stringify(body)).not.toContain("Hola");
    expect(textToSpeech).not.toHaveBeenCalled();
  });

  it("[hostile:store-down] withholds when the output screen cannot run (fail closed)", async () => {
    (checkOutputSafety as jest.Mock).mockRejectedValueOnce(new Error("classifier down"));
    const res = await POST(await makeRequest({ text: "hello" }));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("content.withheld");
  });

  it("returns translations with audio", async () => {
    const res = await POST(await makeRequest({ text: "hello" }));
    const data = await res.json();
    data.translations.forEach((t: { audioBase64: string }) => {
      expect(t.audioBase64).toBe("base64audio==");
    });
  });
});

describe("POST /api/process — actors and the guest allowance (ADR-050 D4)", () => {
  it("[hostile:role] refuses an anonymous request before any paid call", async () => {
    const res = await POST(await makeRequest({ text: "hello" }, null));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("auth.required");
    expect(checkSafety).not.toHaveBeenCalled();
  });

  it("serves a guest up to the allowance, then asks them to sign in", async () => {
    settings(2);
    const token = revealSecret((await mintGuestToken()).token, "guest-token.verify");

    const first = await POST(await makeRequest({ text: "hello" }, token));
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Guest-Translations-Remaining")).toBe("1");

    const second = await POST(await makeRequest({ text: "hello" }, token));
    expect(second.status).toBe(200);
    expect(second.headers.get("X-Guest-Translations-Remaining")).toBe("0");

    (checkSafety as jest.Mock).mockClear();
    const third = await POST(await makeRequest({ text: "hello" }, token));
    expect(third.status).toBe(403);
    const body = await third.json();
    expect(body.code).toBe("guest.allowance_exhausted");
    expect(body.params).toEqual({ limit: 2 });
    expect(body.message).toBe(
      "You've used all 2 free translations. Sign in to keep translating."
    );
    expect(checkSafety).not.toHaveBeenCalled();
  });

  it("an invalid request does not spend the allowance", async () => {
    settings(1);
    const token = revealSecret((await mintGuestToken()).token, "guest-token.verify");
    expect((await POST(await makeRequest({ text: "   " }, token))).status).toBe(400);
    expect((await POST(await makeRequest({ text: "hello" }, token))).status).toBe(200);
  });

  it("clamps a governed value outside 1–10", async () => {
    settings(0);
    const token = revealSecret((await mintGuestToken()).token, "guest-token.verify");
    expect((await POST(await makeRequest({ text: "hello" }, token))).status).toBe(200);
    expect((await POST(await makeRequest({ text: "hello" }, token))).status).toBe(403);
  });

  it("users are not limited", async () => {
    settings(1);
    for (let i = 0; i < 3; i++) {
      expect((await POST(await makeRequest({ text: "hello" }))).status).toBe(200);
    }
  });

  it("fails closed when the usage store fails — no paid call is made uncounted", async () => {
    const broken: GuestUsageStore = {
      consume: jest.fn().mockRejectedValue(new Error("db down")),
      used: jest.fn(),
      reset: jest.fn(),
    };
    setGuestUsageStore(broken);
    const token = revealSecret((await mintGuestToken()).token, "guest-token.verify");
    const res = await POST(await makeRequest({ text: "hello" }, token));
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("internal.error");
    expect(checkSafety).not.toHaveBeenCalled();
  });
});

describe("POST /api/process — daily paid-request quota (audit X-12)", () => {
  it("refuses a user past the daily quota with 429, before any paid call", async () => {
    settings(5, 2);
    for (let i = 0; i < 2; i++) {
      expect((await POST(await makeRequest({ text: "hello" }))).status).toBe(200);
    }
    (checkSafety as jest.Mock).mockClear();
    const res = await POST(await makeRequest({ text: "hello" }));
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("rate.limited");
    expect(checkSafety).not.toHaveBeenCalled();
  });

  it("does not count a request refused by validation", async () => {
    settings(5, 1);
    expect((await POST(await makeRequest({ text: "   " }))).status).toBe(400);
    expect((await POST(await makeRequest({ text: "hello" }))).status).toBe(200);
  });
});
