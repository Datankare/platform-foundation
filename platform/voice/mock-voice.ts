/**
 * platform/voice/mock-voice.ts — Mock TTS + STT providers
 *
 * Deterministic results for tests. Zero API cost.
 * TTS returns a predictable base64 string.
 * STT checks its audio as the real provider does (requireCanonicalWav) and returns a fixed
 * transcript (TASK-235, WA-11): it is honoured only under the harness (./stt-settings.ts).
 *
 * @module platform/voice
 */

import type {
  TTSProvider,
  STTProvider,
  TTSRequest,
  TTSResult,
  STTRequest,
  STTResult,
} from "./types";
import { requireCanonicalWav } from "./canonical-wav";
import { VOICE_SUPPORTED_CODES } from "./voices";
import { getByteLength, chunkText } from "./chunker";

// ── Mock TTS ────────────────────────────────────────────────────────────

export class MockTTSProvider implements TTSProvider {
  readonly name = "mock";

  private _callCount = 0;
  private _totalChunks = 0;

  get callCount(): number {
    return this._callCount;
  }

  get totalChunks(): number {
    return this._totalChunks;
  }

  reset(): void {
    this._callCount = 0;
    this._totalChunks = 0;
  }

  async synthesize(request: TTSRequest): Promise<TTSResult> {
    this._callCount++;

    const chunks = chunkText(request.text);
    this._totalChunks += chunks.length;

    // Return a predictable base64 string based on input
    const fakeAudio = Buffer.from(
      `MOCK_AUDIO:${request.languageCode}:${request.text.slice(0, 50)}`
    ).toString("base64");

    return {
      audioContent: fakeAudio,
      encoding: request.encoding ?? "MP3",
      languageCode: request.languageCode,
      chunks: chunks.length,
      latencyMs: 1,
      textBytes: getByteLength(request.text),
    };
  }

  getSupportedLanguages(): string[] {
    return [...VOICE_SUPPORTED_CODES];
  }
}

/** What MockSTTProvider always hears. */
export const MOCK_TRANSCRIPT = "mock transcription";

// ── Mock STT ────────────────────────────────────────────────────────────

export class MockSTTProvider implements STTProvider {
  readonly name = "mock";

  private _callCount = 0;

  get callCount(): number {
    return this._callCount;
  }

  reset(): void {
    this._callCount = 0;
  }

  async transcribe(request: STTRequest): Promise<STTResult> {
    // The same boundary as the real provider: raw bytes or a look-alike throw TypeError.
    requireCanonicalWav(request.audio);
    this._callCount++;
    return {
      transcript: MOCK_TRANSCRIPT,
      confidence: 0.95,
      languageCode: request.languageCode ?? "en-US",
      latencyMs: 1,
    };
  }

  getSupportedLanguages(): string[] {
    return [...VOICE_SUPPORTED_CODES];
  }
}
