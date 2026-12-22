/**
 * __tests__/stored-free-text.test.ts — no address is stored in free text, in any spelling a stored
 * text is known to carry (platform TASK-231, ADR-060 E4)
 *
 * The hostile corpus (HOSTILE, shared with __tests__/db/stored-free-text.db.test.ts, which holds
 * the SQL twin to the same answers): mixed case, quoted local parts, IDN, percent-encoded,
 * JSON-escaped, HTML references, full-width signs, inside URLs; near misses that must stay; keys
 * and values at depth; a held action's input whose other values run as typed.
 *
 * @not-guard: behaviour of the rule; reads 078's file only to hold its rule text to ADDRESS_SOURCE
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ADDRESS_SOURCE,
  ADDRESS_STAND_IN,
  JOIN_SOURCE,
  storedFreeJson,
  storedFreeText,
} from "@/platform/auth/stored-free-text";
import { HOSTILE, KEPT } from "./helpers/address-corpus";

const A = ADDRESS_STAND_IN;

describe("storedFreeText: every address-shaped part becomes [address] [hostile:id-spelling]", () => {
  it.each(HOSTILE)("%s", (_label, input, want) => {
    expect(storedFreeText(input)).toBe(want);
    expect(storedFreeText(input)).not.toBe(input);
    // Idempotent: what is stored is stored again unchanged.
    expect(storedFreeText(want)).toBe(want);
  });

  it.each(KEPT)("kept as written: %s", (_label, input) => {
    expect(storedFreeText(input)).toBe(input);
  });

  it("078's SQL twin carries the rule's text, both steps (a change to one fails here)", () => {
    const sql = readFileSync(
      join(
        __dirname,
        "..",
        "supabase",
        "migrations",
        "078_account_erasure_one_stage.sql"
      ),
      "utf8"
    );
    expect(sql.split("$re$")[1]).toBe(ADDRESS_SOURCE);
    expect(sql.split("$j$")[1]).toBe(JOIN_SOURCE);
  });

  it("[hostile] a 1 MB local-part run before many addresses is joined in one walk", () => {
    const big = `${"x".repeat(1_000_000)}@example.com ${"a@b.co ".repeat(10_000)}`;
    const out = storedFreeText(big);
    expect(out.startsWith(`${A} `)).toBe(true);
    expect(out.length).toBe(A.length + 1 + (A.length + 1) * 10_000);
  });

  it("null and undefined pass through", () => {
    expect(storedFreeText(null)).toBeNull();
    expect(storedFreeText(undefined)).toBeUndefined();
  });

  // No real-clock bound (TASK-198): the rule's parts are bounded ({1,64}, {1,63}, {1,8}), so a
  // backtracking blow-up would show as jest's own timeout, not as a flaky elapsed-time assertion.
  it("[hostile] a 2 MB text with at signs and no address is kept whole", () => {
    const big = "a@ ".repeat(700_000);
    expect(storedFreeText(big)).toBe(big);
  });

  it("[hostile] a text that already says [address], with an at sign and no address, is kept as it is", () => {
    // The join runs only where the rule replaced something: `note[address]` is someone's words.
    const typed = "see note[address] and the a@b handle";
    expect(storedFreeText(typed)).toBe(typed);
  });

  it("[hostile] a local part longer than 64 characters: the address is still replaced", () => {
    const out = storedFreeText(`${"x".repeat(100)}@example.com`);
    expect(out.endsWith(A)).toBe(true);
    expect(out).not.toContain("example.com");
  });
});

describe("storedFreeJson: every string, value and key, at any depth", () => {
  it("values and keys at depth; numbers, booleans and null as they are", () => {
    expect(
      storedFreeJson({
        to: "Ann@Example.com",
        n: 1,
        ok: true,
        none: null,
        deep: [{ "bob@x.org": "cc %40 nothing", list: ["c@d.io", 2] }],
      })
    ).toEqual({
      to: A,
      n: 1,
      ok: true,
      none: null,
      deep: [{ [A]: "cc %40 nothing", list: [A, 2] }],
    });
  });

  it("two keys that become the same are numbered, never merged; an existing [address] key keeps its name", () => {
    expect(storedFreeJson({ [A]: 0, "a@b.co": 1, "c@d.co": 2 })).toEqual({
      [A]: 0,
      [`${A}#2`]: 1,
      [`${A}#3`]: 2,
    });
  });

  it("a Date and an object with toJSON are taken as JSON.stringify sees them", () => {
    const d = new Date("2026-12-22T00:00:00Z");
    expect(storedFreeJson({ d, x: { toJSON: () => "a@b.co" } })).toEqual({
      d: "2026-12-22T00:00:00.000Z",
      x: A,
    });
  });

  it("a held action's input: only the text keys are rewritten; a setting's value that is an address runs as typed", () => {
    const keys = new Set(["reason", "note"]);
    expect(
      storedFreeJson(
        {
          key: "alerts.recipient",
          value: "ops@example.com",
          reason: "asked by ops@example.com",
          nested: { note: { who: "a@b.co" }, other: "c@d.co" },
        },
        keys
      )
    ).toEqual({
      key: "alerts.recipient",
      value: "ops@example.com",
      reason: `asked by ${A}`,
      nested: { note: { who: A }, other: "c@d.co" },
    });
  });

  it("undefined fields stay absent; the input is never changed", () => {
    const input = { a: "x@y.co", b: undefined };
    const out = storedFreeJson(input);
    expect(out).toEqual({ a: A });
    expect(input.a).toBe("x@y.co");
  });
});

describe("storedFreeJson: the depth it walks, and every kind of nesting the same", () => {
  /** n levels of `wrap` around an address, and the leaf found again by walking down. */
  const nest = (n: number, wrap: (inner: unknown) => unknown): unknown => {
    let v: unknown = "a@b.co";
    for (let i = 0; i < n; i++) v = wrap(v);
    return v;
  };
  const leaf = (value: unknown): unknown => {
    let v = value;
    while (v !== null && typeof v === "object") {
      const json = (v as { toJSON?: () => unknown }).toJSON;
      if (typeof json === "function") v = json.call(v);
      else if (Array.isArray(v)) v = v[0];
      else v = Object.values(v as object)[0];
    }
    return v;
  };
  const WRAPS: Record<string, (inner: unknown) => unknown> = {
    array: (x) => [x],
    object: (x) => ({ k: x }),
    "renamed key": (x) => ({ "c@d.co": x }),
    toJSON: (x) => ({ toJSON: () => x }),
  };

  it.each(Object.keys(WRAPS))(
    "%s: 257 levels are walked, the 258th is left to the bound",
    (k) => {
      expect(leaf(storedFreeJson(nest(257, WRAPS[k])))).toBe(A);
      expect(leaf(storedFreeJson(nest(258, WRAPS[k])))).toBe("a@b.co");
    }
  );

  it.each(Object.keys(WRAPS))("%s under a text key: the same bound", (k) => {
    const keys = new Set(["note"]);
    expect(leaf(storedFreeJson({ note: nest(256, WRAPS[k]) }, keys))).toBe(A);
    expect(leaf(storedFreeJson({ note: nest(257, WRAPS[k]) }, keys))).toBe("a@b.co");
  });

  it.each(["array", "object", "toJSON"])("%s above a text key: the same bound", (k) => {
    const keys = new Set(["note"]);
    expect(leaf(storedFreeJson(nest(256, (x) => WRAPS[k](x)) as never, keys))).toBe(
      "a@b.co"
    );
    const above = (n: number) => {
      let v: unknown = { note: "a@b.co" };
      for (let i = 0; i < n; i++) v = WRAPS[k](v);
      return v;
    };
    expect(leaf(storedFreeJson(above(256), keys))).toBe(A);
    expect(leaf(storedFreeJson(above(257), keys))).toBe("a@b.co");
  });

  it("a replaced key before an existing [address] key: the existing one keeps its name", () => {
    expect(storedFreeJson({ "a@b.co": 1, [A]: 2 })).toEqual({ [A]: 2, [`${A}#2`]: 1 });
    expect(Object.keys(storedFreeJson({ "a@b.co": 1, k: 2 }))).toEqual(["k", A]);
  });

  it("with text keys: null, numbers, strings outside them, dates and arrays kept as JSON sees them", () => {
    const keys = new Set(["note"]);
    const out = storedFreeJson(
      {
        none: null,
        n: 5,
        s: "x@y.co",
        when: new Date(0),
        list: [{ note: "a@b.co", other: "c@d.co" }, 2],
      },
      keys
    );
    expect(out).toEqual({
      none: null,
      n: 5,
      s: "x@y.co",
      when: "1970-01-01T00:00:00.000Z",
      list: [{ note: A, other: "c@d.co" }, 2],
    });
    expect(Array.isArray(out.list)).toBe(true);
  });
});
