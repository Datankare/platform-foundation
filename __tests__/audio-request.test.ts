/**
 * __tests__/audio-request.test.ts — what every audio route shares (TASK-235; DESIGN-56f2 §4.5,
 * §4.7; S3 and the shared half of S4)
 *
 * The stored Music limits are validated before use (WA-3, WB-19): NaN, text, 0, min > max and a
 * minimum above the 15 s recording are a configuration fault — refused, alerted once — never
 * silently accepted. The MIME a request declares is read by its essence (CA-24). One mapping from a
 * conversion failure to the response. A language tag is used only as given (WA-12 b).
 *
 * @not-guard: reads docs/AUDIO_CONVERSION.md for the one sentence the quota rule must say (R6, R5-B
 * N3); it scans no source for a violation
 */

jest.mock("@/platform/auth/platform-config", () => ({ getConfigNumber: jest.fn() }));
jest.mock("@/platform/observability/alert", () => ({ raiseAlert: jest.fn() }));

import { getConfigNumber } from "@/platform/auth/platform-config";
import { raiseAlert } from "@/platform/observability/alert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@/lib/logger";
import { PLATFORM_ERROR_CODES } from "@/platform/errors/registry";
import {
  AUDIO_ROUTE_DEADLINE_MS,
  TRANSCRIBE_MAX_BASE64_CHARS,
  ALERT_TAG_MAX,
  audioDeadline,
  deadlinePassed,
  answeredInTime,
  quotaCheckWithinMs,
  REFUND_WITHIN_MS,
  screenWithinMs,
  tenantsTag,
  readSongLimits,
  resetAudioAlerts,
  respondToConversionError,
  sourceFormatFromMime,
  validateLanguageCode,
} from "@/platform/voice/audio-request";
import {
  AUDIO_CONVERSION_ERROR_CODES,
  AudioConversionError,
} from "@/platform/voice/audio-format-types";
import { AudioLimitsError } from "@/platform/voice/canonical-wav";
import { runWithTenant } from "@/platform/tenancy/context";
import { FetchTimeoutError } from "@/lib/fetchWithTimeout";

const config = getConfigNumber as jest.Mock;
const alert = raiseAlert as jest.Mock;

beforeEach(() => {
  config.mockReset();
  alert.mockReset();
  resetAudioAlerts();
});

function stored(min: unknown, max: unknown) {
  config.mockImplementation(async (key: string) =>
    key === "song_id.min_duration_seconds" ? min : max
  );
}

describe("(R6, R5-B L2 / N3) what the catalogue and the docs say happens to the unit", () => {
  it("audio.timeout says a refund that fails or does not answer leaves the unit counted, and a call handed to the network spends it", () => {
    const action = PLATFORM_ERROR_CODES["audio.timeout"].action;
    expect([
      "the catalogue's refund-failure case",
      /fails to give the unit back or does not answer within a second/.test(action),
    ]).toEqual(["the catalogue's refund-failure case", true]);
    expect(action).toMatch(/handed to the network/);
    // Read as prose: a sentence may wrap anywhere (Markdown is wrapped at 100 characters).
    const doc = readFileSync(
      join(__dirname, "..", "docs", "AUDIO_CONVERSION.md"),
      "utf8"
    ).replace(/\s+/g, " ");
    expect([
      "the docs say handed to fetch",
      doc.includes("handed to the network (`fetch` called)"),
    ]).toEqual(["the docs say handed to fetch", true]);
  });
});

describe("(R6, R5-B M1) the quota's bounds", () => {
  it("the check may take the time left before the deadline; the refund one second after it", () => {
    expect(REFUND_WITHIN_MS).toBe(1_000);
    // On a held clock: performance.now() is 1 000.
    const now = jest.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      expect(quotaCheckWithinMs(6_000)).toBe(5_000);
      expect(quotaCheckWithinMs(990)).toBe(-10);
    } finally {
      now.mockRestore();
    }
  });
});

