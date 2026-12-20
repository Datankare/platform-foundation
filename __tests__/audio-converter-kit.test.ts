/**
 * __tests__/audio-converter-kit.test.ts — kit 1 over every registered audio converter, and the kit
 * proving itself (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.9, S9; CONFIRM-56f3 CF3-1)
 *
 * Every descriptor in AUDIO_CONVERTERS — the platform's passthrough and any the app registers in
 * platform/modules/app-audio-converters.ts — is built by its own kitTarget with an explicit
 * environment (never the process's) and must conform. An adopter runs
 * `npx jest __tests__/audio-converter-kit.test.ts` (docs/AUDIO_CONVERSION.md chapter 9).
 *
 * A kit that cannot fail proves nothing: tier B passes on a test-only oracle converter, and each
 * broken stub below must be found non-conforming.
 *
 * @not-guard: a conformance kit over the registered implementations; it reads only its audio
 * fixtures, never the source tree
 */

import { readFileSync } from "fs";
import { join } from "path";
import {
  AUDIO_CONVERTERS,
  type AudioFixtureSet,
} from "@/platform/voice/audio-converters";
import {
  AudioConversionError,
  type AudioFormatConverter,
  type ConversionRequest,
  type ConversionResult,
} from "@/platform/voice/audio-format-types";
import { checkCanonicalWav } from "@/platform/voice/canonical-wav";
import {
  auditAudioConverter,
  runAudioConverterContract,
} from "./contract/audio-converter-contract";
import { oracleConverter } from "./contract/helpers/oracle-converter";
import { garbage } from "./fixtures/audio/generate";

const DIR = join(__dirname, "fixtures", "audio");
const FILES = [
  "tone.webm",
  "tagged.webm",
  "tone-opus.ogg",
  "tone-vorbis.ogg",
  "tone.m4a",
  "tone.mp3",
  "tone.flac",
  "bomb-1h.flac",
];
const fixtures: AudioFixtureSet = Object.freeze({
  ...Object.fromEntries(
    FILES.map((f) => [f, new Uint8Array(readFileSync(join(DIR, f)))])
  ),
  "garbage.bin": garbage(),
});

describe("kit 1 over every registered audio converter", () => {
  it("the registry holds at least the platform's passthrough", () => {
    expect(AUDIO_CONVERTERS.map((d) => d.id)).toContain("passthrough");
  });
  for (const d of AUDIO_CONVERTERS) {
    describe(`${d.id} (${d.module})`, () => {
      runAudioConverterContract({
        makeTarget: () =>
          d.kitTarget({ env: {}, fixtures, signal: new AbortController().signal }),
        fixtures,
      });
      it("(R2, A-L8) its descriptor declares the capabilities its instances have", async () => {
        const target = await d.kitTarget({
          env: {},
          fixtures,
          signal: new AbortController().signal,
        });
        try {
          expect(target.converter.capabilities).toEqual(d.capabilities);
        } finally {
          await target.close();
        }
        expect(d.create({}).capabilities).toEqual(d.capabilities);
      });
    });
  }
});

/** A passthrough-like converter with one fault (or none), for the kit's self-test. */
function stub(
  fault:
    | "none"
    | "accepts-list"
    | "truncates"
    | "plain-error"
    | "accepts-webm"
    | "converted-true"
): AudioFormatConverter {
  return {
    capabilities: { convertsArbitraryAudio: false },
    accepts: (f) => f === "wav" || (fault === "accepts-webm" && f === "webm"),
    async convert(req: ConversionRequest): Promise<ConversionResult> {
      if (
        req.sourceFormat !== "wav" &&
        !(fault === "accepts-webm" && req.sourceFormat === "webm")
      ) {
        throw new AudioConversionError("unsupported_format");
      }
      let limits = req.limits;
      let bytes = req.audio;
      let r;
      try {
        r = checkCanonicalWav(bytes, limits);
      } catch {
        throw new AudioConversionError("misconfigured");
      }
      if (!r.ok && fault === "accepts-list" && bytes.length > 52) {
        // Drops a LIST chunk instead of refusing the file.
        const stripped = new Uint8Array(bytes.length - 16);
        stripped.set(bytes.subarray(0, 36), 0);
        stripped.set(bytes.subarray(52), 36);
        new DataView(stripped.buffer).setUint32(4, stripped.length - 8, true);
        r = checkCanonicalWav(stripped, limits);
      }
      if (!r.ok && r.code === "too_long" && fault === "truncates") {
        bytes = bytes.subarray(0, 44 + Math.floor(limits.maxSeconds * 16000) * 2);
        const v = new Uint8Array(bytes);
        new DataView(v.buffer).setUint32(4, v.length - 8, true);
        new DataView(v.buffer).setUint32(40, v.length - 44, true);
        limits = { ...limits };
        r = checkCanonicalWav(v, limits);
      }
      if (!r.ok && fault === "plain-error") throw new Error("could not read it");
      if (!r.ok) throw new AudioConversionError(r.code);
      return { audio: r.wav, converted: fault === "converted-true", estimatedCostUsd: 0 };
    },
  };
}

describe("[self-test] kit 1 fails what does not conform", () => {
  it("a faultless stub conforms (so each fault below is what fails)", async () => {
    expect(await auditAudioConverter(stub("none"), fixtures)).toEqual([]);
  });

  it("tier B passes on the oracle converter (a converter that converts)", async () => {
    expect(await auditAudioConverter(oracleConverter(fixtures), fixtures)).toEqual([]);
  }, 60_000);

  it.each([
    ["accepts a LIST chunk", "accepts-list", /WAV with a LIST chunk: got a result/],
    ["truncates instead of too_long", "truncates", /maxSeconds \+ 1 s: got a result/],
    ["throws a plain Error", "plain-error", /only AudioConversionError may be thrown/],
    [
      "declares false but accepts WebM",
      "accepts-webm",
      /canonical WAV labelled webm: got a result/,
    ],
    [
      "returns converted:true for identical canonical WAV",
      "converted-true",
      /converted must be false/,
    ],
  ] as const)("finds a stub that %s", async (_name, fault, pattern) => {
    const problems = await auditAudioConverter(stub(fault), fixtures);
    expect(problems.join("\n")).toMatch(pattern);
  });

  it("finds a converting implementation that returns converted:false for WebM (CF3-1)", async () => {
    const problems = await auditAudioConverter(
      oracleConverter(fixtures, { convertedOverride: false }),
      fixtures
    );
    expect(problems.join("\n")).toMatch(/tone\.webm: converted must be true/);
  });
});
