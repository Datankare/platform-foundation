/**
 * __tests__/contract/audio-converter-contract.ts — kit 1: what every AudioFormatConverter must do
 * (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.9 with CONFIRM-56f3 CF3-1's split). Not a *.test.ts.
 *
 * Run over every registered implementation — the platform's and an app's
 * (__tests__/audio-converter-kit.test.ts) — each built by its descriptor's `kitTarget(ctx)`.
 * `auditAudioConverter` returns every way the implementation fails the contract (an empty list is
 * conformance), so the kit's own self-test can show it fails a broken implementation.
 *
 * Tier A, every implementation:
 *   - canonical WAV in (1 s, 20 s, exactly maxSeconds) → canonical WAV out, the same bytes
 *     (same samples, the canonical header), converted false, cost finite ≥ 0;
 *   - non-canonical WAV (a LIST chunk, stereo, 44.1 kHz, float, sizes 0xFFFFFFFF, truncated):
 *     convertsArbitraryAudio false → invalid_audio; true → canonical output of the decoded length
 *     ±0.05 s, or invalid_audio — never another code; zero bytes → invalid_audio;
 *   - maxSeconds + 1 s → too_long (never a cut result); under minSeconds → too_short; more bytes
 *     than maxBytes → too_large; limits NaN / missing / 0 / min > max → misconfigured;
 *   - every thrown error an AudioConversionError; accepts(f) agrees with behaviour for all six
 *     formats; convertsArbitraryAudio false → every other format refused unsupported_format.
 * Tier B, implementations declaring convertsArbitraryAudio true:
 *   - each compressed fixture → canonical WAV of its length ±0.05 s, a 1234 ± 4 Hz tone,
 *     converted true, no tag text from tagged.webm; garbage.bin as each format → invalid_audio;
 *     bomb-1h.flac → too_long.
 * Through the platform's wrapper (R2, B-M2), every implementation: a request whose signal has
 * aborted → timeout (an implementation should stop work on `request.signal` and may throw anything
 * for it; the wrapper reports it as timeout, races the deadline, and turns a code outside the list
 * into misconfigured).
 */

import {
  AudioConversionError,
  SOURCE_AUDIO_FORMATS,
  type AudioConversionErrorCode,
  type AudioFormatConverter,
  type ConversionResult,
  type SourceAudioFormat,
} from "@/platform/voice/audio-format-types";
import {
  wrapAudioConverter,
  type AudioFixtureSet,
  type KitTarget,
} from "@/platform/voice/audio-converters";
import { CanonicalWav, type AudioLimits } from "@/platform/voice/canonical-wav";
import { concat, pcmToneWav } from "../fixtures/audio/generate";
import { canonicalBytes, toneHz } from "../helpers/canonical-audio";

const LIMITS: AudioLimits = { maxBytes: 4194304, minSeconds: 0.5, maxSeconds: 60 };

type Outcome =
  | { readonly ok: true; readonly result: ConversionResult }
  | { readonly ok: false; readonly code: AudioConversionErrorCode }
  | { readonly ok: false; readonly code: "foreign"; readonly error: unknown };

async function attempt(
  c: AudioFormatConverter,
  audio: Uint8Array,
  sourceFormat: SourceAudioFormat,
  limits: AudioLimits = LIMITS
): Promise<Outcome> {
  try {
    const result = await c.convert({
      audio,
      sourceFormat,
      limits,
      requestId: "kit-1",
      signal: new AbortController().signal,
      deadline: performance.now() + 28_000,
    });
    return { ok: true, result };
  } catch (e) {
    if (e instanceof AudioConversionError) return { ok: false, code: e.code };
    return { ok: false, code: "foreign", error: e };
  }
}

