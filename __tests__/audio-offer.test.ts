/**
 * __tests__/audio-offer.test.ts — the page, GET /api/features and requireFeature answer the audio
 * offer from one function (TASK-235; DESIGN-56f2 §4.6, S5; CONFIRM-56f2 CF2-3, CF2-4)
 *
 * For each settings profile the home page's offer (offeredAudio), the public feature list and the
 * routes' gate agree, by configuration only: Music with ACRCloud configured, a "Sample results"
 * preview with the mock identifier under the harness only, upload with speech-to-text usable,
 * nothing with a refused converter setting; stored Music limits that are unusable leave Music
 * offered (the tap and the route say "can't be processed") — they never make the three disagree.
 *
 * hostile:role n/a: GET /api/features is public and answers every caller the same; the routes'
 * roles are their own tests
 * hostile:self n/a: reads the deployment's settings only; no caller acts on a record of its own
 * hostile:store-down n/a: the stored limits failing is the CF2-4 case below; the feature list reads
 * no store
 * hostile:id-spelling n/a: no id is read from the request; the answer depends on settings only
 */

jest.mock("@/platform/auth/platform-config", () => ({ getConfigNumber: jest.fn() }));

import { NextRequest } from "next/server";
import { getConfigNumber } from "@/platform/auth/platform-config";
import { GET as featuresGET } from "@/app/api/features/route";
import { requireFeature } from "@/platform/features";
import {
  audioOfferFromEnv,
  offeredAudio,
  offeredAudioForTests,
} from "@/platform/voice/audio-offer";
import { logger } from "@/lib/logger";
import { peekTenant } from "@/platform/tenancy/context";
import { ensureRequestTenant } from "@/platform/tenancy/request";
import { toClientPlain } from "@/platform/security/client-plain";
import * as audioRequest from "@/platform/voice/audio-request";
import type { TenantDirectory } from "@/platform/tenancy/directory";

/** The page's request: its address (no tenant directory read: single mode, its own tenant). */
const PAGE = { headers: new Headers({ host: "app.example" }) };
const DIRECTORY = {
  getTenant: async () => null,
  tenantForHost: async () => null,
} as unknown as TenantDirectory;
const offer = () =>
  offeredAudioForTests(PAGE.headers.get("host"), null, {
    env: process.env,
    directory: DIRECTORY,
  });

const config = getConfigNumber as jest.Mock;
const ACR = {
  SONG_ID_PROVIDER: "acrcloud",
  ACRCLOUD_HOST: "identify.example",
  ACRCLOUD_ACCESS_KEY: "k",
  ACRCLOUD_ACCESS_SECRET: "s",
};
const KEYS = [
  ...Object.keys(ACR),
  "GOOGLE_API_KEY",
  "STT_PROVIDER",
  "DEPLOYMENT_HOST",
  "AUDIO_CONVERTER",
  "AUDIO_CONVERTER_KEY",
  "AUDIO_CONVERTER_URL",
  "TENANCY_MODE",
  "TENANT_ID",
  "TENANT_HOST_HEADER",
];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k];
});
afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function use(env: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
}

const PROFILES: ReadonlyArray<
  [string, Record<string, string>, { music: boolean; preview: boolean; upload: boolean }]
> = [
  [
    "a bare deployment",
    { DEPLOYMENT_HOST: "vercel" },
    { music: false, preview: false, upload: false },
  ],
  [
    "staging/production (ACRCloud, Google)",
    { DEPLOYMENT_HOST: "vercel", ...ACR, GOOGLE_API_KEY: "g" },
    { music: true, preview: false, upload: true },
  ],
  [
    "dev (Google, no ACRCloud)",
    { DEPLOYMENT_HOST: "vercel", GOOGLE_API_KEY: "g" },
    { music: false, preview: false, upload: true },
  ],
  [
    "the CI harness (mock identifier and speech)",
    { DEPLOYMENT_HOST: "ci", STT_PROVIDER: "mock" },
    { music: true, preview: true, upload: true },
  ],
  [
    "CI with the Google key",
    { DEPLOYMENT_HOST: "ci", GOOGLE_API_KEY: "g" },
    { music: true, preview: true, upload: true },
  ],
  [
    "a deployment with the mock STT (refused)",
    { DEPLOYMENT_HOST: "vercel", STT_PROVIDER: "mock" },
    { music: false, preview: false, upload: false },
  ],
  [
    "a retired converter value",
    {
      DEPLOYMENT_HOST: "vercel",
      ...ACR,
      GOOGLE_API_KEY: "g",
      AUDIO_CONVERTER: "ffmpeg-service",
    },
    { music: false, preview: false, upload: false },
  ],
  [
    "a stray converter key",
    { DEPLOYMENT_HOST: "vercel", ...ACR, GOOGLE_API_KEY: "g", AUDIO_CONVERTER_KEY: "k" },
    { music: false, preview: false, upload: false },
  ],
];

