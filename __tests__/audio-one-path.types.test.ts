/**
 * __tests__/audio-one-path.types.test.ts — the speech-to-text and converter boundaries take
 * CanonicalWav, not bytes, in the types too (TASK-235; DESIGN-56f2 §4.4, S7)
 *
 * (Song identification's half is in __tests__/song-identify-sprint4.test.ts: the song-id module's
 * tests may not import the voice module.) Each `@ts-expect-error` below must be an error: if a
 * boundary goes back to raw bytes the line compiles, the directive is unused and `npm run
 * typecheck` fails. Documentation of the contract — the class (requireCanonicalWav at run time) is
 * the enforcement, and the run-time half is here too.
 */

import type { STTRequest } from "@/platform/voice/types";
import type { ConversionResult } from "@/platform/voice/audio-format-types";
import type { PipelineRequest } from "@/platform/voice/pipeline";
import { MockSTTProvider } from "@/platform/voice/mock-voice";
import { genuineWav } from "./helpers/canonical-audio";

const bytes = new Uint8Array(44 + 32000);

describe("the boundaries' types (S7)", () => {
  it("raw bytes are not audio to transcribe or to return from a converter", () => {
    // @ts-expect-error — transcribe takes a CanonicalWav, never a Uint8Array
    const transcribe: STTRequest = { audio: bytes };
    // @ts-expect-error — a converter returns a CanonicalWav, never a Uint8Array
    const result: ConversionResult["audio"] = bytes;
    // @ts-expect-error — the pipeline takes a CanonicalWav, never base64 text
    const pipeline: PipelineRequest = { audioBase64: "AAAA", targetLanguage: "fr" };
    // @ts-expect-error — the encoding is fixed (LINEAR16 at 16 kHz), never the caller's
    const withEncoding: STTRequest = { audio: genuineWav(1), encoding: "MP3" };
    expect([transcribe, result, pipeline, withEncoding]).toHaveLength(4);
  });

  it("and at run time a forged value is refused at the boundary", async () => {
    await expect(
      new MockSTTProvider().transcribe({ audio: bytes as never })
    ).rejects.toThrow(TypeError);
  });
});