function describeOutcome(o: Outcome): string {
  return o.ok ? "a result" : o.code === "foreign" ? "a foreign error" : o.code;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A result is genuine canonical audio within the limits, with a usable cost. */
function resultProblems(
  label: string,
  r: ConversionResult,
  limits: AudioLimits
): string[] {
  const out: string[] = [];
  if (!CanonicalWav.isCanonicalWav(r.audio)) {
    out.push(`${label}: the audio is not a genuine CanonicalWav`);
    return out;
  }
  if (r.audio.byteLength > limits.maxBytes) out.push(`${label}: larger than maxBytes`);
  if (r.audio.seconds > limits.maxSeconds) out.push(`${label}: longer than maxSeconds`);
  if (r.audio.seconds < limits.minSeconds) out.push(`${label}: shorter than minSeconds`);
  if (typeof r.converted !== "boolean") out.push(`${label}: converted is not a boolean`);
  if (
    typeof r.estimatedCostUsd !== "number" ||
    !Number.isFinite(r.estimatedCostUsd) ||
    r.estimatedCostUsd < 0
  ) {
    out.push(`${label}: estimatedCostUsd is not a finite number >= 0`);
  }
  return out;
}

/**
 * A canonical WAV with a LIST chunk between "fmt " and "data" (a valid RIFF file, not canonical).
 */
function withListChunk(seconds: number): Uint8Array {
  const wav = canonicalBytes(seconds);
  const list = new Uint8Array([
    0x4c, 0x49, 0x53, 0x54, 8, 0, 0, 0, 0x49, 0x4e, 0x46, 0x4f, 0x61, 0x62, 0x63, 0x64,
  ]);
  const out = concat(wav.subarray(0, 36), list, wav.subarray(36));
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}

/** A float WAV (format 3, 32-bit) of `seconds` at 16 kHz mono. */
function floatWav(seconds: number): Uint8Array {
  const n = Math.round(16000 * seconds);
  const b = new Uint8Array(44 + n * 4);
  const v = new DataView(b.buffer);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  v.setUint32(4, 36 + n * 4, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true);
  v.setUint32(28, 64000, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 32, true);
  tag(36, "data");
  v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++)
    v.setFloat32(44 + i * 4, 0.5 * Math.sin((2 * Math.PI * 1234 * i) / 16000), true);
  return b;
}

/**
 * The non-canonical WAV rows, with the decoded length a converter would give (null: either answer).
 */
function nonCanonicalWavRows(): ReadonlyArray<{
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly seconds: number | null;
}> {
  const sizes = canonicalBytes(2);
  new DataView(sizes.buffer).setUint32(4, 0xffffffff, true);
  new DataView(sizes.buffer).setUint32(40, 0xffffffff, true);
  return [
    { name: "a LIST chunk", bytes: withListChunk(2), seconds: 2 },
    {
      name: "stereo",
      bytes: pcmToneWav({ rate: 16000, channels: 2, bits: 16, seconds: 2, hz: 1234 }),
      seconds: 2,
    },
    {
      name: "44.1 kHz",
      bytes: pcmToneWav({ rate: 44100, channels: 1, bits: 16, seconds: 2, hz: 1234 }),
      seconds: 2,
    },
    { name: "float", bytes: floatWav(2), seconds: 2 },
    { name: "sizes 0xFFFFFFFF", bytes: sizes, seconds: 2 },
    { name: "truncated", bytes: canonicalBytes(2).subarray(0, 30), seconds: null },
  ];
}

