/**
 * platform/voice/audio-converters.ts — the audio converter registry, the wrapper every conversion
 * goes through, and the slot's instance (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.1–4.2)
 *
 * `AUDIO_CONVERTERS` lists every implementation an app can select with AUDIO_CONVERTER: the
 * platform's own (passthrough) then the app's (platform/modules/app-audio-converters.ts, the app
 * seam the platform sync never overwrites). An id appears once (checked here, at load).
 *
 * `getAudioConverter()` is the one way a route converts audio. It returns the selected
 * implementation wrapped so that:
 *   - unusable limits, a foreign error or an empty answer become `misconfigured`;
 *   - a result whose audio is not a genuine CanonicalWav (made by canonical-wav.ts), or lies
 *     outside the request's limits, or whose cost is not a finite number ≥ 0, is `misconfigured`;
 *   - an implementation that declares `convertsArbitraryAudio: false` is never handed another
 *     format (`unsupported_format` before it is called);
 *   - the latency is measured here, not reported by the implementation.
 * So a route sees one error type and never unchecked bytes. Nothing outside this file, the slot
 * (audio-convert-module.ts) and the capabilities route reads a descriptor's `id` (guard G5): no
 * caller branches on which implementation runs.
 *
 * @module platform/voice/audio-convert
 */

import { logger } from "@/lib/logger";
import { getSingleton, setSingleton } from "@/platform/kernel/singleton";
import type { DependencyCoverage } from "@/platform/modules/types";
import type { EnvSource } from "@/platform/providers/environment-contract";
import { APP_AUDIO_CONVERTERS } from "@/platform/modules/app-audio-converters";
import { AudioLimitsError, CanonicalWav, validateAudioLimits } from "./canonical-wav";
import {
  AudioConversionError,
  type AudioConverterCapabilities,
  type AudioFormatConverter,
  type ConversionRequest,
  type ConversionResult,
  type SourceAudioFormat,
} from "./audio-format-types";
import { PassthroughConverter } from "./passthrough-converter";
import { deploymentSettings } from "@/platform/providers/environment-contract";

/** Test audio a kit target may need (the 56f-1 fixture set, by file name). */
export type AudioFixtureSet = Readonly<Record<string, Uint8Array>>;

/**
 * What kit 1 hands a descriptor to build its target: an explicit environment, never the process's.
 */
export interface KitContext {
  readonly env: EnvSource;
  readonly fixtures: AudioFixtureSet;
  readonly signal: AbortSignal;
}

/** The converter kit 1 runs, and how to release what it started. */
export interface KitTarget {
  readonly converter: AudioFormatConverter;
  close(): Promise<void>;
}

/** One selectable implementation. */
export interface AudioConverterDescriptor {
  /** The AUDIO_CONVERTER value that selects it. */
  readonly id: string;
  /**
   * Repository path of its implementation file (guard G1/G8 read it; it is imported only here and
   * by the kits).
   */
  readonly module: string;
  readonly capabilities: AudioConverterCapabilities;
  /** The AUDIO_CONVERTER_* settings it reads; [] for passthrough. Any other one set is refused. */
  readonly settings: readonly string[];
  /**
   * What is wrong with its settings, in words, naming settings and never their values; [] = ready.
   */
  configurationProblems(env: EnvSource): string[];
  /** For a feature's `needs` text. */
  readonly needs: string;
  /** How readiness learns it works: "local" (nothing outside the process) or its probe. */
  readonly coverage: DependencyCoverage;
  create(env: EnvSource): AudioFormatConverter;
  /** How kit 1 runs it. */
  kitTarget(ctx: KitContext): Promise<KitTarget>;
}

/** The selection when AUDIO_CONVERTER is unset. */
export const DEFAULT_AUDIO_CONVERTER = "passthrough";

