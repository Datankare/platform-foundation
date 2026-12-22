/**
 * __tests__/funnel-before-cut.test.ts — a text is funnelled before it is cut, never after (platform
 * TASK-231, review N-2)
 *
 * @guard a cut (`.slice`, `.substring`, `.substr`) inside a funnel's argument, or of an unfunnelled
 * value set directly in a `details` object (an audit record's, funnelled after the cut)
 *
 * `storedFreeText(note.slice(0, 500))` can keep `ann@exam`: with no dot left the rule does not
 * match it. `storedFreeText(note).slice(0, 500)` cannot. The decisions are in
 * __tests__/helpers/free-text-sites.ts (cutsBeforeFunnel), in the mutation-testing scope.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "./helpers/sql-writers";
import { cutsBeforeFunnel, funnelCalls } from "./helpers/free-text-sites";
import { ECHO_MAX, echoed } from "@/platform/tenancy/admin";

const ROOT = join(__dirname, "..");

describe("review N-2: funnel before the cut", () => {
  it("finds no text cut before its funnel", () => {
    const found: string[] = [];
    for (const file of sourceFiles())
      for (const line of cutsBeforeFunnel(readFileSync(join(ROOT, file), "utf8"), file))
        found.push(`${file}:${line}`);
    expect(found).toEqual([]);
  });

  it("[self-test] a cut inside a funnel, or in an audit's details, is found; after the funnel is not", () => {
    const f = (s: string) => cutsBeforeFunnel(s, "platform/x/w.ts");
    expect(f(`storedFreeText(note.slice(0, 500));`)).toEqual([1]);
    expect(f(`storedFreeJson({ a: x.substring(0, 5) });`)).toEqual([1]);
    expect(f(`sanitizeAuditDetails(\n  x.substr(0, 5)\n);`)).toEqual([2]);
    expect(f(`storedFreeText(note).slice(0, 500);`)).toEqual([]);
    expect(f(`storedFreeText(storedFreeText(note).slice(0, 5));`)).toEqual([]);
    expect(f(`recordAudit({ details: { reason: reason.slice(0, 500) } });`)).toEqual([1]);
    expect(f(`recordAudit({ details: { reason: (r ? r.slice(0, 5) : "") } });`)).toEqual([
      1,
    ]);
    expect(
      f(`recordAudit({ details: { reason: storedFreeText(reason).slice(0, 500) } });`)
    ).toEqual([]);
    expect(f(`const details = { reason: reason.slice(0, 500) };`)).toEqual([]);
    expect(f(`note.slice(0, 500);`)).toEqual([]);
    expect(f(`x({ details: { n: 1, ...rest } });`)).toEqual([]);
  });

  // Review N-5: the guard's own decisions are mutation-tested; each case below pins one edge.
  it("[self-test] what is cut is a funnel's answer: through `as` and parentheses, or a name bound to one to MAX_DEPTH", () => {
    const f = (s: string) => cutsBeforeFunnel(s, "platform/x/w.ts");
    expect(
      f(`storedFreeJson({ a: (storedFreeText(x) as string).slice(0, 3) });`)
    ).toEqual([]);
    expect(f(`storedFreeText(y.slice(0, 3));`)).toEqual([1]);
    expect(
      f(`const v = storedFreeText(x);\nstoredFreeJson({ a: v.slice(0, 3) });`)
    ).toEqual([]);
    expect(
      f(
        `const v = storedFreeText(x);\nconst v = x;\nstoredFreeJson({ a: v.slice(0, 3) });`
      )
    ).toEqual([3]);
    const chain = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => `const c${i + 1} = ${i + 1 < n ? `c${i + 2}` : "storedFreeText(x)"};`
      ).join("\n");
    expect(f(`${chain(4)}\nstoredFreeJson({ a: c1.slice(0, 3) });`)).toEqual([]);
    expect(f(`${chain(5)}\nstoredFreeJson({ a: c1.slice(0, 3) });`)).toEqual([6]);
    // Lines in order, though the walk finds the later one first.
    expect(
      f(
        `recordAudit({ details: {\n  m: storedFreeText(\n    y.slice(0, 2)),\n  n: x.slice(0, 1) } });`
      )
    ).toEqual([3, 4]);
  });

  it("[self-test] each funnel call is found once, with its line and the source without it", () => {
    const src = `a = storedFreeText(x, 1);\nq("update t set c = public.stored_free_text($1), d = stored_free_json($2)");\nb = storedFreeJson(y);\nc = storedFreeText();`;
    const calls = funnelCalls(src, "platform/x/w.ts");
    expect(calls.map((c) => [c.key, c.line])).toEqual([
      ["platform/x/w.ts#storedFreeText#1", 1],
      ["platform/x/w.ts#stored_free_sql#1", 2],
      ["platform/x/w.ts#stored_free_sql#2", 2],
      ["platform/x/w.ts#storedFreeJson#1", 3],
    ]);
    expect(calls[0].without.split("\n")[0]).toBe("a = (x);");
    expect(calls[1].without.split("\n")[1]).toBe(
      'q("update t set c = ($1), d = stored_free_json($2)");'
    );
    expect(calls[2].without.split("\n")[1]).toBe(
      'q("update t set c = public.stored_free_text($1), d = ($2)");'
    );
    expect(calls[3].without.split("\n")[2]).toBe("b = (y);");
  });

  it("[hostile] a refusal's echo keeps no part of an address its cut would split", () => {
    const input = `${"h".repeat(ECHO_MAX - 10)} ann@example.org`;
    const out = echoed(input);
    expect(out).not.toMatch(/ann@|@exam/i);
    expect(out.startsWith("h".repeat(ECHO_MAX - 10))).toBe(true);
  });
});
