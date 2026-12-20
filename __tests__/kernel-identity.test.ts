/**
 * __tests__/kernel-identity.test.ts — class identity across module copies (TASK-240, ADR-062)
 *
 * Each test loads the code twice, in two isolated module registries (`jest.isolateModules`) that
 * share one `globalThis` — what a production build does: instrumentation's copy and a route's copy
 * of the same file, in one process, sharing ADR-032's singleton registry. Copy A stands for the
 * boot copy (what instrumentation installed), copy B for a route's.
 *
 * Every class in identity-register.json is checked: an instance copy A made is an instance of copy
 * B's class. BECAUSE: the native check (`Function.prototype[Symbol.hasInstance]`, what `instanceof`
 * was before the mark) is false for the same object — the copies are distinct classes. Then the
 * hostile cases (a look-alike, a clone, a subclass, a proxy, a forged prototype), the brands
 * (CanonicalWav, the jobs' authorities), the rate-limit charges, and the playform-dev defect
 * itself: a converter installed by copy A refuses an 8 kHz WAV, and copy B's route answers 422
 * audio.invalid, never 500.
 *
 * hostile:role n/a: no route or role here, a module's own classes and checks
 * hostile:self n/a: no account is acted on, only objects and classes compared
 * hostile:id-spelling n/a: no id is read; a key's spelling is checked by its own cases below
 *
 * @not-guard: it reads identity-register.json only to list the classes it loads twice; the scan of
 * the code is __tests__/identity-across-copies.test.ts
 *
 * @jest-environment node
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

/** A canonical WAV (16 kHz mono 16-bit, the 44-byte header) of `seconds` of a quiet ramp. */
function canonicalBytes(seconds: number): Uint8Array {
  const samples = Math.round(seconds * 16000);
  const b = new Uint8Array(44 + samples * 2);
  const v = new DataView(b.buffer);
  const tag = (at: number, t: string) => {
    for (let i = 0; i < 4; i++) b[at + i] = t.charCodeAt(i);
  };
  tag(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, "data");
  v.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) v.setInt16(44 + i * 2, (i % 200) - 100, true);
  return b;
}

const ROOT = join(__dirname, "..");
type Mod = Record<string, unknown>;
type Ctor = abstract new (...args: never[]) => object;

const register = JSON.parse(
  readFileSync(join(ROOT, "identity-register.json"), "utf8")
) as {
  classes: Record<string, string>;
};
const ENTRIES = Object.entries(register.classes).map(([at, key]) => {
  const [file, name] = at.split("#");
  return { file, name, key };
});
const FILES = [...new Set(ENTRIES.map((e) => e.file))];

/** One copy of every file that declares a marked class, and of `extra`, in a fresh registry. */
function loadCopy(extra: readonly string[] = []): Record<string, Mod> {
  let out: Record<string, Mod> = {};
  jest.isolateModules(() => {
    out = Object.fromEntries(
      [...FILES, ...extra].map((f) => [f, require(join(ROOT, f)) as Mod])
    );
  });
  return out;
}

const nativeInstanceOf = (cls: unknown, x: unknown): boolean =>
  Function.prototype[Symbol.hasInstance].call(cls as Ctor, x);

const VOICE = [
  "platform/voice/audio-converters.ts",
  "platform/voice/audio-request.ts",
  "platform/voice/canonical-wav.ts",
  "platform/voice/audio-format-types.ts",
  "platform/jobs/authority.ts",
  "platform/rate-limit/index.ts",
  "platform/kernel/identity.ts",
  "platform/kernel/singleton.ts",
];
const A = loadCopy(VOICE);
const B = loadCopy(VOICE);
const cls = (copy: Record<string, Mod>, file: string, name: string) =>
  copy[file][name] as Ctor & { prototype: object };

describe("every marked class is recognised across two copies of its module", () => {
  it("the register lists the classes, and the two loads are distinct copies", () => {
    expect(ENTRIES.length).toBeGreaterThanOrEqual(48);
    for (const { file, name } of ENTRIES) {
      expect(typeof cls(A, file, name)).toBe("function");
      expect(cls(A, file, name)).not.toBe(cls(B, file, name));
    }
  });

  it.each(ENTRIES)(
    "$name ($file): copy A's instance is copy B's, and the native check was not",
    ({ file, name }) => {
      const ClassA = cls(A, file, name);
      const ClassB = cls(B, file, name);
      const made = Object.create(ClassA.prototype) as object;
      // BECAUSE: before the mark, instanceof was this native check, and it is false here.
      expect(nativeInstanceOf(ClassB, made)).toBe(false);
      expect(made instanceof ClassB).toBe(true);
      expect(made instanceof ClassA).toBe(true);
      // A look-alike with the same name and code is no instance in either copy.
      const lookAlike = Object.assign(new Error("x"), { name, code: "misconfigured" });
      expect(lookAlike instanceof ClassA).toBe(false);
      expect(lookAlike instanceof ClassB).toBe(false);
    }
  );
});