describe("(R7, R6-B M1) the answer comes by the deadline plus one second, whatever the work does", () => {
  it("the output screen gets the time left less one second: it ends by the deadline", () => {
    const now = jest.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      expect(screenWithinMs(6_000)).toBe(5_000);
      expect(screenWithinMs(900)).toBe(-100);
    } finally {
      now.mockRestore();
    }
  });

  it("work that never answers is answered 504 audio.timeout by the deadline plus REFUND_WITHIN_MS, logged (real timers)", async () => {
    const error = jest.spyOn(logger, "error");
    const request = new Request("http://localhost/api/identify", {
      method: "POST",
    }) as unknown as Parameters<typeof answeredInTime>[0];
    const deadline = performance.now() + 200;
    const started = Date.now();
    let bound: ReturnType<typeof setTimeout> | undefined;
    const res = await Promise.race([
      answeredInTime(request, "/api/identify", deadline, new Promise(() => {})),
      new Promise<null>((resolve) => {
        bound = setTimeout(() => resolve(null), 10_000);
      }),
    ]);
    clearTimeout(bound);
    const took = Date.now() - started;
    expect([
      "answered by the bound",
      res !== null && took < 200 + REFUND_WITHIN_MS + 1_500,
    ]).toEqual(["answered by the bound", true]);
    if (res === null) throw new Error("not answered");
    expect(res.status).toBe(504);
    expect((await res.json()).code).toBe("audio.timeout");
    expect(error).toHaveBeenCalledWith(
      "Audio route: no answer by the deadline — 504; the work stops at its signal",
      expect.objectContaining({ route: "/api/identify" })
    );
  }, 30_000);

  it("work that answers in time is its own answer, and leaves no timer behind", async () => {
    const request = new Request("http://localhost/api/identify", {
      method: "POST",
    }) as unknown as Parameters<typeof answeredInTime>[0];
    const mine = new Response("ok") as unknown as Awaited<
      ReturnType<typeof answeredInTime>
    >;
    await expect(
      answeredInTime(
        request,
        "/api/identify",
        performance.now() + 60_000,
        Promise.resolve(mine)
      )
    ).resolves.toBe(mine);
  });
});

describe("(R3, R2-B M2) deadlinePassed: what counts as the route's deadline passing", () => {
  it("an aborted signal, whatever was thrown; the platform's AbortError / TimeoutError; nothing else", () => {
    const aborted = AbortSignal.abort();
    const open = new AbortController().signal;
    const seen = (label: string, err: unknown, signal: AbortSignal) => [
      label,
      deadlinePassed(err, signal),
    ];
    expect(
      seen(
        "an aborted signal under a wrapped error",
        new Error("provider wrapped it"),
        aborted
      )
    ).toEqual(["an aborted signal under a wrapped error", true]);
    expect(
      seen("the platform's TimeoutError", new DOMException("late", "TimeoutError"), open)
    ).toEqual(["the platform's TimeoutError", true]);
    expect(
      seen("the platform's AbortError", new DOMException("gone", "AbortError"), open)
    ).toEqual(["the platform's AbortError", true]);
    expect(deadlinePassed(new Error("boom"), open)).toBe(false);
    expect(deadlinePassed(null, open)).toBe(false);
  });

  it("(R4, R3-B M1) the provider's own timer — lib/fetchWithTimeout's FetchTimeoutError — is a timeout too", () => {
    const open = new AbortController().signal;
    expect(
      deadlinePassed(new FetchTimeoutError("Request timed out after 10000ms: x"), open)
    ).toBe(true);
    // Also one from another bundled copy (the class's mark, TASK-240) — and never a look-alike.
    let copy: typeof import("@/lib/fetchWithTimeout") | undefined;
    jest.isolateModules(() => {
      copy = jest.requireActual<typeof import("@/lib/fetchWithTimeout")>(
        "@/lib/fetchWithTimeout"
      );
    });
    expect(copy!.FetchTimeoutError).not.toBe(FetchTimeoutError);
    expect(deadlinePassed(new copy!.FetchTimeoutError("late"), open)).toBe(true);
    const lookAlike = Object.assign(new Error("late"), { name: "FetchTimeoutError" });
    expect(deadlinePassed(lookAlike, open)).toBe(false);
  });
});

