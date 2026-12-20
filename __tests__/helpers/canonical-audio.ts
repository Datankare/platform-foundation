/**
 * __tests__/helpers/canonical-audio.ts — canonical audio for tests (TASK-235)
 *
 * `canonicalBytes(seconds)` is the 16 kHz mono 16-bit WAV the browser sends (a 1234 Hz tone, the
 * fixtures' tone); `genuineWav(seconds)` is the same made genuine by the strict check, as the
 * converter's answer is — the only CanonicalWav a provider accepts. Tests only.
 */

import { checkCanonicalWav, type CanonicalWav } from "@/platform/voice/canonical-wav";
import { pcmToneWav } from "../fixtures/audio/generate";

/** Canonical WAV bytes of a 1234 Hz tone (any length the check accepts up to 4 MiB). */
export function canonicalBytes(seconds: number, hz = 1234): Uint8Array {
  return pcmToneWav({ rate: 16000, channels: 1, bits: 16, seconds, hz });
}

/** A genuine CanonicalWav of `seconds` (made by the strict check). */
export function genuineWav(seconds = 5, hz = 1234): CanonicalWav {
  const r = checkCanonicalWav(canonicalBytes(seconds, hz), {
    maxBytes: 4194304,
    minSeconds: 0.01,
    maxSeconds: 65,
  });
  if (!r.ok) throw new Error(`test audio refused: ${r.code}`);
  return r.wav;
}

/** The frequency of a canonical tone, from its zero crossings (±1 Hz on a whole tone). */
export function toneHz(wav: Uint8Array): number {
  const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const n = (wav.length - 44) / 2;
  let crossings = 0;
  let prev = v.getInt16(44, true);
  for (let i = 1; i < n; i++) {
    const s = v.getInt16(44 + i * 2, true);
    if ((prev < 0 && s >= 0) || (prev >= 0 && s < 0)) crossings++;
    prev = s;
  }
  return crossings / 2 / (n / 16000);
}
