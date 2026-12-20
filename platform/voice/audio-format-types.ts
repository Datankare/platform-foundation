/**
 * platform/voice/audio-format-types.ts — the one audio interface every audio route goes through
 * (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.1)
 *
 * Every route that receives audio hands it to `getAudioConverter().convert(...)` (the registry,
 * ./audio-converters.ts). An implementation turns what it is given into a checked `CanonicalWav`
 * (./canonical-wav.ts: 16 kHz mono 16-bit PCM WAV, nothing else) or throws an
 * `AudioConversionError`. What it can take is declared, never inferred from which one is
 * selected: `convertsArbitraryAudio: false` (the default, passthrough) accepts canonical WAV only,
 * so the app converts in the browser; `true` accepts every `SourceAudioFormat`.
 *
 * An instance has no id: nothing outside the registry can branch on which implementation runs
 * (guard G5, __tests__/audio-one-path-guard.test.ts). Latency is measured by the registry's
 * wrapper, not reported here.
 *
 * @module platform/voice/audio-convert
 */

import type { AudioLimits, CanonicalWav } from "./canonical-wav";
import { recogniseAcrossCopies } from "@/platform/kernel/identity";

/** The formats an implementation may be asked to take (CA-25). */
export type SourceAudioFormat = "wav" | "webm" | "ogg" | "mp4" | "mp3" | "flac";

/** Every source format, in one list (tests and the kit walk it). */
export const SOURCE_AUDIO_FORMATS: readonly SourceAudioFormat[] = Object.freeze([
  "wav",
  "webm",
  "ogg",
  "mp4",
  "mp3",
  "flac",
]);

/**
 * What an implementation declares about itself; the app reads this, never the implementation's id.
 */
export interface AudioConverterCapabilities {
  /**
   * true: accepts every SourceAudioFormat. false: canonical WAV only — the app converts in the
   * browser.
   */
  readonly convertsArbitraryAudio: boolean;
}

export interface ConversionRequest {
  readonly audio: Uint8Array;
  readonly sourceFormat: SourceAudioFormat;
  /**
   * Validated limits (canonical-wav validateAudioLimits): finite, 0 < min ≤ max, maxBytes ≤ 4 MiB.
   */
  readonly limits: AudioLimits;
  readonly requestId: string;
  /**
   * Aborts the conversion: the route's one deadline (28 s) for conversion and the provider call.
   */
  readonly signal: AbortSignal;
  /**
   * The same deadline as a `performance.now()` value (CONFIRM-56f3 CF3-3); in-process
   * implementations ignore it.
   */
  readonly deadline: number;
}

export interface ConversionResult {
  /**
   * Genuine (made by canonical-wav.ts) and within the request's limits — the registry checks both.
   */
  readonly audio: CanonicalWav;
  /** true: samples were decoded from another format; false: the input was already canonical. */
  readonly converted: boolean;
  /** This call's cost outside our process, in USD; 0 in-process. Finite, ≥ 0; logged only. */
  readonly estimatedCostUsd: number;
}

export type AudioConversionErrorCode =
  | "unsupported_format"
  | "invalid_audio"
  | "too_large"
  | "too_short"
  | "too_long"
  | "unavailable"
  | "timeout"
  | "misconfigured";

/** The complete list of conversion failures (the route maps each to one response). */
export const AUDIO_CONVERSION_ERROR_CODES: readonly AudioConversionErrorCode[] =
  Object.freeze([
    "unsupported_format",
    "invalid_audio",
    "too_large",
    "too_short",
    "too_long",
    "unavailable",
    "timeout",
    "misconfigured",
  ]);

/** The only error `convert` may throw; the registry wraps anything else as `misconfigured`. */
export class AudioConversionError extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.voice.AudioConversionError.v1");
  }

  readonly code: AudioConversionErrorCode;
  /** Seconds to wait before retrying, when the implementation knows (unavailable/timeout). */
  readonly retryAfterSeconds: number | undefined;
  constructor(code: AudioConversionErrorCode, retryAfterSeconds?: number) {
    // A code outside the list (a typo, a cast, a newer implementation) is a misconfiguration, never
    // passed on to the route as is (R2, review B-M2).
    const known = (AUDIO_CONVERSION_ERROR_CODES as readonly string[]).includes(code);
    super(known ? code : "misconfigured");
    this.name = "AudioConversionError";
    this.code = known ? code : "misconfigured";
    this.retryAfterSeconds =
      typeof retryAfterSeconds === "number" &&
      Number.isInteger(retryAfterSeconds) &&
      retryAfterSeconds > 0
        ? retryAfterSeconds
        : undefined;
  }
}

/** The interface. `convert` throws AudioConversionError only. */
export interface AudioFormatConverter {
  readonly capabilities: AudioConverterCapabilities;
  accepts(format: SourceAudioFormat): boolean;
  convert(request: ConversionRequest): Promise<ConversionResult>;
}

/**
 * A refused setting's value as a build or boot message describes it (R2, review A-L7; R3, review
 * R2-A NF-7) — the core's one rule, re-exported here (R7: the rate-limit store's message uses it
 * too, and the core cannot import a module). AUDIO_CONVERTER's messages do not describe its value
 * at all.
 */
export { shownSetting } from "@/platform/providers/environment-contract";
