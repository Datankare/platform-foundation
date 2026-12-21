/**
 * platform/voice/song-id-module.ts — The song-id module (ADR-020, ADR-054 D2)
 *
 * Song identification: the provider slot (SONG_ID_PROVIDER), the SONG_IDENTIFY rule, the
 * "identify-song" goal, the "identify_song" consent and account-status feature, the
 * music_identification feature, the provider's health probe and the prepaid credit's
 * (song-id-credit, TASK-212: ./acrcloud-usage.ts). Shares platform/voice/ with
 * voice and audio-convert until Sprint 7S; its files and migration (013) are listed in
 * platform/modules/manifest.json.
 *
 * Depends on audio-convert: a clip reaches the identifier only as the converter's checked canonical
 * WAV (TASK-235), so music identification is offered only with the converter configured. Under the
 * harness (CI and local) the mock identifier offers it as a preview ("Sample results"); on a
 * deployment only a configured ACRCloud does (CONFIRM-56f2 CF2-3). The stored Music limits are
 * checked at readiness (song-limits: degraded when unusable, CF2-4).
 *
 * @module platform/voice/song-id
 */

import { definePlatformModule } from "@/platform/modules/define";
import { CachedHealthProbe } from "@/platform/observability/health";
import type { HealthCheckResult, HealthProbe } from "@/platform/observability/types";
import { PAID_PROBE_CACHE } from "@/platform/observability/paid-api-probe";
import { ACRCloudIdentifier, getAcrCloudConfig } from "./acrcloud-identify";
import {
  ACRCLOUD_CREDIT_PROBE,
  createAcrCloudCreditProbe,
  parseCreditAlertAt,
} from "./acrcloud-usage";
import { audioConverterOffer } from "./audio-converter-settings";
import { allowsHarnessSwitches } from "@/platform/providers/environment-contract";
import { SONG_IDENTIFY_RULE } from "./identify-types";
import { MockSongIdentifier } from "./mock-identify";
import { SongIdHealthProbeAdapter } from "./song-id-health";
import {
  SONGIDPROVIDER_KEY,
  getSongIdProvider,
  setSongIdProvider,
} from "./song-id-provider";

/** The readiness check of the stored Music limits (CF2-4). */
export const SONG_LIMITS_PROBE = "song-limits";

/** Degraded when the stored Music limits are unusable; reads only platform_config. */
export function createSongLimitsProbe(
  // Loaded when the probe runs, on the server: this definition stays free of request code (it is
  // read in every context, the browser's included).
  read: () => Promise<unknown> = async () =>
    (await import("./audio-request")).readSongLimits()
): HealthProbe {
  return {
    name: SONG_LIMITS_PROBE,
    async check(): Promise<HealthCheckResult> {
      const start = Date.now();
      try {
        await read();
        return {
          name: SONG_LIMITS_PROBE,
          status: "healthy",
          latencyMs: Date.now() - start,
          checkedAt: new Date().toISOString(),
        };
      } catch {
        return {
          name: SONG_LIMITS_PROBE,
          status: "degraded",
          latencyMs: Date.now() - start,
          detail:
            "song_id.min_duration_seconds / song_id.max_duration_seconds are not usable: Music is refused until they are fixed",
          checkedAt: new Date().toISOString(),
        };
      }
    },
  };
}

/** The probe makes a billable identify call: at most one per 15 minutes per instance (X-13). */
const SONG_ID_PROBE_TTL_MS = 15 * 60_000;

export const SONG_ID_MODULE = definePlatformModule({
  id: "song-id",
  dependsOn: ["audio-convert"],
  providers: [
    {
      slot: "songId",
      envVar: "SONG_ID_PROVIDER",
      values: ["acrcloud", "mock"],
      defaultValue: "mock",
      singletonKeys: [SONGIDPROVIDER_KEY],
      coverage: { acrcloud: { probe: "song-identification" }, mock: "local" },
      init: (selection, { env, warn }) => {
        if (selection !== "acrcloud") {
          setSongIdProvider(new MockSongIdentifier());
          return;
        }
        // TASK-042: single source of truth — do not read ACRCLOUD_* directly here.
        const { host, accessKey, accessSecret } = getAcrCloudConfig(env);
        const configured = Boolean(host && accessKey && accessSecret);
        // TASK-041: construct and STORE the provider so the health probe (and anything else)
        // uses the live instance rather than building its own.
        setSongIdProvider(
          configured ? new ACRCloudIdentifier() : new MockSongIdentifier()
        );
        if (!configured) {
          warn(
            "SONG_ID_PROVIDER=acrcloud but ACRCLOUD_HOST, ACRCLOUD_ACCESS_KEY, or ACRCLOUD_ACCESS_SECRET missing — song ID will fail"
          );
        }
      },
    },
  ],
  goals: ["identify-song"],
  rateRules: [SONG_IDENTIFY_RULE],
  consentFeatures: ["identify_song"],
  accountStatusFeatures: ["identify_song"],
  features: [
    {
      id: "music_identification",
      needs:
        "SONG_ID_PROVIDER=acrcloud with ACRCLOUD_HOST / ACRCLOUD_ACCESS_KEY / ACRCLOUD_ACCESS_SECRET, and the audio converter configured (AUDIO_CONVERTER); in local and CI runs the mock identifier offers it as a preview",
      check: (env) => {
        if (!audioConverterOffer(env).configured) return { available: false };
        const acr = getAcrCloudConfig(env);
        // One reading of the selection, trimmed as the slot reads it (R2, A-N4).
        const selection = (env.SONG_ID_PROVIDER ?? "").trim();
        const identifier =
          selection === "acrcloud" &&
          acr.host.trim() !== "" &&
          acr.accessKey !== undefined &&
          acr.accessSecret !== undefined;
        if (identifier) return { available: true };
        // CF2-3: the mock identifier (SONG_ID_PROVIDER unset or "mock") under the harness only.
        const mock = selection === "" || selection === "mock";
        return mock && allowsHarnessSwitches(env)
          ? { available: true, preview: true }
          : { available: false };
      },
    },
  ],
  // TASK-041: wraps the LIVE provider stored by the slot's init — not a freshly constructed
  // duplicate — so the probe reports on the instance actually serving traffic.
  healthProbes: [
    {
      name: "song-identification",
      create: () =>
        // Billed per call: the paid-probe budget and failure cache, as every paid probe
        // (TASK-197 review round 2).
        new CachedHealthProbe(
          new SongIdHealthProbeAdapter(getSongIdProvider()),
          SONG_ID_PROBE_TTL_MS,
          Date.now,
          PAID_PROBE_CACHE
        ),
    },
    {
      // TASK-212 (N-77): ACRCloud has no balance API — the billed requests are counted, and
      // readiness degrades at the operator's budget (or with none set while ACRCloud serves).
      name: ACRCLOUD_CREDIT_PROBE,
      create: () =>
        createAcrCloudCreditProbe(
          () => getSongIdProvider().name === "acrcloud",
          () => parseCreditAlertAt(getAcrCloudConfig().creditAlertAt)
        ),
    },
    {
      // CF2-4: the stored Music limits (song_id.min/max_duration_seconds). Unusable ones refuse
      // every recording (503 audio.converter_unavailable), so readiness says so without a user.
      name: SONG_LIMITS_PROBE,
      create: () => createSongLimitsProbe(),
    },
  ],
  kits: ["__tests__/contract/song-id-provider-contract.ts"],
});
