# ADR-061: Audio in the Browser — One Strictly Checked WAV

Status: Part 1 Accepted (2026-11-17, batch 56f-1, TASK-234; §5 added 2026-11-18 from the first run
on the owner's Mac, §6 from the second). Part 2 Accepted (2026-11-21, batch 56f-2, TASK-235).
Decision maker: Raman Sud — the decisions marked **Owner's decision** were his, on the dates given.
Part 3 is appended by the batch that builds it.
Related: ADR-054 (the audio-convert module), ADR-055 (deploy anywhere); `docs/AUDIO_CONVERSION.md` (the adopter's guide); `platform/voice/canonical-wav.ts`, `platform/voice/browser-audio.ts`, `platform/voice/browser-recorder.ts`; `e2e/audio/` and `.github/workflows/browser-audio.yml` (platform-foundation's cross-browser gate).

---

## Part 1 — the browser module, the strict check, the test audio and the cross-browser gate (2026-11-17)

### 1. Context

Music mode records 10–15 seconds from the microphone and asks a song-identification service which song it is; "Upload a file" sends a voice memo to speech-to-text. Both services need plain audio. Browsers record compressed audio (WebM/Opus in Chrome, Edge, Firefox and Safari 18.4+; MP4/AAC in older Safari), and a person may upload an iPhone voice memo (`.m4a`, AAC) or an MP3. The hosted converter the platform used was lost with an old cloud account.

**Owner's decision (2026-11-17 18:02):** the browser turns audio into one plain format, and the server only checks that format strictly. No server parses compressed, possibly hostile media; nothing is hosted. Only the owner's own web app sends audio. The interface stays one documented abstraction so an adopter can plug in their own service (Parts 2 and 3).

### 2. Decisions

**D1 — One canonical format.** 16 000 samples a second, one channel, 16-bit PCM, in a WAV with exactly the 44-byte header and no other chunk: `RIFF` · size = length − 8 · `WAVE` · `fmt ` · 16 · format 1 · 1 channel · 16 000 · 32 000 · 2 · 16 · `data` · size = length − 44 · even. The check compares the 44 header bytes with the header computed for the input's length, byte for byte: that one comparison covers every field, both sizes and "no other chunk" (no RF64, no extensible format, no `LIST`, no lies about sizes).

**D2 — `CanonicalWav` is a class, so the guarantee holds at run time.** Only two functions make one: `checkCanonicalWav` (server) and `encodeCanonicalPcm` (browser; a guard lets only `browser-audio.ts` import it). The constructor needs a module-private symbol; the bytes live in an ES-private field and leave only as copies; the object, the class and its prototype are frozen. A provider calls `requireCanonicalWav` at its boundary: a JSON body, raw bytes cast to the type, `Object.create`, `setPrototypeOf`, a `Proxy`, `structuredClone`, a subclass or a guessed `Symbol.for` all throw `TypeError` there. Two forms produce genuine objects and no run-time check can tell them apart — a route calling `checkCanonicalWav` itself, and silence sent to a paid provider — so Part 2 closes them with import guards.

**D3 — Limits fail closed and loudly.** A check's limits must be finite numbers (`maxBytes` an integer in (44, 4 MiB], `0 < minSeconds ≤ maxSeconds`); anything else throws `AudioLimitsError` (`misconfigured`), never passes. (Before this design a `NaN` maximum accepted a 200-second file.) The converter's own options are checked the same way.

**D4 — An upload's declared length is checked before it is decoded.** First the file's container is named from its first 16 bytes — WAV, MP3, FLAC, Ogg, WebM/Matroska or MP4/M4A, exactly the formats claimed; anything else is refused (`undecodable`) before a media element or the decoder sees it. The type a Blob declares is never used: a picked file can arrive with no type or a wrong one (drag and drop, some pickers, a renamed file), a declared type never widens what is accepted, and the media element below is given a Blob typed from the bytes (§5 says why it needs one). Then the browser reads the container's duration with `<audio preload="metadata">`; a duration-less file (a recorder's WebM reports `Infinity`) is made to seek far past its end, and the engine finds the real end without decoding the audio. A file whose length is not known within the budget (3 s) is refused (`unmeasurable`), never decoded; one longer than the limit plus 1 s is refused (`too_long`). A 1.1 MB WebM holding 30 minutes is refused with zero decode calls in every engine (as `too_long` in Chromium and Firefox; WebKit and Safari refuse that generated file as `undecodable`, also before decoding — §5, §6). **Not bounded before decoding, stated honestly** (CODE-REVIEW-A RA-1, -B RB-19): (1) a file whose container **lies** about its length — a FLAC STREAMINFO, an MP4 `mvhd`/`mdhd`, a WebM `Duration` or an MP3 Xing/VBRI count that declares less than the stream holds — passes the check on its declared length and reaches the one decode. The rule that holds in every engine: **such a file never yields more audio than the limits allow, and what an engine decodes of it is either refused or no longer than the file declared.** What the decode does is the engine's: one that reads the whole stream decodes it whole, and the file is then refused (`too_long` from the decoded length, or `out_of_memory`), but only after the decode has used memory in proportion to its real length, whose only ceiling is the 25 MiB pick limit times the codec's compression (a low-bitrate file can hold hours: gigabytes of samples); one that reads only the declared length converts that much and nothing more. `decodeAudioData` cannot be stopped part-way, so nothing tighter can be enforced without parsing the container, which this design refuses to do. The gate has a generated fixture for it (`lying-length.flac`: 575 s of silence declaring 10 s, with a limit of 60 s, so a whole decode can only end refused), and its cell says exactly what each engine does, as seen in run `b56f1r3-mac-pf-1` (§6): Chromium decodes it whole and it is refused `too_long`; Firefox's decoder refuses the file (`undecodable`, at the decode); WebKit and Safari decode exactly the declared 10 s and it converts — a cell (`bounded-by-declared-length`) that fails on any decoded or converted length beyond the declared one. (2) a file's channel count and sample rate (learning them would mean parsing the container); a 61-second file with many channels at a high rate still decodes. Both cost only the tab of the person who picked the file; a `RangeError` becomes `out_of_memory`, a killed renderer shows the browser's own page.