/** The platform's default: converts nothing, checks the browser's canonical WAV. */
export const PASSTHROUGH: AudioConverterDescriptor = Object.freeze({
  id: "passthrough",
  module: "platform/voice/passthrough-converter.ts",
  capabilities: Object.freeze({ convertsArbitraryAudio: false }),
  settings: Object.freeze([]) as readonly string[],
  configurationProblems: () => [],
  needs:
    "nothing beyond the app: audio is converted in the person's browser and checked here",
  coverage: "local",
  create: () => new PassthroughConverter(),
  kitTarget: async () => ({
    converter: new PassthroughConverter(),
    close: async () => undefined,
  }),
} satisfies AudioConverterDescriptor);

/** Every implementation, the platform's then the app's; each id once (throws otherwise). */
export function composeAudioConverters(
  platform: readonly AudioConverterDescriptor[],
  app: readonly AudioConverterDescriptor[]
): readonly AudioConverterDescriptor[] {
  const all = [...platform, ...app];
  const seen = new Set<string>();
  for (const d of all) {
    if (typeof d.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(d.id)) {
      throw new Error(`audio converter id "${String(d.id)}" must be lower-case words`);
    }
    if (seen.has(d.id)) {
      throw new Error(`audio converter "${d.id}" is registered twice`);
    }
    seen.add(d.id);
  }
  return Object.freeze(all);
}

export const AUDIO_CONVERTERS: readonly AudioConverterDescriptor[] =
  composeAudioConverters([PASSTHROUGH], APP_AUDIO_CONVERTERS);

/** The registry's ids (the slot's values). */
export function audioConverterIds(): readonly string[] {
  return AUDIO_CONVERTERS.map((d) => d.id);
}

/** AUDIO_CONVERTER as set ("" and blanks count as unset), or the default. */
export function audioConverterSelection(env: EnvSource): string {
  const v = env.AUDIO_CONVERTER;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : DEFAULT_AUDIO_CONVERTER;
}

/**
 * The selected descriptor; an id the registry does not hold throws (refused at build and boot
 * first).
 */
export function selectedAudioConverter(env: EnvSource): AudioConverterDescriptor {
  const id = audioConverterSelection(env);
  const d = AUDIO_CONVERTERS.find((x) => x.id === id);
  if (!d) {
    throw new Error(
      `AUDIO_CONVERTER is set to a value that is not one of: ${audioConverterIds().join(", ")} (the value is not shown)`
    );
  }
  return d;
}

function finiteNonNegative(x: unknown): boolean {
  return typeof x === "number" && Number.isFinite(x) && x >= 0;
}

/** An abort or a timeout thrown by the platform (AbortSignal.timeout, AbortController.abort). */
function isAbortError(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * `p`, unless the request's signal aborts or its deadline passes first: then `timeout` (R2, review
 * B-M2). The implementation is not trusted to honour either — a converter that ignores them still
 * releases the route at the deadline.
 */
function withinDeadline<T>(p: Promise<T>, request: ConversionRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = () => reject(new AudioConversionError("timeout"));
    if (request.signal.aborted) return timeout();
    const left = Number.isFinite(request.deadline)
      ? Math.max(0, request.deadline - performance.now())
      : AUDIO_ROUTE_DEADLINE_FALLBACK_MS;
    const timer = setTimeout(timeout, left);
    const onAbort = () => timeout();
    request.signal.addEventListener("abort", onAbort, { once: true });
    // Promise.resolve: an implementation that returns a non-promise still clears the timer and the
    // listener (R3, R2-B N4).
    Promise.resolve(p)
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", onAbort);
      });
  });
}

/** A deadline that is not a number still ends (the route's own budget). */
const AUDIO_ROUTE_DEADLINE_FALLBACK_MS = 28_000;

/** A name that is an identifier: a class's, never text from input. */
const IDENTIFIER = /^[a-z_$][\w$]{0,63}$/i;

/**
 * The class name of a thrown value, never its message (which may hold input): its `name`, which
 * every platform error sets in its constructor — never the constructor's own name, which the
 * production build minifies (`av`; TASK-240 R2, REVIEW-B L5). Only an identifier is logged;
 * anything else is "Error".
 */
function className(e: unknown): string {
  if (!(e instanceof Error)) return typeof e;
  return typeof e.name === "string" && IDENTIFIER.test(e.name) ? e.name : "Error";
}

