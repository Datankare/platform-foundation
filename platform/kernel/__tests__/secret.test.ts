/**
 * platform/kernel/__tests__/secret.test.ts — a Secret cannot be copied into anything (TASK-241,
 * ADR-063 D4/D5; DESIGN 56g v2 §3.2)
 *
 * Every way a value is copied into something a browser, a log or a record receives gives
 * "[redacted]" or is refused; the value leaves only through revealSecret(secret, site), exported by
 * one module, with a listed site — the class itself has no member that gives it (round 3, M1); a
 * forged, proxied or cloned object is no Secret and reveals nothing; a Secret made by one module
 * copy is recognised, and revealed, by every other copy (ADR-062).
 *
 * @jest-environment node
 */

import { inspect } from "node:util";
import {
  REDACTED,
  SECRET_USE_SITES,
  Secret,
  isSecret,
  isSecretUseSite,
} from "@/platform/kernel/secret";
import { logger } from "@/lib/logger";
import { registerSecretReader, revealSecret } from "@/platform/kernel/secret-reveal";

const MARKER = "sk-marker-5f1c9a7e2b4d4c0e8a3b6d9f1e2c3b4a";
const SITE = "anthropic.messages.x-api-key";

describe("§3.2 serialisation: every copy gives [redacted]", () => {
  const s = Secret.of(MARKER);

  it.each<[string, () => unknown]>([
    ["String(s)", () => String(s)],
    ["template", () => `${s}`],
    ['"" + s', () => "" + s],
    ["s + 1", () => (s as unknown as string) + 1],
    ["toString()", () => s.toString()],
    ["valueOf()", () => s.valueOf()],
    ["Symbol.toPrimitive", () => s[Symbol.toPrimitive]()],
    ["JSON.stringify(s)", () => JSON.parse(JSON.stringify(s))],
    [
      "JSON of an object holding it",
      () => JSON.parse(JSON.stringify({ deep: [{ s }] })).deep[0].s,
    ],
    ["util.inspect", () => inspect(s)],
    [
      "util.inspect, nested and showHidden",
      () => inspect({ s }, { showHidden: true, depth: 9 }),
    ],
    ["new Error message", () => new Error(`refused: ${s}`).message],
    ["Array join", () => [s].join(",")],
    ["Object.prototype.toString", () => Object.prototype.toString.call(s)],
  ])("%s", (_label, copy) => {
    const out = copy();
    expect(String(out)).not.toContain(MARKER);
    expect(String(out)).toMatch(/\[redacted\]|\[object Secret\]/);
  });

  it("a spread, Object.assign, Object.entries and Object.keys copy no value", () => {
    const copies = [{ ...s }, Object.assign({}, s), Object.entries(s), Object.keys(s)];
    for (const c of copies) expect(JSON.stringify(c)).not.toContain(MARKER);
    expect(Object.getOwnPropertyNames(s)).toEqual(["redacted"]);
  });

  it("structuredClone throws (DataCloneError), so postMessage cannot carry one", () => {
    expect(() => structuredClone(s)).toThrow();
    // The own function that makes the clone throw gives nothing but [redacted] when called.
    expect(s.redacted()).toBe("[redacted]");
    expect(() => structuredClone({ inner: s })).toThrow();
  });

  it("console.log and the logger write [redacted]", () => {
    const lines: string[] = [];
    const capture = (...a: unknown[]) => {
      lines.push(a.map((x) => (typeof x === "string" ? x : inspect(x))).join(" "));
    };
    const spies = [
      jest.spyOn(console, "log").mockImplementation(capture),
      jest.spyOn(console, "error").mockImplementation(capture),
    ];
    const level = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "error";
    try {
      console.log(s);
      console.log({ key: s });
      logger.error(`with ${s}`, { detail: s, nested: { value: s } } as never);
    } finally {
      for (const spy of spies) spy.mockRestore();
      if (level === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = level;
    }
    expect(lines).toHaveLength(3);
    const all = lines.join("\n");
    expect(all).not.toContain(MARKER);
    expect(all).toContain(REDACTED);
    const entry = JSON.parse(lines[2]) as Record<string, unknown>;
    expect(entry.detail).toBe(REDACTED);
    expect(entry.nested).toEqual({ value: REDACTED });
  });

  it("Headers, URLSearchParams, URL, Response.json and new Response carry [redacted]", async () => {
    const asText = s as unknown as string;
    expect(new Headers({ "x-api-key": asText }).get("x-api-key")).toBe(REDACTED);
    const h = new Headers();
    h.set("authorization", `Bearer ${s}`);
    expect(h.get("authorization")).toBe(`Bearer ${REDACTED}`);
    expect(new URLSearchParams({ key: asText }).toString()).toBe("key=%5Bredacted%5D");
    expect(new URL(`https://example.test/?k=${s}`).search).not.toContain(MARKER);
    expect(await Response.json({ s }).text()).toBe('{"s":"[redacted]"}');
    expect(await new Response(asText).text()).toBe(REDACTED);
    const encoded = new TextEncoder().encode(`data: ${JSON.stringify({ s })}\n\n`);
    expect(new TextDecoder().decode(encoded)).not.toContain(MARKER);
  });
});

describe("reveal: a listed site only, inside the call", () => {
  it("answers the value for a listed site", () => {
    expect(revealSecret(Secret.of(MARKER), SITE)).toBe(MARKER);
  });

  it("[hostile] the class gives the value through no member: only revealSecret reads it (M1)", () => {
    const s = Secret.of(MARKER);
    expect("reveal" in s).toBe(false);
    const holders: object[] = [s, Secret.prototype, Secret];
    for (const holder of holders) {
      for (const key of Reflect.ownKeys(holder)) {
        const d = Object.getOwnPropertyDescriptor(holder, key);
        const value = d?.get ? d.get.call(s) : d?.value;
        expect(String(value === undefined ? "" : value)).not.toContain(MARKER);
        if (typeof value === "function" && key !== "constructor") {
          for (const arg of [SITE, s, undefined]) {
            let out: unknown;
            try {
              out = Reflect.apply(value, holder === Secret ? Secret : s, [arg]);
            } catch {
              out = undefined;
            }
            expect([String(key), String(out)]).not.toContainEqual(MARKER);
            expect(String(out ?? "")).not.toContain(MARKER);
          }
        }
      }
    }
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(Secret.prototype)).toBe(true);
    expect(Object.isFrozen(Secret)).toBe(true);
  });

  it("[hostile] revealSecret refuses anything no copy of secret.ts made", () => {
    for (const x of [MARKER, null, undefined, 42, {}, () => MARKER]) {
      expect(() => revealSecret(x as unknown as Secret, SITE)).toThrow(
        /not a Secret: only a Secret made by secret\.ts is revealed/
      );
    }
    for (const site of ["x", "", 42, null, undefined, Symbol(SITE), [SITE]]) {
      expect(() => revealSecret(Secret.of(MARKER), site as never)).toThrow(
        new TypeError("not a listed secret use site")
      );
    }
  });

  it("[hostile] the reader list: a function only, each once; a reader that throws counts as no", () => {
    const list = (globalThis as unknown as Record<symbol, unknown[]>)[
      Symbol.for("datankare.platform.kernel.SecretReaders.v1")
    ];
    expect(Array.isArray(list)).toBe(true);
    const before = list.length;
    expect(before).toBeGreaterThanOrEqual(1);
    expect(() => registerSecretReader("x" as never)).toThrow(
      /a secret reader is a function/
    );
    const throwing = (): string => {
      throw new Error("boom");
    };
    registerSecretReader(throwing);
    registerSecretReader(throwing);
    try {
      expect(list.length).toBe(before + 1);
      // The throwing reader comes after the genuine one: put a copy first to prove "no".
      list.unshift(throwing);
      expect(revealSecret(Secret.of(MARKER), SITE)).toBe(MARKER);
      expect(() => revealSecret({} as Secret, SITE)).toThrow(TypeError);
      // A reader answering something other than a string is no answer either.
      const odd = (): string => 42 as unknown as string;
      list.unshift(odd);
      expect(revealSecret(Secret.of(MARKER), SITE)).toBe(MARKER);
      list.splice(list.indexOf(odd), 1);
    } finally {
      list.splice(list.indexOf(throwing), 1);
      list.splice(list.indexOf(throwing), 1);
    }
    expect(list.length).toBe(before);
  });

  it("[hostile] a global slot holding no list is replaced by one, not trusted", () => {
    const key = Symbol.for("datankare.platform.kernel.SecretReaders.v1");
    const g = globalThis as unknown as Record<symbol, unknown>;
    const saved = g[key];
    try {
      g[key] = { 0: () => MARKER, length: 1 };
      expect(() => revealSecret({} as Secret, SITE)).toThrow(TypeError);
      expect(g[key]).toStrictEqual([]);
      const read = (): undefined => undefined;
      g[key] = "not a list";
      registerSecretReader(read);
      expect(g[key]).toStrictEqual([read]);
    } finally {
      g[key] = saved;
    }
  });

  it("[hostile] an unknown site is a type error, and refused at run time", () => {
    const s = Secret.of(MARKER);
    // @ts-expect-error -- "logs.debug" is not a SecretUseSite: the closed union refuses it.
    expect(() => revealSecret(s, "logs.debug")).toThrow(TypeError);
    // @ts-expect-error -- a site built at run time is no listed name either.
    expect(() => revealSecret(s, ["anthropic", "messages"].join("."))).toThrow(TypeError);
    expect(isSecretUseSite("logs.debug")).toBe(false);
    expect(isSecretUseSite(SITE)).toBe(true);
  });

  it("every listed site is unique and named <area>.<what>", () => {
    expect(new Set(SECRET_USE_SITES).size).toBe(SECRET_USE_SITES.length);
    for (const site of SECRET_USE_SITES)
      expect(site).toMatch(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
  });
});

describe("[hostile] forgeries: no object but a minted Secret reveals anything", () => {
  const s = Secret.of(MARKER);

  it("an object made from the prototype is no Secret, and reveal on it throws", () => {
    const forged = Object.create(Secret.prototype) as Secret;
    expect(isSecret(forged)).toBe(false);
    expect(() => revealSecret(forged, SITE)).toThrow(TypeError);
    expect(String(forged)).toBe(REDACTED);
  });

  it("a look-alike object, a proxy and a clone attempt are no Secret", () => {
    const lookAlike = { reveal: () => MARKER, toString: () => REDACTED };
    expect(isSecret(lookAlike)).toBe(false);
    expect(() => revealSecret(lookAlike as unknown as Secret, SITE)).toThrow(TypeError);
    const proxy = new Proxy(s, {});
    expect(isSecret(proxy)).toBe(false);
    expect(() => revealSecret(proxy, SITE)).toThrow(TypeError);
    expect(isSecret({ ...s })).toBe(false);
    for (const x of [null, undefined, MARKER, 42, {}, []])
      expect(isSecret(x)).toBe(false);
  });

  it("frozen: neither an instance nor the class can be re-pointed to leak", () => {
    expect(() => {
      (s as unknown as { toJSON: unknown }).toJSON = () => MARKER;
    }).toThrow(TypeError);
    expect(() => {
      (Secret.prototype as unknown as { toJSON: unknown }).toJSON = () => "leak";
    }).toThrow(TypeError);
    expect(() => {
      (Secret as unknown as { of: unknown }).of = () => null;
    }).toThrow(TypeError);
    expect(JSON.stringify(s)).toBe(`"${REDACTED}"`);
  });

  it("refuses to wrap anything but a non-empty string; maybe() leaves unset unset", () => {
    for (const bad of ["", 42, null, undefined, {}]) {
      expect(() => Secret.of(bad as string)).toThrow(
        new TypeError("a secret is a non-empty string")
      );
    }
    expect(Secret.maybe(undefined)).toBeUndefined();
    expect(Secret.maybe("")).toBeUndefined();
    expect(revealSecret(Secret.maybe(MARKER) as Secret, SITE)).toBe(MARKER);
    expect(() => Secret.of("x")).not.toThrow();
  });
});

describe("across module copies (ADR-062)", () => {
  type Kernel = typeof import("@/platform/kernel/secret") &
    typeof import("@/platform/kernel/secret-reveal");
  const copy = (): Kernel => {
    let k = {} as Kernel;
    jest.isolateModules(() => {
      k = {
        ...(require("@/platform/kernel/secret") as object),
        ...(require("@/platform/kernel/secret-reveal") as object),
      } as Kernel;
    });
    return k;
  };

  it("a Secret one copy minted is recognised by another and revealed by another's revealSecret", () => {
    const boot = copy();
    const route = copy();
    expect(boot.Secret).not.toBe(route.Secret);
    expect(boot.revealSecret).not.toBe(route.revealSecret);
    const minted = boot.Secret.of(MARKER);
    expect(route.Secret.ownedByThisCopy(minted)).toBe(false);
    expect(route.isSecret(minted)).toBe(true);
    expect(isSecret(minted)).toBe(true);
    expect(route.revealSecret(minted, SITE)).toBe(MARKER);
    expect(revealSecret(route.Secret.of("route-made"), SITE)).toBe("route-made");
    expect(revealSecret(minted, SITE)).toBe(MARKER);
    expect(JSON.stringify({ minted })).toBe('{"minted":"[redacted]"}');
  });

  it("[hostile] a forgery is recognised by no copy", () => {
    const route = copy();
    expect(route.isSecret(Object.create(route.Secret.prototype))).toBe(false);
    expect(route.isSecret(Object.create(Secret.prototype))).toBe(false);
  });
});