describe("AudioConversionError, as the route sees it", () => {
  const F = "platform/voice/audio-format-types.ts";
  const BootError = cls(A, F, "AudioConversionError") as unknown as new (
    code: string
  ) => Error & { code: string };
  const RouteError = cls(B, F, "AudioConversionError");

  it("a real instance (constructed), frozen or not, is recognised by the other copy", () => {
    const err = new BootError("invalid_audio");
    expect(nativeInstanceOf(RouteError, err)).toBe(false);
    expect(err instanceof RouteError).toBe(true);
    expect(Object.freeze(err) instanceof RouteError).toBe(true);
    expect(err instanceof Error).toBe(true);
  });

  it("[hostile] a clone, a spread, JSON and a plain object with its name and code are not", () => {
    const err = new BootError("invalid_audio");
    expect(structuredClone(err) instanceof RouteError).toBe(false);
    expect({ ...err } instanceof RouteError).toBe(false);
    expect(Object.assign({}, err) instanceof RouteError).toBe(false);
    expect(JSON.parse(JSON.stringify(err)) instanceof RouteError).toBe(false);
    expect(
      {
        name: "AudioConversionError",
        code: "invalid_audio",
        message: "invalid_audio",
      } instanceof RouteError
    ).toBe(false);
  });

  it("[hostile] primitives, null, undefined and a null-prototype object are not, and nothing throws", () => {
    for (const x of [null, undefined, 0, "AudioConversionError", Symbol("x"), true]) {
      expect((x as unknown as object) instanceof RouteError).toBe(false);
    }
    expect(Object.create(null) instanceof RouteError).toBe(false);
  });

  it("[hostile] another marked class's instance is not, from either copy", () => {
    const LimitsB = cls(B, "platform/voice/canonical-wav.ts", "AudioLimitsError");
    const err = new BootError("invalid_audio");
    expect(err instanceof LimitsB).toBe(false);
    const limits = Object.create(
      cls(A, "platform/voice/canonical-wav.ts", "AudioLimitsError").prototype
    ) as object;
    expect(limits instanceof RouteError).toBe(false);
    expect(limits instanceof LimitsB).toBe(true);
  });

  it("[hostile] a Proxy is walked as native instanceof walks it (its prototype trap)", () => {
    const err = new BootError("invalid_audio");
    expect(new Proxy(err, {}) instanceof RouteError).toBe(true);
    const lying = new Proxy({}, { getPrototypeOf: () => BootError.prototype });
    // Native instanceof trusts the trap too: the same answer, not a new opening.
    expect(lying instanceof RouteError).toBe(nativeInstanceOf(BootError, lying));
  });

  it("[hostile] a forged prototype needs code in the process (the documented boundary)", () => {
    const mark = Symbol.for("datankare.platform.kernel.identity.v1");
    const forged = Object.create(
      Object.defineProperty({}, mark, {
        value: Symbol.for("datankare.platform.voice.AudioConversionError.v1"),
      })
    ) as object;
    expect(forged instanceof RouteError).toBe(true);
    // Data from outside cannot carry a symbol: the same shape through JSON is nothing.
    expect(JSON.parse(JSON.stringify(forged)) instanceof RouteError).toBe(false);
  });
});

