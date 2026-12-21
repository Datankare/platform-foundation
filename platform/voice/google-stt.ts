/**
 * platform/voice/google-stt.ts — Google Cloud Speech-to-Text provider
 *
 * GenAI Principles:
 *   P1  — STT through provider interface, not raw fetch
 *   P2  — Every call instrumented (latency, confidence, language)
 *   P7  — Swappable: set STT_PROVIDER=google
 *
 * Supports auto-detect with multi-language pool (top 6 languages).
 * Normalizes language codes (e.g., zh-CN → zh).
 *
 * @module platform/voice
 */

import type { STTProvider, STTRequest, STTResult } from "./types";
import { CANONICAL, requireCanonicalWav } from "./canonical-wav";
import { AUTO_DETECT_POOL, VOICE_SUPPORTED_CODES } from "./voices";
import { logger, generateRequestId } from "@/lib/logger";
import { sanitizeLanguageCode } from "@/lib/sanitize";
import { fetchWithTimeout } from "@/lib/fetchWithTimeout";
import {
  classifyHttpFailure,
  externalFailure,
  readFailureText,
} from "@/platform/observability/external-failure";
import { getGoogleApiKey } from "@/shared/config/apiKeys";
import { revealSecret } from "@/platform/kernel/secret-reveal";

const STT_URL = "https://speech.googleapis.com/v1/speech:recognize";

export class GoogleSTTProvider implements STTProvider {
  readonly name = "google";

  async transcribe(request: STTRequest): Promise<STTResult> {
    // The boundary (TASK-235): only audio canonical-wav.ts made and checked is sent — raw bytes, a
    // copy or a look-alike throw a TypeError here, before anything leaves the process.
    const audio = requireCanonicalWav(request.audio);
    const requestId = generateRequestId();
    const start = Date.now();
    // Canonical audio is 16-bit PCM at 16 kHz (Google Cloud, "Introduction to audio encoding for
    // Speech-to-Text": LINEAR16 with its sample rate) — always, so nothing is ever mislabelled
    // (CA-2).
    const encoding = "LINEAR16";
    const sampleRate = CANONICAL.sampleRate;
    const languageCode = request.languageCode
      ? sanitizeLanguageCode(request.languageCode)
      : "en-US";
    const autoDetect = request.autoDetect ?? false;

    logger.debug("GoogleSTT.transcribe", {
      requestId,
      encoding,
      sampleRate,
      autoDetect,
      route: "platform/voice",
    });

    const config: Record<string, unknown> = {
      encoding,
      sampleRateHertz: sampleRate,
      languageCode: autoDetect ? "en-US" : languageCode,
      enableAutomaticPunctuation: true,
      model: "latest_long",
      useEnhanced: true,
    };

    if (autoDetect) {
      config.alternativeLanguageCodes = AUTO_DETECT_POOL.filter((l) => l !== "en-US");
    }

    const send = () =>
      fetchWithTimeout(STT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": revealSecret(getGoogleApiKey(), "google.stt.x-goog-api-key"),
        },
        body: JSON.stringify({
          config,
          audio: { content: audio.toBase64() },
        }),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    const res = await send();

    const latencyMs = Date.now() - start;

    if (!res.ok) {
      logger.error("GoogleSTT.transcribe failed", {
        requestId,
        status: res.status,
        latencyMs,
        route: "platform/voice",
      });
      throw externalFailure(
        "google-stt",
        classifyHttpFailure(res.status, { body: await readFailureText(res) }),
        `Google STT API error: ${res.status}`,
        { status: res.status }
      );
    }

    const response = await res.json();
    const results = response.results;

    if (!results || results.length === 0) {
      return {
        transcript: "",
        confidence: 0,
        languageCode,
        latencyMs,
      };
    }

    const best = results[0].alternatives[0];
    const detectedLang = results[0].languageCode ?? (autoDetect ? "en-US" : languageCode);

    // Normalize language codes (zh-CN → zh for our system)
    const normalized = this.normalizeLanguageCode(detectedLang);

    return {
      transcript: best.transcript ?? "",
      confidence: best.confidence ?? 0,
      languageCode: normalized,
      latencyMs,
    };
  }

  getSupportedLanguages(): string[] {
    return [...VOICE_SUPPORTED_CODES];
  }

  // ── Private ─────────────────────────────────────────────────────────

  private normalizeLanguageCode(code: string): string {
    // Google returns codes like "en-us", "zh-cn", "cmn-cn"
    if (code.startsWith("zh") || code.startsWith("cmn")) return "zh";
    // Return the base language code (before hyphen) for our system
    const base = code.split("-")[0].toLowerCase();
    return base;
  }
}
