/**
 * __tests__/contract/helpers/oracle-converter.ts — a test-only converting implementation kit 1's
 * tier B runs against, so the kit can be shown to pass on a converter that converts (TASK-235;
 * DESIGN-56f2 §4.9). It "decodes" each fixture from a table of what the fixture holds (a 1234 Hz
 * tone of a known length): no codec runs here. Canonical WAV is checked as passthrough checks it;
 * any other WAV is refused invalid_audio (allowed for a converter by CONFIRM-56f3 CF3-1); bytes it
 * does not know are invalid_audio; a fixture longer than the limit is too_long.
 */

import {
  AudioConversionError,
  SOURCE_AUDIO_FORMATS,
  type AudioFormatConverter,
  type ConversionRequest,
  type ConversionResult,
  type SourceAudioFormat,
} from "@/platform/voice/audio-format-types";
import type { AudioFixtureSet } from "@/platform/voice/audio-converters";
import {
  AudioLimitsError,
  checkCanonicalWav,
  validateAudioLimits,
} from "@/platform/voice/canonical-wav";
import { canonicalBytes } from "../../helpers/canonical-audio";

/** What each compressed fixture holds: its format and its length in seconds. */
export const FIXTURE_TABLE: Readonly<
  Record<string, { readonly format: SourceAudioFormat; readonly seconds: number }>
> = Object.freeze({
  "tone.webm": { format: "webm", seconds: 3 },
  "tagged.webm": { format: "webm", seconds: 3 },
  "tone-opus.ogg": { format: "ogg", seconds: 3 },
  "tone-vorbis.ogg": { format: "ogg", seconds: 3 },
  "tone.m4a": { format: "mp4", seconds: 3 },
  "tone.mp3": { format: "mp3", seconds: 3 },
  "tone.flac": { format: "flac", seconds: 3 },
  "bomb-1h.flac": { format: "flac", seconds: 3600 },
});

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface OracleOptions {
  /** Report `converted` as this instead of the truth (a broken variant). */
  readonly convertedOverride?: boolean;
}

export function oracleConverter(
  fixtures: AudioFixtureSet,
  options: OracleOptions = {}
): AudioFormatConverter {
  return {
    capabilities: { convertsArbitraryAudio: true },
    accepts: (f: SourceAudioFormat) => SOURCE_AUDIO_FORMATS.includes(f),
    async convert(request: ConversionRequest): Promise<ConversionResult> {
      let limits;
      try {
        limits = validateAudioLimits(request.limits);
      } catch (e) {
        if (e instanceof AudioLimitsError)
          throw new AudioConversionError("misconfigured");
        throw e;
      }
      if (request.audio.length > limits.maxBytes)
        throw new AudioConversionError("too_large");
      let converted = true;
      let bytes: Uint8Array | null = null;
      if (request.sourceFormat === "wav") {
        const r = checkCanonicalWav(request.audio, limits);
        if (r.ok) {
          return {
            audio: r.wav,
            converted: options.convertedOverride ?? false,
            estimatedCostUsd: 0,
          };
        }
        if (r.code !== "invalid_audio") throw new AudioConversionError(r.code);
        throw new AudioConversionError("invalid_audio");
      }
      for (const [name, entry] of Object.entries(FIXTURE_TABLE)) {
        const f = fixtures[name];
        if (f && entry.format === request.sourceFormat && sameBytes(f, request.audio)) {
          if (entry.seconds > limits.maxSeconds)
            throw new AudioConversionError("too_long");
          bytes = canonicalBytes(entry.seconds);
        }
      }
      if (bytes === null) throw new AudioConversionError("invalid_audio");
      const r = checkCanonicalWav(bytes, limits);
      if (!r.ok) throw new AudioConversionError(r.code);
      converted = options.convertedOverride ?? converted;
      return { audio: r.wav, converted, estimatedCostUsd: 0 };
    },
  };
}
