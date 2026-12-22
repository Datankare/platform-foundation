/**
 * __tests__/helpers/sql-writers.ts — which source files write which columns in their SQL text, and
 * whether a file calls a function: shared by the registers' guards — the stored-JSON bound's
 * (__tests__/db/json-columns.db.test.ts, platform TASK-229) and the stored free text's
 * (__tests__/free-text-writers.test.ts, platform TASK-231). Moved here from the first, unchanged.
 */

import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

const ROOT = join(__dirname, "..", "..");

/** Where application SQL lives: every source file under these (tests apart). */
const SOURCE_DIRS = ["platform", "lib", "app", "components", "scripts"];

/**
 * Every source file under SOURCE_DIRS, from the repository root (`root` and `dirs` are for the
 * scan's own test: a planted tree).
 */
export function sourceFiles(
  root: string = ROOT,
  dirs: readonly string[] = SOURCE_DIRS
): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "__tests__") walk(p);
      } else if (/\.(?:ts|tsx|mjs|cjs|js)$/.test(e.name) && !/\.test\./.test(e.name)) {
        out.push(relative(root, p));
      }
    }
  };
  for (const d of dirs) if (existsSync(join(root, d))) walk(join(root, d));
  return out.sort();
}

/**
 * The registered columns `source` writes in SQL: for each string or template literal (a `+`
 * concatenation taken whole), each `insert into <table>` / `update <table> … set` of a registered
 * table makes the file a writer of every jsonb column of that table named after it in the text.
 */
export function columnsWrittenIn(
  source: string,
  file: string,
  tables: Readonly<Record<string, readonly string[]>>
): string[] {
  if (!/\b(?:insert\s+into|update)\s/i.test(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const done = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      let top: ts.Node = node;
      while (
        top.parent &&
        ts.isBinaryExpression(top.parent) &&
        top.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
      )
        top = top.parent;
      if (!done.has(top)) {
        done.add(top);
        const sql = top.getText(sf);
        const write = /\b(insert\s+into|update)\s+(?:only\s+)?(?:public\.)?([a-z_]+)\b/gi;
        for (let m = write.exec(sql); m; m = write.exec(sql)) {
          const table = m[2].toLowerCase();
          const columns = tables[table];
          if (!columns) continue;
          const rest = sql.slice(m.index + m[0].length);
          if (/^update/i.test(m[1]) && !/^\s+(?:as\s+)?(?:[a-z_]+\s+)?set\b/i.test(rest))
            continue;
          for (const c of columns)
            if (new RegExp(`(?<![a-z_.])"?${c}"?(?![a-z_])`, "i").test(rest))
              found.add(`${table}.${c}`);
        }
      }
      if (ts.isStringLiteralLike(node)) return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found].sort();
}

/** Whether `source` calls `call` in its code: a call expression `call(…)` or `x.call(…)`. */
export function callsIn(source: string, file: string, call: string): boolean {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let yes = false;
  const visit = (node: ts.Node): void => {
    if (yes) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        (ts.isIdentifier(callee) && callee.text === call) ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === call)
      ) {
        yes = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return yes;
}
