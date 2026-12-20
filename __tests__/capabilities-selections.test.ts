/**
 * __tests__/capabilities-selections.test.ts — the capabilities answers never carry an unrecognised
 * selector value (platform TASK-235 R4; reviews R3-A L1 = R3-B L3)
 *
 * `/api/agent/capabilities` (any verified caller, guests included) and `/api/admin/capabilities`
 * answer the provider selections. A module slot's value is answered only when it is one the slot
 * declares; anything else — an API key pasted into STT_PROVIDER, SONG_ID_PROVIDER or
 * AUDIO_CONVERTER on a non-production run — is the fixed marker "(unrecognised)", in any
 * environment. The admin guard is real (over the test callers); the agent route's actor check is
 * stood in for; the registry, the modules and the routes are real.
 *
 * hostile:role n/a: who may call each route is admin-thin-routes' and the agent routes' own tests
 * hostile:self n/a: the answer names no account
 * hostile:store-down n/a: the selections are read from the settings, not a store
 * hostile:id-spelling n/a: no id is read from the request
 */

// The real admin guard runs, over the test callers (as admin-thin-routes does); the agent route's
// actor check is stood in for (a guest).
jest.mock("@/platform/auth/middleware", () => ({
  ...require("@/__tests__/helpers/test-identities").mockMiddleware(),
  requireActor: jest.fn(async () => ({ actor: { kind: "guest", id: "guest-1" } })),
}));
jest.mock("@/platform/auth/permissions-cache", () =>
  require("@/__tests__/helpers/test-identities").mockPermissionsCache()
);
jest.mock("@/platform/auth/account-status-guard", () =>
  require("@/__tests__/helpers/test-identities").mockAccountStatus()
);
jest.mock("@/platform/rate-limit", () =>
  require("@/__tests__/helpers/test-identities").mockRateLimit()
);

import { NextRequest } from "next/server";
import { authAs } from "@/__tests__/helpers/test-identities";
import { GET as agentGET } from "@/app/api/agent/capabilities/route";
import { GET as adminGET } from "@/app/api/admin/capabilities/route";
import {
  getActiveProviders,
  initProviders,
  resetProviders,
  UNRECOGNISED_SELECTION,
} from "@/platform/providers/registry";
import { getModules } from "@/platform/modules/registry";
import { logger } from "@/lib/logger";

// A 32-character lower-case hex value, as an access key looks (built, so no scanner reads it as
// one).
const KEY = "f".repeat(32);
/** R6 (review R5-A M-3): every slot — the core's and each registered module's. */
const CORE: ReadonlyArray<readonly [string, string]> = [
  ["AUTH_PROVIDER", "auth"],
  ["CACHE_PROVIDER", "cache"],
  ["AI_PROVIDER", "ai"],
  ["ERROR_REPORTER", "errorReporter"],
  ["REALTIME_PROVIDER", "realtime"],
  ["MODERATION_STORE", "moderationStore"],
  ["STRIKE_STORE", "strikeStore"],
  ["REVIEW_QUEUE_STORE", "reviewQueueStore"],
  ["EMBEDDING_PROVIDER", "embeddingProvider"],
  ["APP_STATE_STORE", "appStateStore"],
  ["TRAJECTORY_STORE", "trajectoryStore"],
  ["BUDGET_STORE", "budgetStore"],
  ["PROPOSAL_STORE", "proposalStore"],
  ["EFFECT_LEDGER", "effectLedger"],
  ["APPROVAL_POLICY_STORE", "approvalPolicyStore"],
  ["GUEST_USAGE_STORE", "guestUsageStore"],
  ["RATE_LIMIT_STORE", "rateLimiter"],
  ["JOB_STORE", "jobStore"],
];
const MODULE_SLOTS: ReadonlyArray<readonly [string, string]> = getModules().flatMap((m) =>
  m.providers.map((p) => [p.envVar, p.slot] as const)
);
const SETTINGS: ReadonlyArray<readonly [string, string]> = [...CORE, ...MODULE_SLOTS];
/**
 * R9: `npm run test:core` (PF_TEST_MODULES=none, ADR-054 §4) registers no module, so only the
 * core's slots exist; the module assertions are held to the run that registers the app's modules,
 * and each mode asserts which one it is (as dependency-probe-coverage does).
 */
