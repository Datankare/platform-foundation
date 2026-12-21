/**
 * platform/voice/stt.ts — the active speech-to-text provider (TASK-235; CONFIRM-56f2 CF2-2)
 *
 * The voice module's STT slot (STT_PROVIDER, ./voice-module.ts) builds the provider once and stores
 * it here — GoogleSTTProvider for `google` (the default), MockSTTProvider for `mock`, which is
 * honoured only under the harness (./stt-settings.ts). Routes call `getSTTProvider()`; nothing else
 * constructs a provider (guard G6b), as for song identification (./song-id-provider.ts).
 *
 * @module platform/voice
 */

import { getSingleton, setSingleton } from "@/platform/kernel/singleton";
import type { EnvSource } from "@/platform/providers/environment-contract";
import type { STTProvider } from "./types";
import { GoogleSTTProvider } from "./google-stt";
import { MockSTTProvider } from "./mock-voice";
import { sttSelection, sttSelectionAllowed } from "./stt-settings";
import { deploymentSettings } from "@/platform/providers/environment-contract";

/** ADR-032: anchored on globalThis — a module-scope `let` is duplicated per bundle entry. */
export const STT_PROVIDER_KEY = "platform.voice.sttProvider";

/**
 * The provider for `env`'s selection: the mock only where it is allowed, else Google (fails loudly
 * without a key).
 */
export function createSTTProvider(env: EnvSource): STTProvider {
  return sttSelection(env) === "mock" && sttSelectionAllowed(env)
    ? new MockSTTProvider()
    : new GoogleSTTProvider();
}

/** Set the active provider (the STT slot's init). */
export function setSTTProvider(provider: STTProvider): void {
  setSingleton<STTProvider>(STT_PROVIDER_KEY, provider);
}

/** The active speech-to-text provider. */
export function getSTTProvider(): STTProvider {
  return getSingleton<STTProvider>(STT_PROVIDER_KEY, () =>
    createSTTProvider(deploymentSettings())
  );
}

/** Back to the provider the process's settings select (testing only). */
export function resetSTTProvider(): void {
  setSTTProvider(createSTTProvider(deploymentSettings()));
}
