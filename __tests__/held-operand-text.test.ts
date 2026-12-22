/**
 * __tests__/held-operand-text.test.ts — a held action's free-text operands are funnelled when it is
 * held, not only when it runs (platform TASK-231, review M-2)
 *
 * @guard an executor of a held action (app/api/admin/ai/handlers) that stores an operand through
 * `storedFreeText` / `storedFreeJson` while the operand is not in HELD_OPERAND_TEXT_KEYS — so the
 * hold (proposals.payload) would keep, as typed, what the executor would not store
 *
 * The operand is the first name in the funnel's argument: `input.reason` → `reason`,
 * `display_name ?? null` → `display_name` (a name destructured from the input).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import {
  HELD_INPUT_TEXT_KEYS,
  HELD_OPERAND_TEXT_KEYS,
} from "@/platform/auth/free-text-columns";
import { storedFreeJson } from "@/platform/auth/stored-free-text";

const HANDLERS = join(__dirname, "..", "app", "api", "admin", "ai", "handlers");
const FUNNELS = new Set(["storedFreeText", "storedFreeJson"]);

/** The operands `source` passes to a funnel, by name. */
export function funnelledOperands(source: string): string[] {
  const sf = ts.createSourceFile("h.ts", source, ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const first = (node: ts.Node): string | undefined => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression))
      return node.expression.text === "input" ? node.name.text : undefined;
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isBinaryExpression(node)) return first(node.left);
    if (ts.isParenthesizedExpression(node)) return first(node.expression);
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      FUNNELS.has(node.expression.text) &&
      node.arguments[0]
    ) {
      const name = first(node.arguments[0]);
      if (name) out.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...out].sort();
}

describe("held actions' free-text operands (review M-2)", () => {
  it("every operand an executor funnels is a held input's text key", () => {
    const missing: string[] = [];
    for (const f of readdirSync(HANDLERS).filter((n) => n.endsWith(".ts")))
      for (const op of funnelledOperands(readFileSync(join(HANDLERS, f), "utf8")))
        if (!(op in HELD_OPERAND_TEXT_KEYS)) missing.push(`${f}: ${op}`);
    expect(missing).toEqual([]);
  });

  it("the executors' operands found are the ones the register names (the scan is not blind)", () => {
    const found = new Set<string>();
    for (const f of readdirSync(HANDLERS).filter((n) => n.endsWith(".ts")))
      for (const op of funnelledOperands(readFileSync(join(HANDLERS, f), "utf8")))
        found.add(op);
    expect([...found].sort()).toEqual(Object.keys(HELD_OPERAND_TEXT_KEYS).sort());
  });

  it("a held create_role keeps no address in its name or description; its key runs as typed", () => {
    const held = storedFreeJson(
      {
        name: "helpdesk",
        display_name: "Ann's desk ann@example.com",
        description: "escalate to ann@example.com, bob@example.org",
        key: "alerts.recipient",
        value: "ops@example.com",
      },
      HELD_INPUT_TEXT_KEYS
    );
    expect(held).toEqual({
      name: "helpdesk",
      display_name: "Ann's desk [address]",
      description: "escalate to [address], [address]",
      key: "alerts.recipient",
      value: "ops@example.com",
    });
  });

  it("[self-test] an executor funnelling an unlisted operand is found; a destructured one and input.x too", () => {
    expect(
      funnelledOperands(
        "const { title } = input; f(storedFreeText(title ?? null), storedFreeText(input.note), storedFreeJson((label || ''))); g(other(x));"
      )
    ).toEqual(["label", "note", "title"]);
    expect(funnelledOperands("storedFreeText(row.x); storedFreeText('lit');")).toEqual(
      []
    );
  });
});
