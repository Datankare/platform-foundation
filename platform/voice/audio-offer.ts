/**
 * platform/voice/audio-offer.ts — which audio features this deployment offers, for the page
 * (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.6, CONFIRM-56f2 CF2-3/CF2-4)
 *
 * One answer for the page, `GET /api/features` and `requireFeature`: all three read the feature
 * registry (platform/features), whose audio checks are the modules' (music_identification —
 * song-id; audio_upload — voice; server_audio_conversion — audio-convert), each built on
 * `audioConverterOffer`. Availability follows configuration, never liveness.
 *
 *   musicIdentification — a song identifier configured (ACRCloud) and the converter configured;
 *   musicPreview        — the identifier is the mock, under the harness only (CI and local), the
 *                         converter configured: the Music pill reads "Sample results";
 *   audioUpload         — speech-to-text selected and usable, the converter configured;
 *   convertInBrowser    — the converter does not convert arbitrary audio (passthrough): the
 *                         browser converts uploads before sending them. Recordings are always
 *                         converted and trimmed in the browser.
 *
 * `offeredAudio()` adds the stored Music limits; when they are unusable `songLimits` is null —
 * Music stays offered (configuration decides), a tap says "Audio can't be processed right now"
 * without opening the microphone, the route answers 503 and the operator is alerted.
 *
 * Server-only (it reads the database): Playform's home page calls it, and it is that page's one
 * registered server read (client-credential-register.json `serverReads`): the page hands its result
 * to the client only through `toClientPlain(…, [the registered keys])`
 * (platform/security/client-plain.ts, R3), which rebuilds the value key by key — only booleans,
 * finite numbers, null and the registered nested object cross, whatever this module returns.
 * `import "server-only"` makes a client import fail the build, and
 * __tests__/no-client-tokens.test.ts checks the page's projection, this module's own text and the
 * declared return type as further layers.
 *
 * The tenant is the one the routes use (R2, review B-M1; R3, review R2-A NF-4): every route
 * establishes its tenant from the request's address before any identity is verified
 * (platform/tenancy/request.ts ensureRequestTenant, from the rate limiter → resolveAnonymous) and
 * refuses the request when the address names none. The page resolves it the same way: in that
 * tenant it reads the Music limits (tenant-overridable, as /api/identify reads them); when the
 * address names no tenant — shared mode on an unmapped host — or the directory cannot be read,
 * every audio route there refuses, so the page offers neither Music nor upload.
 *
 * @module platform/voice/audio-convert
 */

import "server-only";
import { featureAvailability } from "@/platform/features";
import { peekTenant, runWithTenant } from "@/platform/tenancy/context";
import type { TenantDirectory } from "@/platform/tenancy/directory";
import { resolveAnonymous } from "@/platform/tenancy/resolve";
import type { EnvSource } from "@/platform/providers/environment-contract";
import { logger } from "@/lib/logger";
import { readSongLimits, type SongLimits } from "./audio-request";
import { deploymentSettings } from "@/platform/providers/environment-contract";

export interface AudioOfferFlags {
  readonly musicIdentification: boolean;
  readonly musicPreview: boolean;
  readonly audioUpload: boolean;
  readonly convertInBrowser: boolean;
}

export interface AudioOffer extends AudioOfferFlags {
  /** The Music limits, or null when the stored ones are unusable (Music then refuses at use). */
  readonly songLimits: SongLimits | null;
}

/** The offer from the settings alone, read from the feature registry (pure). */
export function audioOfferFromEnv(
  env: EnvSource = deploymentSettings()
): AudioOfferFlags {
  const f = featureAvailability(env);
  const music = f.music_identification;
  const preview = music?.available === true && music.preview === true;
  return Object.freeze({
    musicIdentification: music?.available === true && !preview,
    musicPreview: preview,
    audioUpload: f.audio_upload?.available === true,
    convertInBrowser: f.server_audio_conversion?.available !== true,
  });
}

/**
 * The request's address as the tenant resolver reads it, rebuilt from the two header values the
 * page passes (R4, review R3-A M-1: a registered read takes only strings, so nothing the module
 * writes into, or calls back, can carry a value past the page's projection).
 */