**D5 — A recording is trimmed to its limit, never refused for length.** A browser's recording can decode a little longer than the timer that stopped it (encoder priming, whole frames): the design's first measurement of a Safari AAC recording was 23 ms over, and Safari 26.6.2's own recordings of a 4 s timer decoded 4.0075 s (WebM/Opus) and 4.009 s (MP4/AAC) in the second Mac run. A recording is cut to `maxSeconds`. An upload may be 0.25 s over (AAC priming and padding) and is then cut; more is `too_long`. The one minimum check is on the decoded length.

**D6 — Decide by capability, never by the browser's name.** `detectAudioSupport()` asks: can a 16 kHz `OfflineAudioContext` be made; does `MediaRecorder` record one of the recorder types; is there a microphone API; can the `<audio>` element play each accepted upload format. **Owner's decision D-3 (2026-11-17, default built):** Safari older than 18.4 is **not claimed** — the recorder types are WebM/Opus then Ogg/Opus (never `audio/mp4`, the only type older Safari records, whose recordings nothing proves decodable), and uploads need all seven formats, so Safari 14.1–18.3 gets "This needs a newer browser" for the audio features only. The switch is one constant (`AUDIO_DECISIONS.claimSafariBefore18_4` in `canonical-wav.ts`) whose whole effect is `audioTypesFor()` beside it. **D-1** (Music clip 15 s) and **D-7** (largest picked file 25 MiB, separate from the server's 4 MiB cap on the converted WAV) are constants there too.

**D7 — The recorder core is shared.** `browser-recorder.ts` starts `MediaRecorder` with no timeslice (one Blob at stop; immune to WebKit bug 301507's empty Blobs), keeps the recorder's MIME type, stops once at the limit (an injectable clock, so tests use no wall clock), and turns a track ending, a recorder error or a hidden page into `recording_interrupted` — never a partial send. Part 2's hook is a thin wrapper around it, so the cross-browser gate exercises the shipped recorder.

**D8 — The work yields without timers.** Encoding works one second (16 000 samples) per slice and yields through a `MessageChannel`, which browsers do not clamp in a hidden tab as they clamp timers.

**D9 — Test audio is generated, checked and never passes through a storage that rewrites media.** Every WAV, the duration-less WebM files and the damaged input are made in code (`__tests__/fixtures/audio/generate.ts`); only files that need an encoder are committed, made by `scripts/make-audio-fixtures.mjs` with ffmpeg in bit-exact mode (the same build gives the same bytes), and the two recordings real Safari 26.6.2 made in the first Mac run (they cannot be made again, so the script carries their names, sizes and SHA-256 and writes their rows; every engine must convert them). `SHA256SUMS` lists all fourteen; `__tests__/audio-fixtures-integrity.test.ts` fails on a changed byte, an unlisted or missing file, the bytes `c2pa`/`jumb` in a media file, or audio tracked elsewhere. (A storage used while this was designed had added signed C2PA manifests to 9 of 15 audio files; decoders skip such boxes, so nothing else noticed.) The old `test-fixtures/audio/` is removed: every file carried a `LIST` chunk the check refuses, nothing read them, and one was a clip of a commercial recording.

**D10 — The gate runs in real engines, against a committed table.** `e2e/audio/expect.json` states, per engine (Chromium, Firefox, WebKit, real Safari), what each case must do; every cell is asserted, a refusal names the step of the product that refused it and must come with zero decode calls (except a file that reaches its one decode: the lying-length file, and a file within a second of the limit), and every compressed upload is converted twice — as a Blob with no type and as a picker types it — with the same cell for both. **What has been observed** (§5): the Chromium column here, in Linux CI and on macOS; the Firefox column on macOS; the WebKit and Safari columns on macOS in two runs — the second (§6) observed every cell §5 had predicted. The table's own "about" text says which cells are first tested by the next run (one new case and the new cell's assertion). platform-foundation's `browser-audio.yml` runs Chromium on Linux and Chromium, Firefox, WebKit and real Safari (`safaridriver`, a WebDriver element click as the gesture) on macOS; the owner's Mac runs the same before the first push. A macOS runner without an audio device fails as such ("audio clock not running"), never as a table mismatch. Playform runs no browser job (the modules are byte-identical); timings are logged, never asserted.

### 3. Consequences

- Nothing in the app calls these modules yet (Part 2 wires them); `__tests__/reachable-modules.test.ts` lists them as shipped ahead of their callers, and the entries fail the moment Part 2 reaches them.
- Supported browsers for the audio features: current Chrome, Edge and Firefox; Safari 18.4 or later on macOS 15.4 or later and iOS/iPadOS 18.4 or later. Firefox on a Linux without system AAC decoders cannot open `.m4a` and is told so.
- A different ffmpeg build may make different fixture bytes: the files are made again, `SHA256SUMS` changes in the same commit, a visible, reviewed change.

### 4. Sources and credits (Part 1 as first built)

"Web Audio API" (W3C; editors P. Adenot, H. Choi) — decode-time resampling and `OfflineAudioContext`. "Multimedia Programming Interface and Data Specifications 1.0" (IBM and Microsoft, 1991) — RIFF/WAVE. RFC 9559 "Matroska Media Container Format Specification" (S. Lhomme, M. Bunkus, D. Rice) — the test WebM writer. RFC 6716 "Definition of the Opus Audio Codec" (J.-M. Valin, K. Vos, T. Terriberry) and RFC 7845 "Ogg Encapsulation for the Opus Audio Codec" (T. Terriberry, R. Lee, R. Giles) — the Opus silence packet and `OpusHead`. "MediaStream Recording" (W3C; M. Casas-Sanchez, J. Barnett, T. Leithead) — `MediaRecorder`. "WebDriver" (W3C; S. Stewart, D. Burns) — the Safari check's protocol. Apple, "Safari 18.4 Release Notes" (31 March 2025) and "Testing with WebDriver in Safari". WebKit bugs 301507 and 213699. actions/runner-images issue #13668 — the macOS runner's missing audio device. BROWSER-AUDIO-REVIEW-A and -B and CONFIRM-56f1 (Datankare, 2026-11-17) — reviewer A's seek probe and fuzz generators, reviewer B's gate shape and expectation table, the confirmation review's twelve edits.

### 5. What the first Mac run showed, and what changed (2026-11-18)

Run `b56f1-mac-1` on the owner's Mac (Apple silicon; Playwright's Chromium 156, Firefox 157 and WebKit 27.2, and real Safari 26.6.2) tested the first build. Chromium and Firefox held every cell. WebKit and Safari differed in five ways. Neither WebKit nor Safari can be run where this was built (a Linux container; Playwright's WebKit for Linux uses another media stack and would prove nothing about Apple's), so each cause below is marked **proven** or **hypothesis**.

