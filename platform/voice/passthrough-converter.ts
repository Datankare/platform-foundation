/**
 * platform/voice/passthrough-converter.ts — the default audio converter: it converts nothing and
 * checks everything (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.3)
 *
 * Declares `convertsArbitraryAudio: false`, so the app converts in the person's browser
 * (./browser-audio.ts) and sends canonical WAV. Here the bytes get the strict canonical check
 * (./canonical-wav.ts checkCanonicalWav: the 44-byte header byte for byte, no other chunk, the
 * limits); any other format is refused `unsupported_format`. Nothing leaves the process, so its
 * cost is 0 and its readiness is local.
 *
 * Imported only by the registry (./audio-converters.ts) and the kits — guard G1.
 *
 * @module platform/voice/audio-convert
 */

import { AudioLimitsError, checkCanonicalWav } from "./canonical-wav";
import {
  AudioConversionError,
  type AudioConverterCapabilities,
  type AudioFormatConverter,
  type ConversionRequest,
  type ConversionResult,
  type SourceAudioFormat,
} from "./audio-format-types";

const CAPABILITIES: AudioConverterCapabilities = Object.freeze({
  convertsArbitraryAudio: false,
});

export class PassthroughConverter implements AudioFormatConverter {
  readonly capabilities: AudioConverterCapabilities = CAPABILITIES;

  accepts(format: SourceAudioFormat): boolean {
    return format === "wav";
  }

  async convert(request: ConversionRequest): Promise<ConversionResult> {
    if (request.sourceFormat !== "wav") {
      throw new AudioConversionError("unsupported_format");
    }
    let checked;
    try {
      checked = checkCanonicalWav(request.audio, request.limits);
    } catch (e) {
      // Unusable limits are a configuration fault, never the audio's.
      if (e instanceof AudioLimitsError) throw new AudioConversionError("misconfigured");
      throw e;
    }
    if (!checked.ok) throw new AudioConversionError(checked.code);
    return { audio: checked.wav, converted: false, estimatedCostUsd: 0 };
  }
}
