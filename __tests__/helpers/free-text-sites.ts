/**
 * __tests__/helpers/free-text-sites.ts — each statement that writes a free-text column, and whether
 * that statement's own call passes its values through the funnel (platform TASK-231, review M-3)
 *
 * Shared by the writers' guard (__tests__/free-text-writers.test.ts) and kept out of the test file
 * so that mutation testing reaches its decisions (review N-5).
 *
 * A write site is one SQL text (a string or template literal; a `+` concatenation taken whole) that
 * inserts into or updates a table of the register and names a listed column of it. Its call is the
 * call expression the text is an argument of; a text held in a `const` is sited at every call that
 * names the constant. The site is funnelled when the SQL text itself uses the SQL twin
 * (`stored_free_text(` / `stored_free_json(`), or when the call's other arguments reach a funnel: a
 * funnel call among them, an identifier declared in the same file whose initializer reaches one, or
 * a call to a function of the same file whose body reaches one (to a depth of four). A site with no
 * call — a text in an object or returned — is unsited, and must be exempted by name.
 *
 * Exemptions are per site: a comment `free-text-writer: <reason>` on the line of the SQL text or in
 * the comment lines just above it (the reason at least ten characters). Nothing else exempts a
 * site, and the guard pins how many each file holds.
 */

import * as ts from "typescript";

/** The functions that funnel a value: TypeScript's side of the rule. */
export const FUNNELS: readonly string[] = [
  "storedFreeText",
  "storedFreeJson",
  "sanitizeAuditDetails",
];

/** The SQL twins, in a statement's own text. */
export const SQL_FUNNEL = /\bstored_free_(?:text|json)\s*\(/i;

/** The per-site exemption's marker and its reason. */
export const EXEMPT = /free-text-writer:\s*(\S.{9,})/;

export interface WriteSite {
  /** `table.column`, each column the text writes. */
  readonly columns: readonly string[];
  /** The SQL text's 1-based line. */
  readonly line: number;
  /** The columns whose value reaches no funnel (or every column, when the text has no call). */
  readonly unfunnelled: readonly string[];
  /** The exemption's reason, when the site carries one. */
  readonly exempt?: string;
}

const MAX_DEPTH = 4;

/** The assignments of a `set` list, split at its top-level commas. */
export function assignments(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(list.slice(from, i));
      from = i + 1;
    }
  }
  out.push(list.slice(from));
  return out;
}

/**
 * Whether an assigned value carries anything from the code: a parameter (`$n`), an interpolation
 * (`${`) or an upsert's `excluded.` row, outside a `case`'s conditions (`when … then`). One that
 * does not (null, a constant, the column itself) writes no one's words.
 */
export function carriesInput(value: string): boolean {
  const values = value.replace(/\bwhen\b[\s\S]+?\bthen\b/gi, " ");
  return /\$\d|\$\{|\bexcluded\./i.test(values);
}

/** The text inside the parentheses that open at `open` (balanced; quotes skipped). */
export function parenthesised(text: string, open: number): string | undefined {
  let depth = 0;
  let quoted = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return undefined;
}

/**
 * The items of an insert's `select` list (`insert … (a, b) select x, y from …`), split at its
 * top-level commas, up to its top-level `from`; undefined when the insert does not select.
 */
export function selectList(text: string): string[] | undefined {
  const head = /^\s*select\s+(?:distinct\s+)?/i.exec(text);
  if (!head) return undefined;
  let depth = 0;
  let quoted = false;
  for (let i = head[0].length; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && /^\sfrom\b/i.test(text.slice(i, i + 6)))
      return assignments(text.slice(head[0].length, i));
  }
  return assignments(text.slice(head[0].length));
}

/**
 * The columns of `tables` one SQL text writes, each with the SQL of the value written to it when it
 * can be read (undefined when not: an insert from a select): an insert's column list matched to its
 * `values`, and the assignments of an update's or an upsert's `set` (up to its `where`, `from` or
 * `returning`) whose value carries input (carriesInput). An upsert's `excluded.c` is the value the
 * insert gives `c`.
 */