describe("subclasses", () => {
  const F = "platform/ai/provider.ts";
  const BaseA = cls(A, F, "AIProviderError");
  const BaseB = cls(B, F, "AIProviderError");
  const SubA = cls(A, F, "AIRefusalError");
  const SubB = cls(B, F, "AIRefusalError");

  it("a marked subclass's instance is its base's in the other copy; a base's is not the subclass's", () => {
    const sub = Object.create(SubA.prototype) as object;
    const base = Object.create(BaseA.prototype) as object;
    expect(sub instanceof SubB).toBe(true);
    expect(sub instanceof BaseB).toBe(true);
    expect(base instanceof BaseB).toBe(true);
    expect(base instanceof SubB).toBe(false);
  });

  it("[hostile] an unmarked subclass keeps the native check (its base's mark answers only for the base)", () => {
    class Local extends (BaseA as unknown as new (...a: unknown[]) => Error) {}
    const local = new Local("x");
    expect(local instanceof Local).toBe(true);
    expect(local instanceof BaseB).toBe(true);
    expect(Object.create(BaseA.prototype) instanceof Local).toBe(false);
    expect(new Error("x") instanceof Local).toBe(false);
  });

  it("[hostile] an unmarked subclass's check answers as the native one, on every kind of value", () => {
    class Local extends (BaseA as unknown as new (...a: unknown[]) => Error) {}
    const target = new Local("x");
    const values: unknown[] = [
      target,
      Object.create(Local.prototype),
      Object.create(BaseA.prototype),
      new Error("x"),
      new Proxy(target, {}),
      new Proxy({}, { getPrototypeOf: () => Local.prototype }),
      Object.create(null),
      () => undefined,
      null,
      undefined,
      0,
      "x",
      Symbol("x"),
    ];
    for (const v of values)
      expect([v, v instanceof Local]).toEqual([v, nativeInstanceOf(Local, v)]);
    // A function whose prototype is not an object: both throw TypeError for an object, not for a
    // primitive.
    function Odd() {}
    Object.setPrototypeOf(Odd, BaseA);
    (Odd as unknown as { prototype: unknown }).prototype = 5;
    expect(() => nativeInstanceOf(Odd, {})).toThrow(TypeError);
    expect(() => ({}) instanceof (Odd as unknown as Ctor)).toThrow(TypeError);
    expect((0 as unknown as object) instanceof (Odd as unknown as Ctor)).toBe(false);
  });

  it("[hostile] a subclass's constructor, marked or not, and an object made from a class, are no instance of the base (REVIEW-A L1)", () => {
    class LocalSub extends (BaseA as unknown as new (...a: unknown[]) => Error) {}
    const fromClass = Object.create(BaseA) as object;
    const anonymous = class extends (BaseA as unknown as new (
      ...a: unknown[]
    ) => Error) {};
    // BECAUSE: native instanceof is false for each (a constructor's chain holds the base class, not
    // the base's prototype); with the class's own key on the walk's slot, each was true.
    for (const v of [SubA, SubB, LocalSub, anonymous, fromClass]) {
      expect([v, nativeInstanceOf(BaseA, v)]).toEqual([v, false]);
      expect([v, v instanceof BaseA]).toEqual([v, false]);
      expect([v, v instanceof BaseB]).toEqual([v, false]);
    }
    // The class's own key is in a slot the walk never reads; the prototype's is the walk's.
    const walk = Symbol.for("datankare.platform.kernel.identity.v1");
    const own = Symbol.for("datankare.platform.kernel.identity.class.v1");
    expect(Object.prototype.hasOwnProperty.call(BaseA, walk)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(BaseA, own)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(BaseA.prototype, own)).toBe(false);
  });

  it("CommitOutcomeUnknownError is a DataUnavailableError across copies, not the reverse", () => {
    const F2 = "platform/data/tx.ts";
    const commit = Object.create(
      cls(A, F2, "CommitOutcomeUnknownError").prototype
    ) as object;
    const unavailable = Object.create(
      cls(A, F2, "DataUnavailableError").prototype
    ) as object;
    expect(commit instanceof cls(B, F2, "DataUnavailableError")).toBe(true);
    expect(unavailable instanceof cls(B, F2, "CommitOutcomeUnknownError")).toBe(false);
  });
});

describe("recogniseAcrossCopies refuses misuse", () => {
  const { recogniseAcrossCopies } = A["platform/kernel/identity.ts"] as {
    recogniseAcrossCopies: (c: unknown, k: unknown) => void;
  };

  it.each([
    ["no prefix", "platform.x.Y.v1"],
    ["no version", "datankare.platform.x.Y"],
    ["version 0", "datankare.platform.x.Y.v0"],
    ["a space", "datankare.platform x.Y.v1"],
    ["empty", ""],
    ["not a string", 7],
  ])("[hostile] a key with %s throws", (_why, key) => {
    expect(() => recogniseAcrossCopies(class {}, key)).toThrow(TypeError);
  });

  it("[hostile] a value that is not a class, and a class marked twice, throw", () => {
    expect(() => recogniseAcrossCopies({}, "datankare.t.X.v1")).toThrow(TypeError);
    expect(() => recogniseAcrossCopies(() => 1, "datankare.t.X.v1")).toThrow(TypeError);
    class Twice {}
    recogniseAcrossCopies(Twice, "datankare.t.Twice.v1");
    expect(() => recogniseAcrossCopies(Twice, "datankare.t.Twice.v2")).toThrow(
      "marked already"
    );
  });

  it("[hostile] the mark cannot be removed or replaced", () => {
    const RouteError = cls(
      B,
      "platform/voice/audio-format-types.ts",
      "AudioConversionError"
    );
    const mark = Symbol.for("datankare.platform.kernel.identity.v1");
    expect(Reflect.deleteProperty(RouteError.prototype, mark)).toBe(false);
    expect(
      Reflect.defineProperty(RouteError, Symbol.hasInstance, { value: () => true })
    ).toBe(false);
    const own = Symbol.for("datankare.platform.kernel.identity.class.v1");
    expect(Reflect.deleteProperty(RouteError, own)).toBe(false);
    expect(Reflect.defineProperty(RouteError, own, { value: Symbol.for("x") })).toBe(
      false
    );
  });
});

