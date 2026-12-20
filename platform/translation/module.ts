/**
 * platform/translation/module.ts — The translation module (ADR-054 D2)
 *
 * Translation providers and language tables, the translation slot (TRANSLATION_PROVIDER), the
 * "translate" goal, consent and account-status feature and the "translation" moderation content
 * type. Its files — including the older lib/translate.ts and lib/tts.ts behind /api/process and
 * the demo UI, retired onto these providers in Sprint 7S — are listed in
 * platform/modules/manifest.json.
 *
 * Depends on audio-convert (TASK-235): the app's input screen in this module records Music and
 * takes audio files, converting them in the person's browser with the audio-convert module's
 * browser half (platform/voice/browser-audio.ts, browser-recorder.ts) before they are sent.
 *
 * @module platform/translation
 */

import { definePlatformModule } from "@/platform/modules/define";
import { getGoogleApiKeySetting } from "@/shared/config/apiKeys";
import { createGoogleTranslateProbe, GOOGLE_TRANSLATE_PROBE } from "./google-health";

export const TRANSLATION_MODULE = definePlatformModule({
  id: "translation",
  dependsOn: ["audio-convert"],
  providers: [
    {
      slot: "translation",
      envVar: "TRANSLATION_PROVIDER",
      values: ["google", "mock"],
      defaultValue: "mock",
      singletonKeys: [],
      coverage: { google: { probe: GOOGLE_TRANSLATE_PROBE }, mock: "local" },
      // The provider is constructed where it is used; boot only reports a missing key.
      init: (selection, { env, warn }) => {
        if (selection === "google" && !getGoogleApiKeySetting(env)) {
          warn(
            "TRANSLATION_PROVIDER=google but GOOGLE_API_KEY missing — translations will fail"
          );
        }
      },
    },
  ],
  goals: ["translate"],
  consentFeatures: ["translate"],
  accountStatusFeatures: ["translate"],
  // Translating existing content: severity may be reduced (moderation.translation_severity_reduction).
  moderationContentTypes: [{ name: "translation", severityReduction: true }],
  // TASK-197 (audit D-2): the Google key, checked at readiness whenever one is set.
  healthProbes: [
    { name: GOOGLE_TRANSLATE_PROBE, create: () => createGoogleTranslateProbe() },
  ],
  kits: ["__tests__/contract/translation-provider-contract.ts"],
});
