/**
 * __tests__/helpers/server-read.ts — the checks on a registered server read (platform TASK-235 R2,
 * reviews A-H1 / B-H1; ADR-057 note of 2026-11-22)
 *
 * A server component page (`app/**\/page.tsx`, never a "use client" file) may read server data at
 * render through ONE registered module (client-credential-register.json `serverReads`). The page
 * stays in the client scope, and so does everything it hands to a client component, because Next
 * serializes those props into the page. The registered module's imports are not followed into the
 * client scope; instead the value that crosses is checked:
 *
 *   page    every use of a registered export is `toClientPlain(await read(…), [the registered
 *           keys])` (platform/security/client-plain.ts, R3): the VALUE that crosses is rebuilt
 *           key by key, keeping only booleans, finite numbers, null and plain objects of the
 *           registered keys — so an extra property, a string, a getter or a class instance in
 *           what the module returns never reaches the client, whatever its declared type says
 *           (TypeScript's types are not exact: reviews R2-A NF-1 / R2-B M1). The two checks
 *           below are further layers, not the boundary.
 *   source  the module starts with `import "server-only"` (a client import fails the build), lives
 *           under platform/ or lib/ but not platform/auth/, passes nothing on (`export … from`,
 *           `export *`), and its own text passes the client-body scan; the page still imports it
 *           (a stale entry fails) and imports only the registered export names, by name.
 *   type    each registered export is a function whose (awaited) return type, read by the
 *           TypeScript checker through every import that contributes to it, is a tree of plain
 *           values — boolean, number, null, or an object of the same; no string, array, function
 *           or index signature — whose dotted keys are exactly the entry's `keys`, none named like
 *           a token or a credential. A secret under a neutral name is a string, so it is refused
 *           too.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { resolveSpecifier } from "./import-graph";

export interface ServerRead {
  readonly file: string;
  readonly module: string;
  readonly exports: readonly string[];
  readonly keys: readonly string[];
  readonly reason: string;
}

export interface ServerReadText {
  readonly read: (rel: string) => string | undefined;
  readonly resolve?: (from: string, spec: string) => string | null;
}

const USE_CLIENT = /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*["']use client["']/;

const parse = (file: string, text: string) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** The structural rules of one entry (no type checker needed). */
export function serverReadSourceFindings(
  r: ServerRead,
  src: ServerReadText,
  bodyFindings: (file: string, text: string) => string[],
  credentialWords: RegExp
): string[] {
  const out: string[] = [];
  const at = `serverReads ${r.file} → ${r.module}`;
  if (
    !r.file ||
    !r.module ||
    !Array.isArray(r.exports) ||
    r.exports.length === 0 ||
    !Array.isArray(r.keys) ||
    r.keys.length === 0 ||
    !r.reason ||
    r.reason.trim().length < 20
  ) {
    out.push(`${at}: file, module, exports, keys and a reason are required`);
  }
  if (!/^app\/(?:.+\/)?page\.tsx$/.test(r.file))
    out.push(`${at}: only a page (app/**/page.tsx) reads at render`);
  if (!/^(?:platform|lib)\//.test(r.module) || /^platform\/auth\//.test(r.module))
    out.push(`${at}: the module must be under platform/ or lib/, never platform/auth/`);
  if (credentialWords.test(r.module))
    out.push(`${at}: the module's name names a credential`);
  for (const k of r.keys ?? []) {
    if (credentialWords.test(k)) out.push(`${at}: key ${k} names a credential`);
  }
  const page = src.read(r.file);
  const mod = src.read(r.module);
  if (page === undefined) out.push(`${at}: no such page`);
  if (mod === undefined) out.push(`${at}: no such module`);
  if (page === undefined || mod === undefined) return out;
  if (USE_CLIENT.test(page))
    out.push(
      `${at}: a "use client" page runs in the browser — it reads nothing at render`
    );

  // The module: server-only first, passes nothing on, its own text clean.
  const msf = parse(r.module, mod);
  const first = msf.statements[0];
  if (
    !first ||
    !ts.isImportDeclaration(first) ||
    first.importClause !== undefined ||
    !ts.isStringLiteral(first.moduleSpecifier) ||
    first.moduleSpecifier.text !== "server-only"
  ) {
    out.push(`${at}: the module must start with import "server-only"`);
  }
  for (const st of msf.statements) {
    if (ts.isExportDeclaration(st) && st.moduleSpecifier && !st.isTypeOnly)
      out.push(`${at}: the module passes on another module's exports`);
  }
  out.push(...bodyFindings(r.module, mod).map((f) => `${at}: ${f}`));

  // The page: still imports the module, only the registered names, by name.
  const resolve = src.resolve ?? resolveSpecifier;
  let imported = false;
  const psf = parse(r.file, page);
  /** The page's local names of the registered exports, and of the projection. */
  const readLocals = new Map<string, string>();
  const projectionLocals = new Set<string>();
  const visit = (n: ts.Node) => {
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      resolve(r.file, n.moduleSpecifier.text) === CLIENT_PLAIN_MODULE &&
      !n.importClause?.isTypeOnly
    ) {
      const b = n.importClause?.namedBindings;
      if (b && ts.isNamedImports(b))
        for (const el of b.elements)
          if ((el.propertyName ?? el.name).text === "toClientPlain" && !el.isTypeOnly)
            projectionLocals.add(el.name.text);
    }
    const spec =
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
        ? n.moduleSpecifier.text
        : ts.isCallExpression(n) &&
            (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
            n.arguments[0] &&
            ts.isStringLiteralLike(n.arguments[0])
          ? n.arguments[0].text
          : null;
    if (spec !== null && resolve(r.file, spec) === r.module) {
      imported = true;
      if (!ts.isImportDeclaration(n)) {
        out.push(`${at}: the page reaches the module other than by a named import`);
      } else if (!n.importClause?.isTypeOnly) {
        const c = n.importClause;
        if (c?.name) out.push(`${at}: the page imports the module's default export`);
        const b = c?.namedBindings;
        if (b && ts.isNamespaceImport(b))
          out.push(`${at}: the page imports the whole module (* as ${b.name.text})`);
        if (b && ts.isNamedImports(b)) {
          for (const el of b.elements) {
            const name = (el.propertyName ?? el.name).text;
            if (!el.isTypeOnly && !r.exports.includes(name))
              out.push(
                `${at}: the page imports ${name}, which the entry does not register`
              );
            if (!el.isTypeOnly) readLocals.set(el.name.text, name);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(psf);
  if (!imported) out.push(`${at}: the page no longer imports the module (a stale entry)`);
  out.push(...projectionFindings(r, psf, readLocals, projectionLocals, at));
  // R4 (review R3-A H-1): the projection is recognised by its binding, never by its name — no other
  // declaration in the page may be called toClientPlain (the checker layer,
  // serverReadBoundaryFindings, resolves every call's callee as well).
  for (const d of toClientPlainDeclarations(r.file, page, resolve))
    out.push(
      `${at}: the page declares its own toClientPlain (${d}) — only the import of ${CLIENT_PLAIN_MODULE}'s may exist`
    );
  return out;
}

const PROJECTION = "toClientPlain";

/**
 * Every declaration named `toClientPlain` in a source other than the import of the real one (R4,
 * review R3-A H-1): a function, a variable, a parameter, a destructured binding, a class, an import
 * of another module's name as `toClientPlain`, and any export of that name (a local re-export
 * included). platform/security/client-plain.ts's own declaration is the one allowed. Each entry
 * says which form it is.
 */
export function toClientPlainDeclarations(
  file: string,
  text: string,
  resolve: (from: string, spec: string) => string | null = resolveSpecifier
): string[] {
  if (file === CLIENT_PLAIN_MODULE) return [];
  const out: string[] = [];
  // R6 (review R5-A H-1): a name written as a string (`export { f as "toClientPlain" }`) is the
  // same name to a bundler.
  const named = (n: ts.Node | undefined): boolean =>
    !!n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === PROJECTION;
  const visit = (n: ts.Node) => {
    if (ts.isImportSpecifier(n) && named(n.name)) {
      const decl = n.parent.parent.parent;
      const real =
        ts.isStringLiteral(decl.moduleSpecifier) &&
        resolve(file, decl.moduleSpecifier.text) === CLIENT_PLAIN_MODULE &&
        ts.isIdentifier(n.name) &&
        (n.propertyName === undefined || ts.isIdentifier(n.propertyName)) &&
        (n.propertyName ?? n.name).text === PROJECTION;
      if (!real) out.push("an import of another name as toClientPlain");
    } else if (ts.isImportClause(n) && named(n.name)) out.push("a default import");
    else if (ts.isNamespaceImport(n) && named(n.name)) out.push("a namespace import");
    else if (ts.isExportSpecifier(n) && (named(n.name) || named(n.propertyName)))
      out.push("an export of toClientPlain");
    else if (ts.isVariableDeclaration(n) && named(n.name)) out.push("a variable");
    else if (ts.isBindingElement(n) && named(n.name)) out.push("a destructured binding");
    else if (ts.isParameter(n) && named(n.name)) out.push("a parameter");
    else if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) && named(n.name))
      out.push("a function");
    else if ((ts.isClassDeclaration(n) || ts.isClassExpression(n)) && named(n.name))
      out.push("a class");
    ts.forEachChild(n, visit);
  };
  visit(parse(file, text));
  return out;
}

/** The one module whose `toClientPlain` builds what crosses (R3). */
export const CLIENT_PLAIN_MODULE = "platform/security/client-plain.ts";

/**
 * R3 (reviews R2-A NF-1 / R2-B M1): the declared type of a value proves nothing about what Next
 * serialises, so the value itself is rebuilt at the boundary. Every use of a registered export in
 * the page must be exactly `toClientPlain(await read(…), ["k", …])` (or without the await): the
 * call's result goes straight into the projection, written out at the call with the registered keys
 * — no variable, no spread, no other path from the module's value to a prop.
 */
function projectionFindings(
  r: ServerRead,
  psf: ts.SourceFile,
  readLocals: ReadonlyMap<string, string>,
  projectionLocals: ReadonlySet<string>,
  at: string
): string[] {
  const out: string[] = [];
  const want = JSON.stringify([...r.keys].sort());
  const skipParens = (n: ts.Node): ts.Node => {
    let p = n.parent;
    while (p && ts.isParenthesizedExpression(p)) p = p.parent;
    return p;
  };
  const visit = (n: ts.Node) => {
    if (
      ts.isIdentifier(n) &&
      readLocals.has(n.text) &&
      !ts.isImportSpecifier(n.parent) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
    ) {
      const name = readLocals.get(n.text)!;
      let ok = false;
      const call = n.parent;
      if (ts.isCallExpression(call) && call.expression === n) {
        let value: ts.Node = call;
        let holder = skipParens(value);
        if (holder && ts.isAwaitExpression(holder)) {
          value = holder;
          holder = skipParens(value);
        }
        const first = (p: ts.CallExpression) => {
          let a: ts.Node | undefined = p.arguments[0];
          while (a && ts.isParenthesizedExpression(a)) a = a.expression;
          return a;
        };
        if (
          holder &&
          ts.isCallExpression(holder) &&
          ts.isIdentifier(holder.expression) &&
          projectionLocals.has(holder.expression.text) &&
          holder.arguments.length === 2 &&
          first(holder) === value
        ) {
          const keys = holder.arguments[1];
          const literal =
            ts.isArrayLiteralExpression(keys) &&
            keys.elements.every((e) => ts.isStringLiteralLike(e));
          const given = literal
            ? JSON.stringify(
                (keys as ts.ArrayLiteralExpression).elements
                  .map((e) => (e as ts.StringLiteralLike).text)
                  .sort()
              )
            : null;
          // Projected at the boundary; the keys are reported on their own when they differ.
          ok = true;
          if (given !== want)
            out.push(
              `${at}: the page projects ${name}'s result with keys other than the registered ones (an array of string literals equal to the entry's keys)`
            );
        }
      }
      if (!ok)
        out.push(
          `${at}: the page uses ${name} other than as toClientPlain(await ${name}(…), [the registered keys]) from ${CLIENT_PLAIN_MODULE}`
        );
    }
    ts.forEachChild(n, visit);
  };
  visit(psf);
  return out;
}

/** A type-checked program over `roots`, with the repository's compiler options. */
export function serverReadProgram(
  root: string,
  roots: readonly string[],
  planted: Readonly<Record<string, string>> = {}
): ts.Program {
  const cfg = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
  const options: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    incremental: false,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options, true);
  const abs = (p: string) => (p.startsWith("/") ? p : join(root, p));
  const plantedAbs = new Map(Object.entries(planted).map(([k, v]) => [abs(k), v]));
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, onError, create) => {
    const text = plantedAbs.get(name);
    return text !== undefined
      ? ts.createSourceFile(name, text, lang, true)
      : getSourceFile(name, lang, onError, create);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => plantedAbs.has(name) || fileExists(name);
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => plantedAbs.get(name) ?? readFile(name);
  return ts.createProgram(roots.map(abs), options, host);
}

/**
 * The dotted keys of each registered export's awaited return type, and every way it is not a tree
 * of plain values.
 */
export function serverReadTypeFindings(
  r: ServerRead,
  program: ts.Program,
  root: string,
  tokenNames: ReadonlySet<string>,
  credentialWords: RegExp
): string[] {
  const at = `serverReads ${r.file} → ${r.module}`;
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(join(root, r.module));
  if (!sf) return [`${at}: the module is not in the program`];
  const modSym = checker.getSymbolAtLocation(sf);
  if (!modSym) return [`${at}: the module exports nothing`];
  const exported = new Map(checker.getExportsOfModule(modSym).map((s) => [s.name, s]));
  const out: string[] = [];
  for (const name of r.exports) {
    const sym = exported.get(name);
    if (!sym) {
      out.push(`${at}: ${name} is not exported`);
      continue;
    }
    const type = checker.getTypeOfSymbolAtLocation(sym, sf);
    const sigs = type.getCallSignatures();
    if (sigs.length !== 1) {
      out.push(`${at}: ${name} is not one function`);
      continue;
    }
    const ret =
      checker.getAwaitedType(sigs[0].getReturnType()) ?? sigs[0].getReturnType();
    const keys: string[] = [];
    walk(ret, "");
    const want = [...r.keys].sort();
    const got = [...new Set(keys)].sort();
    if (JSON.stringify(want) !== JSON.stringify(got))
      out.push(
        `${at}: ${name} returns keys [${got.join(", ")}], registered [${want.join(", ")}]`
      );

    function walk(t: ts.Type, path: string, depth = 0): void {
      const label = path || "(the value)";
      if (depth > 6) {
        out.push(`${at}: ${name} ${label} nests too deep`);
        return;
      }
      const parts = t.isUnion() ? t.types : [t];
      const solid = parts.filter(
        (p) => !(p.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))
      );
      if (solid.length === 0) return;
      const plain = solid.every(
        (p) =>
          p.flags &
          (ts.TypeFlags.Boolean |
            ts.TypeFlags.BooleanLiteral |
            ts.TypeFlags.Number |
            ts.TypeFlags.NumberLiteral)
      );
      if (plain) return;
      if (
        solid.length !== 1 ||
        !(solid[0].flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))
      ) {
        out.push(
          `${at}: ${name} ${label} is ${checker.typeToString(t)}, not a boolean, a number, null or a plain object`
        );
        return;
      }
      const o = solid[0];
      if (
        checker.isArrayType(o) ||
        checker.isTupleType(o) ||
        o.getCallSignatures().length > 0 ||
        o.getConstructSignatures().length > 0 ||
        o.getStringIndexType() ||
        o.getNumberIndexType()
      ) {
        out.push(
          `${at}: ${name} ${label} is ${checker.typeToString(o)}, not a plain object`
        );
        return;
      }
      for (const prop of o.getProperties()) {
        const key = path ? `${path}.${prop.name}` : prop.name;
        keys.push(key);
        if (tokenNames.has(prop.name) || credentialWords.test(prop.name))
          out.push(`${at}: ${name} returns ${key}, named like a credential`);
        walk(checker.getTypeOfSymbolAtLocation(prop, sf!), key, depth + 1);
      }
    }
  }
  return out;
}

/**
 * The boundary, read by the type checker (R4, reviews R3-A H-1 / M-1): in the page, every call of a
 * registered export (its symbol, alias-resolved, declared in the registered module) must
 *   - be the first argument (or its `await`) of a call whose callee's symbol, alias-resolved, is
 *     the `toClientPlain` function platform/security/client-plain.ts exports — a look-alike in any
 *     scope (a const, a parameter, a destructured local, an inner function) is not it;
 *   - take only arguments the checker types as string, number, boolean, null or undefined: no
 *     object the module could write into, no array, no function it could call back — and, since
 *     a cast makes the checker say so of anything (R6, review R5-A L-1), no argument, nor the
 *     initializer of any local it names (followed through locals), may hold an `as` / `<T>`
 *     assertion, a `!`, a `satisfies`, or a value the checker types as `any` or `unknown`;
 *   - be called directly in the body of the page's own component, outside any `try` (R6, review
 *     R5-A L-2): no nested function, so no `.catch` or rejection handler of the page's can hold
 *     the read's error, and no catch clause can render it.
 * `program` must hold the page (serverReadProgram(root, [r.file, r.module])).
 */
export function serverReadBoundaryFindings(
  r: ServerRead,
  program: ts.Program,
  root: string
): string[] {
  const at = `serverReads ${r.file} → ${r.module}`;
  const checker = program.getTypeChecker();
  const page = program.getSourceFile(join(root, r.file));
  if (!page) return [`${at}: the page is not in the program`];
  const moduleFile = join(root, r.module);
  const plainFile = join(root, CLIENT_PLAIN_MODULE);
  const target = (n: ts.Node): ts.Symbol | undefined => {
    let sym = checker.getSymbolAtLocation(n);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    return sym;
  };
  const declaredIn = (sym: ts.Symbol | undefined, file: string, name?: string) =>
    !!sym &&
    (name === undefined || sym.name === name) &&
    (sym.declarations ?? []).some((d) => d.getSourceFile().fileName === file);
  const PRIMITIVE =
    ts.TypeFlags.String |
    ts.TypeFlags.StringLiteral |
    ts.TypeFlags.Number |
    ts.TypeFlags.NumberLiteral |
    ts.TypeFlags.Boolean |
    ts.TypeFlags.BooleanLiteral |
    ts.TypeFlags.Null |
    ts.TypeFlags.Undefined;
  const primitive = (t: ts.Type): boolean =>
    (t.isUnion() ? t.types : [t]).every((p) => (p.flags & PRIMITIVE) !== 0);
  const ANY = ts.TypeFlags.Any | ts.TypeFlags.Unknown;
  /** Casts and any/unknown in `e`, and in the initializers of the locals it names (R6, L-1). */
  const trusted = (e: ts.Node, seen: Set<ts.Node>, depth: number): string[] => {
    const why: string[] = [];
    const walk = (n: ts.Node) => {
      if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n))
        why.push("an assertion");
      else if (ts.isNonNullExpression(n)) why.push("a non-null assertion");
      else if (ts.isSatisfiesExpression(n)) why.push("a satisfies");
      if (ts.isExpression(n) && checker.getTypeAtLocation(n).flags & ANY)
        why.push(`a value typed ${checker.typeToString(checker.getTypeAtLocation(n))}`);
      if (ts.isIdentifier(n) && depth < 4) {
        const sym = checker.getSymbolAtLocation(n);
        for (const d of sym?.declarations ?? []) {
          if (seen.has(d)) continue;
          seen.add(d);
          if (ts.isVariableDeclaration(d) && d.initializer)
            why.push(...trusted(d.initializer, seen, depth + 1));
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(e);
    return why;
  };
  /**
   * Where an argument comes from (R7, review R6-A L-1): a string literal, `null`, or a header read
   * — `h.get("<name>")` on the `await headers()` of `next/headers` — directly or through a `const`
   * that holds one. Nothing else: no call to a helper (whose body could return any object as a
   * string), no parameter, no `let`, no expression built from other values. Returns why not, or
   * null when the argument is one of those.
   */
  const notAHeaderRead = (e: ts.Expression, depth: number): string | null => {
    let x: ts.Expression = e;
    while (ts.isParenthesizedExpression(x)) x = x.expression;
    if (ts.isStringLiteralLike(x) || x.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isIdentifier(x)) {
      const decls = checker.getSymbolAtLocation(x)?.declarations ?? [];
      const d = decls.length === 1 ? decls[0] : undefined;
      if (
        !d ||
        !ts.isVariableDeclaration(d) ||
        !d.initializer ||
        !ts.isVariableDeclarationList(d.parent) ||
        (d.parent.flags & ts.NodeFlags.Const) === 0
      )
        return `${x.text}, which is not a const holding a header read`;
      if (depth >= 4) return `${x.text}, a chain of consts too long to follow`;
      return notAHeaderRead(d.initializer, depth + 1);
    }
    if (
      ts.isCallExpression(x) &&
      ts.isPropertyAccessExpression(x.expression) &&
      x.expression.name.text === "get" &&
      x.arguments.length === 1 &&
      ts.isStringLiteralLike(x.arguments[0])
    ) {
      let receiver: ts.Expression = x.expression.expression;
      while (ts.isParenthesizedExpression(receiver)) receiver = receiver.expression;
      const isHeaders = (call: ts.Expression): boolean => {
        let c = call;
        while (ts.isParenthesizedExpression(c)) c = c.expression;
        if (ts.isAwaitExpression(c)) c = c.expression;
        if (!ts.isCallExpression(c) || c.arguments.length !== 0) return false;
        const sym = target(c.expression);
        return (
          !!sym &&
          sym.name === "headers" &&
          (sym.declarations ?? []).some((dd) =>
            /next\/dist\/server\/request\/headers|next\/headers/.test(
              dd.getSourceFile().fileName
            )
          )
        );
      };
      if (isHeaders(receiver)) return null;
      if (ts.isIdentifier(receiver)) {
        const decls = checker.getSymbolAtLocation(receiver)?.declarations ?? [];
        const d = decls.length === 1 ? decls[0] : undefined;
        if (
          d &&
          ts.isVariableDeclaration(d) &&
          d.initializer &&
          ts.isVariableDeclarationList(d.parent) &&
          (d.parent.flags & ts.NodeFlags.Const) !== 0 &&
          isHeaders(d.initializer)
        )
          return null;
      }
      return "a .get() on something other than the request's headers()";
    }
    return `${ts.SyntaxKind[x.kind]} (${x.getText().slice(0, 40)})`;
  };
  /** The page's own component: its default export function. */
  const component = page.statements.find(
    (st) =>
      ts.isFunctionDeclaration(st) &&
      (ts.getCombinedModifierFlags(st) & ts.ModifierFlags.ExportDefault) ===
        ts.ModifierFlags.ExportDefault
  );
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const sym = target(n.expression);
      if (declaredIn(sym, moduleFile) && sym && r.exports.includes(sym.name)) {
        const name = sym.name;
        n.arguments.forEach((a, i) => {
          if (!primitive(checker.getTypeAtLocation(a)))
            out.push(
              `${at}: ${name}'s argument ${i + 1} is ${checker.typeToString(checker.getTypeAtLocation(a))} — a registered read takes only strings, numbers, booleans, null or undefined`
            );
          const origin = notAHeaderRead(a, 0);
          if (origin !== null)
            out.push(
              `${at}: ${name}'s argument ${i + 1} comes from ${origin} — a registered read takes only a string literal, null, or a header read (headers().get("<name>")), directly or through a const`
            );
          for (const why of [...new Set(trusted(a, new Set(), 0))])
            out.push(
              `${at}: ${name}'s argument ${i + 1} rests on ${why} — the checker's answer is not trusted there`
            );
        });
        // Where it is called: straight in the component, outside any try (R6, R5-A L-2).
        for (let up: ts.Node = n.parent; up && up !== page; up = up.parent) {
          if (
            ts.isTryStatement(up) &&
            n.pos >= up.tryBlock.pos &&
            n.end <= up.tryBlock.end
          )
            out.push(
              `${at}: ${name} is called inside a try — its error could reach the page`
            );
          if (ts.isFunctionLike(up) && up !== component) {
            out.push(
              `${at}: ${name} is called in a nested function — only in the page's own component`
            );
            break;
          }
        }
        let value: ts.Node = n;
        let holder: ts.Node = n.parent;
        while (ts.isParenthesizedExpression(holder)) holder = holder.parent;
        if (ts.isAwaitExpression(holder)) {
          value = holder;
          holder = holder.parent;
          while (ts.isParenthesizedExpression(holder)) holder = holder.parent;
        }
        let first: ts.Node | undefined = ts.isCallExpression(holder)
          ? holder.arguments[0]
          : undefined;
        while (first && ts.isParenthesizedExpression(first)) first = first.expression;
        const projected =
          ts.isCallExpression(holder) &&
          first === value &&
          declaredIn(target(holder.expression), plainFile, PROJECTION);
        if (!projected)
          out.push(
            `${at}: ${name}'s result does not go straight into ${CLIENT_PLAIN_MODULE}'s toClientPlain (resolved by the checker, not by name)`
          );
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(page);
  return out;
}

/**
 * R4 (review R3-A L-2): a server-read module (one that starts with `import "server-only"` and is
 * read at render by a page) is imported at run time only by the page that registers it — no second
 * page, no lib wrapper, no re-exporting entry. Type-only imports are allowed (they emit nothing).
 * `modules` lists the server-read modules; `reads` the register's entries.
 */
export function serverReadImporterFindings(
  files: readonly string[],
  readFile: (rel: string) => string,
  modules: readonly string[],
  reads: readonly ServerRead[],
  resolve: (from: string, spec: string) => string | null = resolveSpecifier
): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (modules.includes(f)) continue;
    const sf = parse(f, readFile(f));
    const found = (spec: string) => {
      const to = resolve(f, spec);
      if (to === null || !modules.includes(to)) return;
      if (reads.some((r) => r.file === f && r.module === to)) return;
      out.push(
        `${f} imports ${to}, a server read only its registered page may import (client-credential-register.json serverReads)`
      );
    };
    const visit = (n: ts.Node) => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier)) {
        const c = n.importClause;
        const typeOnly =
          c?.isTypeOnly === true ||
          (c !== undefined &&
            c.name === undefined &&
            c.namedBindings !== undefined &&
            ts.isNamedImports(c.namedBindings) &&
            c.namedBindings.elements.length > 0 &&
            c.namedBindings.elements.every((e) => e.isTypeOnly));
        if (!typeOnly) found(n.moduleSpecifier.text);
      } else if (
        ts.isExportDeclaration(n) &&
        n.moduleSpecifier &&
        ts.isStringLiteralLike(n.moduleSpecifier)
      ) {
        const c = n.exportClause;
        const typeOnly =
          n.isTypeOnly ||
          (c !== undefined &&
            ts.isNamedExports(c) &&
            c.elements.length > 0 &&
            c.elements.every((e) => e.isTypeOnly));
        if (!typeOnly) found(n.moduleSpecifier.text);
      } else if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
        n.arguments[0] &&
        ts.isStringLiteralLike(n.arguments[0])
      ) {
        found(n.arguments[0].text);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Whether a module's first statement is `import "server-only"`. */
export function isServerOnly(file: string, text: string): boolean {
  const first = parse(file, text).statements[0];
  return (
    !!first &&
    ts.isImportDeclaration(first) &&
    first.importClause === undefined &&
    ts.isStringLiteral(first.moduleSpecifier) &&
    first.moduleSpecifier.text === "server-only"
  );
}

/** The names a module exports as values (declarations and `export { … }` of its own). */
function exportedNames(file: string, text: string): string[] {
  const out: string[] = [];
  for (const st of parse(file, text).statements) {
    const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
    const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (
      exported &&
      (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
      st.name
    )
      out.push(st.name.text);
    if (exported && ts.isVariableStatement(st))
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name)) out.push(d.name.text);
    if (
      ts.isExportDeclaration(st) &&
      !st.isTypeOnly &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    )
      for (const el of st.exportClause.elements)
        if (!el.isTypeOnly) out.push(el.name.text);
  }
  return out;
}