describe("CanonicalWav: the brand across copies, never widened", () => {
  const F = "platform/voice/canonical-wav.ts";
  type WavModule = {
    checkCanonicalWav: (
      b: Uint8Array,
      l: { maxBytes: number; minSeconds: number; maxSeconds: number }
    ) => { ok: true; wav: object } | { ok: false };
    requireCanonicalWav: (x: unknown) => object;
    CanonicalWav: { isCanonicalWav: (x: unknown) => boolean; prototype: object };
  };
  const WA = A[F] as unknown as WavModule;
  const WB = B[F] as unknown as WavModule;
  const LIMITS = { maxBytes: 4194304, minSeconds: 0.5, maxSeconds: 60 };
  const mint = () => {
    const r = WA.checkCanonicalWav(canonicalBytes(1), LIMITS);
    if (!r.ok) throw new Error("test audio refused");
    return r.wav;
  };

  it("a WAV minted by copy A passes copy B's check and boundary", () => {
    const wav = mint();
    expect(WB.CanonicalWav.isCanonicalWav(wav)).toBe(true);
    expect(WB.requireCanonicalWav(wav)).toBe(wav);
    expect(WA.CanonicalWav.isCanonicalWav(wav)).toBe(true);
  });

  it("[hostile] a clone, a proxy, an object from the prototype and a look-alike pass neither copy", () => {
    const wav = mint() as {
      copyBytes(): Uint8Array;
      seconds: number;
      byteLength: number;
    };
    const forms: unknown[] = [
      structuredClone(wav),
      new Proxy(wav, {}),
      Object.create(WA.CanonicalWav.prototype),
      Object.create(WB.CanonicalWav.prototype),
      {
        copyBytes: () => wav.copyBytes(),
        seconds: wav.seconds,
        byteLength: wav.byteLength,
      },
      canonicalBytes(1),
      null,
      "RIFF",
    ];
    for (const x of forms) {
      expect(WB.CanonicalWav.isCanonicalWav(x)).toBe(false);
      expect(WA.CanonicalWav.isCanonicalWav(x)).toBe(false);
      expect(() => WB.requireCanonicalWav(x)).toThrow(TypeError);
    }
  });

  it("[hostile] a brand check that throws counts as no; a key of the wrong shape throws", () => {
    const { brandAcrossCopies } = A["platform/kernel/identity.ts"] as {
      brandAcrossCopies: (
        k: string,
        c: (x: object) => boolean
      ) => (x: unknown) => boolean;
    };
    const check = brandAcrossCopies("datankare.t.Throwing.v1", () => {
      throw new Error("boom");
    });
    expect(check({})).toBe(false);
    expect(() => brandAcrossCopies("Throwing", () => true)).toThrow(TypeError);
  });
});

describe("the jobs' authorities across copies", () => {
  type AuthorityModule = {
    claimRunnerAuthority: () => object;
    isJobAuthority: (x: unknown) => boolean;
  };
  const JA = A["platform/jobs/authority.ts"] as unknown as AuthorityModule;
  const JB = B["platform/jobs/authority.ts"] as unknown as AuthorityModule;

  it("an authority copy A's runner claimed is valid in copy B; each copy claims once", () => {
    const runner = JA.claimRunnerAuthority();
    expect(JB.isJobAuthority(runner)).toBe(true);
    expect(JA.isJobAuthority(runner)).toBe(true);
    expect(() => JA.claimRunnerAuthority()).toThrow("already held");
  });

  it("[hostile] an authority built by hand, a clone or a frozen copy is valid in no copy", () => {
    for (const forged of [
      Object.freeze({ holder: "runner" }),
      { holder: "operator:u-1" },
      structuredClone({ holder: "runner" }),
    ]) {
      expect(JA.isJobAuthority(forged)).toBe(false);
      expect(JB.isJobAuthority(forged)).toBe(false);
    }
  });
});

