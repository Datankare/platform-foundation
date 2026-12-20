# platform/voice — Voice, Song Identification and Audio Conversion

Three product modules share this directory until Sprint 7S moves them apart (ADR-054 D2). Each has
its own public entry and definition, and its own files listed in `platform/modules/manifest.json`;
the lint boundary allows each to import only the modules it declares.

| Module          | Public entry       | Definition                | Depends on                 | Contents                                                         |
| --------------- | ------------------ | ------------------------- | -------------------------- | ---------------------------------------------------------------- |
| `voice`         | `index.ts`         | `voice-module.ts`         | translation, audio-convert | TTS, STT, the voice pipeline, chunker, voices, their probes      |
| `song-id`       | `song-id.ts`       | `song-id-module.ts`       | audio-convert              | Song identification providers, the active provider, its probe    |
| `audio-convert` | `audio-convert.ts` | `audio-convert-module.ts` | —                          | The audio interface, its registry, the settings check, the offer |

Audio in the browser (TASK-234, ADR-061): `canonical-wav.ts` (the canonical WAV and its strict
check), `browser-audio.ts` and `browser-recorder.ts` (converting and recording in the browser) — see
[docs/AUDIO_CONVERSION.md](../../docs/AUDIO_CONVERSION.md).

Import a module through its entry: `@/platform/voice` (voice), `@/platform/voice/song-id`,
`@/platform/voice/audio-convert`. `@/platform/voice` no longer re-exports song identification or
audio conversion.

## Architecture

All operations flow through provider interfaces whose slots the modules declare (registered by the
app at boot — `platform/modules/app-modules.ts`; `platform/providers/registry.ts` installs them like
its own). No direct API calls — swap providers via environment variables. All external HTTP calls
use `fetchWithTimeout` from `@/lib/fetchWithTimeout`.

```
Browser: recording or picked file ──► canonical WAV (browser-audio.ts)
    │  POST /api/identify, /api/extract (audio), /api/transcribe
    ▼
getAudioConverter().convert(...)   the one path (audio-converters.ts; default passthrough:
    │                              the strict canonical-WAV check)
    ▼  CanonicalWav (genuine; requireCanonicalWav at every provider)
    ├──► SongIdentificationProvider (ACRCloud / mock) ──► SongMatch | null
    └──► STTProvider (Google / mock) ──► transcript
```

Every route that receives audio converts it through `AudioFormatConverter` (TASK-235, ADR-061 Part
2): the default, `passthrough`, declares `convertsArbitraryAudio: false`, so the app converts in the
browser and the server checks the 44-byte canonical header. No route checks or converts audio
itself; guards hold that (`__tests__/audio-one-path-guard.test.ts`). The adopter's guide is
[docs/AUDIO_CONVERSION.md](../../docs/AUDIO_CONVERSION.md).

## Canonical Audio Format

**All audio entering the platform is normalized to WAV 16kHz mono 16-bit PCM.**

This is a platform decision, not a provider decision. Benefits:

- Strips container metadata (privacy P3/P12)
- Consistent input to all downstream providers
- Removes device/software identifiers from audio containers

See `canonical-wav.ts` for the canonical format (`CANONICAL`) and `audio-format-types.ts` for the
`AudioFormatConverter` interface.

## Provider Slots (declared by the modules)

| Slot             | Module        | Env Var            | Options                                             | Default     |
| ---------------- | ------------- | ------------------ | --------------------------------------------------- | ----------- |
| `tts`            | voice         | `TTS_PROVIDER`     | google / mock                                       | mock        |
| `stt`            | voice         | `STT_PROVIDER`     | google / mock (local and CI only)                   | google      |
| `songId`         | song-id       | `SONG_ID_PROVIDER` | acrcloud / mock                                     | mock        |
| `audioConverter` | audio-convert | `AUDIO_CONVERTER`  | the registry's ids: passthrough, then the app's own | passthrough |

## Module Files

### Core Types

| File                    | Description                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `types.ts`              | TTSProvider, STTProvider interfaces, VoiceConfig, VoiceMetrics                                     |
| `audio-format-types.ts` | AudioFormatConverter interface, capabilities, ConversionRequest/Result, AudioConversionError       |
| `identify-types.ts`     | SongIdentificationProvider, SongMatch, IdentifyRequest/Result (with P5/P16/P17/P18), IdentifyCache |

### Provider Implementations

| File                       | Provider         | Key detail                                              |
| -------------------------- | ---------------- | ------------------------------------------------------- |
| `google-tts.ts`            | Google Cloud TTS | Neural2/Wavenet voices, auto-chunking                   |
| `google-stt.ts`            | Google Cloud STT | Server-side transcription, 10-language pool             |
| `passthrough-converter.ts` | Passthrough      | The default converter: the strict canonical-WAV check   |
| `acrcloud-identify.ts`     | ACRCloud         | HMAC-SHA1 signed, `fetchWithTimeout`, extracted methods |

### Mocks (for testing)

| File               | Description                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `mock-voice.ts`    | MockTTSProvider, MockSTTProvider (a fixed transcript; harness only) |
| `mock-identify.ts` | MockSongIdentifier — configurable match/no-match, P5/P17/P18 fields |

### Orchestration

