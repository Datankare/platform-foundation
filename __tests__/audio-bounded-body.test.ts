/**
 * @jest-environment node
 */
/**
 * __tests__/audio-bounded-body.test.ts — the audio routes' body bound (platform TASK-235, R2 of
 * reviews A-M1 / B-L1)
 *
 * `readBoundedBody` is the only way an audio route reads its body: a declared Content-Length over
 * the limit is refused before a byte is read; a body without one is read only to the limit; a body
 * that has not arrived when the deadline passes is not waited for. `parseMultipart` reads the form
 * from those bytes.
 */
import { parseMultipart, readBoundedBody } from "@/platform/voice/audio-request";

/** A body that hands out `chunk` bytes per pull, `chunks` times (Infinity: for ever). */
function stream(chunk: number, chunks: number) {
  let pulls = 0;
  let sent = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        pulls++;
        if (pulls > chunks) return c.close();
        sent += chunk;
        c.enqueue(new Uint8Array(chunk));
      },
    },
    { highWaterMark: 0 }
  );
  return { body, pulls: () => pulls, sent: () => sent };
}

const never = () => new AbortController().signal;

describe("readBoundedBody (R2, A-M1 / B-L1)", () => {
  it("a declared length over the limit: refused before a byte is read", async () => {
    const s = stream(10, 1);
    const r = await readBoundedBody(
      { headers: new Headers({ "content-length": "1001" }), body: s.body },
      1000,
      never()
    );
    expect(r).toEqual({ ok: false, reason: "too_large" });
    expect(s.pulls()).toBe(0);
  });

  it("no declared length: read only to the limit, then refused", async () => {
    const s = stream(256, 64);
    const r = await readBoundedBody(
      { headers: new Headers(), body: s.body },
      1000,
      never()
    );
    expect(r).toEqual({ ok: false, reason: "too_large" });
    expect(s.sent()).toBeLessThanOrEqual(1024);
  });

  it("a length that lies (declared small, sent large): still stopped at the limit", async () => {
    const s = stream(256, 64);
    const r = await readBoundedBody(
      { headers: new Headers({ "content-length": "10" }), body: s.body },
      1000,
      never()
    );
    expect(r).toEqual({ ok: false, reason: "too_large" });
  });

  it("within the limit: every byte, in order", async () => {
    const s = stream(300, 3);
    const r = await readBoundedBody(
      { headers: new Headers(), body: s.body },
      1000,
      never()
    );
    expect(r.ok && r.bytes.byteLength).toBe(900);
  });

  it("a body that has not arrived by the deadline is not waited for", async () => {
    const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    const ac = new AbortController();
    const pending = readBoundedBody({ headers: new Headers(), body }, 1000, ac.signal);
    ac.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: "timeout" });
  });

  it("(R3, R2-B N3) a body already read or locked is unreadable, never a thrown error", async () => {
    const s = stream(10, 1);
    s.body.getReader();
    await expect(
      readBoundedBody({ headers: new Headers(), body: s.body }, 1000, never())
    ).resolves.toEqual({ ok: false, reason: "unreadable" });
  });

  it("parseMultipart reads a form from the bytes, and null for bytes that are not one", async () => {
    const form = new FormData();
    form.append("audio", new Blob([new Uint8Array(4)], { type: "audio/wav" }), "a.wav");
    const req = new Request("http://x/", { method: "POST", body: form });
    const type = req.headers.get("content-type") ?? "";
    const bytes = new Uint8Array(await req.arrayBuffer());
    const parsed = await parseMultipart(bytes, type);
    expect((parsed?.get("audio") as File).size).toBe(4);
    expect(await parseMultipart(new Uint8Array([1, 2, 3]), type)).toBeNull();
  });
});