describe("a rate-limit charge across copies", () => {
  type RL = {
    RateLimitCharge: new () => { counted: boolean; refund(): Promise<boolean> };
    enforceRateLimit: (...a: unknown[]) => Promise<unknown>;
    setRateLimiter: (l: unknown) => void;
    InMemoryRateLimiter: new (o: unknown) => unknown;
  };
  const RA = A["platform/rate-limit/index.ts"] as unknown as RL;
  const RB = B["platform/rate-limit/index.ts"] as unknown as RL;
  const RULE = { id: "test:copies", maxRequests: 1, windowSeconds: 60 };
  const req = () =>
    new NextRequest("http://localhost/api/thing", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.9" },
    });

  it("a charge copy A made, counted by copy B, is given back once by its own method", async () => {
    RB.setRateLimiter(new RB.InMemoryRateLimiter({ cleanupIntervalMs: 0 }));
    const charge = new RA.RateLimitCharge();
    await expect(
      RB.enforceRateLimit(req(), RULE, { actorId: "u-9" }, charge)
    ).resolves.toBeNull();
    // BECAUSE: with each copy's own maps, copy A's charge knew nothing of copy B's count.
    expect(charge.counted).toBe(true);
    await expect(charge.refund()).resolves.toBe(true);
    await expect(charge.refund()).resolves.toBe(false);
    // The unit is back: one more request fits.
    await expect(
      RB.enforceRateLimit(req(), RULE, { actorId: "u-9" })
    ).resolves.toBeNull();
  });

  it("[hostile] a charge is for one check, whichever copy checks it second", async () => {
    RB.setRateLimiter(new RB.InMemoryRateLimiter({ cleanupIntervalMs: 0 }));
    const charge = new RA.RateLimitCharge();
    await RB.enforceRateLimit(req(), RULE, { actorId: "u-8" }, charge);
    await expect(
      RA.enforceRateLimit(req(), RULE, { actorId: "u-8" }, charge)
    ).rejects.toThrow();
  });
});

describe("the playform-dev defect: a refusal thrown by the boot copy's converter", () => {
  type Converters = {
    installAudioConverter: (env: Record<string, string | undefined>) => void;
    getAudioConverter: () => {
      convert(r: unknown): Promise<unknown>;
    };
  };
  type Requests = {
    respondToConversionError: (
      err: unknown,
      request: NextRequest,
      limits: { maxBytes: number; minSeconds: number; maxSeconds: number }
    ) => Response;
  };
  const LIMITS = { maxBytes: 4194304, minSeconds: 0.5, maxSeconds: 60 };

  /** The browser's canonical WAV with its header rewritten to 8 000 Hz, as the e2e test does. */
  function eightKilohertz(): Uint8Array {
    const bytes = canonicalBytes(1);
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    v.setUint32(24, 8000, true);
    v.setUint32(28, 16000, true);
    return bytes;
  }

  it("copy B's route answers 422 audio.invalid for copy A's refusal, never 500", async () => {
    // Boot: copy A installs the converter in the process-wide registry (ADR-032).
    (
      A["platform/voice/audio-converters.ts"] as unknown as Converters
    ).installAudioConverter({});
    // The route: copy B reads the installed converter and answers its refusal.
    const converter = (
      B["platform/voice/audio-converters.ts"] as unknown as Converters
    ).getAudioConverter();
    const err = await converter
      .convert({
        audio: eightKilohertz(),
        sourceFormat: "wav",
        limits: LIMITS,
        requestId: "r-1",
        signal: new AbortController().signal,
        deadline: performance.now() + 28_000,
      })
      .then(
        () => null,
        (e: unknown) => e
      );
    const RouteError = cls(
      B,
      "platform/voice/audio-format-types.ts",
      "AudioConversionError"
    );
    // BECAUSE: the refusal is copy A's class, which the route's native check did not recognise.
    expect(nativeInstanceOf(RouteError, err)).toBe(false);
    expect((err as { code?: string }).code).toBe("invalid_audio");
    const res = (
      B["platform/voice/audio-request.ts"] as unknown as Requests
    ).respondToConversionError(
      err,
      new NextRequest("http://localhost/api/extract", { method: "POST" }),
      LIMITS
    );
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("audio.invalid");
  });

  it("[hostile] a look-alike error is still a 500, not a refusal", async () => {
    const res = (
      B["platform/voice/audio-request.ts"] as unknown as Requests
    ).respondToConversionError(
      Object.assign(new Error("x"), {
        name: "AudioConversionError",
        code: "invalid_audio",
      }),
      new NextRequest("http://localhost/api/extract", { method: "POST" }),
      LIMITS
    );
    expect(res.status).toBe(500);
  });
});
