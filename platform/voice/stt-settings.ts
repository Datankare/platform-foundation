/**
 * platform/voice/stt-settings.ts — which speech-to-text provider is selected, and what is wrong
 * with that selection (TASK-235; DESIGN-56f2 §16 E2, CONFIRM-56f2 CF2-2)
 *
 * STT_PROVIDER: `google` (the default) or `mock`. The mock returns a fixed transcript, so it is a
 * test double: honoured only where the harness switches are (DEPLOYMENT_HOST "ci" or "local",
 * allowsHarnessSwitches). On a deployment it is refused at build (scripts/check-build-settings.ts)
 * and at boot in the production context — a silent fake transcript is the same class of failure as
 * silence sent to a paid call (CA-3).
 *
 * Pure and import-light: the build check loads it outside Next.
 *
 * @module platform/voice
 */

import type { EnvSource } from "@/platform/providers/environment-contract";
import { shownSetting } from "./audio-format-types";

/**
 * The harness rule of environment-contract.ts allowsHarnessSwitches (ADR-055 D2), restated here
 * because the build check loads this file outside Next and that module pulls in the whole module
 * registry. __tests__/build-settings-check.test.ts holds the two equal over every host value.
 */
export function harnessAllowed(env: EnvSource): boolean {
  const host = env.DEPLOYMENT_HOST;
  return host === "local" || host === "ci";
}

export type SttSelection = "google" | "mock";
export const STT_SELECTIONS: readonly SttSelection[] = Object.freeze(["google", "mock"]);
export const DEFAULT_STT_PROVIDER: SttSelection = "google";

/** STT_PROVIDER as set (blank = unset), or the default. */
export function sttSelection(env: EnvSource): string {
  const v = env.STT_PROVIDER;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : DEFAULT_STT_PROVIDER;
}

/** Whether the selected provider may serve here: google always, mock only under the harness. */
export function sttSelectionAllowed(env: EnvSource): boolean {
  const s = sttSelection(env);
  return s === "google" || (s === "mock" && harnessAllowed(env));
}

/**
 * Every problem with the speech-to-text selection; [] when usable. Names settings, never secrets.
 */
export function checkSpeechSettings(env: EnvSource): string[] {
  const s = sttSelection(env);
  if (!(STT_SELECTIONS as readonly string[]).includes(s)) {
    return [
      `STT_PROVIDER is ${shownSetting(s)}, which is not one of: ${STT_SELECTIONS.join(", ")}`,
    ];
  }
  if (s === "mock" && !harnessAllowed(env)) {
    return [
      'STT_PROVIDER is "mock" but DEPLOYMENT_HOST is not "local" or "ci" — the mock returns a fixed transcript (local and CI runs only); unset STT_PROVIDER (google)',
    ];
  }
  return [];
}
