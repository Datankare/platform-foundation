/**
 * Phase 3 Sprint 4a — Song Identification + Audio Format Conversion Tests
 *
 * 18-principle mapping table verified before code:
 *   P1  ✅ orchestration     P2  ✅ instrumentation  P3  ✅ safety/privacy
 *   P5  ✅ cost tracking     P6  ✅ structured output P7  ✅ provider abstraction
 *   P9  ✅ observable         P10 ✅ testable          P11 ✅ graceful degradation
 *   P12 ✅ content safety     P13 ✅ rate limiting     P14 ✅ audit trail
 *   P15 ✅ agent identity     P16 ✅ cache interface   P17 ✅ intent mapping
 *   P18 ✅ trajectories
 */

import { MockSongIdentifier } from "@/platform/voice/mock-identify";
import { PassthroughConverter } from "@/platform/voice/passthrough-converter";
import {
  checkSongIdHealth,
  SongIdHealthProbeAdapter,
} from "@/platform/voice/song-id-health";
import { type SourceAudioFormat } from "@/platform/voice/audio-format-types";
import { canonicalBytes, genuineWav } from "./helpers/canonical-audio";
import {
  IDENTIFY_INTENT,
  MIN_CLIP_SECONDS,
  MAX_CLIP_SECONDS,
  IDENTIFY_RATE_LIMIT_PER_HOUR,
  type SongMatch,
  type IdentifyCache,
  type IdentifyRequest,
} from "@/platform/voice/identify-types";

jest.mock("@/lib/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  generateRequestId: () => "test-req-1",
}));

// ═══════════════════════════════════════════════════════════════════════
// IDENTIFY CONSTANTS (P13, P17)
// ═══════════════════════════════════════════════════════════════════════

