/**
 * __tests__/boot-seams-across-copies.test.ts — a seam an app sets at boot holds in every module
 * copy (TASK-240 R2, the class of REVIEW-A L2 and REVIEW-B M1: per-copy module state)
 *
 * An app sets the modality classifiers, the synthetic-origin detector and the image-generation risk
 * policy once, at boot — instrumentation's module copy — and the routes use them from their own
 * copies. Each was a module-level `let`, so the routes went on with the default: every image
 * withheld, every reference treated as synthetic, the default policy. Each now lives in ADR-032's
 * registry. Copy A stands for the boot copy, copy B for a route's.
 *
 * hostile:role n/a: no route or role, a seam's value
 * hostile:self n/a: no account is acted on
 * hostile:id-spelling n/a: no id is read
 *
 * @not-guard: behaviour of three seams across module copies; the scan that lists every piece of
 * module state is __tests__/identity-across-copies.test.ts
 *
 * @jest-environment node
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));

type Classifiers = Record<"hardRefuse" | "nsfw" | "realPerson" | "baseline", unknown>;
type Moderation = {
  setModalityClassifiers(c: Classifiers): void;
  resetModalityClassifiers(): void;
  modalityClassifiersConfigured(): boolean;
  screenModality(
    c: { modality: "image"; mediaType: string; data: string },
    o: { direction: "input"; requestId: string }
  ): Promise<{ action: string }>;
};
type Provenance = {
  setSyntheticDetector(d: () => Promise<unknown>): void;
  resetSyntheticDetector(): void;
  detectSyntheticOrigin(
    c: unknown
  ): Promise<{ synthetic: boolean; unconfigured?: boolean }>;
};
type Generation = {
  setGenerationRiskPolicy(p: () => "low" | "high"): void;
  resetGenerationRiskPolicy(): void;
  generateGoverned(
    r: Record<string, unknown>,
    g: () => Promise<unknown>,
    o: { requestId: string }
  ): Promise<{ status: string; tier?: string }>;
};

function copy() {
  let out = {} as {
    moderation: Moderation;
    provenance: Provenance;
    generation: Generation;
  };
  jest.isolateModules(() => {
    out = {
      moderation: require("@/platform/moderation/screen-modality") as Moderation,
      provenance: require("@/platform/ai/provenance") as Provenance,
      generation: require("@/platform/ai/image-generation") as Generation,
    };
  });
  return out;
}

const allow = (axis: string) => async () => ({ axis, action: "allow" });
const CLASSIFIERS: Classifiers = {
  hardRefuse: async () => false,
  nsfw: allow("nsfw"),
  realPerson: allow("real-person"),
  baseline: allow("baseline"),
};
const IMAGE = { modality: "image" as const, mediaType: "image/png", data: "aGk=" };

const boot = copy();
const route = copy();

beforeAll(() => {
  process.env.PROVENANCE_SIGNING_KEY = "boot-seams-test-key-0123456789abcdef";
});
afterAll(() => {
  delete process.env.PROVENANCE_SIGNING_KEY;
});
afterEach(() => {
  boot.moderation.resetModalityClassifiers();
  boot.provenance.resetSyntheticDetector();
  boot.generation.resetGenerationRiskPolicy();
});

describe("a seam set by the boot copy is the route copy's (TASK-240 R2)", () => {
  it("the two loads are distinct copies", () => {
    expect(route.moderation.screenModality).not.toBe(boot.moderation.screenModality);
  });

  it("modality classifiers: set by copy A, copy B screens with them and says they are configured", async () => {
    boot.moderation.setModalityClassifiers(CLASSIFIERS);
    // BECAUSE: with a module-level variable, copy B kept its default — every axis escalates and
    // "not configured" — so every image was withheld on the routes.
    expect(route.moderation.modalityClassifiersConfigured()).toBe(true);
    expect(
      (
        await route.moderation.screenModality(IMAGE, {
          direction: "input",
          requestId: "r",
        })
      ).action
    ).toBe("allow");
  });

  it("[hostile] reset by either copy, both are back to the fail-closed default", async () => {
    boot.moderation.setModalityClassifiers(CLASSIFIERS);
    route.moderation.resetModalityClassifiers();
    expect(boot.moderation.modalityClassifiersConfigured()).toBe(false);
    expect(
      (
        await boot.moderation.screenModality(IMAGE, {
          direction: "input",
          requestId: "r",
        })
      ).action
    ).toBe("escalate");
  });

  it("synthetic-origin detector: set by copy A, copy B asks it", async () => {
    boot.provenance.setSyntheticDetector(async () => ({
      synthetic: false,
      confidence: 0.9,
    }));
    // BECAUSE: copy B's own default answered "possibly synthetic, unconfigured".
    expect(await route.provenance.detectSyntheticOrigin(new Uint8Array([1]))).toEqual({
      synthetic: false,
      confidence: 0.9,
    });
  });

  it("[hostile] a detector that throws, set by copy A, is possibly synthetic in copy B", async () => {
    boot.provenance.setSyntheticDetector(async () => {
      throw new Error("down");
    });
    expect(
      (await route.provenance.detectSyntheticOrigin(new Uint8Array([1]))).synthetic
    ).toBe(true);
  });

  it("image-generation risk policy: set by copy A, copy B's generation is tiered by it", async () => {
    boot.moderation.setModalityClassifiers(CLASSIFIERS);
    boot.generation.setGenerationRiskPolicy(() => "high");
    const r = await route.generation.generateGoverned(
      { prompt: "a cat", operationId: "op-seam-1", requesterTrust: "trusted" },
      async () => ({ mediaType: "image/png", data: "aGk=" }),
      { requestId: "r" }
    );
    // BECAUSE: copy B's default policy commits a clean, trusted generation ("committed", low).
    expect(r.status).toBe("held");
  });
});