function addressOf(host: string | null, forwardedHost: string | null) {
  return {
    headers: {
      get: (name: string): string | null => {
        const n = name.toLowerCase();
        return n === "host" ? host : n === "x-forwarded-host" ? forwardedHost : null;
      },
    },
  };
}

/** What the request's tenant gives the offer: none (the routes refuse), or its Music limits. */
type TenantRead =
  | { readonly served: false }
  | { readonly served: true; readonly songLimits: SongLimits | null };

/**
 * The tenant the request's address serves, resolved as the routes resolve it, and (when Music is
 * offered) its Music limits — null when they are unusable.
 */
async function tenantRead(
  request: ReturnType<typeof addressOf>,
  env: EnvSource,
  directory: TenantDirectory | undefined,
  withLimits: boolean
): Promise<TenantRead> {
  const limits = async (): Promise<SongLimits | null> => {
    if (!withLimits) return null;
    try {
      return await readSongLimits();
    } catch {
      return null;
    }
  };
  if (peekTenant()) return { served: true, songLimits: await limits() };
  let resolution: Awaited<ReturnType<typeof resolveAnonymous>>;
  try {
    resolution = await resolveAnonymous(request, { env, directory });
  } catch {
    return { served: false };
  }
  if (!resolution.ok) return { served: false };
  return { served: true, songLimits: await runWithTenant(resolution.context, limits) };
}

/** Nothing offered: what the page shows when the offer cannot be read (R6, review R5-A L-2). */
const NOTHING_OFFERED: AudioOffer = Object.freeze({
  musicIdentification: false,
  musicPreview: false,
  audioUpload: false,
  convertInBrowser: true,
  songLimits: null,
});

/**
 * The offer and the Music limits (the request's tenant's), for the home page's first paint. Takes
 * the request's `host` and `x-forwarded-host` header values (the address the routes read) and
 * nothing else: the settings and the tenant directory are this module's own (R6, review R5-A L-1 —
 * the page cannot hand it a value to write into or a directory to call back). It never throws to
 * the page (R6, review R5-A L-2): anything that fails is logged by its class and the answer is
 * NOTHING_OFFERED, so no error value can reach the page's markup.
 */
export async function offeredAudio(
  host: string | null,
  forwardedHost: string | null
): Promise<AudioOffer> {
  return offeredAudioForTests(host, forwardedHost, {});
}

/**
 * The same read with the settings and the tenant directory given (tests only). The page imports
 * only the registered export (`offeredAudio`), and no other production file may import this module
 * at all (__tests__/no-client-tokens.test.ts, serverReadImporterFindings), so this seam is
 * reachable from tests alone.
 */
export async function offeredAudioForTests(
  host: string | null,
  forwardedHost: string | null,
  options: { readonly env?: EnvSource; readonly directory?: TenantDirectory }
): Promise<AudioOffer> {
  try {
    return await readOffer(host, forwardedHost, options);
  } catch (err) {
    logger.error("Audio offer could not be read — nothing is offered", {
      errorClass: err instanceof Error ? err.name : typeof err,
      route: "platform/voice/audio-offer",
    });
    return NOTHING_OFFERED;
  }
}

async function readOffer(
  host: string | null,
  forwardedHost: string | null,
  options: { readonly env?: EnvSource; readonly directory?: TenantDirectory }
): Promise<AudioOffer> {
  const env = options.env ?? deploymentSettings();
  const flags = audioOfferFromEnv(env);
  const music = flags.musicIdentification || flags.musicPreview;
  if (!music && !flags.audioUpload) return Object.freeze({ ...flags, songLimits: null });
  const tenant = await tenantRead(
    addressOf(host, forwardedHost),
    env,
    options.directory,
    music
  );
  if (!tenant.served) {
    return Object.freeze({
      musicIdentification: false,
      musicPreview: false,
      audioUpload: false,
      convertInBrowser: flags.convertInBrowser,
      songLimits: null,
    });
  }
  return Object.freeze({ ...flags, songLimits: tenant.songLimits });
}
