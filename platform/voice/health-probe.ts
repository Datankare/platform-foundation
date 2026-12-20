/**
 * platform/voice/health-probe.ts — Health probes for the voice pipeline's providers
 *
 * - Translation provider (connectivity + latency) — the pipeline's translate step
 * - TTS provider (connectivity + latency)
 * - STT provider (connectivity)
 *
 * The song identification probe belongs to its own module (song-id-health.ts — ADR-054 D2). The
 * default audio converter (passthrough) reaches nothing outside the process, so it has no probe.
 *
 * @module platform/voice
 */

import type { TTSProvider, STTProvider } from "./types";
import type { TranslationProvider } from "@/platform/translation/types";
import {
  probeResponsive,
  type ProviderHealthStatus,
} from "@/platform/observability/provider-health";
import { PROBE_FAILED, logCaught } from "@/platform/observability/caught-error";
import { logger } from "@/lib/logger";
import { canonicalSilence } from "./canonical-wav";

// ── Health Probe Results ────────────────────────────────────────────────

/** One voice provider probe's outcome (the core provider-probe shape). */
export type VoiceHealthStatus = ProviderHealthStatus;

/**
 * Check translation provider health by translating a known phrase.
 */
export async function checkTranslationHealth(
  provider: TranslationProvider
): Promise<VoiceHealthStatus> {
  const start = Date.now();
  try {
    const result = await provider.translate("health check", "es", "en");
    return {
      provider: provider.name,
      healthy: result.text.length > 0,
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    logCaught(
      logger,
      "Voice health check failed",
      err,
      { provider: provider.name },
      "warn"
    );
    return {
      provider: provider.name,
      healthy: false,
      latencyMs: Date.now() - start,
      error: PROBE_FAILED,
    };
  }
}

/**
 * Check TTS provider health by synthesizing a short phrase.
 */
export async function checkTTSHealth(provider: TTSProvider): Promise<VoiceHealthStatus> {
  const start = Date.now();
  try {
    const result = await provider.synthesize({
      text: "health check",
      languageCode: "en",
    });
    return {
      provider: provider.name,
      healthy: result.audioContent.length > 0,
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    logCaught(
      logger,
      "Voice health check failed",
      err,
      { provider: provider.name },
      "warn"
    );
    return {
      provider: provider.name,
      healthy: false,
      latencyMs: Date.now() - start,
      error: PROBE_FAILED,
    };
  }
}

/**
 * Check STT provider health (lightweight — just verifies provider is responsive).
 * Sends a tiny silent audio clip; an error for silent audio still means the provider answered.
 */
export async function checkSTTHealth(provider: STTProvider): Promise<VoiceHealthStatus> {
  // One second of canonical silence (TASK-235): the provider's own boundary accepts only checked
  // canonical audio, and silence is made only for the two readiness probes (guard G9).
  return probeResponsive(provider.name, () =>
    provider.transcribe({
      audio: canonicalSilence(1),
      languageCode: "en-US",
      autoDetect: false,
    })
  );
}
