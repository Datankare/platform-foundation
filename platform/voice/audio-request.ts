/**
 * platform/voice/audio-request.ts — what every audio route shares (TASK-235, ADR-061 Part 2;
 * DESIGN-56f2 §4.5, §4.7)
 *
 * The order on every audio route is one rule: auth → rate limit → request shape (400; 413 on the
 * declared size before reading) → requireFeature (501) → limits → format → convert through
 * `getAudioConverter()` → then the paid quota (an invalid clip spends none) → provider. The pieces
 * here:
 *   - `sourceFormatFromMime`: the format a request declares, from its MIME essence (parameters
 *     ignored, case folded — CA-24). It only declares: the converter checks the bytes.
 *   - `respondToConversionError`: the one mapping from a conversion failure to a response.
 *   - `readSongLimits`: the stored Music limits, validated (WA-3, WB-19); unusable → misconfigured
 *     and an operator alert naming the key (per cause and tenant, again after ten minutes; a
 *     broken converter is one alert for the deployment).
 *   - `validateLanguageCode`: a language tag is accepted only as given (WA-12 b) — never cleaned up
 *     silently, never logged raw.
 *   - the upload and request-body limits, and the routes' one deadline.
 *
 * Nothing here reads, checks or converts audio bytes (guard G8: only a registered implementation
 * calls checkCanonicalWav).
 *
 * @module platform/voice/audio-convert
 */

import { after, type NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { isFetchTimeoutError } from "@/lib/fetchWithTimeout";
import { sanitizeLanguageCode } from "@/lib/sanitize";
import { apiError, internalError } from "@/platform/errors";
import { getConfigNumber } from "@/platform/auth/platform-config";
import { raiseAlert } from "@/platform/observability/alert";
import { ALERT_WINDOW_MS } from "@/platform/observability/external-failure";
import { peekTenant } from "@/platform/tenancy/context";
import { getSingleton } from "@/platform/kernel/singleton";
import type { RateLimitCharge } from "@/platform/rate-limit";
import { AudioLimitsError, CANONICAL } from "./canonical-wav";
import { AudioConversionError, type SourceAudioFormat } from "./audio-format-types";
import { AUDIO_ALERTS_KEY } from "./audio-converters";

/**
 * The longest clip a provider is sent (song identification trims to this; identify-types
 * MAX_CLIP_SECONDS).
 */
const MUSIC_CLIP_MAX_SECONDS = 15;

/** The largest converted WAV a multipart audio route reads: 4 MiB (the canonical cap). */
export const AUDIO_UPLOAD_MAX_BYTES: number = CANONICAL.maxServerBytes;

/**
 * /api/transcribe's JSON body: decoded audio at most 3 MiB, so the base64 text is at most 4 × ⌈3
 * 145 728 / 3⌉ = 4 194 304 characters and the body stays under a host's 4.5 MB request limit
 * (WA-19).
 */
export const TRANSCRIBE_MAX_DECODED_BYTES = 3_145_728;
export const TRANSCRIBE_MAX_BASE64_CHARS =
  4 * Math.ceil(TRANSCRIBE_MAX_DECODED_BYTES / 3);

/**
 * An upload's length: at least 0.5 s, at most 60 s — Google Speech-to-Text v1's synchronous
 * recognize takes "about 1 minute" of audio (Google Cloud, "Speech-to-Text v1 quotas and limits";
 * D-2).
 */
export const UPLOAD_MIN_SECONDS = 0.5;
export const UPLOAD_MAX_SECONDS = 60;

/**
 * One deadline for the whole request (CA-13; R7, review R6-B M1: taken at the top of the handler,
 * before auth and the first rate limit): under a route's maxDuration of 30 s.
 */
export const AUDIO_ROUTE_DEADLINE_MS = 28_000;

/**
 * The route's one deadline, as a signal and as a performance.now() value
 * (ConversionRequest.deadline).
 */
export function audioDeadline(ms: number = AUDIO_ROUTE_DEADLINE_MS): {
  readonly signal: AbortSignal;
  readonly deadline: number;
} {
  return { signal: AbortSignal.timeout(ms), deadline: performance.now() + ms };
}

/**
 * What the route has after its deadline to give a unit back (R6, review R5-B M1): one second. The
 * route answers by its deadline plus this — 29 s from the handler's start, under `maxDuration` 30 —
 * whatever any store, provider or classifier does (`answeredInTime`, R7).
 */
export const REFUND_WITHIN_MS = 1_000;

/**
 * How long the output screen may take (R7, review R6-B M1): the time left before the route must
 * answer (its deadline plus REFUND_WITHIN_MS), less one second — so it ends by the deadline. A
 * screen that has not answered by then is not waited for: the route answers 504 (the paid call was
 * made; its unit stays spent), and the screen's own call is left to end by its own timeout, its
 * answer unused.
 */
export function screenWithinMs(deadline: number): number {
  return Math.floor(deadline + REFUND_WITHIN_MS - performance.now() - 1_000);
}

/**
 * How long the daily paid quota's check may take (R6, review R5-B M1): the time left before the
 * route must answer (its deadline plus REFUND_WITHIN_MS) less the second the refund is given — so
 * the check ends by the deadline. A store slower than that is not waited for
 * (`RateLimitCharge.checkWithinMs`): nothing is sent, and the answer is 504.
 */
export function quotaCheckWithinMs(deadline: number): number {
  const answerBy = deadline + REFUND_WITHIN_MS;
  return Math.floor(answerBy - performance.now() - REFUND_WITHIN_MS);
}

/**
 * The most a multipart audio request may carry: the file's limit plus 64 KiB for the multipart
 * framing and the form's other fields (R2, reviews A-M1 / B-L1).
 */
export const AUDIO_MULTIPART_MAX_BYTES = AUDIO_UPLOAD_MAX_BYTES + 64 * 1024;
/**
 * The most `/api/transcribe`'s JSON body may carry: six times the base64 limit plus 1 KiB for the
 * rest (R3, review R2-B L2; R4, R3-B N3). JSON may write any character of `audioBase64` as a
 * `\uXXXX` escape — six bytes — and some encoders do so for `/` or `+` (.NET's default encoder
 * writes `+` as `\u002B`; PHP's json_encode writes `/` as `\/`), so a legal body whose audio is
 * within the limit may take up to six bytes a character on the wire. The precise bound is on the
 * audio itself, after parsing: its base64 at most TRANSCRIBE_MAX_BASE64_CHARS.
 */
export const TRANSCRIBE_JSON_MAX_BYTES = 6 * TRANSCRIBE_MAX_BASE64_CHARS + 1024;

export type BoundedBody =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "too_large" | "timeout" | "unreadable" };