/**
 * The implementation behind the one checked door. Exported for the kit and the tests; routes use
 * getAudioConverter().
 */
export function wrapAudioConverter(impl: AudioFormatConverter): AudioFormatConverter {
  const capabilities: AudioConverterCapabilities = Object.freeze({
    convertsArbitraryAudio: impl.capabilities?.convertsArbitraryAudio === true,
  });
  const wrapped: AudioFormatConverter = {
    capabilities,
    accepts: (format: SourceAudioFormat) =>
      capabilities.convertsArbitraryAudio || format === "wav"
        ? impl.accepts(format) === true
        : false,
    async convert(request: ConversionRequest): Promise<ConversionResult> {
      const start = performance.now();
      let limits;
      try {
        limits = validateAudioLimits(request.limits);
      } catch {
        throw new AudioConversionError("misconfigured");
      }
      if (!capabilities.convertsArbitraryAudio && request.sourceFormat !== "wav") {
        throw new AudioConversionError("unsupported_format");
      }
      let result: ConversionResult;
      try {
        if (request.signal.aborted) throw new AudioConversionError("timeout");
        result = await withinDeadline(impl.convert({ ...request, limits }), request);
      } catch (e) {
        // An abort or a passed deadline is a timeout, whatever the implementation threw for it.
        if (request.signal.aborted || isAbortError(e))
          throw new AudioConversionError("timeout");
        if (e instanceof AudioConversionError) {
          // Rebuilt, so a code outside the list becomes misconfigured (the constructor checks).
          throw new AudioConversionError(e.code, e.retryAfterSeconds);
        }
        if (e instanceof AudioLimitsError)
          throw new AudioConversionError("misconfigured");
        logger.error("audio converter threw a foreign error", {
          requestId: request.requestId,
          errorClass: className(e),
          route: "platform/voice/audio-converters",
        });
        throw new AudioConversionError("misconfigured");
      }
      const audio = result?.audio;
      if (
        !CanonicalWav.isCanonicalWav(audio) ||
        audio.byteLength > limits.maxBytes ||
        audio.seconds < limits.minSeconds ||
        audio.seconds > limits.maxSeconds ||
        typeof result.converted !== "boolean" ||
        !finiteNonNegative(result.estimatedCostUsd)
      ) {
        logger.error("audio converter returned an unchecked result", {
          requestId: request.requestId,
          route: "platform/voice/audio-converters",
        });
        throw new AudioConversionError("misconfigured");
      }
      logger.info("audio converted", {
        requestId: request.requestId,
        converted: result.converted,
        seconds: audio.seconds,
        latencyMs: Math.round(performance.now() - start),
        estimatedCostUsd: result.estimatedCostUsd,
        route: "platform/voice/audio-converters",
      });
      return Object.freeze({
        audio,
        converted: result.converted,
        estimatedCostUsd: result.estimatedCostUsd,
      });
    },
  };
  return Object.freeze(wrapped);
}

/**
 * ADR-032: which audio misconfigurations were alerted, per process (audio-request.ts; the slot
 * resets it).
 */
export const AUDIO_ALERTS_KEY = "platform.voice.audioMisconfiguredAlerts";

/**
 * ADR-032: the slot's instance, anchored on globalThis. (Named for the instance, not the retired
 * AUDIO_CONVERTER_KEY setting — R2, review A-N1.)
 */
export const AUDIO_CONVERTER_INSTANCE_KEY = "platform.voice.audioConverter";

/** Install the selected implementation (the slot's init); throws on an id not in the registry. */
export function installAudioConverter(env: EnvSource): void {
  const d = selectedAudioConverter(env);
  setSingleton<AudioFormatConverter>(
    AUDIO_CONVERTER_INSTANCE_KEY,
    wrapAudioConverter(d.create(env))
  );
}

/** The slot's wrapped instance: the one way a route converts audio. */
export function getAudioConverter(): AudioFormatConverter {
  return getSingleton<AudioFormatConverter>(AUDIO_CONVERTER_INSTANCE_KEY, () =>
    wrapAudioConverter(
      selectedAudioConverter(deploymentSettings()).create(deploymentSettings())
    )
  );
}