const CORE_ONLY = process.env.PF_TEST_MODULES === "none";
const saved: Record<string, string | undefined> = {};

// The app's modules (audio-convert, translation, voice, song-id) are registered by jest.setup.ts.
beforeEach(() => {
  for (const [name] of SETTINGS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const [name] of SETTINGS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

const req = (path: string) =>
  new NextRequest(`http://localhost${path}`, { headers: authAs("super_admin") });

describe("(R4, R3-A L1 = R3-B L3) an unrecognised selector value is never answered", () => {
  it.each(SETTINGS)(
    "%s set to a pasted key: both routes answer the marker, never the key",
    async (name, slot) => {
      process.env[name] = KEY;
      for (const [route, get] of [
        ["/api/agent/capabilities", agentGET],
        ["/api/admin/capabilities", adminGET],
      ] as const) {
        const res = await get(req(route));
        expect([route, res.status]).toEqual([route, 200]);
        const text = await res.text();
        // What the route answered for the slot (a slot the route does not list is undefined).
        const answered = (
          JSON.parse(text) as { providerSelections: Record<string, string> }
        ).providerSelections[slot];
        expect([route, answered === KEY ? "the pasted key" : "not the key"]).toEqual([
          route,
          "not the key",
        ]);
        expect(text).not.toContain(KEY);
      }
      expect([
        name,
        getActiveProviders()[slot as keyof ReturnType<typeof getActiveProviders>],
      ]).toEqual([name, UNRECOGNISED_SELECTION]);
    }
  );

  it("(R6, R5-A M-3) every slot is listed: the core's eighteen and the modules' (self-test)", () => {
    expect(CORE).toHaveLength(18);
    // The mode is the one the run asked for: modules registered unless PF_TEST_MODULES=none.
    expect(["modules registered", getModules().length > 0]).toEqual([
      "modules registered",
      !CORE_ONLY,
    ]);
    if (CORE_ONLY) {
      expect(SETTINGS).toEqual(CORE);
    } else {
      expect(SETTINGS.length).toBeGreaterThanOrEqual(CORE.length + 3);
      expect(SETTINGS.map(([n]) => n)).toEqual(
        expect.arrayContaining(["EMBEDDING_PROVIDER", "STT_PROVIDER", "AUDIO_CONVERTER"])
      );
    }
    // R9: the list is the registry's, slot for slot, in both modes — a slot the routes answer from
    // getActiveProviders that is not listed here would go untested above.
    expect(Object.keys(getActiveProviders()).sort()).toEqual(
      SETTINGS.map(([, slot]) => slot).sort()
    );
  });

  it("(R6, R5-A M-3) the boot log never prints a slot's raw value", () => {
    const info = jest.spyOn(logger, "info");
    process.env.EMBEDDING_PROVIDER = KEY;
    process.env.ERROR_REPORTER = KEY;
    try {
      resetProviders();
      initProviders();
      const boot = info.mock.calls.find(
        ([msg]) => msg === "Platform providers initialized"
      );
      expect(boot).toBeDefined();
      expect([
        "the boot log carries a raw value",
        JSON.stringify(boot).includes(KEY),
      ]).toEqual(["the boot log carries a raw value", false]);
      expect(boot?.[1]).toMatchObject({
        embeddingProvider: UNRECOGNISED_SELECTION,
        errorReporter: UNRECOGNISED_SELECTION,
      });
    } finally {
      info.mockRestore();
    }
  });

  it("a declared value is answered as it is (and AUDIO_CONVERTER read trimmed, as its checks read it)", async () => {
    // A core slot's declared value other than its default, in both modes (R9).
    process.env.AI_PROVIDER = "mock";
    process.env.STT_PROVIDER = "google";
    process.env.AUDIO_CONVERTER = " passthrough ";
    const body = await (await agentGET(req("/api/agent/capabilities"))).json();
    expect(body.providerSelections).toMatchObject({ ai: "mock" });
    if (CORE_ONLY) {
      // No module is registered: its settings name no slot, and nothing is answered for them.
      expect(body.providerSelections).not.toHaveProperty("stt");
      expect(body.providerSelections).not.toHaveProperty("audioConverter");
    } else {
      expect(body.providerSelections).toMatchObject({
        stt: "google",
        audioConverter: "passthrough",
      });
    }
  });
});