/**
 * A request's body, never more than `max` bytes, read within `signal` (R2, reviews A-M1 / B-L1). A
 * declared Content-Length over `max` is refused before a byte is read; a body without one (or with
 * one that lies) is read through a counting stream that stops at `max + 1` bytes; a body that has
 * not arrived when the route's deadline passes is not waited for. What this bounds is this route's
 * memory and time — the platform's own limits (Vercel's 4.5 MB request, a proxy's buffer) still
 * apply in front of it.
 */
export async function readBoundedBody(
  request: {
    readonly headers: { get(name: string): string | null };
    readonly body: ReadableStream<Uint8Array> | null;
  },
  max: number,
  signal: AbortSignal
): Promise<BoundedBody> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > max) {
    return { ok: false, reason: "too_large" };
  }
  if (signal.aborted) return { ok: false, reason: "timeout" };
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    // A body already read or locked is unreadable, never a thrown 500 (R3, R2-B N3).
    reader = request.body.getReader();
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const aborted = new Promise<"timeout">((resolve) =>
    signal.addEventListener("abort", () => resolve("timeout"), { once: true })
  );
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), aborted]);
      if (next === "timeout") {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: "timeout" };
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > max) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(next.value);
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { ok: true, bytes };
}

/**
 * Whether a failure is a timeout (R3, review R2-B M2; R4, R3-B M1): the route's signal has aborted,
 * the call threw the platform's own AbortError / TimeoutError (a provider's fetch rethrows the
 * signal's reason), or the provider's own timer fired (FetchTimeoutError). Such a failure is
 * answered `audio.timeout` (504), never a 500.
 */
export function deadlinePassed(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = (err as { name?: unknown } | null)?.name;
  // The provider's own timer (lib/fetchWithTimeout's FetchTimeoutError) is the same failure for the
  // person — the provider did not answer in time — and gets the same answer (R4, R3-B M1).
  return name === "AbortError" || name === "TimeoutError" || isFetchTimeoutError(err);
}

