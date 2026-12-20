/**
 * __tests__/client-plain.test.ts — what `toClientPlain` lets through to a client component's props
 * (SEC-016; ADR-057 §4a; platform TASK-235 R3, reviews R2-A NF-1 / R2-B M1)
 *
 * Every probe of both reviews, as the value a registered server read could return: each one's
 * secret must be absent from the serialised props (JSON, as Next serialises a plain object), the
 * keys must be exactly the registered ones, and every leaf a boolean, a finite number or null.
 */

import { toClientPlain } from "@/platform/security/client-plain";

const KEYS = [
  "musicIdentification",
  "musicPreview",
  "audioUpload",
  "convertInBrowser",
  "songLimits",
  "songLimits.minSeconds",
  "songLimits.maxSeconds",
] as const;
const SECRET = "PLANTED_SECRET_VALUE_FOR_THIS_TEST";
const flags = {
  musicIdentification: true,
  musicPreview: false,
  audioUpload: true,
  convertInBrowser: true,
};
const limits = { minSeconds: 10, maxSeconds: 15 };

/** The keys of a projected value, dotted, sorted. */
function dottedKeys(v: unknown, prefix = ""): string[] {
  if (v === null || typeof v !== "object") return [];
  return Object.keys(v).flatMap((k) => [
    `${prefix}${k}`,
    ...dottedKeys((v as Record<string, unknown>)[k], `${prefix}${k}.`),
  ]);
}

/** Every leaf is a boolean, a finite number or null. */
function leavesPlain(v: unknown): boolean {
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "object" && !Array.isArray(v))
    return Object.values(v as object).every(leavesPlain);
  return false;
}

function crossing(value: unknown): string {
  const out = toClientPlain(value, KEYS);
  // Exactly the registered top-level keys; a nested key only under an object.
  expect(Object.keys(out as object).sort()).toEqual(
    KEYS.filter((k) => !k.includes(".")).sort()
  );
  const dotted = dottedKeys(out);
  expect(dotted.length).toBeGreaterThan(0);
  expect(dotted.every((k) => (KEYS as readonly string[]).includes(k))).toBe(true);
  expect(leavesPlain(out)).toBe(true);
  expect(Object.isFrozen(out)).toBe(true);
  return JSON.stringify(out);
}

class Offer {
  musicIdentification = true;
  musicPreview = false;
  audioUpload = true;
  convertInBrowser = true;
  songLimits = { ...limits };
  region = SECRET;
}

describe("toClientPlain: only the registered keys, only plain values (R3)", () => {
  it("a value of exactly the registered shape crosses unchanged", () => {
    const value = { ...flags, songLimits: limits };
    expect(JSON.parse(crossing(value))).toEqual(value);
    expect(JSON.parse(crossing({ ...flags, songLimits: null }))).toEqual({
      ...flags,
      songLimits: null,
    });
  });

  const probes: Array<[string, () => unknown]> = [
    [
      "A1 / R2B-M1: an extra field on an object built in a variable",
      () => {
        const out = { ...flags, songLimits: limits, region: SECRET };
        return out;
      },
    ],
    [
      "R2B-M1: a spread of an `object`-typed helper result",
      () => {
        const extra: object = { region: SECRET };
        return Object.freeze({ ...flags, songLimits: limits, ...extra });
      },
    ],
    [
      "A4: `any`",
      () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const x: any = { ...flags, songLimits: limits, k: SECRET };
        return x;
      },
    ],
    [
      "A3: a secret added in readSongLimits (the limits object carries it)",
      () => ({
        ...flags,
        songLimits: Object.freeze({ ...limits, region: SECRET }),
      }),
    ],
    [
      "A2: a string under a registered key, cast to its declared type",
      () => ({ ...flags, audioUpload: SECRET as unknown as boolean, songLimits: limits }),
    ],
    [
      "a string under a registered nested key",
      () => ({
        ...flags,
        songLimits: { minSeconds: SECRET as unknown as number, maxSeconds: 15 },
      }),
    ],
    [
      "a getter that returns the secret",
      () => {
        const o = { ...flags, songLimits: limits };
        Object.defineProperty(o, "audioUpload", { get: () => SECRET, enumerable: true });
        return o;
      },
    ],
    [
      "a getter that would have been called (its side effect)",
      () => {
        const o: Record<string, unknown> = { ...flags };
        Object.defineProperty(o, "songLimits", {
          get: () => {
            throw new Error(SECRET);
          },
          enumerable: true,
        });
        return o;
      },
    ],
    ["a class instance", () => new Offer()],
    [
      "a class instance under a nested key",
      () => ({
        ...flags,
        songLimits: Object.assign(new (class Limits {})(), limits, { region: SECRET }),
      }),
    ],
    [
      "a Promise (the read not awaited)",
      () => Promise.resolve({ ...flags, songLimits: limits, region: SECRET }),
    ],
    ["an array under a registered key", () => ({ ...flags, songLimits: [SECRET] })],
    [
      "a Proxy that answers every key with the secret",
      () =>
        new Proxy(
          {},
          {
            getOwnPropertyDescriptor: () => ({
              value: SECRET,
              configurable: true,
              enumerable: true,
              writable: true,
            }),
            get: () => SECRET,
          }
        ),
    ],
    [
      "a function, a bigint, NaN, Infinity under registered keys",
      () => ({
        musicIdentification: () => SECRET,
        musicPreview: BigInt(1),
        audioUpload: Number.NaN,
        convertInBrowser: Number.POSITIVE_INFINITY,
        songLimits: limits,
      }),
    ],
    [
      "a secret-bearing toJSON",
      () => ({ ...flags, songLimits: limits, toJSON: () => ({ region: SECRET }) }),
    ],
    [
      "a prototype that carries the secret",
      () => Object.assign(Object.create({ region: SECRET, audioUpload: SECRET }), flags),
    ],
  ];

  it.each(probes)("%s: the secret never crosses", (_what, make) => {
    const json = crossing(make());
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("region");
  });

  it("a value that is not a plain object carries nothing: a class instance, a Promise, an array, a foreign prototype", () => {
    for (const v of [
      new Offer(),
      Promise.resolve({ ...flags, songLimits: limits }),
      [true, false],
      Object.assign(Object.create({ inherited: true }), flags, { songLimits: limits }),
    ]) {
      const out = toClientPlain(v, KEYS);
      expect(Object.values(out as object)).toEqual([null, null, null, null, null]);
    }
    // Nested: limits that are a class instance are null, the flags beside them kept.
    const nested = toClientPlain(
      { ...flags, songLimits: Object.assign(new (class Limits {})(), limits) },
      KEYS
    );
    expect(nested).toEqual({ ...flags, songLimits: null });
  });

  it("a key that is not an identifier path is refused", () => {
    expect(() => toClientPlain({}, ["a..b"])).toThrow(TypeError);
    expect(() => toClientPlain({}, ["__proto__ x"])).toThrow(TypeError);
    expect(() => toClientPlain({}, ["songLimits.__proto__"])).toThrow(TypeError);
  });
});