describe("Identification Constants", () => {
  it("has minimum clip seconds", () => {
    expect(MIN_CLIP_SECONDS).toBe(3);
  });

  it("has maximum clip seconds", () => {
    expect(MAX_CLIP_SECONDS).toBe(15);
  });

  it("has rate limit per hour (P13)", () => {
    expect(IDENTIFY_RATE_LIMIT_PER_HOUR).toBe(10);
  });

  it("exports IDENTIFY_INTENT as 'inform' (P17)", () => {
    expect(IDENTIFY_INTENT).toBe("inform");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// PASSTHROUGH CONVERTER (TASK-235: the strict canonical check; kit 1 holds the full contract)
// ═══════════════════════════════════════════════════════════════════════

describe("PassthroughConverter", () => {
  const converter = new PassthroughConverter();
  const req = (audio: Uint8Array, sourceFormat: SourceAudioFormat = "wav") => ({
    audio,
    sourceFormat,
    limits: { maxBytes: 4194304, minSeconds: 0.5, maxSeconds: 60 },
    requestId: "r",
    signal: new AbortController().signal,
    deadline: performance.now() + 1000,
  });

  it("declares that it converts nothing: canonical WAV only", () => {
    expect(converter.capabilities).toEqual({ convertsArbitraryAudio: false });
    expect(converter.accepts("wav")).toBe(true);
    for (const f of ["webm", "ogg", "mp4", "mp3", "flac"] as const) {
      expect(converter.accepts(f)).toBe(false);
    }
  });

  it("returns checked canonical WAV, the same bytes, converted false, cost 0", async () => {
    const input = canonicalBytes(3);
    const result = await converter.convert(req(input));
    expect(Array.from(result.audio.copyBytes())).toEqual(Array.from(input));
    expect(result.converted).toBe(false);
    expect(result.estimatedCostUsd).toBe(0);
  });

  it("refuses any other format unsupported_format, and bad bytes invalid_audio", async () => {
    await expect(converter.convert(req(canonicalBytes(3), "webm"))).rejects.toMatchObject(
      {
        code: "unsupported_format",
      }
    );
    await expect(converter.convert(req(new Uint8Array(0)))).rejects.toMatchObject({
      code: "invalid_audio",
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// MOCK SONG IDENTIFIER
// ═══════════════════════════════════════════════════════════════════════

describe("MockSongIdentifier", () => {
  let identifier: MockSongIdentifier;

  beforeEach(() => {
    identifier = new MockSongIdentifier();
  });

  it("has name 'mock'", () => {
    expect(identifier.name).toBe("mock");
  });

  // ── P1: All identification through provider ───────────────────────

  it("returns a match by default", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.matched).toBe(true);
    expect(result.match).not.toBeNull();
    expect(result.match?.title).toBe("Bohemian Rhapsody");
    expect(result.match?.artist).toBe("Queen");
    expect(result.provider).toBe("mock");
  });

  // ── P6: Structured output — SongMatch shape ──────────────────────

  it("returns complete SongMatch structure", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    const match = result.match!;
    expect(match.title).toBeDefined();
    expect(match.artist).toBeDefined();
    expect(match.album).toBeDefined();
    expect(match.confidence).toBeGreaterThan(0);
    expect(match.externalId).toBeDefined();
    expect(match.durationSeconds).toBeDefined();
    expect(Array.isArray(match.genres)).toBe(true);
  });

  // ── P5: Cost tracking ─────────────────────────────────────────────

  it("returns estimatedCostUsd = 0 (P5)", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.estimatedCostUsd).toBe(0);
  });

  // ── P17: Intent mapping ───────────────────────────────────────────

  it("returns intent 'inform' (P17)", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.intent).toBe("inform");
  });

  // ── P18: Trajectory context ───────────────────────────────────────

  it("passes through trajectoryId and stepIndex (P18)", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
      trajectoryId: "traj_123",
      stepIndex: 2,
    });
    expect(result.trajectoryId).toBe("traj_123");
    expect(result.stepIndex).toBe(2);
  });

  it("leaves trajectory fields undefined when not provided", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.trajectoryId).toBeUndefined();
    expect(result.stepIndex).toBeUndefined();
  });

  // ── P11: Graceful degradation ─────────────────────────────────────

  it("returns no match when forceNoMatch is set", async () => {
    identifier.forceNoMatch = true;
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.matched).toBe(false);
    expect(result.match).toBeNull();
    expect(result.confidence).toBe(0);
  });

  it("returns no match when matchToReturn is null", async () => {
    identifier.matchToReturn = null;
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.matched).toBe(false);
    expect(result.match).toBeNull();
  });

  // ── P9: Observable ────────────────────────────────────────────────

  it("propagates requestId from request", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
      requestId: "custom-req-42",
    });
    expect(result.requestId).toBe("custom-req-42");
  });

  it("generates requestId if not provided", async () => {
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.requestId).toBe("test-req-1");
  });

  // ── P2: Instrumentation ───────────────────────────────────────────

  it("returns latencyMs and clipDurationSeconds", async () => {
    const result = await identifier.identify({
      audio: genuineWav(7),
    });
    expect(typeof result.latencyMs).toBe("number");
    expect(result.clipDurationSeconds).toBe(7);
  });

  // ── P15: Agent identity ───────────────────────────────────────────

  it("accepts agentic context in request", async () => {
    await identifier.identify({
      audio: genuineWav(10),
      actorType: "agent",
      actorId: "agent-007",
      onBehalfOf: "user-42",
    });
    expect(identifier.identifyCalls[0].actorType).toBe("agent");
    expect(identifier.identifyCalls[0].actorId).toBe("agent-007");
    expect(identifier.identifyCalls[0].onBehalfOf).toBe("user-42");
  });

  // ── P10: Testable ─────────────────────────────────────────────────

  it("throws injected error", async () => {
    identifier.errorToThrow = new Error("api-down");
    await expect(identifier.identify({ audio: genuineWav(10) })).rejects.toThrow(
      "api-down"
    );
  });

  it("tracks calls for assertions", async () => {
    await identifier.identify({ audio: genuineWav(5) });
    await identifier.identify({ audio: genuineWav(10) });
    expect(identifier.identifyCalls).toHaveLength(2);
  });

  it("allows custom match override", async () => {
    const custom: SongMatch = { title: "Custom", artist: "Artist", confidence: 80 };
    identifier.matchToReturn = custom;
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.match?.title).toBe("Custom");
  });

  it("allows confidence override", async () => {
    identifier.confidenceOverride = 42;
    const result = await identifier.identify({
      audio: genuineWav(10),
    });
    expect(result.confidence).toBe(42);
  });

  it("resets all state", () => {
    identifier.forceNoMatch = true;
    identifier.errorToThrow = new Error("x");
    identifier.confidenceOverride = 50;
    identifier.identifyCalls.push({} as never);
    identifier.reset();
    expect(identifier.identifyCalls).toHaveLength(0);
    expect(identifier.errorToThrow).toBeNull();
    expect(identifier.matchToReturn).not.toBeNull();
    expect(identifier.confidenceOverride).toBeNull();
    expect(identifier.forceNoMatch).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// P16: IdentifyCache interface
// ═══════════════════════════════════════════════════════════════════════

describe("IdentifyCache interface (P16)", () => {
  it("can be implemented as an in-memory cache", async () => {
    const store = new Map<
      string,
      import("@/platform/voice/identify-types").IdentifyResult
    >();

    const cache: IdentifyCache = {
      async get(audioHash) {
        return store.get(audioHash) ?? null;
      },
      async set(audioHash, result) {
        store.set(audioHash, result);
      },
    };

    // Miss
    expect(await cache.get("hash-1")).toBeNull();

    // Set + hit
    const mockResult = {
      match: null,
      matched: false,
      confidence: 0,
      latencyMs: 100,
      provider: "mock",
      requestId: "r-1",
      clipDurationSeconds: 10,
      estimatedCostUsd: 0.01,
      intent: IDENTIFY_INTENT,
    } satisfies import("@/platform/voice/identify-types").IdentifyResult;

    await cache.set("hash-1", mockResult);
    const hit = await cache.get("hash-1");
    expect(hit).not.toBeNull();
    expect(hit?.requestId).toBe("r-1");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// ACRCLOUD IDENTIFIER — config validation (no real API calls)
// ═══════════════════════════════════════════════════════════════════════

describe("ACRCloudIdentifier — config validation", () => {
  // TASK-050: do NOT reassign process.env — replacing Node's host object with a plain
  // object makes later property access recurse in jest-util's soft-delete proxy
  // (emitAccessWarning -> originalSetter -> ...), blowing the worker stack. Mutate keys.
  const ACR_KEYS = [
    "ACRCLOUD_HOST",
    "ACRCLOUD_ACCESS_KEY",
    "ACRCLOUD_ACCESS_SECRET",
    "SONG_ID_PROVIDER",
    "AUDIO_CONVERTER",
    "AUDIO_CONVERTER_URL",
    "AUDIO_CONVERTER_KEY",
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    jest.resetModules();
    for (const k of ACR_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ACR_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  afterAll(() => {});

  it("throws when ACRCLOUD_HOST is not configured", async () => {
    delete process.env.ACRCLOUD_HOST;
    delete process.env.ACRCLOUD_ACCESS_KEY;
    delete process.env.ACRCLOUD_ACCESS_SECRET;

    const { ACRCloudIdentifier } = await import("@/platform/voice/acrcloud-identify");
    // After resetModules, audio made by this registry's canonical-wav (the provider's own).
    const { genuineWav: fresh } = await import("./helpers/canonical-audio");
    const id = new ACRCloudIdentifier();
    await expect(id.identify({ audio: fresh(10) })).rejects.toThrow(
      "ACRCloud not configured"
    );
  });

  it("throws when audio clip is too short", async () => {
    process.env.ACRCLOUD_HOST = "test.acrcloud.com";
    process.env.ACRCLOUD_ACCESS_KEY = "key";
    process.env.ACRCLOUD_ACCESS_SECRET = "secret";

    const { ACRCloudIdentifier } = await import("@/platform/voice/acrcloud-identify");
    // After resetModules, audio made by this registry's canonical-wav (the provider's own).
    const { genuineWav: fresh } = await import("./helpers/canonical-audio");
    const id = new ACRCloudIdentifier();
    await expect(id.identify({ audio: fresh(1) })).rejects.toThrow(
      "Audio clip too short"
    );
  });

  it("throws a TypeError for raw bytes at the boundary, before anything is sent (TASK-235)", async () => {
    process.env.ACRCLOUD_HOST = "test.acrcloud.com";
    process.env.ACRCLOUD_ACCESS_KEY = "key";
    process.env.ACRCLOUD_ACCESS_SECRET = "secret";
    const fetchSpy = jest.spyOn(globalThis, "fetch");
    const { ACRCloudIdentifier } = await import("@/platform/voice/acrcloud-identify");
    const id = new ACRCloudIdentifier();
    await expect(
      id.identify({ audio: new Uint8Array(160_044) as never })
    ).rejects.toThrow(TypeError);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("throws for clip at exactly MIN_CLIP_SECONDS - 1", async () => {
    process.env.ACRCLOUD_HOST = "test.acrcloud.com";
    process.env.ACRCLOUD_ACCESS_KEY = "key";
    process.env.ACRCLOUD_ACCESS_SECRET = "secret";

    const { ACRCloudIdentifier } = await import("@/platform/voice/acrcloud-identify");
    // After resetModules, audio made by this registry's canonical-wav (the provider's own).
    const { genuineWav: fresh } = await import("./helpers/canonical-audio");
    const id = new ACRCloudIdentifier();
    await expect(id.identify({ audio: fresh(MIN_CLIP_SECONDS - 1) })).rejects.toThrow(
      "Audio clip too short"
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════
// HEALTH PROBES (Sprint 4a additions)
// ═══════════════════════════════════════════════════════════════════════

describe("Health Probes — Song ID", () => {
  it("reports healthy when provider responds", async () => {
    const provider = new MockSongIdentifier();
    const status = await checkSongIdHealth(provider);
    expect(status.healthy).toBe(true);
    expect(status.provider).toBe("mock");
    expect(status.latencyMs).toBeGreaterThanOrEqual(0);
    expect(status.error).toBeUndefined();
  });

  it("sends five seconds of genuine canonical silence (never raw bytes — TASK-235)", async () => {
    const provider = new MockSongIdentifier();
    await checkSongIdHealth(provider);
    const sent = provider.identifyCalls[0].audio;
    expect(sent.seconds).toBe(5);
    const samples = sent.copyBytes().subarray(44);
    expect(samples).toHaveLength(160_000);
    expect(samples.every((b) => b === 0)).toBe(true);
  });

  it("reports healthy on non-connectivity errors", async () => {
    const provider = new MockSongIdentifier();
    provider.errorToThrow = new Error("invalid audio format");
    const status = await checkSongIdHealth(provider);
    expect(status.healthy).toBe(true);
    expect(status.error).toBeUndefined();
  });

  it("reports unhealthy on connectivity errors", async () => {
    const provider = new MockSongIdentifier();
    provider.errorToThrow = new Error("ECONNREFUSED");
    const status = await checkSongIdHealth(provider);
    expect(status.healthy).toBe(false);
    // R-77: a fixed reason; the network's own text is logged.
    expect(status.error).toBe("the provider could not be reached");
    expect(status.error).not.toContain("ECONNREFUSED");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// REGISTRY — New provider slots
// ═══════════════════════════════════════════════════════════════════════

describe("Registry — Sprint 4a provider slots", () => {
  // TASK-050: do NOT reassign process.env — replacing Node's host object with a plain
  // object makes later property access recurse in jest-util's soft-delete proxy
  // (emitAccessWarning -> originalSetter -> ...), blowing the worker stack. Mutate keys.
  const ACR_KEYS = [
    "ACRCLOUD_HOST",
    "ACRCLOUD_ACCESS_KEY",
    "ACRCLOUD_ACCESS_SECRET",
    "SONG_ID_PROVIDER",
    "AUDIO_CONVERTER",
    "AUDIO_CONVERTER_URL",
    "AUDIO_CONVERTER_KEY",
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    jest.resetModules();
    for (const k of ACR_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ACR_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  afterAll(() => {});

  it("includes songId and audioConverter in provider selections", async () => {
    const { getActiveProviders } = await import("@/platform/providers/registry");
    const providers = getActiveProviders();
    expect(providers.songId).toBeDefined();
    expect(providers.audioConverter).toBeDefined();
  });

  it("defaults songId to mock", async () => {
    delete process.env.SONG_ID_PROVIDER;
    const { getActiveProviders } = await import("@/platform/providers/registry");
    expect(getActiveProviders().songId).toBe("mock");
  });

  it("defaults audioConverter to passthrough (TASK-235)", async () => {
    delete process.env.AUDIO_CONVERTER;
    const { getActiveProviders } = await import("@/platform/providers/registry");
    expect(getActiveProviders().audioConverter).toBe("passthrough");
  });

  it("reads SONG_ID_PROVIDER from env", async () => {
    process.env.SONG_ID_PROVIDER = "acrcloud";
    const { getActiveProviders } = await import("@/platform/providers/registry");
    expect(getActiveProviders().songId).toBe("acrcloud");
  });

  it("reads passthrough for AUDIO_CONVERTER", async () => {
    process.env.AUDIO_CONVERTER = "passthrough";
    const { getActiveProviders } = await import("@/platform/providers/registry");
    expect(getActiveProviders().audioConverter).toBe("passthrough");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// RATE LIMIT RULE (P13)
// ═══════════════════════════════════════════════════════════════════════

describe("Rate Limit — SONG_IDENTIFY rule (P13)", () => {
  it("is the song-id module's rule, 10 per hour", async () => {
    const { SONG_IDENTIFY_RULE } = await import("@/platform/voice/song-id");
    expect(SONG_IDENTIFY_RULE).toEqual({
      id: "song:identify",
      maxRequests: IDENTIFY_RATE_LIMIT_PER_HOUR,
      windowSeconds: 3600,
    });
    expect(SONG_IDENTIFY_RULE.maxRequests).toBe(10);
  });

  it("is registered by the song-id module, not the core (ADR-054 D4)", async () => {
    const { DEFAULT_RULES, listRateRules } = await import("@/platform/rate-limit");
    expect(Object.values(DEFAULT_RULES).map((r) => r.id)).not.toContain("song:identify");
    const registered = listRateRules().find((r) => r.value.id === "song:identify");
    expect(registered?.moduleId).toBe("song-id");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// INTEGRATION: Convert → Identify flow
// ═══════════════════════════════════════════════════════════════════════

describe("Integration: Convert → Identify", () => {
  const limits = { maxBytes: 4194304, minSeconds: 0.5, maxSeconds: 60 };
  const convert = (audio: Uint8Array) =>
    new PassthroughConverter().convert({
      audio,
      sourceFormat: "wav",
      limits,
      requestId: "integ-1",
      signal: new AbortController().signal,
      deadline: performance.now() + 1000,
    });

  it("converts audio then identifies song with full context", async () => {
    const identifier = new MockSongIdentifier();
    const convResult = await convert(canonicalBytes(10));
    expect(convResult.converted).toBe(false);
    expect(convResult.estimatedCostUsd).toBe(0);

    const idResult = await identifier.identify({
      audio: convResult.audio,
      requestId: "integ-1",
      actorType: "user",
      actorId: "user-123",
      trajectoryId: "traj_integ-1",
      stepIndex: 1,
    });
    expect(idResult.matched).toBe(true);
    expect(idResult.match?.title).toBe("Bohemian Rhapsody");
    expect(idResult.requestId).toBe("integ-1");
    expect(idResult.intent).toBe("inform");
    expect(idResult.trajectoryId).toBe("traj_integ-1");
    expect(idResult.stepIndex).toBe(1);
    expect(idResult.estimatedCostUsd).toBe(0);
    expect(idResult.clipDurationSeconds).toBe(10);
  });

  it("a refused conversion reaches no identifier", async () => {
    await expect(convert(new Uint8Array(10))).rejects.toMatchObject({
      code: "invalid_audio",
    });
  });

  it("handles identification failure gracefully", async () => {
    const identifier = new MockSongIdentifier();
    identifier.errorToThrow = new Error("provider-down");
    const convResult = await convert(canonicalBytes(10));
    await expect(identifier.identify({ audio: convResult.audio })).rejects.toThrow(
      "provider-down"
    );
  });

  it("handles no-match without error (P11)", async () => {
    const identifier = new MockSongIdentifier();
    identifier.forceNoMatch = true;
    const convResult = await convert(canonicalBytes(8));
    const idResult = await identifier.identify({ audio: convResult.audio });
    expect(idResult.matched).toBe(false);
    expect(idResult.match).toBeNull();
    expect(idResult.confidence).toBe(0);
    expect(idResult.intent).toBe("inform");
  });

  it("zero-confidence match returns matched=true with confidence=0", async () => {
    const identifier = new MockSongIdentifier();
    identifier.confidenceOverride = 0;
    const result = await identifier.identify({ audio: genuineWav(10) });
    expect(result.matched).toBe(true);
    expect(result.match).not.toBeNull();
    expect(result.confidence).toBe(0);
  });

  it("a provider refuses raw bytes or a look-alike at its boundary (S1)", async () => {
    const identifier = new MockSongIdentifier();
    // What the boundary did with each: refused it (a TypeError), or let it through.
    const outcome = (audio: unknown) =>
      identifier.identify({ audio: audio as never }).then(
        () => "let through",
        (e: unknown) =>
          e instanceof TypeError ? "refused at the boundary" : `failed: ${String(e)}`
      );
    expect(["raw canonical bytes", await outcome(canonicalBytes(10))]).toEqual([
      "raw canonical bytes",
      "refused at the boundary",
    ]);
    expect([
      "a look-alike of a CanonicalWav",
      await outcome({ ...genuineWav(10) }),
    ]).toEqual(["a look-alike of a CanonicalWav", "refused at the boundary"]);
    expect(identifier.identifyCalls).toHaveLength(0);
  });
});

describe("the song-identification probe honours its budget (TASK-197 review round 3, N4)", () => {
  it("song identification: the probe's budget reaches the provider (a timeout and a signal), one call", async () => {
    const seen: { timeoutMs?: number; aborted?: boolean }[] = [];
    let signal: AbortSignal | undefined;
    const provider = {
      name: "acrcloud",
      identify: (req: { timeoutMs?: number; signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          seen.push({ timeoutMs: req.timeoutMs });
          signal = req.signal;
          req.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        }),
    };
    // A provider that never answers: the check ends only because the budget's own signal aborts
    // it — shown by the signal's reason, not by a bound on the runner's clock (TASK-198, D-13) —
    // and that signal is the budget's: AbortSignal.timeout(200), once.
    const timeout = jest.spyOn(AbortSignal, "timeout");
    try {
      const r = await new SongIdHealthProbeAdapter(provider as never).check(200);
      expect(timeout).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledWith(200);
      expect(signal?.aborted).toBe(true);
      expect((signal?.reason as Error | undefined)?.name).toBe("TimeoutError");
      expect(seen).toEqual([{ timeoutMs: 200 }]);
      expect(r.name).toBe("song-identification");
      expect(r.status).toBe("unhealthy");
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("the identify boundary's types (TASK-235, S7)", () => {
  it("raw bytes and a client's duration are not an identify request", () => {
    // @ts-expect-error — identify takes a CanonicalWav, never a Uint8Array
    const raw: IdentifyRequest = { audio: new Uint8Array(32044) };
    // @ts-expect-error — the client's word for the length is not asked any more
    const withDuration: IdentifyRequest = { audio: genuineWav(1), durationSeconds: 1 };
    expect([raw, withDuration]).toHaveLength(2);
  });
});