/**
 * The answer when the route's deadline passed — reading the body, converting, or waiting for the
 * provider (R3, reviews R2-B M2, R2-B L1 / NF-6): 504 `audio.timeout`. A provider call that was
 * already made has spent its daily paid quota (the quota is counted before the call); one that was
 * never sent has not (R5, `refundedTimeoutResponse`).
 */
export function timeoutResponse(request: RouteRequest): NextResponse {
  return apiError("audio.timeout", { request });
}

/**
 * The answer when the deadline passed during the daily paid quota's round trip — after the limiter
 * counted the unit, before the call was handed to `fetch` (TASK-235 R5): the unit is given back
 * (`charge.refund()`: that unit, once, in one atomic step of the store), so a unit is spent only
 * for a call handed to the network, and the answer is 504 `audio.timeout`. Never a 500, and never
 * later than REFUND_WITHIN_MS (R6, review R5-B M1):
 *   - a refund that fails is logged ("refund failed — the unit stays counted");
 *   - a refund that has not answered within the bound is logged ("refund outcome unknown") and not
 *     waited for (nor tried again: it may still apply);
 *   - a check that itself did not answer in time (`charge.abandoned`) has nothing to refund here —
 *     enforceRateLimit gives its unit back if the store counts it after all.
 */
export async function refundedTimeoutResponse(
  request: RouteRequest,
  charge: RateLimitCharge,
  route: string
): Promise<NextResponse> {
  if (charge.abandoned) {
    logger.warn("Daily paid quota: the check did not answer in time — nothing was sent", {
      route,
    });
    return timeoutResponse(request);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    charge.refund().then(
      (given) => (given ? "given" : "not_counted"),
      (err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) })
    ),
    new Promise<"unknown">((resolve) => {
      timer = setTimeout(() => resolve("unknown"), REFUND_WITHIN_MS);
    }),
  ]);
  clearTimeout(timer);
  if (outcome === "not_counted") {
    logger.warn("Daily paid quota: the unit to refund was no longer counted", { route });
  } else if (outcome === "unknown") {
    logger.error("Daily paid quota refund outcome unknown — not answered in time", {
      route,
      withinMs: REFUND_WITHIN_MS,
    });
  } else if (typeof outcome === "object") {
    logger.error("Daily paid quota refund failed — the unit stays counted", {
      route,
      error: outcome.failed,
    });
  }
  return timeoutResponse(request);
}

/**
 * The route's answer, by its deadline plus REFUND_WITHIN_MS whatever happens (R7, review R6-B M1):
 * 29 s from the top of the handler, where the deadline is taken, under `maxDuration` 30. Every step
 * that takes the route's signal or a bound stops by then on its own (the body read, the conversion,
 * the quota check and its rule, the refund, the provider call, the output screen); this holds the
 * rest — the session's verification, the per-caller rate limit, the stored limits, a document's
 * extraction — to the same instant. When `work` has not answered by then the answer is the route's
 * timeout (504 `audio.timeout`, or the one `late` gives), logged; `work` goes on under `after()`
 * until its signal (aborted at the deadline) stops it, and its answer is unused. Nothing is sent
 * after the deadline: every send is preceded by a check of the signal.
 */
export async function answeredInTime(
  request: RouteRequest,
  route: string,
  deadline: number,
  work: Promise<NextResponse>,
  late: () => NextResponse = () => timeoutResponse(request)
): Promise<NextResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"late">((resolve) => {
    timer = setTimeout(
      () => resolve("late"),
      Math.max(0, deadline + REFUND_WITHIN_MS - performance.now())
    );
  });
  const first = await Promise.race([work, bound]).finally(() => clearTimeout(timer));
  if (first !== "late") return first;
  logger.error(
    "Audio route: no answer by the deadline — 504; the work stops at its signal",
    {
      route,
      withinMs: REFUND_WITHIN_MS,
    }
  );
  const rest = work.then(
    () => undefined,
    () => undefined
  );
  try {
    after(rest);
  } catch {
    // Outside a request scope (a test, a script): nothing freezes the process at a response.
  }
  return late();
}

