/**
 * platform/voice/audio-converter-settings.ts — what is wrong with a deployment's audio converter
 * settings, in words (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.5)
 *
 * One rule set, run twice: by the build (scripts/check-build-settings.ts calls
 * `checkAudioConverterSettings()`, as npm's `prebuild`), so a deployment with a bad setting never
 * replaces the one serving; and at boot, as the audio-convert slot's `settingsProblems` — in the
 * production context the environment contract refuses to start
 * (platform/providers/environment-contract.ts checkEnvironmentContract), and elsewhere
 * platform/providers/registry.ts warns of each problem as it starts the slot (initProviders). The
 * same check also decides the offer (`audioConverterOffer()`, below): while it finds a problem, no
 * audio feature is offered.
 *
 *   1. AUDIO_CONVERTER unset (→ passthrough) or one of the registry's ids. Anything else — the
 *      retired values included — is refused, naming the accepted ids.
 *   2. Any AUDIO_CONVERTER_* setting the selected implementation does not read is refused: a
 *      stray URL or key never sits unused in a deployment.
 *   3. The selected implementation's own configurationProblems.
 *
 * Messages name settings, never their values — AUDIO_CONVERTER's included (R3, review R2-A NF-7: a
 * key pasted into it would be printed in the build log): only whether it is set, and the verdict.
 * Pure and import-light: the build check loads it outside Next.
 *
 * @module platform/voice/audio-convert
 */

import type { EnvSource } from "@/platform/providers/environment-contract";
import {
  AUDIO_CONVERTERS,
  audioConverterIds,
  audioConverterSelection,
} from "./audio-converters";

const PREFIX = "AUDIO_CONVERTER_";

/** Every problem with the audio converter settings; [] when they are usable. */
export function checkAudioConverterSettings(env: EnvSource): string[] {
  const id = audioConverterSelection(env);
  const selected = AUDIO_CONVERTERS.find((d) => d.id === id);
  if (!selected) {
    return [
      `AUDIO_CONVERTER is set to a value that is not one of: ${audioConverterIds().join(", ")} (the value is not shown)`,
    ];
  }
  const problems: string[] = [];
  const names = Object.entries(env)
    .filter(([n, v]) => n.startsWith(PREFIX) && v !== undefined)
    .map(([n]) => n)
    .sort();
  for (const name of names) {
    if (!selected.settings.includes(name)) {
      problems.push(
        `${name} is set, but the selected audio converter (${selected.id}) does not use it — remove it`
      );
    }
  }
  problems.push(...selected.configurationProblems(env));
  return problems;
}

/**
 * What the feature checks read (DESIGN-56f2 §4.6): whether the converter is configured (its
 * settings have no problem) and whether it converts arbitrary audio (it declares so). By
 * configuration only, never by liveness: a configured remote service that is down still offers the
 * features, and the person is told `audio.converter_unavailable` at use.
 */
export function audioConverterOffer(env: EnvSource): {
  readonly configured: boolean;
  readonly convertsArbitraryAudio: boolean;
} {
  if (checkAudioConverterSettings(env).length > 0) {
    return { configured: false, convertsArbitraryAudio: false };
  }
  const id = audioConverterSelection(env);
  const selected = AUDIO_CONVERTERS.find((d) => d.id === id);
  return {
    configured: selected !== undefined,
    convertsArbitraryAudio: selected?.capabilities.convertsArbitraryAudio === true,
  };
}