describe("(R2, reviews B-L5 / A-L9 / B-M1) operator alerts: windowed, tagged with the tenant, never twice for one fault", () => {
  it("alerts once per cause and tenant, again after ten minutes with the count since", async () => {
    const now = jest.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000_000);
      stored(NaN, 60);
      for (let i = 0; i < 3; i++)
        await expect(readSongLimits()).rejects.toBeInstanceOf(AudioLimitsError);
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0][0].tags).toMatchObject({ tenantId: "none" });
      now.mockReturnValue(1_000_000 + 11 * 60_000);
      await expect(readSongLimits()).rejects.toBeInstanceOf(AudioLimitsError);
      expect(alert).toHaveBeenCalledTimes(2);
      expect(alert.mock.calls[1][0]).toMatchObject({ count: 3 });
      expect(alert.mock.calls[1][0].message).toContain("3 failures since the last alert");
    } finally {
      now.mockRestore();
    }
  });

  it("each tenant is alerted for its own settings", async () => {
    stored(NaN, 60);
    const A = "00000000-0000-4000-8000-0000000000a1";
    const B = "00000000-0000-4000-8000-0000000000b2";
    for (const tenantId of [A, B, A]) {
      await runWithTenant({ tenantId, mode: "shared" }, () =>
        expect(readSongLimits()).rejects.toBeInstanceOf(AudioLimitsError)
      );
    }
    expect(alert.mock.calls.map((c) => c[0].tags.tenantId)).toEqual([A, B]);
  });

  it("(R4, R3-B L4) the tenants tag fits a tag value (200 characters) with +N more; the full list is in the report's context", async () => {
    const tenants = Array.from(
      { length: 10 },
      (_, i) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`
    );
    const tag = tenantsTag(tenants);
    expect(tag.length).toBeLessThanOrEqual(ALERT_TAG_MAX);
    expect(tag).toMatch(/^(?:[0-9a-f-]{36},){1,5}\+\d+ more$/);
    const shown = tag.split(",").filter((t) => !t.startsWith("+")).length;
    expect(tag.endsWith(`+${tenants.length - shown} more`)).toBe(true);
    expect(tenantsTag(tenants.slice(0, 2))).toBe(tenants.slice(0, 2).join(","));
    // Through the alert: ten tenants hit by one broken converter.
    const request = { headers: new Headers() };
    const limits = { maxBytes: 1, minSeconds: 1, maxSeconds: 2 };
    const now = jest.spyOn(Date, "now");
    try {
      now.mockReturnValue(9_000_000);
      for (const t of tenants)
        await runWithTenant({ tenantId: t, mode: "shared" }, () =>
          respondToConversionError(
            new AudioConversionError("misconfigured"),
            request,
            limits
          )
        );
      now.mockReturnValue(9_000_000 + 11 * 60_000);
      await runWithTenant({ tenantId: tenants[0], mode: "shared" }, () =>
        respondToConversionError(
          new AudioConversionError("misconfigured"),
          request,
          limits
        )
      );
      const last = alert.mock.calls.at(-1)?.[0];
      expect(last.tags.tenants.length).toBeLessThanOrEqual(ALERT_TAG_MAX);
      expect(last.tags.tenants).toMatch(/\+\d+ more$/);
      expect(last.extra).toEqual({ tenants: [...tenants].sort() });
    } finally {
      now.mockRestore();
    }
  });

  it("(R3, R2-B L3) a broken converter is one fault for the deployment: one page, tagged with the tenants it failed", async () => {
    const A = "00000000-0000-4000-8000-0000000000a1";
    const B = "00000000-0000-4000-8000-0000000000b2";
    const C = "00000000-0000-4000-8000-0000000000c3";
    const request = { headers: new Headers() };
    const limits = { maxBytes: 1, minSeconds: 1, maxSeconds: 2 };
    const fail = (tenantId: string) =>
      runWithTenant({ tenantId, mode: "shared" }, () =>
        respondToConversionError(
          new AudioConversionError("misconfigured"),
          request,
          limits
        )
      );
    const now = jest.spyOn(Date, "now");
    try {
      now.mockReturnValue(5_000_000);
      for (const t of [A, B, A, C]) await fail(t);
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0][0].tags).toEqual({
        cause: "converter",
        tenantId: "deployment",
        tenants: A,
      });
      now.mockReturnValue(5_000_000 + 11 * 60_000);
      await fail(B);
      expect(alert).toHaveBeenCalledTimes(2);
      expect(alert.mock.calls[1][0]).toMatchObject({
        count: 4,
        tags: {
          cause: "converter",
          tenantId: "deployment",
          tenants: [A, B, C].join(","),
        },
      });
    } finally {
      now.mockRestore();
    }
  });

  it("unusable limits reaching the route answer 503 without a second alert", () => {
    const res = respondToConversionError(
      new AudioLimitsError("song_id.min_duration_seconds is not usable"),
      { headers: new Headers() },
      { maxBytes: 4194304, minSeconds: 10, maxSeconds: 15 }
    );
    expect(res.status).toBe(503);
    expect(alert).not.toHaveBeenCalled();
  });
});

describe("readSongLimits (S3)", () => {
  it("the defaults: 10 s to min(60, 15) = 15 s", async () => {
    stored(10, 60);
    await expect(readSongLimits()).resolves.toEqual({ minSeconds: 10, maxSeconds: 15 });
    expect(alert).not.toHaveBeenCalled();
  });

  it.each([
    ["NaN", NaN, 60, "song_id.min_duration_seconds"],
    ['"abc" (Number of text is NaN)', Number("abc"), 60, "song_id.min_duration_seconds"],
    ["0", 0, 60, "song_id.min_duration_seconds"],
    ["min > max", 20, 12, "song_id.max_duration_seconds"],
    ["min 20 above the 15 s recording", 20, 60, "song_id.min_duration_seconds"],
    ["an infinite maximum", 10, Infinity, "song_id.max_duration_seconds"],
  ])("%s → misconfigured, one alert naming the key", async (_n, min, max, key) => {
    stored(min, max);
    await expect(readSongLimits()).rejects.toBeInstanceOf(AudioLimitsError);
    await expect(readSongLimits()).rejects.toBeInstanceOf(AudioLimitsError);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({ name: "audio.misconfigured" });
    expect(alert.mock.calls[0][0].message).toContain(key);
  });
});

describe("sourceFormatFromMime (CA-24)", () => {
  it.each([
    ["audio/webm;codecs=opus", "webm"],
    ["audio/webm; codecs=opus", "webm"],
    ["Audio/WebM", "webm"],
    ["audio/ogg;codecs=opus", "ogg"],
    ["audio/mp4;codecs=mp4a.40.2", "mp4"],
    ["audio/x-m4a", "mp4"],
    ["audio/mpeg", "mp3"],
    ["audio/wav", "wav"],
    ["audio/x-wav", "wav"],
    ["audio/vnd.wave", "wav"],
    ["audio/flac", "flac"],
    ["video/webm", "webm"],
    [" audio/wav ", "wav"],
  ])("%s → %s", (mime, want) => {
    expect(sourceFormatFromMime(mime)).toBe(want);
  });

  it.each([
    "",
    "application/octet-stream",
    "audio/aac",
    "text/plain",
    "audio/wav2",
    undefined,
    42,
  ])("%p declares no format it takes → null", (mime) => {
    expect(sourceFormatFromMime(mime)).toBeNull();
  });

  it("never reads a prototype key as a format", () => {
    expect(sourceFormatFromMime("constructor")).toBeNull();
    expect(sourceFormatFromMime("__proto__")).toBeNull();
  });
});

describe("respondToConversionError — the one mapping", () => {
  const request = { headers: new Headers() };
  const limits = { maxBytes: 4194304, minSeconds: 10, maxSeconds: 15 };
  const map = async (err: unknown) => {
    const res = respondToConversionError(err, request, limits);
    return {
      status: res.status,
      body: await res.json(),
      retry: res.headers.get("Retry-After"),
    };
  };

  it.each([
    ["unsupported_format", 415, "audio.unsupported_format", {}],
    ["invalid_audio", 422, "audio.invalid", {}],
    ["too_large", 413, "audio.too_large", { maxMb: 4 }],
    ["too_short", 422, "audio.too_short", { minSeconds: 10 }],
    ["too_long", 422, "audio.too_long", { maxSeconds: 15 }],
    ["unavailable", 503, "audio.converter_unavailable", {}],
    ["timeout", 504, "audio.timeout", {}],
    ["misconfigured", 503, "audio.converter_unavailable", {}],
  ] as const)("%s → %i %s", async (code, status, apiCode, params) => {
    const r = await map(new AudioConversionError(code));
    expect(r.status).toBe(status);
    expect(r.body.code).toBe(apiCode);
    expect(r.body.params).toMatchObject(params);
  });

  it("covers every conversion code (a new code without a mapping fails here)", async () => {
    for (const code of AUDIO_CONVERSION_ERROR_CODES) {
      expect((await map(new AudioConversionError(code))).status).not.toBe(500);
    }
  });

  it("Retry-After when the implementation knows it; misconfigured alerts once", async () => {
    expect((await map(new AudioConversionError("unavailable", 7))).retry).toBe("7");
    expect((await map(new AudioConversionError("unavailable"))).retry).toBeNull();
    await map(new AudioConversionError("misconfigured"));
    await map(new AudioConversionError("misconfigured"));
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("unusable limits are converter_unavailable; anything else is a 500 (a bug, reported)", async () => {
    expect((await map(new AudioLimitsError("x"))).status).toBe(503);
    expect((await map(new Error("bug"))).status).toBe(500);
  });
});

describe("validateLanguageCode (WA-12 b)", () => {
  it("accepts a tag exactly as given", () => {
    expect(validateLanguageCode("en-US")).toBe("en-US");
    expect(validateLanguageCode("cmn-CN")).toBe("cmn-CN");
  });

  it("refuses anything sanitizing would change, and never logs the raw value", () => {
    const debug = jest.spyOn(logger, "debug");
    for (const bad of ["en-US<script>", "en US", "", "x".repeat(200), 5, null]) {
      expect(validateLanguageCode(bad)).toBeNull();
    }
    const logged = JSON.stringify(debug.mock.calls);
    expect(logged).not.toContain("<script>");
    expect(logged).toContain('"languageCodeValid":false');
    debug.mockRestore();
  });
});

describe("limits of a request body", () => {
  it("transcribe's base64 limit is 4 × ⌈3 MiB / 3⌉ = 4 194 304 characters (WA-19)", () => {
    expect(TRANSCRIBE_MAX_BASE64_CHARS).toBe(4_194_304);
  });

  it("one 28 s deadline for conversion and the provider (CA-13)", () => {
    expect(AUDIO_ROUTE_DEADLINE_MS).toBe(28_000);
    const before = performance.now();
    const d = audioDeadline();
    expect(d.signal.aborted).toBe(false);
    expect(d.deadline - before).toBeGreaterThanOrEqual(28_000);
    expect(d.deadline - before).toBeLessThan(28_500);
  });
});