| #   | Observed in WebKit 27.2 and Safari 26.6.2                                                                                                 | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | What changed                                                                                                                                                                                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | AAC in fragmented MP4 decodes 6–25 ms **shorter** than nominal (2.9939 s, 19.9909 s, 59.9757 s; Chromium and Firefox: about 23 ms longer) | An engine fact, measured. Consistent with dropping the encoder's priming samples and ending on a whole frame; that explanation is **not proven**                                                                                                                                                                                                                                                                                                                                                                                            | The two exact-length cases allow 0.05 s in those two engines only (`withinFor`), with the measurements as the reason                                                                                                                                                                        |
| 2   | The 60 s file with a limit of 59 s was refused `too_long` after **one** decode, not before                                                | **Proven** from the numbers: the media element reported 59.98 s, inside the probe's 1 s tolerance (D4), and the decoded length was over the 0.25 s tolerance (D5)                                                                                                                                                                                                                                                                                                                                                                           | Cell: "refused after decoding: `too_long`" in those engines. The product is unchanged: a file within a second of the limit may cost one bounded decode                                                                                                                                      |
| 3   | The two generated duration-less WebM files ended `undecodable`, no decode, 2–4 ms                                                         | The refusal came from the probe's media element (**proven**: with no decode call, that code has no other source). Why the element refuses them is a **hypothesis**: this generated file's form, or duration-less WebM as such. The type is unlikely to be the cause (`tone.webm` was read under the same `application/octet-stream`), but that is not proven either                                                                                                                                                                         | Cells: "refused `undecodable` at the probe" — the first run's outcome carried over, and a prediction, because the element is now told `audio/webm`. The gate now reports the element's error code and events for these files and for Safari's own duration-less recording, which decides it |
| 4   | `tone.mp3` (both) and the three FLAC files (Safari only) ended `undecodable`, no decode, 2–3 ms                                           | **Proven:** the refusal came from the probe's media element; the gate fetched its files and `fetch` put the server's `application/octet-stream` on each Blob, so the element was told that type; Chromium and Firefox recognise every format regardless; Safari says it plays `audio/mpeg` and `audio/flac` when asked. **Hypothesis** (from WebKit bug 198015: the engine "can't determine the type of the file in the absence of a Content-Type"): told the right type, the element reads these files, and `decodeAudioData` decodes them | **Product:** the container is named from the bytes and the probe's Blob typed from it (D4). **Gate:** a Blob with no type and a typed one, both asserted. The cells predict "decodes" (and "refused `too_long` at the probe" for the hour-long FLAC)                                        |
| 5   | Safari records both `audio/webm; codecs=opus` and `audio/mp4; codecs=mp4a.40.2`                                                           | An engine fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Asserted per engine (`recordedAs`); both recordings are committed test files every engine must convert (D9)                                                                                                                                                                                 |

