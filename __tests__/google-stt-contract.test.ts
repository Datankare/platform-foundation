/**
 * STTProvider contract — Google reference arm (ADR-027).
 *
 * Runs the synced STTProvider conformance kit against the real GoogleSTTProvider,
 * with the Google Cloud Speech-to-Text REST API stubbed by a fetch mock. Single
 * synced arm.
 */

jest.mock("@/lib/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  generateRequestId: () => "contract-req",
}));
jest.mock("@/shared/config/apiKeys", () => ({
  getGoogleApiKey: () =>
    jest.requireActual("@/platform/kernel/secret").Secret.of("test-google-key"),
}));

import { runSTTProviderContract } from "./contract/stt-provider-contract";
import { GoogleSTTProvider } from "@/platform/voice/google-stt";
import { genuineWav } from "./helpers/canonical-audio";

function ok(body: Record<string, unknown>) {
  return { ok: true, status: 200, json: async () => body };
}

const originalFetch = global.fetch;

beforeAll(() => {
  const fetchMock = jest.fn(async (): Promise<Response> => {
    return ok({
      results: [
        {
          alternatives: [{ transcript: "hello world", confidence: 0.95 }],
          languageCode: "en-US",
        },
      ],
    }) as unknown as Response;
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe("STTProvider contract — Google (PF reference impl)", () => {
  runSTTProviderContract({
    makeProvider: () => new GoogleSTTProvider(),
    sampleAudio: genuineWav(2),
  });
});

describe("the request Google receives (TASK-235, S1: CA-2 cannot come back)", () => {
  it("is LINEAR16 at 16 000 Hz with the canonical WAV's bytes, always", async () => {
    const audio = genuineWav(2);
    await new GoogleSTTProvider().transcribe({ audio, languageCode: "en-US" });
    const calls = (global.fetch as jest.Mock).mock.calls;
    const [url, init] = calls[calls.length - 1] as [string, RequestInit];
    expect(url).toBe("https://speech.googleapis.com/v1/speech:recognize");
    const body = JSON.parse(String(init.body)) as {
      config: Record<string, unknown>;
      audio: { content: string };
    };
    expect(body.config.encoding).toBe("LINEAR16");
    expect(body.config.sampleRateHertz).toBe(16000);
    expect(body.audio.content).toBe(audio.toBase64());
  });

  it("sends nothing for raw bytes: a TypeError before any request", async () => {
    const before = (global.fetch as jest.Mock).mock.calls.length;
    await expect(
      new GoogleSTTProvider().transcribe({ audio: genuineWav(2).copyBytes() as never })
    ).rejects.toThrow(TypeError);
    expect((global.fetch as jest.Mock).mock.calls.length).toBe(before);
  });
});