| File              | Description                                                     |
| ----------------- | --------------------------------------------------------------- |
| `pipeline.ts`     | VoicePipeline: STT → safety → translate → TTS (P15-P18 agentic) |
| `chunker.ts`      | TTS text chunking (5,000-byte Google limit)                     |
| `voices.ts`       | Voice configs for 10 languages                                  |
| `health-probe.ts` | Health checks for translation, TTS, STT (voice)                 |

### Song identification (song-id)

| File                  | Description                                                                |
| --------------------- | -------------------------------------------------------------------------- |
| `song-id-provider.ts` | The active provider (`getSongIdProvider` / `setSongIdProvider`)            |
| `song-id-health.ts`   | `checkSongIdHealth`, `SongIdHealthProbeAdapter` (registered by the module) |

### Audio conversion (audio-convert)

| File                          | Description                                                               |
| ----------------------------- | ------------------------------------------------------------------------- |
| `audio-converters.ts`         | The registry, the checked wrapper and `getAudioConverter` (the one path)  |
| `audio-converter-settings.ts` | The settings check the build and the boot run; the offer's converter half |
| `audio-request.ts`            | What the audio routes share: MIME → format, the error mapping, limits     |
| `audio-offer.ts`              | What the page offers (Music, upload), from the feature registry           |

## Song Identification

### How It Works

1. The browser records up to 15 s (`browser-recorder.ts`) and converts it to canonical WAV
   (`browser-audio.ts`)
2. The route converts it through `getAudioConverter()` (passthrough: the strict check)
3. `SongIdentificationProvider` sends at most 15 s of it to ACRCloud
4. Returns `SongMatch` (title, artist, album, confidence) or `null`

### Privacy Controls

- Audio exists in memory only during request lifecycle
- Metadata stripped during canonical conversion (P3/P12)
- 15-second max clip enforced in provider
- Explicit user consent required (tap "Identify")
- Audit logs: who, when, result — **never** audio content
- ACRCloud receives only canonical WAV, no user/session/device info

### Rate Limiting (P13)

`SONG_IDENTIFY_RULE` (`identify-types.ts`, exported by `@/platform/voice/song-id`): 10 identifications per user per hour, registered by the song-id module (it was `DEFAULT_RULES.SONG_IDENTIFY` in the core until ADR-054). The consumer's identification route enforces it with `enforceRateLimit(request, SONG_IDENTIFY_RULE, { actorId })` (ADR-052).

### Cost Tracking (P5)

Every `IdentifyResult` includes `estimatedCostUsd` (~$0.01 on ACRCloud paid tier, $0 for mock).

### Agentic Support (P15-P18)

- P15: `actorType`/`actorId`/`onBehalfOf` on `IdentifyRequest`
- P16: `IdentifyCache` interface for fingerprint dedup
- P17: `IDENTIFY_INTENT = "inform"` constant in every result
- P18: `trajectoryId`/`stepIndex` passed through request → result

## Audio Format Conversion

### The default: passthrough

`AUDIO_CONVERTER` unset selects `passthrough`: it converts nothing and refuses anything that is not
canonical WAV (`unsupported_format`, `invalid_audio`, `too_long` …). The browser converts. An app
may register its own implementation in `platform/modules/app-audio-converters.ts`; kit 1
(`__tests__/audio-converter-kit.test.ts`) holds it to the same contract. No converter in this
release reads `AUDIO_CONVERTER_URL` or `AUDIO_CONVERTER_KEY`, so both are refused when set (at build
and boot).

## Voice Pipeline

End-to-end chain with agentic context (P15-P18):

| Step      | Intent (P17) | Description                       |
| --------- | ------------ | --------------------------------- |
| STT       | inform       | Transcribe audio to text          |
| Safety    | checkpoint   | Screen content before translation |
| Translate | propose      | Translate to target language      |
| TTS       | commit       | Synthesize translated audio       |

See `pipeline.ts` and ADR-019 for full architecture.

## Health Probes

| Probe       | Function                   | Module  | Notes                                           |
| ----------- | -------------------------- | ------- | ----------------------------------------------- |
| Translation | `checkTranslationHealth()` | voice   | Translates known phrase                         |
| TTS         | `checkTTSHealth()`         | voice   | Synthesizes short phrase                        |
| STT         | `checkSTTHealth()`         | voice   | Sends 1 s of canonical silence                  |
| Song ID     | `checkSongIdHealth()`      | song-id | Sends 5 s of canonical silence                  |
| Song limits | `createSongLimitsProbe()`  | song-id | Stored Music limits usable (degraded otherwise) |

All probes distinguish connectivity errors (unhealthy) from validation errors (healthy — provider is reachable) through the core's `probeResponsive` (`platform/observability/provider-health.ts`). The song-id module registers its probe for `/api/health` (`healthProbes` in its definition), cached for 15 minutes because each check is a billable identify call (audit X-13).

## ADRs

- **ADR-019** — Voice Pipeline Architecture
- **ADR-020** — Song Identification Architecture
- **ADR-054** — The foundation core and optional product modules
- **ADR-061** — Audio in the browser (Part 1) and audio through one interface (Part 2)

## GenAI Principles

All voice module code maps to the 18 GenAI principles documented in `GENAI_MANIFESTO.md`. Every sprint begins with a complete 18-principle mapping table verified before any code is written (L12).