**This was partly the test's own doing and partly a real weakness.** A file picked through the file chooser usually carries its type, so the gate's `application/octet-stream` exaggerated the failure; but a picked file can also arrive with no type or a wrong one, and then a person's MP3 would have been called damaged in Safari. The product no longer depends on the declared type at all.

**So that one more run decides every hypothesis**, each result now names the step that ended it (input, container, probe, decode, length) and what the probe answered (known through the metadata or the seek probe; no answer; or unreadable, with the media element's error code and whether the metadata had arrived), and for eight files the run reports what a bare media element does with the file untyped, typed `application/octet-stream` as in the first run, and typed correctly, plus whether `decodeAudioData` alone decodes it.

**If a claimed format still cannot be converted in Safari after this** (row 4's hypothesis false, or row 3 true of every duration-less WebM), the format is not silently dropped: it is the owner's decision between supporting it another way and stating it unsupported in Safari, and `detectAudioSupport()` with `audioTypesFor()` stays the one place that decision is made.

### 6. What the second Mac run showed (2026-11-18)

Run `b56f1r3-mac-pf-1` on the owner's Mac (the same machine and browsers; tree `869f978a6109`, the build §5 describes) ran every case in all four engines. Chromium held every cell. Firefox, WebKit and Safari held every cell but one case, `lying-length.flac`. Nothing below is a prediction: each line is what that run recorded.

**§5's predictions, now observed.**

| §5 row | Predicted                                                                               | Observed in the second run                                                                                                                                                                                                                                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4      | Told the right type, WebKit and Safari read MP3 and FLAC                                | **Held.** With the container named from the bytes, both convert `tone.mp3`, `tone.flac` and `wide-8ch-192k.flac`, and refuse the hour-long FLAC as `too_long` at the probe with no decode. The bare media element still fails on MP3 (both) and FLAC (Safari) when told nothing or `application/octet-stream` (error 4) and reads them when told the type: the cause §5 named |
| 3      | The generated duration-less WebM files stay refused at the probe                        | **Held, and the type is not the cause.** Both are refused `undecodable` at the probe, no decode: the media element raises error 4 (source not supported) before the metadata arrives, the same whether it is told `audio/webm`, `application/octet-stream` or nothing — while `decodeAudioData` alone decodes the 3 s one                                                     |
| 3      | Whether that is this generated form or every duration-less WebM                         | **This form, not every such file.** In the same run the product's probe **measured** Safari's own duration-less recording in WebKit and Safari (4.0025 s, through the seek probe, told `audio/webm`) and `decodeAudioData` decoded it (4.01 s). Why the generated form is refused is not known                                                                                |
| —      | Typed and untyped runs agree; all engines convert Safari's two recordings; `recordedAs` | **Held** in all four engines                                                                                                                                                                                                                                                                                                                                                  |

**The file that lies about its length (D4), engine by engine.** `lying-length.flac` declares 10 s and holds 575 s; the case's limit is 60 s.

| Engine              | Observed                                                                                      | Why it is safe                                                                                                                                                                                                | The cell                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Chromium 156        | Probe 10 s; decoded whole (one decode); refused `too_long` at the length check                | A refusal. The decoded length (575 s) is over the limit, so the check that runs after every decode refuses it; the cost is the picking person's memory for one decode (D4)                                    | refused after decoding: `too_long` or `out_of_memory`                                              |
| Firefox 157         | Probe 10 s; one decode call; refused `undecodable` at the decode, in about 0.1 s              | A refusal. Firefox's decoder rejects the file itself (the reason is its own; the next run records its error text)                                                                                             | refused after decoding: `undecodable`, `too_long` or `out_of_memory` — those codes, no other error |
| WebKit 27.2, Safari | Probe 10.008 s; one decode; **converted**: exactly 10 s decoded, all of it the file's silence | The engine decodes only the length the container declares, and that length had already passed the check before decoding (at most the limit + 1 s) and passes the check after it. Nothing beyond it is decoded | `bounded-by-declared-length`: one decode, decoded and converted length the declared 10 s ± 0.05 s  |

The last cell is where the safety would be lost silently, so it asserts the bound instead of trusting it: a conversion is accepted for this case only when the **decoded** length (before any trim) and the converted length are within 0.05 s of the declared 10 s and not over the limit, after exactly one decode with the length known from the probe first. Anything longer fails; a result with no length fails. Were WebKit to start reading the whole stream, the product would refuse the file (575 s is over every limit), the cell would fail as "refused", and the table would be changed with the run that shows it. What a person meets in Safari: a file whose header states less than it holds is converted up to the stated length — the rest is not sent. (No such file is known outside this test.)

**What a person meets with a WebM that states no length.** In Safari, a picked WebM file that has no stated length **may** be refused with the "This audio couldn't be read" message (`undecodable`): the two files this repository generates are, every time. It is not every such file — the WebM Safari's own recorder writes is measured — and which files are refused is not known beyond those two facts. Chromium and Firefox measure all of them. **Recording in the page is not affected:** a recording is never probed (`toCanonicalWav` runs the container and length steps for `source: "upload"` only; the gate fails a recording that was probed — each recording case and, from this round, each recording made in the page), and in both runs Safari recorded WebM/Opus and the shipped pipeline converted it (4 s, the tone present; the second run's result records that no probe ran).

**Corrections to what was written before this run.** "A recorder's WebM has no duration" is true of Safari's recorder (its file: a Segment and a Cluster of unknown size, no Duration) and not of every browser: the recorder of Chromium 153, examined on Linux while this was written, writes a WebM that states its duration. The gate's own two recordings differ in every run (the second run's SHA-256 values are not the first's); the committed ones are the first run's. §5 row 1's "Chromium and Firefox: about 23 ms longer" is exact for Chromium only: Firefox decoded the three fragmented-MP4 files 24 to 42 ms longer than nominal (the trim still gives the exact length).

**What the third run (`b56f1r4-mac-pf-1`) tests first.** (1) Safari's own WebM recording as an **upload** in Firefox, WebKit and Safari — a new case; its cell ("decodes") is written from the second run's separate observations of the probe and of the decoder on that file. (2) The `bounded-by-declared-length` assertion itself (its values are the second run's). (3) Reported, with no cell: how much each engine's decoder alone makes of the lying file, and what the probe answers for an 80 s duration-less WebM made in code from Safari's own recording (`nodur-80s-safari-form.webm`) — whether the seek probe in WebKit and Safari finds the real end of a long file of a real recorder's form, which the generated files could not show there. **Still open after it, and said so:** why the generated form is refused, and what Safari does with a duration-less WebM written by Firefox's recorder or by another tool. If a claimed kind of file turns out not to be convertible in Safari, it is the owner's decision as §5 says.

Sources added: WebKit Bugzilla 198015, "Cannot play audio created from blob" (reported by jordan.michael.last; analysis by Jer Noble) — read through a page summary, not the page itself. "MIME Sniffing" (WHATWG; editor Gordon P. Hemsley) — the practice of naming a media type from leading bytes; its text could not be fetched while this was written, so the table in `browser-audio.ts` is built from each format's own specification and is stricter.

---

## Part 2 — audio through one interface: the server path, the routes and screens, the guards, and

the old service retired (2026-11-21)

### 7. Context

After Part 1 the browser could make canonical WAV, but nothing used it: Playform's routes still
chose a converter by name (`mock` by default — which sent 100 bytes of silence to the paid
song-identification call), labelled an iPhone `.m4a` as MP3 to Google, and showed Music where it
could not work. Production still named a hosted converter in an AWS account the owner lost in
September 2026.

**Owner's decisions (2026-11-17):** one documented abstraction that the platform itself uses, with
exactly one path; capability read from what an implementation declares; one conformance kit for
every implementation including ours; production settings change only at promotion, each owner step
with a state check first; nothing fails silently; a missed production setting must not take the site
down. D-1 the Music clip 15 s; D-3 Safari before 18.4 not claimed; D-4 keep `/api/transcribe`.

### 8. Decisions

**D5 — One interface, one registry, one door.** `AudioFormatConverter` (capabilities, `accepts`,
`convert` throwing `AudioConversionError` only) in `platform/voice/audio-format-types.ts`.
`platform/voice/audio-converters.ts` lists every implementation an app can select — the platform's
`passthrough` and then the app's own (`platform/modules/app-audio-converters.ts`, excluded from the
platform sync) — and `getAudioConverter()` returns the selected one wrapped: a result that is not a
genuine `CanonicalWav` within the limits, a bad cost or a foreign error becomes `misconfigured`, and
a WAV-only implementation is never handed another format. An instance has no id, so nothing can
branch on which implementation runs. `mock` and the hosted client are deleted, not hidden.

**D6 — Capability, not identity.** The app reads `convertsArbitraryAudio` and nothing else. False
(passthrough): the browser converts. True: uploads go untouched; recordings are always converted.

**D7 — Every provider boundary takes `CanonicalWav`.** `IdentifyRequest.audio`, `STTRequest.audio`,
`PipelineRequest.audio`; each provider calls `requireCanonicalWav`. Song identification sends
`audio.slice(15)` (the header rewritten); Google always receives `LINEAR16` at 16 000 Hz. The
client's word for the length (`duration`) and the encoding fields are gone. Health probes send
`canonicalSilence`, which only the two probes may import. One Google Speech-to-Text client:
Playform's second one is deleted, and the STT slot stores its provider (`getSTTProvider`) — Google
by default, the mock only in local and CI runs.

**D8 — Availability follows configuration.** One set of feature checks answers the page,
`GET /api/features` and `requireFeature`: `music_identification` (ACRCloud configured, or the mock
identifier as a preview in local and CI runs), `audio_upload` (speech-to-text usable),
`server_audio_conversion` (a converting implementation) — each with the converter configured. A
configured service that is down still offers the feature and answers `audio.converter_unavailable`
at use; unusable stored Music limits do the same, with an operator alert and readiness's
`song-limits` degraded.

**D9 — Settings refused at build, and at boot.** One function per module names every problem: an
unknown `AUDIO_CONVERTER`, any `AUDIO_CONVERTER_*` the selection does not read, the mock
speech-to-text on a deployment. npm's `prebuild` runs it in plain Node, so a host that builds from
the repository marks the new deployment failed and keeps serving the old one; the environment
contract runs the same functions at boot (refusing in production — the module slots declare them,
because the core may not import a module, ADR-054 D3).

**D10 — The guards.** `__tests__/audio-one-path-guard.test.ts` (G1–G10, re-exports) and
`__tests__/browser-audio-imports.test.ts` (R3 with `AudioContext`, R5: who may import the browser
modules) hold the one path; each rule has an exact per-repository count, a planted violation and a
clean snippet.

**D11 — The routes, one order.** Sign-in → rate limit → shape (400; 413 when the body is too
large: from its declared Content-Length before a byte is read, or by a counting read that stops at
the limit — R2) → feature (501) → limits → format → convert → the paid quota → provider.
`/api/identify` reads one multipart `audio` part; `/api/extract` chooses its audio branch only from
the declared MIME's essence; `/api/transcribe` takes
`{ audioBase64 ≤ 4 194 304 chars, format?, languageCode?, autoDetect? }` and nothing else, each
value of its type. One 28 s deadline (`maxDuration` 30) covers reading the body, conversion and the
provider, started once per request; when it passes — a body that has not arrived, a conversion or a
provider call that has not finished — or the provider's own timer fires, the answer is 504
`audio.timeout` (R3, R4; `/api/extract`'s
body: `app.extract.timeout`), never a 500. The quota is counted only after the deadline is checked,
and the deadline is checked again immediately before the call is sent: a deadline passed before the
count spends nothing; one that passed during the limiter's round trip gives the unit back
(`RateLimiter.refund`, atomic, at most once) and answers 504 — a refund that fails is logged, still
504 (R5); the count may take only the time left before the deadline and the refund one second (R6);
the deadline is taken at the top of the handler, the count's bound covers its stored rule, the
output screen gets the time left less one second, and the route answers by the deadline plus one
second — 29 s from the handler's start, under `maxDuration` — whatever any step does (R7; exactly
what holds, and the one thing that does not, in AUDIO_CONVERSION.md ch. 1); a call handed to `fetch`
spends its unit. `/api/transcribe`'s raw body may be six times its base64 limit plus 1 KiB (JSON's
six-byte `\uXXXX` escapes); its audio is then held to the limit, 413 past it (R3, R4). A language
tag is used only as given (absent: en-US; sent empty: refused).

