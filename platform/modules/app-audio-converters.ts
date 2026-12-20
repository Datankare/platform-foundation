/**
 * platform/modules/app-audio-converters.ts — the app's own audio converters (CONSUMER SEAM,
 * TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.2)
 *
 * An app that converts audio in its own process (or calls its own service) registers each
 * implementation here as an `AudioConverterDescriptor`; the registry
 * (platform/voice/audio-converters.ts) lists the platform's own (passthrough) first, then these,
 * and refuses an id twice. AUDIO_CONVERTER=<id> selects one; kit 1
 * (__tests__/audio-converter-kit.test.ts) runs every one, so an app's implementation is held to the
 * same conformance as the platform's. Each descriptor's `module` names its implementation file,
 * which only this file (and the kits) may import, and which may not be a route
 * (__tests__/audio-one-path-guard.test.ts). docs/AUDIO_CONVERSION.md chapter 8 shows how.
 *
 * Consumer-owned: the platform sync excludes this file, so a sync never overwrites an app's
 * registrations. A composition root (platform/modules/manifest.json): it may import the app's
 * converter modules. Platform Foundation registers none.
 */

import type { AudioConverterDescriptor } from "@/platform/voice/audio-converters";

export const APP_AUDIO_CONVERTERS: readonly AudioConverterDescriptor[] = [];
