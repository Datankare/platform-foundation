/**
 * platform/voice/audio-convert.ts — Public API of the audio-convert module (ADR-054 D2; TASK-235)
 *
 * The one audio interface, its registry and the converter every audio route uses
 * (`getAudioConverter`), the settings check, the offer's types, and the request helpers the routes
 * share. The implementations themselves are imported only by the registry (guard G1); the browser
 * half (browser-audio, browser-recorder) is imported only by the app's declared browser consumers
 * (guard R5). The module definition is platform/voice/audio-convert-module.ts.
 *
 * @module platform/voice/audio-convert
 */

export {
  SOURCE_AUDIO_FORMATS,
  AUDIO_CONVERSION_ERROR_CODES,
  AudioConversionError,
  type SourceAudioFormat,
  type AudioConverterCapabilities,
  type ConversionRequest,
  type ConversionResult,
  type AudioConversionErrorCode,
  type AudioFormatConverter,
} from "./audio-format-types";
export {
  AUDIO_CONVERTERS,
  DEFAULT_AUDIO_CONVERTER,
  getAudioConverter,
  selectedAudioConverter,
  type AudioConverterDescriptor,
  type AudioFixtureSet,
  type KitContext,
  type KitTarget,
} from "./audio-converters";
export {
  audioConverterOffer,
  checkAudioConverterSettings,
} from "./audio-converter-settings";
// The offer's types only: the offer itself (audio-offer.ts, server-only) is imported only by the
// page that registers it as its server read (R4, review R3-A L-2 — no wrapper, entry included).
export type { AudioOffer, AudioOfferFlags } from "./audio-offer";
export {
  AUDIO_ROUTE_DEADLINE_MS,
  AUDIO_UPLOAD_MAX_BYTES,
  TRANSCRIBE_MAX_BASE64_CHARS,
  TRANSCRIBE_MAX_DECODED_BYTES,
  UPLOAD_MAX_SECONDS,
  UPLOAD_MIN_SECONDS,
  audioDeadline,
  readSongLimits,
  respondToConversionError,
  sourceFormatFromMime,
  validateLanguageCode,
  type SongLimits,
} from "./audio-request";
