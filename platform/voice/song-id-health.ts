/**
 * platform/voice/song-id-health.ts — Health probe for the song identification provider
 *
 * Moved from platform/voice/health-probe.ts when song identification became its own module
 * (ADR-054 D2). The probe is registered by the song-id module (song-id-module.ts), wrapping the
 * live provider and cached, because each check is a billable identify call (audit X-13).
 *
 * @module platform/voice/song-id
 */

import type { SongIdentificationProvider } from "./identify-types";
import { canonicalSilence } from "./canonical-wav";
import type { HealthProbe, HealthCheckResult } from "@/platform/observability/types";
import {
  probeResponsive,
  type ProviderHealthStatus,
} from "@/platform/observability/provider-health";

/**
 * Check song identification provider health.
 * Sends a minimal audio buffer — expects either a result or a non-connectivity error.
 */
export async function checkSongIdHealth(
  provider: SongIdentificationProvider,
  timeoutMs?: number
): Promise<ProviderHealthStatus> {
  // Five seconds of canonical silence (TASK-235: a real canonical WAV, made only for the two
  // readiness probes — guard G9). The provider may answer "no match" (healthy) or refuse it (also
  // healthy — it answered).
  return probeResponsive(provider.name, () =>
    provider.identify({
      audio: canonicalSilence(5),
      requestId: "health-check",
      // The probe's budget bounds the billed call (TASK-197 review round 3, N4).
      ...(timeoutMs !== undefined
        ? { timeoutMs, signal: AbortSignal.timeout(timeoutMs) }
        : {}),
    })
  );
}

/** Wraps checkSongIdHealth into the HealthProbe interface for HealthRegistry (TASK-041). */
export class SongIdHealthProbeAdapter implements HealthProbe {
  readonly name = "song-identification";
  private readonly provider: SongIdentificationProvider;

  constructor(provider: SongIdentificationProvider) {
    this.provider = provider;
  }

  async check(timeoutMs?: number): Promise<HealthCheckResult> {
    const result = await checkSongIdHealth(this.provider, timeoutMs);
    return {
      name: this.name,
      status: result.healthy ? "healthy" : "unhealthy",
      latencyMs: result.latencyMs,
      detail: result.error,
      checkedAt: new Date().toISOString(),
    };
  }
}