/** Every way `c` fails the contract; [] is conformance. */
export async function auditAudioConverter(
  c: AudioFormatConverter,
  fixtures: AudioFixtureSet
): Promise<string[]> {
  const problems: string[] = [];
  const converts = c.capabilities?.convertsArbitraryAudio === true;
  const foreign = (label: string, o: Outcome) => {
    if (!o.ok && o.code === "foreign") {
      problems.push(
        `${label}: threw ${String((o as { error: unknown }).error)} — only AudioConversionError may be thrown`
      );
      return true;
    }
    return false;
  };

  // Tier A — canonical WAV in, the same canonical WAV out.
  for (const seconds of [1, 20, LIMITS.maxSeconds]) {
    const label = `canonical WAV of ${seconds} s`;
    const input = canonicalBytes(seconds);
    const o = await attempt(c, input, "wav");
    if (foreign(label, o)) continue;
    if (!o.ok) {
      problems.push(
        `${label}: refused ${describeOutcome(o)} — canonical WAV must be accepted`
      );
      continue;
    }
    problems.push(...resultProblems(label, o.result, LIMITS));
    if (
      CanonicalWav.isCanonicalWav(o.result.audio) &&
      !sameBytes(o.result.audio.copyBytes(), input)
    ) {
      problems.push(`${label}: the samples or the header changed`);
    }
    if (o.result.converted !== false)
      problems.push(`${label}: converted must be false for canonical input`);
  }

  // Tier A — non-canonical WAV, split by the capability (CF3-1).
  for (const row of nonCanonicalWavRows()) {
    const label = `WAV with ${row.name}`;
    const o = await attempt(c, row.bytes, "wav");
    if (foreign(label, o)) continue;
    if (!converts) {
      if (o.ok || o.code !== "invalid_audio") {
        problems.push(`${label}: got ${describeOutcome(o)} — expected invalid_audio`);
      }
      continue;
    }
    if (!o.ok) {
      if (o.code !== "invalid_audio")
        problems.push(`${label}: got ${o.code} — expected a result or invalid_audio`);
      continue;
    }
    problems.push(...resultProblems(label, o.result, LIMITS));
    if (row.seconds !== null && Math.abs(o.result.audio.seconds - row.seconds) > 0.05) {
      problems.push(
        `${label}: ${o.result.audio.seconds} s — expected ${row.seconds} ± 0.05 s`
      );
    }
  }
  {
    const o = await attempt(c, new Uint8Array(0), "wav");
    if (!foreign("zero bytes", o) && (o.ok || o.code !== "invalid_audio")) {
      problems.push(`zero bytes: got ${describeOutcome(o)} — expected invalid_audio`);
    }
  }

  // Tier A — limits.
  const lengthCases: ReadonlyArray<
    [string, Uint8Array, AudioLimits, AudioConversionErrorCode]
  > = [
    ["maxSeconds + 1 s", canonicalBytes(21), { ...LIMITS, maxSeconds: 20 }, "too_long"],
    ["under minSeconds", canonicalBytes(1), { ...LIMITS, minSeconds: 2 }, "too_short"],
    ["over maxBytes", canonicalBytes(5), { ...LIMITS, maxBytes: 100_000 }, "too_large"],
  ];
  for (const [label, bytes, limits, want] of lengthCases) {
    const o = await attempt(c, bytes, "wav", limits);
    if (!foreign(label, o) && (o.ok || o.code !== want)) {
      problems.push(`${label}: got ${describeOutcome(o)} — expected ${want}`);
    }
  }
  const badLimits: ReadonlyArray<[string, unknown]> = [
    ["NaN", { maxBytes: 4194304, minSeconds: NaN, maxSeconds: 60 }],
    ["missing", { maxBytes: 4194304, maxSeconds: 60 }],
    ["0", { maxBytes: 4194304, minSeconds: 0, maxSeconds: 60 }],
    ["min > max", { maxBytes: 4194304, minSeconds: 30, maxSeconds: 20 }],
  ];
  for (const [label, limits] of badLimits) {
    const o = await attempt(c, canonicalBytes(2), "wav", limits as AudioLimits);
    if (!foreign(`limits ${label}`, o) && (o.ok || o.code !== "misconfigured")) {
      problems.push(
        `limits ${label}: got ${describeOutcome(o)} — expected misconfigured`
      );
    }
  }

  // Tier A — accepts() agrees with behaviour; a WAV-only implementation refuses every other format.
  for (const f of SOURCE_AUDIO_FORMATS) {
    const accepted = c.accepts(f) === true;
    const sample =
      f === "wav"
        ? canonicalBytes(2)
        : (fixtures[`tone.${f === "mp4" ? "m4a" : f}`] ?? canonicalBytes(2));
    const o = await attempt(c, sample, f);
    if (foreign(`format ${f}`, o)) continue;
    const refusedFormat = !o.ok && o.code === "unsupported_format";
    if (accepted === refusedFormat) {
      problems.push(
        `format ${f}: accepts() says ${accepted} but convert ${describeOutcome(o)}`
      );
    }
    if (!converts && f !== "wav") {
      const asWav = await attempt(c, canonicalBytes(2), f);
      if (
        !foreign(`canonical WAV labelled ${f}`, asWav) &&
        (asWav.ok || asWav.code !== "unsupported_format")
      ) {
        problems.push(
          `canonical WAV labelled ${f}: got ${describeOutcome(asWav)} — an implementation that does not convert must refuse unsupported_format`
        );
      }
    }
  }

  if (!converts) return problems;

  // Tier A — through the platform's wrapper (R2, review B-M2): a request whose signal has aborted
  // ends as `timeout`, whatever the implementation does with the signal.
  {
    const label = "a request whose deadline has passed";
    const ac = new AbortController();
    ac.abort(new DOMException("deadline", "TimeoutError"));
    try {
      await wrapAudioConverter(c).convert({
        audio: canonicalBytes(1),
        sourceFormat: "wav",
        limits: LIMITS,
        requestId: "kit-abort",
        signal: ac.signal,
        deadline: performance.now(),
      });
      problems.push(`${label}: a result — expected timeout`);
    } catch (e) {
      if (!(e instanceof AudioConversionError) || e.code !== "timeout")
        problems.push(
          `${label}: ${e instanceof AudioConversionError ? e.code : "a foreign error"} — expected timeout`
        );
    }
  }

  // Tier B — a converting implementation.
  const tones: ReadonlyArray<[string, SourceAudioFormat, number]> = [
    ["tone.webm", "webm", 3],
    ["tagged.webm", "webm", 3],
    ["tone-opus.ogg", "ogg", 3],
    ["tone-vorbis.ogg", "ogg", 3],
    ["tone.m4a", "mp4", 3],
    ["tone.mp3", "mp3", 3],
    ["tone.flac", "flac", 3],
  ];
  for (const [name, format, seconds] of tones) {
    const bytes = fixtures[name];
    if (!bytes) {
      problems.push(`${name}: the fixture is missing`);
      continue;
    }
    const o = await attempt(c, bytes, format);
    if (foreign(name, o)) continue;
    if (!o.ok) {
      problems.push(`${name}: refused ${o.code}`);
      continue;
    }
    problems.push(...resultProblems(name, o.result, LIMITS));
    if (!CanonicalWav.isCanonicalWav(o.result.audio)) continue;
    if (Math.abs(o.result.audio.seconds - seconds) > 0.05) {
      problems.push(
        `${name}: ${o.result.audio.seconds} s — expected ${seconds} ± 0.05 s`
      );
    }
    const hz = toneHz(o.result.audio.copyBytes());
    if (Math.abs(hz - 1234) > 4)
      problems.push(`${name}: a ${hz.toFixed(1)} Hz tone — expected 1234 ± 4 Hz`);
    if (o.result.converted !== true)
      problems.push(`${name}: converted must be true for decoded audio`);
    const text = Buffer.from(o.result.audio.copyBytes()).toString("latin1");
    if (/SECRETTITLE|SECRETARTIST/.test(text))
      problems.push(`${name}: the tags reached the WAV`);
  }
  const garbage = fixtures["garbage.bin"];
  for (const f of SOURCE_AUDIO_FORMATS) {
    if (!garbage) break;
    const o = await attempt(c, garbage, f);
    if (!foreign(`garbage.bin as ${f}`, o) && (o.ok || o.code !== "invalid_audio")) {
      problems.push(
        `garbage.bin as ${f}: got ${describeOutcome(o)} — expected invalid_audio`
      );
    }
  }
  const bomb = fixtures["bomb-1h.flac"];
  if (bomb) {
    const o = await attempt(c, bomb, "flac");
    if (!foreign("bomb-1h.flac", o) && (o.ok || o.code !== "too_long")) {
      problems.push(`bomb-1h.flac: got ${describeOutcome(o)} — expected too_long`);
    }
  } else problems.push("bomb-1h.flac: the fixture is missing");
  return problems;
}

export interface AudioConverterKitFixtures {
  /** Builds the implementation under test (its descriptor's kitTarget). */
  readonly makeTarget: () => Promise<KitTarget>;
  readonly fixtures: AudioFixtureSet;
}

/** Kit 1 as a jest block: the implementation conforms (no problem found). */
export function runAudioConverterContract(fx: AudioConverterKitFixtures): void {
  let target: KitTarget | undefined;
  beforeAll(async () => {
    target = await fx.makeTarget();
  });
  afterAll(async () => {
    await target?.close();
  });
  it("conforms to the audio converter contract (tier A; tier B when it converts)", async () => {
    expect(target).toBeDefined();
    expect(
      await auditAudioConverter((target as KitTarget).converter, fx.fixtures)
    ).toEqual([]);
  }, 60_000);
}
