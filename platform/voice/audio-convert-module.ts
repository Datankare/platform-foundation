/**
 * platform/voice/audio-convert-module.ts — The audio-convert module (ADR-054 D2; TASK-235, ADR-061
 * Part 2)
 *
 * The one audio interface (./audio-format-types.ts), its registry and the converter slot
 * (AUDIO_CONVERTER): its values are the registry's ids (./audio-converters.ts — passthrough, then
 * the app's own), its default is passthrough everywhere, its readiness coverage is the selected
 * implementation's (passthrough reaches nothing outside the process). Its init installs the wrapped
 * instance every audio route converts through, and throws on an id the registry does not hold. Its
 * settings check (./audio-converter-settings.ts) is the one the build runs
 * (scripts/check-build-settings.ts): at boot it refuses to start in the production context and
 * warns elsewhere. Also the browser half (canonical-wav, browser-audio, browser-recorder) and the
 * `server_audio_conversion` feature. Shares platform/voice/ with voice and song-id until Sprint 7S;
 * its files are listed in platform/modules/manifest.json.
 *
 * @module platform/voice/audio-convert
 */

import { definePlatformModule } from "@/platform/modules/define";
import type { DependencyCoverage } from "@/platform/modules/types";
import {
  AUDIO_ALERTS_KEY,
  AUDIO_CONVERTERS,
  AUDIO_CONVERTER_INSTANCE_KEY,
  DEFAULT_AUDIO_CONVERTER,
  audioConverterIds,
  audioConverterSelection,
  installAudioConverter,
} from "./audio-converters";
import {
  audioConverterOffer,
  checkAudioConverterSettings,
} from "./audio-converter-settings";

const coverage: Record<string, DependencyCoverage> = {};
for (const d of AUDIO_CONVERTERS) coverage[d.id] = d.coverage;

export const AUDIO_CONVERT_MODULE = definePlatformModule({
  id: "audio-convert",
  providers: [
    {
      slot: "audioConverter",
      envVar: "AUDIO_CONVERTER",
      values: audioConverterIds(),
      defaultValue: DEFAULT_AUDIO_CONVERTER,
      // The one parser of the setting (trimmed; blank = unset), shared with the build and boot
      // checks (R4, reviews R3-A N-2 = R3-B N4).
      select: audioConverterSelection,
      singletonKeys: [AUDIO_CONVERTER_INSTANCE_KEY, AUDIO_ALERTS_KEY],
      coverage,
      settingsProblems: checkAudioConverterSettings,
      // Installs the wrapped instance; an id the registry does not hold throws, in every context.
      init: (_selection, { env }) => installAudioConverter(env),
    },
  ],
  features: [
    {
      id: "server_audio_conversion",
      needs:
        "an audio converter that converts arbitrary audio (AUDIO_CONVERTER naming one that declares convertsArbitraryAudio); the default, passthrough, does not — the browser converts",
      check: (env) => {
        const offer = audioConverterOffer(env);
        return { available: offer.configured && offer.convertsArbitraryAudio };
      },
    },
  ],
  kits: ["__tests__/contract/audio-converter-contract.ts"],
});