### 9. Consequences

- The retired service is **abandoned, not deleted**: it may still run in the lost account, which
  nothing of ours can reach. What is verifiable is that nothing of ours names it: the guard (G7),
  the build and boot checks (no setting can select it or carry its URL or key), the owner's Vercel
  steps (O-1 to O-3) and a read-only DNS check that no record names the old host (the owner's
  lost-account housekeeping, outside this repository). No ffmpeg build is built, distributed or run
  by the platform (TASK-125's codec question is moot).
- An app that registers the translation module now also registers audio-convert (its input screen
  converts audio in the browser).
- Not verified here and said so: Vercel's handling of `prebuild` and of a failed build is from its
  documentation (the first dev deploy after O-1 is the first proof); ACRCloud's acceptance of our
  WAV is first proven by the live journey on staging (O-6); Google's acceptance of LINEAR16 at 16
  kHz by every CI run with the speech key.

Sources: Google Cloud, "Introduction to audio encoding for Speech-to-Text" and "Speech-to-Text v1
quotas and limits"; ACRCloud, "Identification API" and "Recognize music"; Node.js documentation,
"Module customization hooks" (OpenJS Foundation); Vercel, "Configuring a Build" and "Performing an
Instant Rollback on a Deployment"; PLAN-REVIEW-A/-B, BROWSER-AUDIO-REVIEW-A/-B and CONFIRM-56f2
(Datankare, 2026-11-17).
