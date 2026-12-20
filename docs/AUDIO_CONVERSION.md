# Audio conversion — the adopter's guide

How audio becomes the one format the platform's speech and song-identification providers take,
in the person's browser, and how the server checks it. The decisions and their reasons:
[ADR-061](adr/ADR-061-audio-in-the-browser.md).

## 0. How to read this; what this version covers

This guide is written so it is never wrong about what exists: each batch adds only the chapters
for what it ships, and this list says exactly which are here.

| Chapter                                                                                                         | Status in this version                                    |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 0. How to read this                                                                                             | Here                                                      |
| 1. What it is for: one path for audio                                                                           | **Here** (TASK-235)                                       |
| 2. Canonical audio                                                                                              | Here                                                      |
| 3. Converting in the browser                                                                                    | Here, with 3.5 sending it (TASK-235)                      |
| 4–9. The interface, the capability flag, the default, settings, an in-process implementation, conformance kit 1 | **Here** (TASK-235)                                       |
| 10–13. A remote service: contract, running it, kit 2, worked example                                            | Not yet — arrive with the optional remote service         |
| 14. Operating it                                                                                                | Here for passthrough (the remote part arrives with 10–13) |
| 15. Sources and credits                                                                                         | Here                                                      |

What exists today: every audio route converts through one interface (`AudioFormatConverter`,
chapter 4) whose default, `passthrough`, checks the canonical WAV the browser makes (chapters 2 and
3). No implementation in this version calls a service; `AUDIO_CONVERTER_URL` and
`AUDIO_CONVERTER_KEY` are refused when set (chapter 7).

## 1. What it is for: one path for audio

Every route that receives audio — Playform's `/api/identify` (Music), `/api/extract` (an uploaded
audio file) and `/api/transcribe` (the API form of speech-to-text) — hands it to
`getAudioConverter().convert(...)` and gets back a `CanonicalWav` or a refusal. The speech and song
providers take only a `CanonicalWav` (`requireCanonicalWav` at their boundary), so nothing reaches
them any other way. The platform uses this interface itself; an adopter plugs in their own
implementation in the same place (chapter 8) and proves it with the same kit (chapter 9).

The default implementation converts nothing: it declares `convertsArbitraryAudio: false`, so the app
converts in the person's browser (chapter 3) and the server only checks a 44-byte header. A
deployment that needs to accept other formats from clients that cannot convert — an API client
without a browser — registers a converting implementation; the browser then sends uploads untouched
(recordings are always converted and trimmed in the browser).