/** The multipart form in `bytes` (read by readBoundedBody), or null when it does not parse. */
export async function parseMultipart(
  bytes: Uint8Array,
  contentType: string
): Promise<FormData | null> {
  try {
    return await new Response(bytes as unknown as BodyInit, {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    return null;
  }
}

const MIME_FORMATS: Readonly<Record<string, SourceAudioFormat>> = Object.freeze({
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mp4": "mp4",
  "audio/x-m4a": "mp4",
  "audio/m4a": "mp4",
  "video/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
});

/**
 * The format a MIME type declares — its essence only ("audio/webm;codecs=opus" → webm), lower-cased
 * and trimmed — or null when it names no audio format the platform takes. Never decided from a file
 * name.
 */
export function sourceFormatFromMime(mime: unknown): SourceAudioFormat | null {
  if (typeof mime !== "string") return null;
  const essence = mime.split(";", 1)[0].trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_FORMATS, essence)
    ? MIME_FORMATS[essence]
    : null;
}

/** The request a response is for (its headers choose the language of the message). */
type RouteRequest = { headers: Headers; nextUrl?: { pathname: string } };

/**
 * One operator alert per fault per ALERT_WINDOW_MS (R2, review B-L5): a misconfiguration fails
 * every request, so an alert per request would bury the page, but a process that runs for weeks
 * must alert again — the next alert carries how many failures it covers, as reportExternalFailure's
 * do (platform/observability/external-failure.ts). A fault's scope decides its key:
 *   - "tenant": the stored Music limits are tenant-overridable, so each tenant's are its own fault,
 *     keyed and tagged by that tenant (B-M1);
 *   - "deployment": the converter is one for every tenant, so a broken one is one fault — one page
 *     for the deployment, tagged with the tenants it failed since the last alert (R3, R2-B L3).
 * Not through reportExternalFailure itself: that records an external dependency's failure, and its
 * reasons (credential, quota, …) have no "misconfigured" — a fault in this deployment's own
 * settings (recorded in the batch's REPORT).
 */
function alertWindowed(
  cause: string,
  message: string,
  scope: "tenant" | "deployment",
  now: number = Date.now()
): void {
  const tenant = peekTenant()?.tenantId ?? "none";
  const key = scope === "tenant" ? `${cause}:${tenant}` : cause;
  const state = getSingleton<
    Map<string, { at: number; suppressed: number; tenants: Set<string> }>
  >(AUDIO_ALERTS_KEY, () => new Map());
  const prev = state.get(key);
  if (prev && now - prev.at < ALERT_WINDOW_MS) {
    prev.suppressed++;
    prev.tenants.add(tenant);
    return;
  }
  const count = (prev?.suppressed ?? 0) + 1;
  const tenants = [...new Set([...(prev?.tenants ?? []), tenant])].sort();
  state.set(key, { at: now, suppressed: 0, tenants: new Set() });
  raiseAlert({
    name: "audio.misconfigured",
    message: `${message}${count > 1 ? ` (${count} failures since the last alert)` : ""}`,
    tags:
      scope === "tenant"
        ? { cause, tenantId: tenant }
        : { cause, tenantId: "deployment", tenants: tenantsTag(tenants) },
    // The whole list, in the report's context: a tag value is cut at 200 characters (R4, R3-B L4).
    ...(scope === "deployment" ? { extra: { tenants } } : {}),
    count,
  });
}

/** The most a tag value may hold (Sentry cuts a tag value at 200 characters). */
export const ALERT_TAG_MAX = 200;

/**
 * The tenants a deployment fault hit, as one tag value of at most ALERT_TAG_MAX characters: as many
 * as fit, then "+N more" (R4, review R3-B L4); the full list goes in the report's context.
 */
export function tenantsTag(tenants: readonly string[]): string {
  const all = tenants.join(",");
  if (all.length <= ALERT_TAG_MAX) return all;
  for (let n = tenants.length - 1; n > 0; n--) {
    const text = `${tenants.slice(0, n).join(",")},+${tenants.length - n} more`;
    if (text.length <= ALERT_TAG_MAX) return text;
  }
  return `+${tenants.length} more`;
}

/** Forget which misconfigurations were alerted (tests). */
export function resetAudioAlerts(): void {
  getSingleton<Map<string, unknown>>(AUDIO_ALERTS_KEY, () => new Map()).clear();
}

/**
 * The one mapping from a conversion failure to the response (DESIGN-56f2 §4.7): unsupported_format
 * 415 · invalid_audio 422 · too_large 413 {maxMb} · too_short 422 {minSeconds} · too_long 422
 * {maxSeconds} · unavailable 503 (Retry-After when known) · timeout 504 audio.timeout (the route's
 * deadline, R3) · misconfigured 503 and an operator alert · anything else a 500 through
 * internalError.
 */
export function respondToConversionError(
  err: unknown,
  request: RouteRequest,
  limits: {
    readonly maxBytes: number;
    readonly minSeconds: number;
    readonly maxSeconds: number;
  }
): NextResponse {
  if (err instanceof AudioLimitsError) {
    // readSongLimits has already alerted, naming the setting (R2, A-L9: never twice).
    return apiError("audio.converter_unavailable", { request });
  }
  if (!(err instanceof AudioConversionError)) {
    return internalError(err, { request, context: "Audio conversion error" });
  }
  switch (err.code) {
    case "unsupported_format":
      return apiError("audio.unsupported_format", { request });
    case "invalid_audio":
      return apiError("audio.invalid", { request });
    case "too_large":
      return apiError("audio.too_large", {
        params: { maxMb: Math.floor((limits.maxBytes / (1024 * 1024)) * 10) / 10 },
        request,
      });
    case "too_short":
      return apiError("audio.too_short", {
        params: { minSeconds: limits.minSeconds },
        request,
      });
    case "too_long":
      return apiError("audio.too_long", {
        params: { maxSeconds: limits.maxSeconds },
        request,
      });
    case "timeout":
      // The route's deadline passed during conversion (R3): the same answer as any timeout.
      return timeoutResponse(request);
    case "unavailable":
      return apiError("audio.converter_unavailable", {
        request,
        ...(err.retryAfterSeconds !== undefined
          ? { headers: { "Retry-After": String(err.retryAfterSeconds) } }
          : {}),
      });
    case "misconfigured":
      alertWindowed(
        "converter",
        "the audio converter is misconfigured: it refused usable limits or returned an unchecked result (see the logs)",
        "deployment"
      );
      return apiError("audio.converter_unavailable", { request });
    default:
      return internalError(err, { request, context: "Audio conversion error" });
  }
}

/** The Music limits a recording is made and checked with. */
export interface SongLimits {
  readonly minSeconds: number;
  /** min(the stored maximum, 15 s): what the recorder records and the route accepts. */
  readonly maxSeconds: number;
}

/**
 * The stored Music limits (`song_id.min_duration_seconds`, `song_id.max_duration_seconds`),
 * validated: finite, 0 < min ≤ max, and min ≤ the recorder's maximum (min(max, 15 s)) — a stored
 * minimum above 15 s would make every recording too short, so it is refused, not accepted. Unusable
 * → AudioLimitsError (the route answers 503 audio.converter_unavailable) and an operator alert
 * naming the key, per cause and tenant, again after ten minutes.
 */
export async function readSongLimits(): Promise<SongLimits> {
  const min = await getConfigNumber("song_id.min_duration_seconds", 10);
  const max = await getConfigNumber("song_id.max_duration_seconds", 60);
  const finite = (x: number) => typeof x === "number" && Number.isFinite(x);
  if (!finite(min) || !finite(max) || !(min > 0) || !(min <= max)) {
    const key =
      !finite(min) || !(min > 0)
        ? "song_id.min_duration_seconds"
        : "song_id.max_duration_seconds";
    alertWindowed(
      `${key}=${String(key === "song_id.min_duration_seconds" ? min : max)}`,
      `${key} is not usable (Music is refused until it is fixed in the admin settings)`,
      "tenant"
    );
    throw new AudioLimitsError(`${key} is not usable`);
  }
  const recorderMax = Math.min(max, MUSIC_CLIP_MAX_SECONDS);
  if (min > recorderMax) {
    alertWindowed(
      `song_id.min_duration_seconds=${String(min)}`,
      `song_id.min_duration_seconds is above the ${MUSIC_CLIP_MAX_SECONDS} s a recording lasts (Music is refused until it is fixed in the admin settings)`,
      "tenant"
    );
    throw new AudioLimitsError(
      "song_id.min_duration_seconds is above the recording length"
    );
  }
  return Object.freeze({ minSeconds: min, maxSeconds: recorderMax });
}

/**
 * A language tag exactly as given, or null when sanitizing would change it (WA-12 b): the value
 * sent to the provider is the one checked, and nothing is silently cleaned up. Logs carry only
 * whether it was valid.
 */
export function validateLanguageCode(value: unknown): string | null {
  const ok =
    typeof value === "string" && value !== "" && sanitizeLanguageCode(value) === value;
  logger.debug("audio route language code", { languageCodeValid: ok });
  return ok ? (value as string) : null;
}