async function publicFeatures(): Promise<
  Record<string, { available: boolean; preview?: boolean }>
> {
  const res = await featuresGET(new NextRequest("http://localhost/api/features"));
  expect(res.status).toBe(200);
  return ((await res.json()) as { features: Record<string, { available: boolean }> })
    .features;
}

describe("one offer for the page, /api/features and requireFeature (S5)", () => {
  beforeEach(() => {
    config.mockImplementation(async (key: string) =>
      key === "song_id.min_duration_seconds" ? 10 : 60
    );
  });

  it.each(PROFILES)("%s", async (_name, env, want) => {
    use(env);
    const page = await offer();
    const features = await publicFeatures();
    expect({
      music: page.musicIdentification || page.musicPreview,
      preview: page.musicPreview,
      upload: page.audioUpload,
    }).toEqual(want);
    expect(features.music_identification.available).toBe(want.music);
    expect(features.music_identification.preview === true).toBe(want.preview);
    expect(features.audio_upload.available).toBe(want.upload);
    // Reported, as a boolean, by /api/features (E15 / C7): a dropped entry is not "off".
    expect([
      "server_audio_conversion in /api/features",
      features.server_audio_conversion?.available,
    ]).toEqual(["server_audio_conversion in /api/features", false]);
    expect(page.convertInBrowser).toBe(true);
    expect(requireFeature("music_identification") === null).toBe(want.music);
    expect(requireFeature("audio_upload") === null).toBe(want.upload);
    expect(page.songLimits).toEqual(
      want.music ? { minSeconds: 10, maxSeconds: 15 } : null
    );
  });

  it("unusable stored limits: Music stays offered everywhere; the page carries no limits (CF2-4)", async () => {
    config.mockImplementation(async (key: string) =>
      key === "song_id.min_duration_seconds" ? 20 : 60
    );
    use({ DEPLOYMENT_HOST: "vercel", ...ACR, GOOGLE_API_KEY: "g" });
    const page = await offer();
    expect(page.musicIdentification).toBe(true);
    expect(page.songLimits).toBeNull();
    expect((await publicFeatures()).music_identification.available).toBe(true);
    expect(requireFeature("music_identification")).toBeNull();
  });

  it("the pure offer equals the page's flags", async () => {
    use({ DEPLOYMENT_HOST: "ci" });
    const { songLimits: _limits, ...flags } = await offer();
    expect(audioOfferFromEnv(process.env)).toEqual(flags);
  });

  it("/api/transcribe is gated like /api/extract: on audio_upload (WA-14)", () => {
    use({ DEPLOYMENT_HOST: "vercel", GOOGLE_API_KEY: "g", AUDIO_CONVERTER: "mock" });
    expect(requireFeature("audio_upload")?.status).toBe(501);
  });
  it("(R2, B-M1) the page's Music limits are the request's tenant's, as /api/identify reads them", async () => {
    const OVERRIDDEN = "00000000-0000-4000-8000-0000000000aa";
    // The tenant overrides the maximum to 12 s; every other scope keeps the default 60.
    config.mockImplementation(async (key: string) => {
      if (key === "song_id.min_duration_seconds") return 10;
      return peekTenant()?.tenantId === OVERRIDDEN ? 12 : 60;
    });
    use({
      DEPLOYMENT_HOST: "vercel",
      ...ACR,
      GOOGLE_API_KEY: "g",
      TENANCY_MODE: "single",
      TENANT_ID: OVERRIDDEN,
    });
    expect((await offer()).songLimits).toEqual({ minSeconds: 10, maxSeconds: 12 });
  });

  const TENANT = "00000000-0000-4000-8000-0000000000bb";
  const shared = (hosts: Record<string, string>, failing = false) =>
    ({
      getTenant: async (id: string) =>
        id === TENANT
          ? {
              id,
              slug: "t",
              name: "T",
              status: "active",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            }
          : null,
      tenantForHost: async (host: string) => {
        if (failing) throw new Error("directory down");
        return hosts[host] ?? null;
      },
    }) as unknown as TenantDirectory;

  it.each([
    ["single mode, any address", "single", "app.example", {}, false, true],
    [
      "shared mode, a mapped address",
      "shared",
      "t.example",
      { "t.example": TENANT },
      false,
      true,
    ],
    [
      "shared mode, an unmapped address",
      "shared",
      "other.example",
      { "t.example": TENANT },
      false,
      false,
    ],
    [
      "shared mode, the directory unreadable",
      "shared",
      "t.example",
      { "t.example": TENANT },
      true,
      false,
    ],
  ] as const)(
    "(R3, R2-A NF-4) %s: the page offers audio exactly when the routes serve the address",
    async (_name, mode, host, hosts, failing, served) => {
      config.mockImplementation(async (key: string) =>
        key === "song_id.min_duration_seconds" ? 10 : 60
      );
      use({
        DEPLOYMENT_HOST: "vercel",
        ...ACR,
        GOOGLE_API_KEY: "g",
        TENANCY_MODE: mode,
        ...(mode === "single" ? { TENANT_ID: TENANT } : { TENANT_HOST_HEADER: "host" }),
      });
      const directory = shared(hosts, failing);
      const page = await offeredAudioForTests(host, null, {
        env: process.env,
        directory,
      });
      // The routes' own resolution (the rate limiter's first step) for the same request.
      const route = await ensureRequestTenant(
        { headers: new Headers({ host }) },
        { env: process.env, directory }
      );
      expect(route.error === undefined).toBe(served);
      expect({
        music: page.musicIdentification,
        upload: page.audioUpload,
        limits: page.songLimits,
      }).toEqual(
        served
          ? { music: true, upload: true, limits: { minSeconds: 10, maxSeconds: 15 } }
          : { music: false, upload: false, limits: null }
      );
    }
  );

  it("(R6, R5-A L-1 / L-2) the read takes only the two header values, and never throws to the page", async () => {
    // No third parameter: the page cannot hand the module settings or a directory.
    expect(offeredAudio.length).toBe(2);
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      const failing = new Proxy(
        {},
        {
          get() {
            throw new Error("PLANTED_SECRET_IN_AN_ERROR");
          },
        }
      );
      const answered = await offeredAudioForTests("localhost", null, { env: failing });
      expect(["the read threw to the page", answered]).toEqual([
        "the read threw to the page",
        {
          musicIdentification: false,
          musicPreview: false,
          audioUpload: false,
          convertInBrowser: true,
          songLimits: null,
        },
      ]);
      // Logged by its class only — never the message.
      expect(error).toHaveBeenCalledWith(
        "Audio offer could not be read — nothing is offered",
        {
          errorClass: "Error",
          route: "platform/voice/audio-offer",
        }
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain(
        "PLANTED_SECRET_IN_AN_ERROR"
      );
    } finally {
      error.mockRestore();
    }
  });

  it("(R3, R2-A NF-1) a secret added to the stored limits never reaches the page's props", async () => {
    const SECRET = "PLANTED_SECRET_VALUE_FOR_THIS_TEST";
    const spy = jest
      .spyOn(audioRequest, "readSongLimits")
      .mockResolvedValue({ minSeconds: 10, maxSeconds: 15, region: SECRET } as never);
    use({ DEPLOYMENT_HOST: "vercel", ...ACR, GOOGLE_API_KEY: "g" });
    try {
      const raw = await offer();
      // What the module returns carries it (its declared type cannot stop that) …
      expect(JSON.stringify(raw)).toContain(SECRET);
      // … what the page hands the client does not (app/page.tsx's projection, the same keys).
      const props = toClientPlain(raw, [
        "audioUpload",
        "convertInBrowser",
        "musicIdentification",
        "musicPreview",
        "songLimits",
        "songLimits.maxSeconds",
        "songLimits.minSeconds",
      ]);
      expect(JSON.stringify(props)).not.toContain(SECRET);
      expect(props.songLimits).toEqual({ minSeconds: 10, maxSeconds: 15 });
    } finally {
      spy.mockRestore();
    }
  });
});