export function columnValues(
  sql: string,
  tables: Readonly<Record<string, readonly string[]>>
): Map<string, string | undefined> {
  const found = new Map<string, string | undefined>();
  const write = /\b(insert\s+into|update)\s+(?:only\s+)?(?:public\.)?([a-z_]+)\b/gi;
  for (let m = write.exec(sql); m; m = write.exec(sql)) {
    const table = m[2].toLowerCase();
    const columns = tables[table];
    if (!columns) continue;
    const rest = sql.slice(m.index + m[0].length);
    const inserted = new Map<string, string | undefined>();
    const column = (c: string) => new RegExp(`^\\s*"?${c}"?\\s*=(?!=)`, "i");
    const sets = (text: string) => {
      const set = /\bset\b([\s\S]*?)(?:\bwhere\b|\breturning\b|\bfrom\b|$)/i.exec(text);
      if (!set) return;
      for (const a of assignments(set[1]))
        for (const c of columns) {
          const at = column(c).exec(a);
          if (!at) continue;
          let value: string | undefined = a.slice(at[0].length);
          if (!carriesInput(value)) continue;
          const excluded = /^\s*excluded\.([a-z_]+)\s*$/i.exec(value);
          if (excluded) value = inserted.get(excluded[1].toLowerCase());
          found.set(`${table}.${c}`, value);
        }
    };
    if (/^update/i.test(m[1])) {
      const head = /^\s+(?:as\s+)?(?:[a-z_]+\s+)?(?=set\b)/i.exec(rest);
      if (head) sets(rest.slice(head[0].length));
      continue;
    }
    const list = /^\s*(?:as\s+[a-z_]+\s*)?\(([^)]*)\)/i.exec(rest);
    if (list) {
      const names = list[1]
        .split(",")
        .map((c) => c.trim().replace(/"/g, "").toLowerCase());
      const after = rest.slice(list[0].length);
      const values = /^\s*values\s*(?=\()/i.exec(after);
      const tuple = values ? parenthesised(after, values[0].length) : undefined;
      const parts = tuple === undefined ? selectList(after) : assignments(tuple);
      // A select's item that names no parameter may still take one through a join or a subquery of
      // the select: read as unknown when the rest of the statement carries input.
      const fromSelect = tuple === undefined;
      names.forEach((n, k) => {
        const part = parts && parts.length === names.length ? parts[k] : undefined;
        inserted.set(
          n,
          part !== undefined && fromSelect && !carriesInput(part) && carriesInput(after)
            ? undefined
            : part
        );
      });
      for (const c of columns) {
        const key = c.toLowerCase();
        if (!inserted.has(key)) continue;
        const value = inserted.get(key);
        // A known value that carries no input (a constant, a default) writes no one's words.
        if (value === undefined || carriesInput(value)) found.set(`${table}.${c}`, value);
      }
    }
    const upsert = /\bdo\s+update\b/i.exec(rest);
    if (upsert) sets(rest.slice(upsert.index));
  }
  return found;
}

/** The columns of `tables` one SQL text writes (columnValues' columns), sorted. */
export function columnsOfSql(
  sql: string,
  tables: Readonly<Record<string, readonly string[]>>
): string[] {
  return [...columnValues(sql, tables).keys()].sort();
}

/**
 * The parameters (`$n`) a value takes its input from, outside a `case`'s conditions; undefined when
 * that cannot be read (an interpolation, or no value read).
 */
export function parametersOf(value: string | undefined): number[] | undefined {
  if (value === undefined || value.includes("${")) return undefined;
  const values = value.replace(/\bwhen\b[\s\S]+?\bthen\b/gi, " ");
  return [...values.matchAll(/\$(\d+)/g)].map((x) => Number(x[1]));
}

/** The name a call expression calls: `f(…)` or `x.f(…)`. */
function calleeName(call: ts.CallExpression): string | undefined {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
}

/** Reads a repository file by its path from the root; undefined when there is none. */
export type ReadSource = (file: string) => string | undefined;

/**
 * A declaration: its node (an initializer or a body), the file it is in, and the span of the
 * declaring file where its name is seen (the block, function or file that declares it).
 */
interface Decl {
  readonly node: ts.Node;
  readonly file: string;
  readonly from: number;
  readonly to: number;
  /** An import: the file and name it stands for. */
  readonly imported?: { readonly file: string; readonly name: string };
}

/** The block, loop, function or file a declaration's name is seen in. */
function scopeOf(node: ts.Node): ts.Node {
  let n: ts.Node | undefined = node.parent;
  while (n) {
    if (
      ts.isBlock(n) ||
      ts.isSourceFile(n) ||
      ts.isFunctionLike(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForStatement(n) ||
      ts.isCatchClause(n)
    )
      return n;
    n = n.parent;
  }
  return node.getSourceFile();
}

/** The declarations of a name seen where `at` is: those of the innermost scope holding it. */
function visible(found: readonly Decl[], at: ts.Node): Decl[] {
  const holding = found.filter((d) => d.from <= at.pos && at.end <= d.to);
  if (!holding.length) return [];
  const inner = Math.max(...holding.map((d) => d.from));
  return holding.filter((d) => d.from === inner);
}

/** The repository file an import names, for `@/…` and relative specifiers. */
export function importedFile(
  from: string,
  spec: string,
  read: ReadSource
): string | undefined {
  let base: string;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (spec.startsWith("./") || spec.startsWith("../")) {
    const parts = from.split("/").slice(0, -1);
    for (const piece of spec.split("/")) {
      if (piece === "..") parts.pop();
      else if (piece !== ".") parts.push(piece);
    }
    base = parts.join("/");
  } else return undefined;
  for (const f of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`])
    if (read(f) !== undefined) return f;
  return undefined;
}

/** Each file's declarations by name: variables, functions, methods, assignments and imports. */
class Declarations {
  private readonly cache = new Map<string, Map<string, Decl[]>>();
  constructor(private readonly read: ReadSource) {}

  of(file: string, given?: ts.SourceFile): Map<string, Decl[]> {
    const known = this.cache.get(file);
    if (known) return known;
    const out = new Map<string, Decl[]>();
    this.cache.set(file, out);
    const source = given ? undefined : this.read(file);
    if (!given && source === undefined) return out;
    const sf = given ?? ts.createSourceFile(file, source!, ts.ScriptTarget.Latest, true);
    const add = (
      name: string,
      node: ts.Node | undefined,
      scope: ts.Node,
      at: string = file
    ) => {
      if (!node) return;
      const list = out.get(name) ?? [];
      list.push({ node, file: at, from: scope.pos, to: scope.end });
      out.set(name, list);
    };
    const names = (
      b: ts.BindingName,
      init: ts.Node | undefined,
      scope: ts.Node
    ): void => {
      if (ts.isIdentifier(b)) add(b.text, init, scope);
      else
        for (const el of b.elements)
          if (!ts.isOmittedExpression(el)) names(el.name, init, scope);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node))
        names(node.name, node.initializer, scopeOf(node));
      // A parameter hides an outer name: it reaches a funnel only by its default.
      else if (ts.isParameter(node))
        names(node.name, node.initializer ?? node.name, node.parent);
      else if (ts.isFunctionDeclaration(node) && node.name)
        add(node.name.text, node.body, scopeOf(node));
      else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name))
        add(node.name.text, node.body, sf);
      else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      )
        add(node.left.text, node.right, scopeOf(node));
      else if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        // Resolved when the name is used (expand): the import graph is not read ahead.
        const target = importedFile(file, node.moduleSpecifier.text, this.read);
        if (target)
          for (const el of node.importClause.namedBindings.elements) {
            const list = out.get(el.name.text) ?? [];
            list.push({
              node: el,
              file,
              from: sf.pos,
              to: sf.end,
              imported: { file: target, name: (el.propertyName ?? el.name).text },
            });
            out.set(el.name.text, list);
          }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  /** What a declaration stands for: itself, or the top-level declarations an import names. */
  expand(d: Decl): Decl[] {
    if (!d.imported) return [d];
    const there = this.of(d.imported.file).get(d.imported.name) ?? [];
    return there.flatMap((x) => (x.from === 0 ? this.expand(x) : []));
  }
}

/**
 * Whether `node` (in `file`) is a constant of the code — a literal, or a name (declared here or
 * imported) bound to one — and so carries no one's words.
 */
function constant(node: ts.Node, file: string, decls: Declarations, depth = 0): boolean {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword
  )
    return true;
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
    return constant(node.expression, file, decls, depth);
  if (!ts.isIdentifier(node) || depth >= MAX_DEPTH) return false;
  const found = visible(decls.of(file).get(node.text) ?? [], node).flatMap((d) =>
    decls.expand(d)
  );
  return (
    found.length > 0 &&
    found.every(
      (d) =>
        ts.isVariableDeclaration(d.node.parent) &&
        d.node.parent.initializer === d.node &&
        (d.node.parent.parent.flags & ts.NodeFlags.Const) !== 0 &&
        constant(d.node, d.file, decls, depth + 1)
    )
  );
}

/**
 * Whether `node` (in `file`) reaches a funnel: a funnel call in it, or a name it uses — declared in
 * the same file or imported from another — whose declaration does, to a depth of MAX_DEPTH.
 */
function reaches(
  node: ts.Node,
  file: string,
  decls: Declarations,
  depth: number,
  seen: Set<ts.Node>
): boolean {
  let yes = false;
  const visit = (n: ts.Node): void => {
    if (yes) return;
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name !== undefined && FUNNELS.includes(name)) {
        yes = true;
        return;
      }
    }
    if (ts.isIdentifier(n) && depth < MAX_DEPTH) {
      for (const d of visible(decls.of(file).get(n.text) ?? [], n).flatMap((x) =>
        decls.expand(x)
      )) {
        if (seen.has(d.node)) continue;
        seen.add(d.node);
        if (reaches(d.node, d.file, decls, depth + 1, seen)) {
          yes = true;
          return;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return yes;
}

/** The literal a `+` concatenation's piece belongs to: the whole concatenation. */
function wholeOf(node: ts.Node): ts.Node {
  let top: ts.Node = node;
  while (
    top.parent &&
    ts.isBinaryExpression(top.parent) &&
    top.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
  )
    top = top.parent;
  return top;
}

/** The calls a SQL text is an argument of: its own, or every call naming its constant. */
function callsOf(text: ts.Node, sf: ts.SourceFile): ts.CallExpression[] {
  let n: ts.Node = text;
  while (n.parent) {
    const p = n.parent;
    if (ts.isCallExpression(p) && p.arguments.some((a) => a === n)) return [p];
    if (ts.isVariableDeclaration(p) && p.initializer === n && ts.isIdentifier(p.name)) {
      const name = p.name.text;
      const out: ts.CallExpression[] = [];
      const visit = (m: ts.Node): void => {
        if (
          ts.isCallExpression(m) &&
          m.arguments.some((a) => ts.isIdentifier(a) && a.text === name)
        )
          out.push(m);
        ts.forEachChild(m, visit);
      };
      visit(sf);
      return out;
    }
    if (
      ts.isPropertyAssignment(p) ||
      ts.isReturnStatement(p) ||
      ts.isArrowFunction(p) ||
      ts.isFunctionLike(p) ||
      ts.isBlock(p) ||
      ts.isSourceFile(p)
    )
      return [];
    n = p;
  }
  return [];
}

/**
 * The exemption written for the text at `line`: on that line, or in the comment lines just above it
 * (a line holding only a property's key, `erase:`, is passed over), if any.
 */
export function exemptionAt(source: string, line: number): string | undefined {
  const lines = source.split("\n");
  const reasonIn = (l: string): string | undefined => {
    const comment = /\/\/.*|\/\*.*|^\s*\*.*/.exec(l);
    const reason = comment ? EXEMPT.exec(comment[0]) : null;
    return reason ? reason[1].trim() : undefined;
  };
  const own = reasonIn(lines[line - 1] ?? "");
  if (own) return own;
  for (let i = line - 2; i >= 0; i--) {
    const l = lines[i];
    if (/^\s*[\w"]+:\s*$/.test(l)) continue;
    if (!/^\s*(?:\/\/|\/\*|\*)/.test(l)) return undefined;
    const reason = reasonIn(l);
    if (reason) return reason;
  }
  return undefined;
}

/**
 * Whether the value written to one column reaches a funnel at every call of its statement: the SQL
 * twin in the value itself; else, when its parameters and the call's parameter array can be
 * matched, each array element those parameters name (a funnel's answer or a constant); else (an
 * insert from a select, a value interpolated, no array) the SQL twin anywhere in the text or any
 * funnel among the call's other arguments.
 */
function funnelledValue(
  value: string | undefined,
  sql: string,
  text: ts.Node,
  calls: readonly ts.CallExpression[],
  reach: (n: ts.Node) => boolean,
  fixed: (n: ts.Node) => boolean
): boolean {
  if (value !== undefined && SQL_FUNNEL.test(value)) return true;
  const params = parametersOf(value);
  return calls.every((call) => {
    const array = [...call.arguments].reverse().find(ts.isArrayLiteralExpression);
    const spread = array?.elements.findIndex(ts.isSpreadElement) ?? -1;
    const exact =
      params !== undefined &&
      array !== undefined &&
      params.every(
        (p) => p >= 1 && p <= array.elements.length && (spread < 0 || p - 1 < spread)
      );
    // Each parameter the value names: a funnel's answer or a constant (`$1 || $2` with one of them
    // typed is not funnelled).
    if (exact)
      return params.every(
        (p) => reach(array.elements[p - 1]) || fixed(array.elements[p - 1])
      );
    return SQL_FUNNEL.test(sql) || call.arguments.some((a) => a !== text && reach(a));
  });
}

/** Every write site of a listed column in `source`, in order. */
export function writeSites(
  source: string,
  file: string,
  tables: Readonly<Record<string, readonly string[]>>,
  read: ReadSource = () => undefined
): WriteSite[] {
  if (!/\b(?:insert\s+into|update)\s/i.test(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const decls = new Declarations((f) => (f === file ? source : read(f)));
  decls.of(file, sf);
  const out: WriteSite[] = [];
  const done = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const top = wholeOf(node);
      if (!done.has(top)) {
        done.add(top);
        // A `+` concatenation read as the one text it makes (`"update t " + "set c = $1"`).
        const sql = top.getText(sf).replace(/["'`]\s*\+\s*["'`]/g, "");
        const written = columnValues(sql, tables);
        if (written.size) {
          const line = sf.getLineAndCharacterOfPosition(top.getStart(sf)).line + 1;
          const calls = callsOf(top, sf);
          const reach = (n: ts.Node) => reaches(n, file, decls, 0, new Set<ts.Node>());
          const fixed = (n: ts.Node) => constant(n, file, decls);
          const unfunnelled = [...written]
            .filter(
              ([, value]) =>
                !calls.length || !funnelledValue(value, sql, top, calls, reach, fixed)
            )
            .map(([c]) => c)
            .sort();
          const exempt = exemptionAt(source, line);
          out.push({
            columns: [...written.keys()],
            unfunnelled,
            line,
            ...(exempt ? { exempt } : {}),
          });
        }
      }
      if (ts.isStringLiteralLike(node)) return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Every `column <- file:line` written without a funnel or an exemption. */
export function unfunnelledSites(
  files: ReadonlyArray<{ file: string; source: string }>,
  tables: Readonly<Record<string, readonly string[]>>,
  read: ReadSource = () => undefined
): string[] {
  const out: string[] = [];
  for (const { file, source } of files)
    for (const s of writeSites(source, file, tables, read))
      if (s.exempt === undefined)
        for (const c of s.unfunnelled) out.push(`${c} <- ${file}:${s.line}`);
  return out.sort();
}

/** A cut: `.slice(…)`, `.substring(…)` or `.substr(…)`. */
function isCut(n: ts.Node): n is ts.CallExpression {
  return (
    ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    ["slice", "substring", "substr"].includes(n.expression.name.text)
  );
}

/** Whether a node is a funnel's answer: a funnel call, or a name bound to one in its scope. */
function funnelAnswer(
  node: ts.Node,
  file: string,
  decls: Declarations,
  depth = 0
): boolean {
  let n: ts.Node = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) n = n.expression;
  if (ts.isCallExpression(n)) return FUNNELS.includes(calleeName(n) ?? "");
  if (!ts.isIdentifier(n) || depth >= MAX_DEPTH) return false;
  const found = visible(decls.of(file).get(n.text) ?? [], n);
  return (
    found.length > 0 && found.every((d) => funnelAnswer(d.node, file, decls, depth + 1))
  );
}

/**
 * The lines where a text is cut before the funnel (review N-2: a cut address, `ann@exam`, no longer
 * matches the rule): a cut inside a funnel's argument, or a cut anywhere in the value of a
 * `details` object (an audit record's, funnelled after the cut) — each unless what is cut is a
 * funnel's answer (`storedFreeText(x).slice(…)`, or a name bound to one).
 */
export function cutsBeforeFunnel(source: string, file: string): number[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const decls = new Declarations(() => undefined);
  decls.of(file, sf);
  const lines = new Set<number>();
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const inside = (root: ts.Node): void => {
    const v = (n: ts.Node): void => {
      if (
        isCut(n) &&
        !funnelAnswer(
          (n.expression as ts.PropertyAccessExpression).expression,
          file,
          decls
        )
      )
        lines.add(at(n));
      // A funnel inside is its own: what it cuts is checked when the walk reaches it.
      if (ts.isCallExpression(n) && FUNNELS.includes(calleeName(n) ?? "")) return;
      ts.forEachChild(n, v);
    };
    v(root);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && FUNNELS.includes(calleeName(node) ?? ""))
      for (const a of node.arguments) inside(a);
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "details" &&
      ts.isObjectLiteralExpression(node.initializer)
    )
      inside(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...lines].sort((a, b) => a - b);
}

/** One funnel call in a source: where it is, and the source with it removed. */
export interface FunnelCall {
  /** `file#funnel#n`: the n-th call (from 1) of that funnel in the file, or of the SQL twin. */
  readonly key: string;
  readonly line: number;
  /** The source with this one call replaced by its first argument (the SQL twin by a bare call). */
  readonly without: string;
}

/**
 * Every funnel call in `source` — storedFreeText, storedFreeJson, sanitizeAuditDetails, and the SQL
 * twin in a string — each with the source as it would be without it (review M-3: "remove each
 * funnel in turn; every removal must fail a test").
 */
export function funnelCalls(source: string, file: string): FunnelCall[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: FunnelCall[] = [];
  const count = new Map<string, number>();
  const push = (what: string, start: number, end: number, by: string) => {
    const n = (count.get(what) ?? 0) + 1;
    count.set(what, n);
    out.push({
      key: `${file}#${what}#${n}`,
      line: sf.getLineAndCharacterOfPosition(start).line + 1,
      without: source.slice(0, start) + by + source.slice(end),
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name !== undefined && FUNNELS.includes(name) && node.arguments.length)
        push(name, node.getStart(sf), node.end, `(${node.arguments[0].getText(sf)})`);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf);
      const twin = /(?:public\.)?stored_free_(?:text|json)\(/g;
      for (let m = twin.exec(text); m; m = twin.exec(text))
        push(
          "stored_free_sql",
          node.getStart(sf) + m.index,
          node.getStart(sf) + m.index + m[0].length,
          "("
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
