/**
 * __tests__/contract/song-id-provider-contract.ts
 *
 * SongIdentificationProvider conformance kit (TCK) — ADR-027.
 *
 * The no-match path (match=null, not an error) is a contract behavior
 * (P11). The mock elicits it via forceNoMatch; a real ACRCloud arm elicits
 * it via a stubbed miss. The kit therefore takes separate match / no-match
 * factories rather than a single provider.
 *
 * Not a *.test.ts. GenAI principles: P1, P5, P10, P11, P17, P18.
 */

import type { SongIdentificationProvider } from "@/platform/voice/identify-types";
import type { CanonicalWav } from "@/platform/voice/canonical-wav";

export interface SongIdContractFixtures {
  makeMatchingProvider: () =>
    SongIdentificationProvider | Promise<SongIdentificationProvider>;
  makeNoMatchProvider: () =>
    SongIdentificationProvider | Promise<SongIdentificationProvider>;
  /**
   * Checked canonical audio the implementation accepts (TASK-235: a provider takes only a
   * CanonicalWav; its length is the audio's own).
   */
  sampleAudio: CanonicalWav;
}

export function runSongIdProviderContract(fx: SongIdContractFixtures): void {
  describe("identify — match path", () => {
    it("returns a structured match with contract-conformant fields", async () => {
      const provider = await fx.makeMatchingProvider();
      const r = await provider.identify({
        audio: fx.sampleAudio,
        requestId: "contract-req-1",
      });
      expect(r.matched).toBe(true);
      expect(r.match).not.toBeNull();
      expect(typeof r.match!.title).toBe("string");
      expect(r.match!.title.length).toBeGreaterThan(0);
      expect(typeof r.match!.artist).toBe("string");
      expect(r.confidence).toBeGreaterThanOrEqual(0);
      expect(r.confidence).toBeLessThanOrEqual(100);
      expect(r.provider).toBe(provider.name);
      expect(typeof r.requestId).toBe("string");
      expect(r.requestId.length).toBeGreaterThan(0);
      // The analysed length is the audio's own, at most the 15 s clip (never a client's word).
      expect(r.clipDurationSeconds).toBe(Math.min(fx.sampleAudio.seconds, 15));
      expect(typeof r.estimatedCostUsd).toBe("number");
      expect(r.estimatedCostUsd).toBeGreaterThanOrEqual(0);
      expect(r.intent).toBe("inform");
    });

    it("passes trajectory context through to the result", async () => {
      const provider = await fx.makeMatchingProvider();
      const r = await provider.identify({
        audio: fx.sampleAudio,
        trajectoryId: "traj-42",
        stepIndex: 7,
      });
      expect(r.trajectoryId).toBe("traj-42");
      expect(r.stepIndex).toBe(7);
    });
  });

  describe("identify — no-match path", () => {
    it("returns match=null without throwing (graceful degradation)", async () => {
      const provider = await fx.makeNoMatchProvider();
      const r = await provider.identify({
        audio: fx.sampleAudio,
      });
      expect(r.matched).toBe(false);
      expect(r.match).toBeNull();
      expect(r.provider).toBe(provider.name);
      expect(r.intent).toBe("inform");
    });
  });

  describe("the canonical boundary (TASK-235)", () => {
    it("refuses raw bytes and a look-alike with a TypeError", async () => {
      const provider = await fx.makeMatchingProvider();
      const raw = fx.sampleAudio.copyBytes();
      await expect(provider.identify({ audio: raw as never })).rejects.toThrow(TypeError);
      await expect(
        provider.identify({ audio: { ...fx.sampleAudio } as never })
      ).rejects.toThrow(TypeError);
    });
  });
}
