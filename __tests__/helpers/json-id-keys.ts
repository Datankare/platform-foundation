/**
 * __tests__/helpers/json-id-keys.ts — the keys under which source code stores an id inside JSON
 * (platform TASK-231, review M-1): read by __tests__/json-id-fields.test.ts, which holds them to
 * JSON_ACCOUNT_ID_KEYS and JSON_OTHER_ID_KEYS (platform/auth/json-id-fields.ts).
 *
 * Where a writer puts an id in JSON: a platform note's `params` (an object literal under a `params`
 * property, or the second argument of `shown(…)`), and a SQL write's
 * `jsonb_build_object('<key>', …)` (any string or template literal that inserts or updates). A key
 * is id-named when its name, or the last name of its value (`by: record.reviewedBy`), ends like an
 * id (`id`, `…Id`, `…_id`, `by`, `…By`, `…_by`).
 */

import * as ts from "typescript";

/** An id-like name. */
export const ID_NAME = /(?:^id$|Id$|_id$|^by$|By$|_by$)/;

/** The last name of an expression: `a.b.c` → `c`, `x ?? y` → `x`'s, `String(x)` → `x`'s. */
function lastName(e: ts.Expression): string | undefined {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isBinaryExpression(e)) return lastName(e.left);
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e))
    return lastName(e.expression);
  if (ts.isCallExpression(e) && e.arguments[0]) return lastName(e.arguments[0]);
  return undefined;
}

/** Whether `node` is (inside) a platform note's params, before any enclosing function. */
function inParams(node: ts.Node): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "params")
      return true;
    if (
      ts.isCallExpression(p) &&
      ts.isIdentifier(p.expression) &&
      p.expression.text === "shown"
    )
      return (
        p.arguments.indexOf(node as ts.Expression) === 1 ||
        p.arguments.some((a) => a === node)
      );
    if (ts.isFunctionLike(p)) return false;
  }
  return false;
}

/** The id-named keys `source` stores in JSON. */
export function idKeysIn(source: string, file: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node) && inParams(node)) {
      for (const p of node.properties) {
        let key: string | undefined;
        let value: ts.Expression | undefined;
        if (
          ts.isPropertyAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ) {
          key = p.name.text;
          value = p.initializer;
        } else if (ts.isShorthandPropertyAssignment(p)) {
          key = p.name.text;
          value = p.name;
        }
        if (key === undefined || value === undefined) continue;
        const name = lastName(value);
        if (ID_NAME.test(key) || (name !== undefined && ID_NAME.test(name))) out.add(key);
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf);
      if (
        /\b(?:insert\s+into|update)\s/i.test(text) &&
        /jsonb_build_object\s*\(/i.test(text)
      ) {
        const pair = /'([a-z_]\w*)'\s*,\s*([^,()]+(?:\([^()]*\))?)/gi;
        for (let m = pair.exec(text); m; m = pair.exec(text)) {
          const value = m[2].trim().split(/::/)[0].split(".").pop() ?? "";
          if (ID_NAME.test(m[1]) || ID_NAME.test(value)) out.add(m[1]);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...out].sort();
}