The order on every audio route is one rule: sign-in → rate limit → request shape (400; 413 when the
body is too large) → the feature gate (501) → limits → format → convert → **then** the paid quota
(an invalid clip spends none) → provider → 200. One deadline (28 s) runs from before the body is
read to the provider's answer, started once per request (R4). When it passes — a body that has not
arrived, a conversion or a provider call that has not finished — or the provider's own timer fires
first (lib/fetchWithTimeout's `FetchTimeoutError`: 10 s for Speech-to-Text, 15 s for ACRCloud), the
answer is **504 `audio.timeout`** (R3, R4; never a 500). `/api/extract` answers a body that has not
arrived with its own `app.extract.timeout` (its file's type is not known yet). **The quota rule,
exactly (R4–R7):** a unit of the daily paid quota is spent only for a provider call handed to the
network (`fetch` called), and the quota is still enforced before the call. The route checks the
deadline, then counts the unit (`enforceDailyPaidQuota` with a `RateLimitCharge`), then checks the
deadline again immediately before the call: a deadline that passed before the count spends nothing;
one that passed during the limiter's round trip gives the unit back (`refundedTimeoutResponse` →
`RateLimiter.refund`: the unit that check counted and no other, in one atomic step of the store — a
ZREM of its member in Redis, a DELETE of its row by the id the check's own insert took in Postgres —
never below zero, and at most once per request) and answers 504 `audio.timeout`. **What holds about
time (R7, exactly):** the deadline (28 s) is taken at the top of the handler, before auth and the
first rate limit, and the answer comes by the deadline plus one second — 29 s from the handler's
start, under `maxDuration` 30 — whatever any step does (`answeredInTime`: a route that has not
answered by then answers its timeout, logged, and its work stops at the signal, aborted at the
deadline). Within that: the body read, the conversion and the provider call take the deadline's
signal; the quota's count may take only the time left before the deadline, counted from the charge's
creation and covering the whole check — the request's tenant, the stored quota (`getConfig`) and the
limiter's round trip — and a store slower than that is not waited for: nothing is sent, the answer
is 504, and a unit it counts after all is given back when it answers, under `after()` so a
serverless host keeps the function alive for it; the refund gets one second, after which the outcome
is logged as unknown and not waited for; the output screen gets the time left less one second (it
ends by the deadline), and one that has not answered by then is a 504 — the paid call was made and
its unit stays spent; the screen's own call is not cancelled (it ends by its own timeout), its
answer unused. What does not hold: a step that blocks the process itself without yielding (a
document's local extraction can) delays every timer, the bound's included; the 29 s is then late by
that step's longest stretch without a yield. A refund that fails or does not answer in time is
logged and the answer is still 504, never a 500; the unit then stays counted (a store that may have
applied it cannot be asked again without risking a double refund). Between the second check and the
call nothing waits — the providers hand the request to `fetch` without an `await` — so no deadline
can pass there. A call handed to the network spends its unit even when the provider then times out,
or the connection is cut by the deadline before it reached the provider (it may have been processed
and billed).

**What "too large" holds, exactly (R2).** A route reads its body only through
`readBoundedBody(request, max, signal)` (`platform/voice/audio-request.ts`): a declared
`Content-Length` over `max` is refused 413 before a byte is read; a body without one (or with one
that lies) is read through a counting stream that stops at `max + 1` bytes and refuses 413; a body
that has not arrived when the deadline passes is not waited for (504; a body that cannot be read at
all is 400). `max` is the audio limit (4 MiB) plus 64 KiB of multipart framing, or for
`/api/transcribe` six times the base64 limit (4 194 304 characters) plus 1 KiB — JSON may write any
character of `audioBase64` as a six-byte `\uXXXX` escape (.NET's default encoder writes `+` as
`\u002B`; PHP's json_encode writes `/` as the two-byte `\/`), so a legal body may take up to six
bytes a character on the wire (R3, R4). Then the file part itself is checked against 4 MiB, and
`/api/transcribe`'s `audioBase64`, once parsed, against 4 194 304 characters (413 past it). What
this bounds is the route's own memory and time; the platform's limits in front of it (Vercel's 4.5
MB request; a proxy's buffer) still apply first.

## 2. Canonical audio

### 2.1 The byte layout

Canonical audio is a WAV file of 16-bit little-endian PCM samples, one channel, 16 000 samples a
second, with exactly this 44-byte header and nothing else — no `LIST`, `id3 `, `bext`, `JUNK` or
any other chunk, no RF64, no extensible format:

| Offset | Bytes | Value                                     |
| ------ | ----- | ----------------------------------------- |
| 0      | 4     | `RIFF`                                    |
| 4      | 4     | file length − 8 (little-endian)           |
| 8      | 4     | `WAVE`                                    |
| 12     | 4     | `fmt `                                    |
| 16     | 4     | 16                                        |
| 20     | 2     | 1 (PCM)                                   |
| 22     | 2     | 1 (channel)                               |
| 24     | 4     | 16 000 (samples a second)                 |
| 28     | 4     | 32 000 (bytes a second)                   |
| 32     | 2     | 2 (bytes a sample)                        |
| 34     | 2     | 16 (bits a sample)                        |
| 36     | 4     | `data`                                    |
| 40     | 4     | file length − 44, an even number of bytes |

The header of one second of audio (32 044 bytes), in hex:

```
52 49 46 46 24 7d 00 00 57 41 56 45 66 6d 74 20
10 00 00 00 01 00 01 00 80 3e 00 00 00 7d 00 00
02 00 10 00 64 61 74 61 00 7d 00 00
```

### 2.2 The check

`checkCanonicalWav(bytes, limits)` compares the 44 header bytes with the header computed for the
input's length, byte for byte — one comparison that covers every field, both sizes and "no other
chunk". Then the data must be an even number of bytes, and the length within the limits. It
answers `{ ok: true, wav }` or `{ ok: false, code }` with one of `invalid_audio`, `too_large`,
`too_short`, `too_long`; it never throws on the input bytes and never puts them into a code.

**Limits fail closed.** `limits` is `{ maxBytes, minSeconds, maxSeconds }`: `maxBytes` an integer
in (44, 4 194 304], `0 < minSeconds ≤ maxSeconds`, all finite. Anything else — `NaN`, `undefined`,
zero, a string, a minimum over the maximum — throws `AudioLimitsError` with code `misconfigured`:
a configuration fault is loud, never a pass.

### 2.3 `CanonicalWav`, and why it is a class

What the check (or the browser encoder) returns is a `CanonicalWav` object, and only this module
can make one:

- its constructor needs a symbol private to the module, so `new CanonicalWav(…)`, a subclass, a
  guessed `Symbol.for(…)` and `Reflect.construct` all throw `TypeError`;
- its bytes are in an ES-private field and leave only as fresh copies (`copyBytes()`,
  `toBase64()`, `toBlob()`), so changing the input after the check, or a copy, changes nothing;
- the object, the class and its prototype are frozen;
- `requireCanonicalWav(x)` returns `x` only when this module made it — a JSON body, raw bytes cast
  to the type, `Object.create(CanonicalWav.prototype)`, `Object.setPrototypeOf`, a `Proxy` or a
  `structuredClone` of a real one all throw `TypeError`.

A provider calls `requireCanonicalWav` at its boundary and reads the audio only through the
copies. TypeScript's types document the path; the class enforces it at run time.
`wav.slice(maxSeconds)` gives the first `maxSeconds` (a finite number above 0; anything else
throws `RangeError`).

The owner's audio decisions are constants in the same module (`AUDIO_DECISIONS`): the Music clip
length (15 s), the largest file a person may pick (25 MiB, 26 214 400 bytes), and whether Safari
older than 18.4 is claimed (no).

## 3. Converting in the browser

### 3.1 `toCanonicalWav`

```ts
toCanonicalWav(blob, { source: "recording" | "upload", minSeconds, maxSeconds,
  maxInputBytes?, probeTimeoutMs? }): Promise<{ wav, seconds, decodedSeconds, trimmed }>
```

| Step | Recording (made by this tab's recorder, stopped by its timer)                                                           | Upload (a file the person picked)                                                                                                                                                                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | options checked (`misconfigured` otherwise)                                                                             | same                                                                                                                                                                                                             |
| 2    | empty → `empty`                                                                                                         | same                                                                                                                                                                                                             |
| 3    | —                                                                                                                       | larger than 25 MiB → `too_large`, before a byte is read                                                                                                                                                          |
| 3b   | —                                                                                                                       | its container named from its **first 16 bytes** (WAV, MP3, FLAC, Ogg, WebM/Matroska, MP4/M4A); anything else → `undecodable`; the bytes cannot be read → `read_failed`. The type the file declares is never used |
| 4    | —                                                                                                                       | its **declared** length checked **before decoding** (the container's duration, else a seek far past the end); unknown within 3 s → `unmeasurable`; unreadable → `undecodable`; over the limit + 1 s → `too_long` |
| 5    | no 16 kHz decoder → `browser_unsupported`; the file cannot be read → `read_failed`                                      | same (a file moved, deleted or still in iCloud)                                                                                                                                                                  |
| 6    | decoded at 16 kHz (decoding is the resample); a decoder error → `undecodable`, `browser_unsupported` or `out_of_memory` | same                                                                                                                                                                                                             |
| 7    | **trimmed** to `maxSeconds`, never refused for length                                                                   | over the limit + 0.25 s → `too_long`; otherwise trimmed to `maxSeconds`                                                                                                                                          |
| 8    | shorter than `minSeconds` → `too_short`                                                                                 | same                                                                                                                                                                                                             |
| 9    | channels averaged to mono, one second per slice, the page kept responsive                                               | same                                                                                                                                                                                                             |

**What the check before decoding cannot see.** It trusts the length the file's container declares.
A file that declares a short length but holds a long stream (a crafted FLAC, MP4, WebM or MP3)
reaches the decode. An engine that reads the whole stream (Chromium) decodes it whole and it is
then refused (`too_long`, or `out_of_memory`); the decode cannot be stopped part-way, so such a
file costs the picking person's tab memory in proportion to its real length, bounded only by the
25 MiB pick limit. Firefox's decoder refused the test file itself (`undecodable`). WebKit and
Safari decode only the declared length, so there the file converts — to no more than it declared
(§3.3's table; ADR-061 §6). The same holds for a file with many channels at a high rate.
Nothing reaches the server either way.

**Why the bytes, not the declared type.** A picked file can arrive with no type or a wrong one
(drag and drop, some Android and iOS pickers, a renamed file), and Safari's media element does
not reliably recognise an MP3 or a FLAC from its bytes when it is told nothing or the wrong
thing (WebKit bug 198015). So step 3b names the container itself — strictly: an MP3 must start
with an ID3v2 tag or a Layer III frame header, an MP4 with its `ftyp` box, and so on — and step 4
measures a Blob typed from that. A declared type never widens what is accepted: unknown bytes
declared `audio/mpeg` are refused. A file that starts with padding or with another container is
refused as `undecodable`.

A failure rejects with `BrowserAudioError`, its `code`, and its `stage` — the step that ended it
(`input`, `container`, `probe`, `context`, `read`, `decode`, `length`, `encode`), for logs and
diagnosis; what a person is told depends on the code alone. Any other error during encoding is a
bug and is rethrown unchanged, for the error reporter — never shown as a damaged file.

### 3.2 `startRecording` and `acquireMicrophone`

`acquireMicrophone()` opens the microphone, or rejects with `microphone_blocked` (refused),
`microphone_missing` (none, or none that fits) or `microphone_unavailable` (anything else) — and
with `browser_unsupported`, without asking for the microphone, when the browser records none of
the recorder types. `startRecording(stream, { mimeType, maxSeconds, onTick })` records until
`stop()` or `maxSeconds`; `result` is the recording, or `recording_interrupted` when the device
ended, the recorder failed or the page was hidden — never a partial recording.

### 3.3 `detectAudioSupport` and the supported browsers

`detectAudioSupport()` answers `{ music, upload, missing }` by testing capabilities — it never
reads the browser's name or version: a 16 kHz `OfflineAudioContext`; `MediaRecorder` recording
WebM/Opus or Ogg/Opus; the microphone API; and `canPlayType` for WAV, MP3, AAC in MP4, FLAC, Ogg
Opus, Ogg Vorbis and WebM Opus.

| Browser                                              | Music | Upload                                                                                                                     |
| ---------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------- |
| Current Chrome and Edge                              | yes   | WAV, MP3, M4A, FLAC, Ogg, WebM                                                                                             |
| Current Firefox                                      | yes   | the same where the system has an AAC decoder (macOS, Windows); on a Linux without one, upload says "needs a newer browser" |
| Safari 18.4 or later (macOS 15.4+, iOS/iPadOS 18.4+) | yes   | WAV, MP3, M4A, FLAC, Ogg, WebM                                                                                             |
| Safari 14.1–18.3                                     | no    | no — "This needs a newer browser" for the audio features only                                                              |

**What has been observed, per engine** (`e2e/audio/expect.json` is the full table; ADR-061 §5 and
§6 have the evidence). Every row is observed: Chromium on Linux and macOS; Firefox, WebKit and
Safari in two runs on the owner's Mac (`b56f1-mac-1`, then `b56f1r3-mac-pf-1` on 2026-11-18, which
observed every cell the first run had left as a prediction).

| Case                                              | Chromium 156 (Linux, macOS)              | Firefox 157 (macOS)                      | WebKit 27.2 (Playwright, macOS)                    | Safari 26.6.2                                      |
| ------------------------------------------------- | ---------------------------------------- | ---------------------------------------- | -------------------------------------------------- | -------------------------------------------------- |
| WAV, M4A (AAC), Ogg Opus, Ogg Vorbis, WebM Opus   | converts                                 | converts                                 | converts                                           | converts                                           |
| MP3                                               | converts                                 | converts                                 | converts (second run; the first refused it)        | converts (second run; the first refused it)        |
| FLAC                                              | converts                                 | converts                                 | converts                                           | converts (second run; the first refused it)        |
| AAC in fragmented MP4, exact length               | +23 ms, trimmed                          | +24 to +42 ms, trimmed                   | 6–25 ms short                                      | 6–25 ms short                                      |
| A 60 s file with a limit of 59 s                  | refused before decoding                  | refused before decoding                  | refused after one decode                           | refused after one decode                           |
| A generated WebM without a duration (3 s, 30 min) | converts / refused `too_long`, 0 decodes | converts / refused `too_long`, 0 decodes | both refused `undecodable` at the probe, 0 decodes | both refused `undecodable` at the probe, 0 decodes |
| An hour of FLAC in 0.66 MB                        | refused, 0 decodes                       | refused, 0 decodes                       | refused, 0 decodes                                 | refused, 0 decodes (second run)                    |
| Records WebM/Opus                                 | yes                                      | yes                                      | yes                                                | yes                                                |
| Records MP4                                       | yes (Opus)                               | no                                       | yes (AAC)                                          | yes (AAC)                                          |
| Safari's own two recordings converted             | yes                                      | yes (second run)                         | yes (second run)                                   | yes (both runs)                                    |
| A file that declares 10 s and holds 575 s         | decoded whole, refused `too_long`        | refused `undecodable` at the decode      | converts to exactly the declared 10 s              | converts to exactly the declared 10 s              |

**A file that declares less than it holds** never yields more than the limits allow in any engine:
it is refused, or — in WebKit and Safari, which decode only the declared length — converted up to
the length it declares, which the checks before and after decoding have bounded. The gate asserts
that bound (a decoded length beyond the declared one fails). In Safari the person gets the stated
part of such a file; the rest is not sent.

**A WebM that states no length, picked as a file in Safari.** It may be refused with "This audio
couldn't be read" (`undecodable`). The two such files this repository generates are refused every
time: Safari's media element reports them as an unsupported source, whatever type it is told,
although its decoder can decode them. It is not every such file: the WebM Safari's own recorder
writes also states no length, and Safari measures it. Which other files are refused is not known;
the next run on the owner's Mac reports a long one made from Safari's own recording, and converts
Safari's recording as an upload. Chromium and Firefox measure all of these. **Recording in the
page is not affected in any browser:** a recording is never probed (the gate fails one that was), and Safari's
recordings convert. (Not every recorder leaves the length out: Chromium 153's writes it.)

### 3.4 Every failure and what the person is told

| Code                                                                                          | Message                                                                                        |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `empty`, `undecodable`, `unmeasurable`                                                        | This audio couldn't be read. It may be damaged or in a format your browser can't open.         |
| `too_large`                                                                                   | This file is larger than 25 MB. Choose a smaller file.                                         |
| `too_long`                                                                                    | This audio is longer than {maxSeconds} seconds. Use a shorter clip.                            |
| `too_short`                                                                                   | This recording is too short. Record for at least {minSeconds} seconds.                         |
| `read_failed`                                                                                 | This file couldn't be opened. If it is stored online, download it to the device and try again. |
| `out_of_memory`                                                                               | This audio is too large for your device to prepare. Try a shorter clip.                        |
| `browser_unsupported`, or detection fails                                                     | This needs a newer browser: Safari 18.4 or later, or a current Chrome, Edge or Firefox.        |
| `microphone_blocked`, `microphone_missing`, `microphone_unavailable`, `recording_interrupted` | the recorder's messages in Playform's catalogue (`screens.app.input.*`)                        |
| a rethrown bug                                                                                | the generic error message; the error reporter receives it                                      |

### 3.5 Record, convert, send — the browser side

```ts
import { toCanonicalWav, BrowserAudioError } from "@/platform/voice/browser-audio";
import {
  acquireMicrophone,
  pickRecorderType,
  startRecording,
} from "@/platform/voice/browser-recorder";

const mimeType = pickRecorderType(); // null: "needs a newer browser"
if (mimeType) {
  const stream = await acquireMicrophone(); // rejects with a microphone code
  const rec = startRecording(stream, {
    mimeType,
    maxSeconds: 15,
    onTick: (s) => show(s),
  });
  const blob = await rec.result; // rejects "recording_interrupted"
  try {
    const { wav } = await toCanonicalWav(blob, {
      source: "recording",
      minSeconds: 10,
      maxSeconds: 15,
    });
    const form = new FormData();
    form.append("audio", wav.toBlob(), "recording.wav");
    await fetch("/api/identify", {
      method: "POST",
      body: form,
      headers: { "x-csrf-token": token },
    });
  } catch (e) {
    if (e instanceof BrowserAudioError) explain(e.code);
    else throw e;
  }
}
```

### 3.6 How it is proved

- Jest, in both repositories: the check's property test over 27 generators of valid and malformed
  files, the forgeries, the limits; the converter's every step with fakes; the recorder with a
  fake clock; an import guard; the test audio's checksums.
- `e2e/audio/` in platform-foundation: the shipped modules in real engines against
  `e2e/audio/expect.json` — Chromium on Linux, and Chromium, Firefox, WebKit and real Safari on
  macOS (`.github/workflows/browser-audio.yml`). Every result names the step that ended it and
  what the length probe answered; every compressed upload runs both with no declared type and
  typed as a picker types it; and for ten files the run reports what a bare media element does
  with them, so a refusal is never ambiguous. Run it locally with
  `npx playwright test -c e2e/audio/playwright.config.ts --project=chromium`; on a Mac,
  `node e2e/audio/safari-check.mjs --out <directory>` after `safaridriver --enable`.

### 3.7 Sending it (TASK-235)

- **A recording** (Music): `toCanonicalWav(blob, { source: "recording", minSeconds, maxSeconds })` —
  trimmed to `maxSeconds`, never refused for length — then a multipart field `audio`
  (`recording.wav`, `audio/wav`) to `/api/identify`. The recorder stops by itself at
  `min(song_id.max_duration_seconds, 15)`; the page receives both limits from the server.
- **A picked file**: `toCanonicalWav(file, { source: "upload", minSeconds: 0.5, maxSeconds: 60,
maxInputBytes: 25 MB })`, then a multipart field `file` named as the person picked it (e.g. `Voice
memo.m4a`) with the type `audio/wav`. The server decides nothing from the name. When the
  deployment's converter converts arbitrary audio (`server_audio_conversion`), the original bytes go
  with their real type instead.
- **The API** (`/api/transcribe`): JSON `{ audioBase64, format?: "wav", languageCode?, autoDetect?
}` — `audioBase64` at most 4 194 304 characters (3 MiB decoded; 413 `audio.too_large` past it,
  R3); any other key is refused 400.

## 4. The interface

```ts
type SourceAudioFormat = "wav" | "webm" | "ogg" | "mp4" | "mp3" | "flac";
interface AudioConverterCapabilities {
  readonly convertsArbitraryAudio: boolean;
}
interface ConversionRequest {
  audio: Uint8Array;
  sourceFormat: SourceAudioFormat;
  limits: AudioLimits; // validated: finite, 0 < min ≤ max, maxBytes ≤ 4 MiB
  requestId: string;
  signal: AbortSignal;
  deadline: number; // the same deadline as performance.now() + ms; in-process ignore it
}
interface ConversionResult {
  audio: CanonicalWav; // genuine, within the limits
  converted: boolean; // true: decoded from another format; false: was canonical already
  estimatedCostUsd: number; // this call's cost outside the process; 0 in-process; logged only
}
interface AudioFormatConverter {
  readonly capabilities: AudioConverterCapabilities;
  accepts(format: SourceAudioFormat): boolean;
  convert(request: ConversionRequest): Promise<ConversionResult>; // throws AudioConversionError only
}
```

`platform/voice/audio-format-types.ts`. An instance has no id: nothing outside the registry can
branch on which implementation runs. Latency is measured by the platform's wrapper, not reported.
The wrapper (`platform/voice/audio-converters.ts`) also refuses a result that is not a genuine
`CanonicalWav`, lies outside the limits or has a cost that is not a finite number ≥ 0, and turns any
thrown error that is not an `AudioConversionError` into `misconfigured` (logged by its class name
only).

**Deadlines and aborts (R2).** `request.signal` aborts at the route's deadline. An implementation
should stop work when it aborts and may throw anything for it (`signal.throwIfAborted()` throws the
signal's `TimeoutError`): the wrapper reports an aborted signal, an `AbortError` or a `TimeoutError`
as `timeout` — never as `misconfigured` — and does not wait for an implementation that ignores both:
it races the signal and `request.deadline` and answers `timeout` when either passes. An
`AudioConversionError` whose code is not one of the eight below is `misconfigured` (the constructor
checks it). **What each code means and what the person sees:**

| Code                 | HTTP | API code                                                                    | The person reads                                                                           |
| -------------------- | ---- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `unsupported_format` | 415  | `audio.unsupported_format`                                                  | This audio format isn't accepted here.                                                     |
| `invalid_audio`      | 422  | `audio.invalid`                                                             | This audio couldn't be read. It may be damaged or in a format your browser can't open.     |
| `too_large`          | 413  | `audio.too_large` {maxMb}                                                   | This audio is too large. The limit is {maxMb} MB.                                          |
| `too_short`          | 422  | `audio.too_short` {minSeconds}                                              | This audio is too short. It must be at least {minSeconds} seconds long.                    |
| `too_long`           | 422  | `audio.too_long` {maxSeconds}                                               | This audio is longer than {maxSeconds} seconds. Use a shorter clip.                        |
| `unavailable`        | 503  | `audio.converter_unavailable` (Retry-After when known)                      | Audio can't be processed right now. Please try again in a minute.                          |
| `timeout`            | 504  | `audio.timeout` (the route's deadline, R3; or the provider's own timer, R4) | This took too long, so it was stopped. Please try again, ideally on a stronger connection. |
| `misconfigured`      | 503  | `audio.converter_unavailable`, and an operator alert                        | the same                                                                                   |

One mapping does this for every route: `respondToConversionError`
(`platform/voice/audio-request.ts`).

**The one direct provider call outside this path.** `scripts/check-model-ids.mjs` (the CI check that
the model names the platform uses still exist) posts one second of synthetic silence straight to
Speech-to-Text. It is never a person's audio and no request reaches it; the guard allows it by path
with that reason.

## 5. The capability flag, and what the person is offered

`convertsArbitraryAudio` is the only thing the app reads about the implementation: `false` → the
browser converts (uploads and recordings); `true` → the browser sends uploads untouched (recordings
are still converted and trimmed). Clients learn it from `GET /api/features`
(`server_audio_conversion`, booleans only).

**Availability follows configuration, not liveness.** The page's offer, `GET /api/features` and the
routes' gate (`requireFeature`) all read the same feature checks:

- `music_identification` — ACRCloud configured (`SONG_ID_PROVIDER=acrcloud` and its three settings)
  and the converter configured. In local and CI runs (`DEPLOYMENT_HOST` `local` or `ci`) the mock
  identifier offers it as a preview: the pill reads "Sample results".
- `audio_upload` — speech-to-text usable (Google with `GOOGLE_API_KEY`; the mock only in local and
  CI runs) and the converter configured. `/api/extract`'s audio branch and `/api/transcribe` are
  both gated on it.
- `server_audio_conversion` — the converter is configured and declares `convertsArbitraryAudio`.

A configured converter that is down still offers the features; the person is told
`audio.converter_unavailable` at use, readiness turns red and the operator is alerted. Stored Music
limits that are unusable (chapter 7) leave Music offered; a tap says "Audio can't be processed right
now" without opening the microphone, the route answers 503, and readiness's `song-limits` check is
degraded. **Browser capability is decided in the browser** (`detectAudioSupport`): Music and audio
upload are shown whenever the server offers them, and choosing one on a browser without the
capability says "This needs a newer browser…" — no microphone prompt, nothing sent.

## 6. The default: passthrough

`platform/voice/passthrough-converter.ts`: capabilities `{ convertsArbitraryAudio: false }`;
`accepts(f)` is `f === "wav"`; `convert` refuses any other format `unsupported_format`, checks the
bytes with `checkCanonicalWav` (chapter 2.2) and returns them unchanged (`converted: false`, cost
0). Unusable limits are `misconfigured`. It reaches nothing outside the process, so its readiness is
"local". `AUDIO_CONVERTER` unset selects it.

## 7. Settings, checked at build and at boot

`checkAudioConverterSettings(env)` (`platform/voice/audio-converter-settings.ts`) names every
problem, never a value except `AUDIO_CONVERTER`'s own:

1. `AUDIO_CONVERTER` unset (→ `passthrough`) or one of the registry's ids. Anything else — the two
   retired values included (the upgrade guide names them) — is refused, naming the accepted ids.
2. Any `AUDIO_CONVERTER_*` setting the selected implementation does not list in its `settings` is
   refused ("… is set, but the selected audio converter (passthrough) does not use it — remove it").
   No implementation in this version reads `AUDIO_CONVERTER_URL` or `AUDIO_CONVERTER_KEY`.
3. The selected implementation's own `configurationProblems(env)`.

`STT_PROVIDER=mock` outside local and CI runs is refused the same way (`checkSpeechSettings`).

**At build.** `package.json` runs `prebuild` before `build`: `node --import ./scripts/run-ts.mjs
scripts/check-build-settings.ts`. A problem stops the build with each named; on a host that builds
from the repository (Vercel's default Build Command is `npm run build`) the new deployment is marked
failed and **the one serving keeps serving**. `scripts/run-ts.mjs` loads the repository's TypeScript
in plain Node (module customization hooks and the repository's own `typescript`), so the check needs
nothing from Next.

**At boot.** The same functions are each module slot's `settingsProblems`; the environment contract
adds them to its violations, so in the production context the boot refuses (a container whose
environment differs from its build's), and elsewhere each is a warning.

**The Music limits** (`song_id.min_duration_seconds`, `song_id.max_duration_seconds`, admin
settings) are read and checked by `readSongLimits`: finite, `0 < min ≤ max`, and
`min ≤ min(max, 15)` (a minimum above the 15 s recording would refuse every recording). Unusable →
Music refused at use with 503 and an operator alert naming the key — once per cause and tenant,
again after ten minutes with the count since (the tenant tagged: the limits are tenant-overridable,
and the page reads the same tenant's limits as the route — the tenant its address serves; an address
that serves no tenant is refused by every audio route, and the page then offers neither Music nor
upload, R3). A misconfigured converter is one fault for the deployment: one alert per ten minutes,
tagged with the tenants it failed (R3). Upload limits are fixed: 0.5 s to 60 s (Google
Speech-to-Text's synchronous limit), 4 MiB of WAV, 25 MB picked.

## 8. An in-process implementation

Register it in **`platform/modules/app-audio-converters.ts`** — your copy is excluded from the
platform sync, so a sync never overwrites it:

```ts
import type { AudioConverterDescriptor } from "@/platform/voice/audio-converters";
import { MyConverter } from "@/lib/my-converter"; // implements AudioFormatConverter

export const APP_AUDIO_CONVERTERS: readonly AudioConverterDescriptor[] = [
  {
    id: "my-converter", // AUDIO_CONVERTER=my-converter selects it
    module: "lib/my-converter.ts", // the implementation file: imported only here and by kits
    capabilities: { convertsArbitraryAudio: true },
    settings: ["AUDIO_CONVERTER_MY_LIMIT"], // the AUDIO_CONVERTER_* settings it reads
    configurationProblems: (env) =>
      env.AUDIO_CONVERTER_MY_LIMIT ? [] : ["AUDIO_CONVERTER_MY_LIMIT is required"],
    needs: "AUDIO_CONVERTER_MY_LIMIT",
    coverage: "local", // or { probe: "<its readiness probe>" }
    create: (env) => new MyConverter(env),
    kitTarget: async (ctx) => ({
      converter: new MyConverter(ctx.env),
      close: async () => {},
    }),
  },
];
```

- `KitContext` is `{ env, fixtures, signal }`: an explicit environment (never the process's), the
  test audio by file name, an abort signal. `KitTarget` is `{ converter, close() }`.
- The id is lower-case words and appears once across the platform's and yours (checked at load).
- The `module` file must not be a route, a server action or the middleware, and only the registry
  and this seam may import it (`__tests__/audio-one-path-guard.test.ts`).
- Throw only `AudioConversionError`; never return bytes you did not make with `checkCanonicalWav`
  (only a registered implementation may import it).

## 9. Conformance kit 1

`npx jest __tests__/audio-converter-kit.test.ts` runs the kit over every registered implementation
(`__tests__/contract/audio-converter-contract.ts`). An empty list of problems is conformance.

- **Tier A, every implementation:** canonical WAV (1 s, 20 s, the maximum) comes back byte for byte
  with `converted: false`; a WAV with a `LIST` chunk, stereo, 44.1 kHz, float, sizes `0xFFFFFFFF` or
  truncated is `invalid_audio` when `convertsArbitraryAudio` is false — when true, canonical output
  of the decoded length ± 0.05 s or `invalid_audio`, never another code; zero bytes `invalid_audio`;
  over the maximum `too_long` (never a cut result); under the minimum `too_short`; over `maxBytes`
  `too_large`; unusable limits `misconfigured`; `accepts(f)` agrees with what `convert` does for all
  six formats; a WAV-only implementation refuses every other format `unsupported_format`; every
  error an `AudioConversionError`; through the platform's wrapper, a request whose signal has
  aborted ends as `timeout`.
- **Tier B, implementations that convert:** each compressed test file becomes canonical WAV of its
  length ± 0.05 s with its 1234 ± 4 Hz tone and `converted: true`, no tag text from `tagged.webm`;
  `garbage.bin` labelled as each format is `invalid_audio`; `bomb-1h.flac` is `too_long`.
- **Reading a failure:** each line names the case and what came back instead (e.g. "maxSeconds + 1
  s: got a result — expected too_long").
- **The kit proves itself:** tier B passes on a test-only oracle converter, and six broken stubs
  must each fail (accepts a `LIST` chunk; truncates instead of `too_long`; throws a plain `Error`;
  declares false but accepts WebM; reports `converted: true` for identical canonical WAV; a
  converter reporting `converted: false` for WebM).

## 14. Operating it (passthrough)

Nothing remote: no probe, no key, no cost. What to watch: `audio.misconfigured` alerts (unusable
Music limits, or an implementation that returned an unchecked result), readiness's `song-limits`
check, and the deploy smoke's feature expectations (`scripts/deploy-features.app.json` in an app:
each environment's expected `music_identification`, `audio_upload` and `server_audio_conversion` — a
difference fails the smoke). Logs carry `converted`, the length, the latency and the cost of each
conversion, never the audio.

## 15. Sources and credits

- "Web Audio API" (W3C; editors P. Adenot, H. Choi) — decode-time resampling, `OfflineAudioContext`.
- "Multimedia Programming Interface and Data Specifications 1.0" (IBM and Microsoft, 1991) — RIFF/WAVE.
- RFC 9559 "Matroska Media Container Format Specification" (S. Lhomme, M. Bunkus, D. Rice) — the test WebM writer.
- RFC 6716 "Definition of the Opus Audio Codec" (J.-M. Valin, K. Vos, T. Terriberry) and RFC 7845
  "Ogg Encapsulation for the Opus Audio Codec" (T. Terriberry, R. Lee, R. Giles) — the Opus silence
  packet and `OpusHead`.
- "MediaStream Recording" (W3C; M. Casas-Sanchez, J. Barnett, T. Leithead) — `MediaRecorder`.
- "WebDriver" (W3C; S. Stewart, D. Burns) — the Safari check.
- Apple, "Safari 18.4 Release Notes" (31 March 2025) and "Testing with WebDriver in Safari".
- WebKit bugs 301507 (empty Blobs for short timeslices) and 213699; WebKit bug 198015 "Cannot play
  audio created from blob" (reported by jordan.michael.last; analysis by Jer Noble) — why the
  probe's Blob is typed from the file's bytes.
- "MIME Sniffing" (WHATWG; editor Gordon P. Hemsley) — naming a media type from leading bytes; the
  table here is stricter and built from each format's own specification.
- actions/runner-images issue #13668 — the macOS runner's missing audio device.
- Google Cloud, "Introduction to audio encoding for Speech-to-Text" and "Speech-to-Text v1 quotas
  and limits" — LINEAR16 with its rate; about one minute for synchronous recognition.
- ACRCloud, "Identification API" and "Recognize music" — clips under 15 s; 10 s per recognition.
- Node.js documentation, "Module customization hooks" (OpenJS Foundation) — `scripts/run-ts.mjs`.
- Vercel, "Configuring a Build" and "Performing an Instant Rollback on a Deployment" — the build
  command and what a failed build leaves serving.
- PLAN-REVIEW-A/-B and CONFIRM-56f2 (Datankare, 2026-11-17) — the one path, its guards and the
  build-time check.
- BROWSER-AUDIO-REVIEW-A and -B and CONFIRM-56f1 (Datankare, 2026-11-17) — reviewer A's seek
  probe and fuzz generators, reviewer B's gate shape and expectation table, the confirmation
  review's edits.
