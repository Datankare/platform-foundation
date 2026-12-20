/**
 * __tests__/modules/audio-convert.module.test.ts — The audio-convert module (ADR-054; TASK-235,
 * ADR-061 Part 2)
 *
 * The module runs alone (it depends on nothing). Its converter slot's values are the registry's ids
 * with passthrough the default; its init installs the wrapped instance every route converts through
 * and throws on an id the registry does not hold; its settings check refuses the retired values and
 * any stray AUDIO_CONVERTER_* setting — at boot in the production context, as a warning elsewhere.
 * The registry composes the app's converters after the platform's (S8).
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "test-req",
}));

import { AUDIO_CONVERT_MODULE } from "@/platform/voice/audio-convert-module";
import {
  AudioConversionError,
  audioConverterOffer,
  checkAudioConverterSettings,
  type AudioConverterDescriptor,
  type AudioFormatConverter,
} from "@/platform/voice/audio-convert";
import {
  AUDIO_CONVERTERS,
  PASSTHROUGH,
  composeAudioConverters,
  selectedAudioConverter,
  wrapAudioConverter,
} from "@/platform/voice/audio-converters";
import { checkEnvironmentContract } from "@/platform/providers/environment-contract";
import { logger as staticLogger } from "@/lib/logger";
import { canonicalBytes, genuineWav } from "../helpers/canonical-audio";
import { runWithModules, restoreAppModules } from "../helpers/modules";

const KEYS = ["AUDIO_CONVERTER", "AUDIO_CONVERTER_URL", "AUDIO_CONVERTER_KEY"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  jest.resetModules();
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  runWithModules([AUDIO_CONVERT_MODULE]);
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

afterAll(() => restoreAppModules());

async function boot() {
  const registry = await import("@/platform/providers/registry");
  registry.resetProviders();
  const selections = registry.initProviders();
  const { logger } = jest.requireMock("@/lib/logger");
  return { selections, warn: logger.warn as jest.Mock };
}

const LIMITS = { maxBytes: 4194304, minSeconds: 0.5, maxSeconds: 60 };
const request = (audio: Uint8Array, sourceFormat: "wav" | "webm" = "wav") => ({
  audio,
  sourceFormat,
  limits: LIMITS,
  requestId: "r",
  signal: new AbortController().signal,
  deadline: performance.now() + 1000,
});

describe("audio-convert module — the converter slot", () => {
  it("declares the slot: the registry's ids, passthrough by default, local readiness", () => {
    expect(AUDIO_CONVERT_MODULE.dependsOn).toEqual([]);
    expect(AUDIO_CONVERT_MODULE.providers[0]).toMatchObject({
      slot: "audioConverter",
      envVar: "AUDIO_CONVERTER",
      values: AUDIO_CONVERTERS.map((d) => d.id),
      defaultValue: "passthrough",
      coverage: { passthrough: "local" },
    });
    expect(AUDIO_CONVERT_MODULE.providers[0].values).toEqual(["passthrough"]);
  });

  it("boots on passthrough by default with no warning, and the route's converter is the wrapped passthrough", async () => {
    const { selections, warn } = await boot();
    expect(selections.audioConverter).toBe("passthrough");
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("AUDIO_CONVERTER"),
      expect.anything()
    );
    const { getAudioConverter } = await import("@/platform/voice/audio-converters");
    const c = getAudioConverter();
    expect(c.capabilities).toEqual({ convertsArbitraryAudio: false });
    const r = await c.convert(request(canonicalBytes(2)));
    expect(r.audio.seconds).toBe(2);
    expect(r.converted).toBe(false);
  });

  it.each(["mock", "ffmpeg-service", "foo"])(
    "an AUDIO_CONVERTER outside the registry (%s) throws at init outside production too",
    async (value) => {
      process.env.AUDIO_CONVERTER = value;
      await expect(boot()).rejects.toThrow(
        "AUDIO_CONVERTER is set to a value that is not one of: passthrough (the value is not shown)"
      );
    }
  );

  it("a stray AUDIO_CONVERTER_URL is a warning outside production", async () => {
    process.env.AUDIO_CONVERTER_URL = "https://converter.example";
    const { warn } = await boot();
    expect(warn).toHaveBeenCalledWith(
      "AUDIO_CONVERTER_URL is set, but the selected audio converter (passthrough) does not use it — remove it",
      expect.anything()
    );
  });
});

describe("audio-convert module — settings (one rule set: build and boot)", () => {
  it("unset → passthrough, no problem", () => {
    expect(checkAudioConverterSettings({})).toEqual([]);
    expect(checkAudioConverterSettings({ AUDIO_CONVERTER: "passthrough" })).toEqual([]);
    expect(checkAudioConverterSettings({ AUDIO_CONVERTER: "  " })).toEqual([]);
  });

  it("the retired values and any other id are refused with the accepted ids, the value never shown (R3, NF-7)", () => {
    for (const v of ["mock", "ffmpeg-service", "pass-through"]) {
      expect(checkAudioConverterSettings({ AUDIO_CONVERTER: v })).toEqual([
        "AUDIO_CONVERTER is set to a value that is not one of: passthrough (the value is not shown)",
      ]);
    }
  });

  it("every AUDIO_CONVERTER_* setting the selection does not read is refused, by name, never by value", () => {
    const problems = checkAudioConverterSettings({
      AUDIO_CONVERTER_URL: "https://secret-host.example",
      AUDIO_CONVERTER_KEY: "sk-the-secret-value",
    });
    expect(problems).toEqual([
      "AUDIO_CONVERTER_KEY is set, but the selected audio converter (passthrough) does not use it — remove it",
      "AUDIO_CONVERTER_URL is set, but the selected audio converter (passthrough) does not use it — remove it",
    ]);
    expect(problems.join(" ")).not.toMatch(/secret/);
  });

  it("the production contract refuses the same problems (boot)", () => {
    const v = checkEnvironmentContract({ AUDIO_CONVERTER: "mock" });
    expect(v).toContain(
      "AUDIO_CONVERTER is set to a value that is not one of: passthrough (the value is not shown)"
    );
    expect(checkEnvironmentContract({})).not.toEqual(
      expect.arrayContaining([expect.stringContaining("AUDIO_CONVERTER")])
    );
  });

  it("the offer reads configuration: passthrough configured, converting nothing; a problem → not configured", () => {
    expect(audioConverterOffer({})).toEqual({
      configured: true,
      convertsArbitraryAudio: false,
    });
    expect(audioConverterOffer({ AUDIO_CONVERTER: "mock" })).toEqual({
      configured: false,
      convertsArbitraryAudio: false,
    });
    expect(audioConverterOffer({ AUDIO_CONVERTER_KEY: "k" }).configured).toBe(false);
  });
});

describe("the registry (S8)", () => {
  const fake = (id: string): AudioConverterDescriptor => ({
    ...PASSTHROUGH,
    id,
    module: `platform/voice/${id}.ts`,
  });

  it("composes the platform's then the app's; an id twice throws", () => {
    expect(
      composeAudioConverters([PASSTHROUGH], [fake("app-one")]).map((d) => d.id)
    ).toEqual(["passthrough", "app-one"]);
    expect(() => composeAudioConverters([PASSTHROUGH], [fake("passthrough")])).toThrow(
      'audio converter "passthrough" is registered twice'
    );
    expect(() => composeAudioConverters([PASSTHROUGH], [fake("Bad Id")])).toThrow(
      /lower-case words/
    );
  });

  it("an app seam descriptor reaches the slot's values, the settings and the selection", async () => {
    jest.doMock("@/platform/modules/app-audio-converters", () => ({
      APP_AUDIO_CONVERTERS: [fake("app-one")],
    }));
    const reg = await import("@/platform/voice/audio-converters");
    const mod = await import("@/platform/voice/audio-convert-module");
    const settings = await import("@/platform/voice/audio-converter-settings");
    expect(reg.AUDIO_CONVERTERS.map((d) => d.id)).toEqual(["passthrough", "app-one"]);
    expect(mod.AUDIO_CONVERT_MODULE.providers[0].values).toEqual([
      "passthrough",
      "app-one",
    ]);
    expect(settings.checkAudioConverterSettings({ AUDIO_CONVERTER: "app-one" })).toEqual(
      []
    );
    expect(reg.selectedAudioConverter({ AUDIO_CONVERTER: "app-one" }).id).toBe("app-one");
    jest.dontMock("@/platform/modules/app-audio-converters");
  });

  it("an unknown id throws at selection", () => {
    expect(() => selectedAudioConverter({ AUDIO_CONVERTER: "nope" })).toThrow(
      "AUDIO_CONVERTER is set to a value that is not one of: passthrough (the value is not shown)"
    );
  });
});

describe("the wrapper: one error type, never unchecked bytes", () => {
  const impl = (
    convert: AudioFormatConverter["convert"],
    converts = false
  ): AudioFormatConverter => ({
    capabilities: { convertsArbitraryAudio: converts },
    accepts: () => true,
    convert,
  });

  it("a foreign error, a forged result, a bad cost and unusable limits are misconfigured", async () => {
    const cases: [string, AudioFormatConverter][] = [
      [
        "a foreign error",
        impl(async () => {
          throw new Error("boom: secret input text");
        }),
      ],
      [
        "a forged result",
        impl(async () => ({ audio: {} as never, converted: false, estimatedCostUsd: 0 })),
      ],
      [
        "a NaN cost",
        impl(async () => ({
          audio: genuineWav(2),
          converted: false,
          estimatedCostUsd: NaN,
        })),
      ],
      [
        "a negative cost",
        impl(async () => ({
          audio: genuineWav(2),
          converted: false,
          estimatedCostUsd: -1,
        })),
      ],
      [
        "a result longer than the limits",
        impl(async () => ({
          audio: genuineWav(61),
          converted: false,
          estimatedCostUsd: 0,
        })),
      ],
      [
        "converted not a boolean",
        impl(async () => ({
          audio: genuineWav(2),
          converted: "no" as never,
          estimatedCostUsd: 0,
        })),
      ],
    ];
    // Each case, labelled: what the wrapper answered — its error code, or that it passed.
    for (const [label, c] of cases) {
      const answered = await wrapAudioConverter(c)
        .convert(request(canonicalBytes(2)))
        .then(
          () => "passed",
          (e: unknown) => (e as { code?: unknown }).code ?? `thrown: ${String(e)}`
        );
      expect([label, answered]).toEqual([label, "misconfigured"]);
    }
    const ok = wrapAudioConverter(
      impl(async () => ({ audio: genuineWav(2), converted: false, estimatedCostUsd: 0 }))
    );
    await expect(
      ok.convert({
        ...request(canonicalBytes(2)),
        limits: { maxBytes: 4194304, minSeconds: NaN, maxSeconds: 60 },
      })
    ).rejects.toMatchObject({ code: "misconfigured" });
  });

  it("(TASK-240 R2, REVIEW-B L5) a foreign error is logged by its name, which the build does not minify — never a name that is not an identifier", async () => {
    // The logger this file's own imports of the wrapper log through (a module reset since the file
    // loaded would give jest.requireMock another one).
    const logger = staticLogger as unknown as { error: jest.Mock };
    // A minified class, as the production build names it, with its own name set.
    class av extends Error {
      constructor() {
        super("boom: secret input text");
        this.name = "ProviderTimeoutError";
      }
    }
    class bw extends Error {
      constructor() {
        super("x");
        this.name = "Bearer abc.def secret input";
      }
    }
    const logged = async (thrown: unknown): Promise<unknown> => {
      logger.error.mockClear();
      await wrapAudioConverter(
        impl(async () => {
          throw thrown;
        })
      )
        .convert(request(canonicalBytes(2)))
        .catch(() => undefined);
      const call = logger.error.mock.calls.find(
        (c) => c[0] === "audio converter threw a foreign error"
      );
      return (call?.[1] as { errorClass?: unknown } | undefined)?.errorClass;
    };
    // BECAUSE: the constructor's name came first, and in a production build it is "av".
    expect(await logged(new av())).toBe("ProviderTimeoutError");
    // [hostile] a name that is text, not an identifier, is never logged: "Error" instead (never the
    // constructor's name, which is minified).
    expect(await logged(new bw())).toBe("Error");
    const anonymous = Object.assign(new Error("x"), { name: "a b" });
    Object.defineProperty(anonymous, "constructor", { value: { name: "c d" } });
    expect(await logged(anonymous)).toBe("Error");
    expect(await logged("a string")).toBe("string");
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("secret");
  });

  it("(R3, R2-B N4) an implementation that answers without a promise is still checked and released", async () => {
    const sync = wrapAudioConverter(
      impl((() => ({
        audio: genuineWav(2),
        converted: false,
        estimatedCostUsd: 0,
      })) as unknown as AudioFormatConverter["convert"])
    );
    await expect(sync.convert(request(canonicalBytes(2)))).resolves.toMatchObject({
      converted: false,
    });
  });

  it("(R2, B-M2) an aborted or late conversion is a timeout, never misconfigured; an unknown code is misconfigured", async () => {
    // An implementation that honours the signal: its AbortError / TimeoutError is a timeout.
    const honours = wrapAudioConverter(
      impl(async (req) => {
        await new Promise((r) => setTimeout(r, 5));
        req.signal.throwIfAborted();
        throw new DOMException("late", "TimeoutError");
      })
    );
    const ac = new AbortController();
    const pending = honours.convert({ ...request(canonicalBytes(2)), signal: ac.signal });
    ac.abort(new DOMException("deadline", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    // Its own timeout (a fetch's AbortSignal.timeout), the request's signal untouched: a timeout.
    for (const name of ["TimeoutError", "AbortError"]) {
      await expect(
        wrapAudioConverter(
          impl(async () => {
            throw new DOMException("own", name);
          })
        ).convert(request(canonicalBytes(2)))
      ).rejects.toMatchObject({ code: "timeout" });
    }
    // Already aborted: refused before the implementation runs.
    const never = jest.fn(async () => {
      throw new Error("not called");
    });
    await expect(
      wrapAudioConverter(impl(never)).convert({
        ...request(canonicalBytes(2)),
        signal: AbortSignal.abort(),
      })
    ).rejects.toMatchObject({ code: "timeout" });
    expect(never).not.toHaveBeenCalled();
    // An implementation that ignores both: released at the deadline, as a timeout (without the race
    // this await never settles and the test times out).
    await expect(
      wrapAudioConverter(impl(() => new Promise<never>(() => {}))).convert({
        ...request(canonicalBytes(2)),
        deadline: performance.now() + 50,
      })
    ).rejects.toMatchObject({ code: "timeout" });
    // A code outside the list is misconfigured, at construction and through the wrapper.
    expect(new AudioConversionError("weird" as never).code).toBe("misconfigured");
    const odd = Object.assign(Object.create(AudioConversionError.prototype), {
      code: "weird",
    }) as AudioConversionError;
    await expect(
      wrapAudioConverter(
        impl(async () => {
          throw odd;
        })
      ).convert(request(canonicalBytes(2)))
    ).rejects.toMatchObject({ code: "misconfigured" });
  });

  it("a WAV-only implementation is never handed another format; its own refusals pass through", async () => {
    const convert = jest.fn(async () => {
      throw new AudioConversionError("too_short");
    });
    const w = wrapAudioConverter(impl(convert));
    await expect(w.convert(request(canonicalBytes(2), "webm"))).rejects.toMatchObject({
      code: "unsupported_format",
    });
    expect(convert).not.toHaveBeenCalled();
    expect(w.accepts("webm")).toBe(false);
    await expect(w.convert(request(canonicalBytes(2)))).rejects.toMatchObject({
      code: "too_short",
    });
    expect(convert).toHaveBeenCalledTimes(1);
  });
});
