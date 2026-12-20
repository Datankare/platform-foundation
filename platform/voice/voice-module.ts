/**
 * platform/voice/voice-module.ts — The voice module (ADR-019, ADR-054 D2)
 *
 * Text-to-speech, speech-to-text, the voice pipeline, chunker and voices: the TTS and STT slots,
 * the speech goals, the "transcribe" consent and account-status feature, the "transcription"
 * moderation content type and the speech features. Shares platform/voice/ with song-id and
 * audio-convert until Sprint 7S; its files are listed in platform/modules/manifest.json.
 *
 * Depends on translation (the pipeline's translate step takes a TranslationProvider) and on
 * audio-convert (uploaded audio is offered only with the audio converter configured, and reaches
 * speech-to-text only as its checked canonical WAV — TASK-235).
 *
 * The STT slot stores its provider (./stt.ts getSTTProvider, the one routes use): Google by
 * default; the mock (a fixed transcript) only under the harness — refused on a deployment at build
 * and at boot (./stt-settings.ts, CONFIRM-56f2 CF2-2).
 *
 * @module platform/voice
 */

import { definePlatformModule } from "@/platform/modules/define";
import type { ModuleProviderSlot } from "@/platform/modules/types";
import type { EnvSource } from "@/platform/providers/environment-contract";
import { getGoogleApiKeySetting } from "@/shared/config/apiKeys";
import { createGoogleTtsProbe, GOOGLE_TTS_PROBE } from "./google-tts-health";
import { audioConverterOffer } from "./audio-converter-settings";
import { createSTTProvider, setSTTProvider, STT_PROVIDER_KEY } from "./stt";
import {
  checkSpeechSettings,
  DEFAULT_STT_PROVIDER,
  STT_SELECTIONS,
  sttSelection,
  sttSelectionAllowed,
} from "./stt-settings";

/** A speech key is configured (GOOGLE_API_KEY, ignoring blanks; never a NEXT_PUBLIC_ one, G-13). */
function googleSpeechReady(env: EnvSource): boolean {
  const v = env.GOOGLE_API_KEY;
  return typeof v === "string" && v.trim() !== "";
}

/**
 * The selected speech-to-text provider can serve: Google with its key, or the mock under the
 * harness.
 */
function speechToTextReady(env: EnvSource): boolean {
  if (!sttSelectionAllowed(env)) return false;
  return sttSelection(env) === "mock" || googleSpeechReady(env);
}

/** A Google slot that reports a missing key at boot (the provider is built where it is used). */
function googleSlot(
  slot: string,
  envVar: string,
  consequence: string,
  googleProbe: string
): ModuleProviderSlot {
  return {
    slot,
    envVar,
    values: ["google", "mock"],
    defaultValue: "mock",
    singletonKeys: [],
    coverage: { google: { probe: googleProbe }, mock: "local" },
    init: (selection, { env, warn }) => {
      if (selection === "google" && !getGoogleApiKeySetting(env)) {
        warn(`${envVar}=google but GOOGLE_API_KEY missing — ${consequence}`);
      }
    },
  };
}

export const VOICE_MODULE = definePlatformModule({
  id: "voice",
  dependsOn: ["translation", "audio-convert"],
  providers: [
    googleSlot("tts", "TTS_PROVIDER", "TTS will fail", GOOGLE_TTS_PROBE),
    // Speech-to-text has no free call to probe with; the key it uses (GOOGLE_API_KEY) is the one
    // the text-to-speech and translation probes check.
    {
      slot: "stt",
      envVar: "STT_PROVIDER",
      values: [...STT_SELECTIONS],
      defaultValue: DEFAULT_STT_PROVIDER,
      singletonKeys: [STT_PROVIDER_KEY],
      coverage: { google: { probe: GOOGLE_TTS_PROBE }, mock: "local" },
      settingsProblems: checkSpeechSettings,
      init: (_selection, { env, warn }) => {
        setSTTProvider(createSTTProvider(env));
        if (sttSelection(env) === "google" && !getGoogleApiKeySetting(env)) {
          warn("STT_PROVIDER=google but GOOGLE_API_KEY missing — STT will fail");
        }
      },
    },
  ],
  goals: ["transcribe", "speak", "translate-and-speak", "full-pipeline"],
  consentFeatures: ["transcribe"],
  accountStatusFeatures: ["transcribe"],
  // Transcribed speech (STT artifacts): severity may be reduced
  // (moderation.transcription_severity_reduction).
  moderationContentTypes: [{ name: "transcription", severityReduction: true }],
  features: [
    {
      id: "audio_upload",
      needs:
        "speech-to-text usable (STT_PROVIDER google with GOOGLE_API_KEY; mock only in local and CI runs) and the audio converter configured (AUDIO_CONVERTER)",
      check: (env) => ({
        available: speechToTextReady(env) && audioConverterOffer(env).configured,
      }),
    },
    {
      id: "speech_input",
      needs: "a speech key (GOOGLE_API_KEY)",
      check: (env) => ({ available: googleSpeechReady(env) }),
    },
  ],
  // TASK-197 (audit D-2/D-3): the Google key and the voices the platform names, at readiness.
  healthProbes: [{ name: GOOGLE_TTS_PROBE, create: () => createGoogleTtsProbe() }],
  kits: [
    "__tests__/contract/tts-provider-contract.ts",
    "__tests__/contract/stt-provider-contract.ts",
  ],
});