/**
 * The server-read modules, derived (R6, reviews R5-A M-1 / L-3 — no hand-kept list): every register
 * entry's module, and every tracked server-only module that exports a name some entry registers as
 * a read.
 */
export function serverReadModules(
  files: readonly string[],
  readFile: (rel: string) => string,
  reads: readonly ServerRead[]
): string[] {
  const names = new Set(reads.flatMap((r) => r.exports));
  const found = files.filter((f) => {
    if (!/\.[cm]?[jt]sx?$/.test(f)) return false;
    const text = readFile(f);
    return isServerOnly(f, text) && exportedNames(f, text).some((n) => names.has(n));
  });
  return [...new Set([...reads.map((r) => r.module), ...found])].sort();
}

/**
 * The derived list, cross-checked against the register (R6): a server-only module that exports a
 * registered read's name but is no entry's module is refused, and so is a server-only module a page
 * imports at run time without an entry for that page and module.
 */
export function serverReadRegisterFindings(
  files: readonly string[],
  readFile: (rel: string) => string,
  reads: readonly ServerRead[],
  resolve: (from: string, spec: string) => string | null = resolveSpecifier
): string[] {
  const out: string[] = [];
  const registered = new Set(reads.map((r) => r.module));
  for (const m of serverReadModules(files, readFile, reads))
    if (!registered.has(m))
      out.push(
        `${m} is a server-only module exporting a registered read's name, but no entry names it`
      );
  for (const page of files.filter((f) => /^app\/(?:.+\/)?page\.[cm]?[jt]sx?$/.test(f))) {
    const text = readFile(page);
    const visit = (n: ts.Node) => {
      if (
        ts.isImportDeclaration(n) &&
        ts.isStringLiteralLike(n.moduleSpecifier) &&
        !n.importClause?.isTypeOnly
      ) {
        const to = resolve(page, n.moduleSpecifier.text);
        if (
          to !== null &&
          files.includes(to) &&
          isServerOnly(to, readFile(to)) &&
          !reads.some((r) => r.file === page && r.module === to)
        )
          out.push(
            `${page} imports the server-only module ${to} without a serverReads entry`
          );
      }
      ts.forEachChild(n, visit);
    };
    visit(parse(page, text));
  }
  return out;
}

/** The repository's own reader, for the real entries. */
export const repoText =
  (root: string) =>
  (rel: string): string | undefined => {
    const abs = join(root, rel);
    return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
  };
