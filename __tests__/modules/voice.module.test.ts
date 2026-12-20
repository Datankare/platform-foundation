/**
 * __tests__/modules/voice.module.test.ts — The voice module's contributions (ADR-054)
 *
 * The module runs in an app that registers it with exactly its declared dependencies
 * (translation, audio-convert). Its TTS and STT slots are selected and checked like core slots;
 * its goals, speech features, consent and account-status feature and content kind join the
 * core's lists. Registering it without a dependency is refused.
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "test-req",
}));

import { TRANSLATION_MODULE } from "@/platform/translation/module";
import { AUDIO_CONVERT_MODULE } from "@/platform/voice/audio-convert-module";
import { VOICE_MODULE } from "@/platform/voice/voice-module";
import {
  isFeatureAvailable,
  featureAvailability,
} from "@/platform/features/availability";
import { runWithModules, restoreAppModules } from "../helpers/modules";

const DEPENDENCIES = [TRANSLATION_MODULE, AUDIO_CONVERT_MODULE];
const KEYS = [
  "TTS_PROVIDER",
  "STT_PROVIDER",
  "GOOGLE_API_KEY",
  "NEXT_PUBLIC_GOOGLE_API_KEY",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  jest.resetModules();
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  runWithModules([...DEPENDENCIES, VOICE_MODULE]);
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

afterAll(() => restoreAppModules());

async function boot() {
  const registry = await import("@/platform/providers/registry");
  registry.resetProviders();
  const selections = registry.initProviders();
  const { logger } = jest.requireMock("@/lib/logger");
  return { selections, warn: logger.warn as jest.Mock };
}

describe("voice module — registration", () => {
  it("declares its dependencies", () => {
    expect(VOICE_MODULE.dependsOn).toEqual(["translation", "audio-convert"]);
  });

  it.each([
    ["translation", "voice", [AUDIO_CONVERT_MODULE, VOICE_MODULE]],
    // Translation itself depends on audio-convert (TASK-235), so it is refused first.
    ["audio-convert", "translation", [TRANSLATION_MODULE, VOICE_MODULE]],
  ])("is refused without %s", (missing, refused, modules) => {
    expect(() => runWithModules(modules)).toThrow(
      new RegExp(
        `module "${refused}": depends on module "${missing}", which is not registered`
      )
    );
  });
});

describe("voice module — provider slots", () => {
  it("defaults TTS to mock and speech-to-text to Google (CF2-2: the mock STT is a test double)", async () => {
    const { selections } = await boot();
    expect([selections.tts, selections.stt]).toEqual(["mock", "google"]);
  });

  it("the STT slot stores Google by default and the mock only under the harness", async () => {
    await boot();
    const stt = await import("@/platform/voice/stt");
    expect(stt.getSTTProvider().name).toBe("google");
    expect(stt.createSTTProvider({ STT_PROVIDER: "mock" }).name).toBe("google");
    expect(
      stt.createSTTProvider({ STT_PROVIDER: "mock", DEPLOYMENT_HOST: "ci" }).name
    ).toBe("mock");
  });

  it("STT_PROVIDER=mock outside the harness is a contract violation (refused at boot in production)", async () => {
    const { checkEnvironmentContract } =
      await import("@/platform/providers/environment-contract");
    expect(checkEnvironmentContract({ STT_PROVIDER: "mock" })).toContain(
      'STT_PROVIDER is "mock" but DEPLOYMENT_HOST is not "local" or "ci" — the mock returns a fixed transcript (local and CI runs only); unset STT_PROVIDER (google)'
    );
    expect(
      checkEnvironmentContract({ STT_PROVIDER: "mock", DEPLOYMENT_HOST: "ci" })
    ).not.toEqual(expect.arrayContaining([expect.stringContaining("STT_PROVIDER")]));
  });

  it.each([
    ["TTS_PROVIDER", "tts", "TTS will fail"],
    ["STT_PROVIDER", "stt", "STT will fail"],
  ])("%s=google without a key warns", async (envVar, slot, consequence) => {
    process.env[envVar] = "google";
    const { selections, warn } = await boot();
    expect(selections[slot]).toBe("google");
    expect(warn).toHaveBeenCalledWith(
      `${envVar}=google but GOOGLE_API_KEY missing — ${consequence}`
    );
  });

  it("does not warn when the key is set", async () => {
    process.env.TTS_PROVIDER = "google";
    process.env.STT_PROVIDER = "google";
    process.env.GOOGLE_API_KEY = "k";
    const { warn } = await boot();
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("GOOGLE_API_KEY missing")
    );
  });
});

describe("voice module — features", () => {
  it("offers speech input with a server-side speech key only, ignoring blanks", () => {
    expect(isFeatureAvailable("speech_input", { GOOGLE_API_KEY: "g" })).toBe(true);
    // A NEXT_PUBLIC_ key is shipped to browsers; it is not read (audit G-13).
    expect(isFeatureAvailable("speech_input", { NEXT_PUBLIC_GOOGLE_API_KEY: "g" })).toBe(
      false
    );
    expect(isFeatureAvailable("speech_input", { GOOGLE_API_KEY: " " })).toBe(false);
    expect(isFeatureAvailable("speech_input", {})).toBe(false);
  });

  it("offers audio upload with speech-to-text usable and the converter configured (TASK-235)", () => {
    expect(isFeatureAvailable("audio_upload", { GOOGLE_API_KEY: "g" })).toBe(true);
    expect(
      isFeatureAvailable("audio_upload", {
        GOOGLE_API_KEY: "g",
        AUDIO_CONVERTER: "passthrough",
      })
    ).toBe(true);
    expect(isFeatureAvailable("audio_upload", { NEXT_PUBLIC_GOOGLE_API_KEY: "g" })).toBe(
      false
    );
    // A refused converter setting turns it off: a retired value, a stray key.
    for (const bad of [
      { AUDIO_CONVERTER: "mock" },
      { AUDIO_CONVERTER: "ffmpeg-service" },
      { AUDIO_CONVERTER_KEY: "" },
    ]) {
      expect(isFeatureAvailable("audio_upload", { GOOGLE_API_KEY: "g", ...bad })).toBe(
        false
      );
    }
    // The mock STT offers it under the harness only; never without a key on a deployment.
    expect(
      isFeatureAvailable("audio_upload", { STT_PROVIDER: "mock", DEPLOYMENT_HOST: "ci" })
    ).toBe(true);
    expect(isFeatureAvailable("audio_upload", { STT_PROVIDER: "mock" })).toBe(false);
    expect(isFeatureAvailable("audio_upload", {})).toBe(false);
  });

  it("playform-dev after its O-1 step: speech input and audio upload (no converter setting)", () => {
    const env = { GOOGLE_API_KEY: "g" };
    expect(isFeatureAvailable("speech_input", env)).toBe(true);
    expect(isFeatureAvailable("audio_upload", env)).toBe(true);
  });

  it("adds its features after the core's", () => {
    expect(Object.keys(featureAvailability({}))).toEqual([
      "sso_google",
      "sso_apple",
      "sso_microsoft",
      "server_audio_conversion",
      "audio_upload",
      "speech_input",
    ]);
  });
});

describe("voice module — vocabulary", () => {
  it("adds the speech goals", async () => {
    const { listAgentGoals } = await import("@/platform/agents/goals");
    expect(listAgentGoals()).toEqual([
      "analyze",
      "translate",
      "transcribe",
      "speak",
      "translate-and-speak",
      "full-pipeline",
    ]);
  });

  it("adds transcribe to the consent and account-status fallbacks", async () => {
    const { consentFeatureFallback } = await import("@/platform/auth/coppa-gate");
    const { restrictedFeatureFallback } =
      await import("@/platform/auth/account-status-guard");
    expect(consentFeatureFallback()).toContain("transcribe");
    expect(restrictedFeatureFallback()).toContain("transcribe");
  });

  it("adds the transcription content kind, with a governed severity reduction", async () => {
    const { allowsSeverityReduction } =
      await import("@/platform/moderation/content-types");
    expect(allowsSeverityReduction("transcription")).toBe(true);
    runWithModules(DEPENDENCIES);
    expect(allowsSeverityReduction("transcription")).toBe(false);
  });
});
