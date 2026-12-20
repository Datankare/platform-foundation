/**
 * __tests__/helpers/audio-path-scan.ts — the rules that keep audio on one path, as pure functions
 * over source texts (TASK-235, ADR-061 Part 2; DESIGN-56f2 §4.4 with CONFIRM-56f2 E6, E9–E14)
 *
 * Every rule reads the TypeScript AST — identifiers, import declarations, string and numeric
 * literals, casts — never comments (except G7, which is a text rule over every tracked file and
 * says so). Every "imported only by" rule resolves a specifier to a repository path the one way
 * (`resolveSpecifier`: "@/" and relative paths, with or without an extension, a trailing "/index")
 * and counts `import`, `import()`, `require()`, `export … from` and `export *`. Used by
 * __tests__/audio-one-path-guard.test.ts and __tests__/browser-audio-imports.test.ts.
 */

import { join, resolve } from "path";
import ts from "typescript";
import {
  compilerResolve,
  moduleKey,
  outsideRepository,
  specifierPath,
} from "./specifier";

export interface ImportFact {
  readonly specifier: string;
  readonly names: readonly string[];
  readonly typeOnly: boolean;
  /** An `export … from` or `export *`: the module passes the names on. */
  readonly reExport: boolean;
}

const sourceOf = (file: string, text: string) =>
  ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    /\.(?:tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : undefined
  );

/** The compiler options G11's checker uses: the repository's, with plain JavaScript typed too. */
function g11Options(root: string): ts.CompilerOptions {
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config ?? {}, ts.sys, root);
  return {
    ...parsed.options,
    allowJs: true,
    noEmit: true,
    skipLibCheck: true,
    incremental: false,
    plugins: [],
  };
}

/**
 * One program over the repository's sources, for G11's type rules (R7B): built once by the guard
 * and handed to every `g11DynamicSpecifiers` call.
 */
export function g11Program(root: string, files: readonly string[]): ts.Program {
  return ts.createProgram(
    files.map((f) => resolve(root, f)),
    g11Options(root)
  );
}

const LIB_CACHE = new Map<string, ts.SourceFile | undefined>();
/** A program over one text alone (a self-test's snippet), the libraries' files parsed once. */
function snippetProgram(name: string, text: string): ts.Program {
  const options: ts.CompilerOptions = {
    ...g11Options(process.cwd()),
    types: [],
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  };
  const host = ts.createCompilerHost(options, true);
  const fromDisk = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, language, onError, create) => {
    if (fileName === name)
      return ts.createSourceFile(
        fileName,
        text,
        language,
        true,
        /\.(?:tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : undefined
      );
    if (!LIB_CACHE.has(fileName))
      LIB_CACHE.set(fileName, fromDisk(fileName, language, onError, create));
    return LIB_CACHE.get(fileName);
  };
  const exists = host.fileExists.bind(host);
  host.fileExists = (f) => f === name || exists(f);
  const readText = host.readFile.bind(host);
  host.readFile = (f) => (f === name ? text : readText(f));
  return ts.createProgram([name], options, host);
}

/** The source and a checker for G11: from the repository's program, or one over `text` alone. */
function typedSource(
  file: string,
  text: string,
  program?: ts.Program
): { source: ts.SourceFile; checker: ts.TypeChecker } {
  const inRepo = program?.getSourceFile(resolve(process.cwd(), file));
  if (program && inRepo && inRepo.text === text)
    return { source: inRepo, checker: program.getTypeChecker() };
  const name = resolve("/__g11__", file);
  const own = snippetProgram(name, text);
  const source = own.getSourceFile(name);
  if (!source) throw new Error(`G11 could not read ${file}`);
  return { source, checker: own.getTypeChecker() };
}

/**
 * Every import and re-export of a source text (static, dynamic, require; namespace and `*` as "*").
 */
export function importFacts(file: string, text: string): ImportFact[] {
  const out: ImportFact[] = [];
  const visit = (n: ts.Node) => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      const names: string[] = [];
      let typeOnly = false;
      if (ts.isImportDeclaration(n)) {
        const clause = n.importClause;
        typeOnly = !!clause?.isTypeOnly;
        const b = clause?.namedBindings;
        if (b && ts.isNamedImports(b)) {
          const valueNames = b.elements.filter((el) => !el.isTypeOnly);
          if (b.elements.length > 0 && valueNames.length === 0) typeOnly = true;
          for (const el of b.elements) names.push((el.propertyName ?? el.name).text);
        } else if (b && ts.isNamespaceImport(b)) names.push("*");
        if (clause?.name) names.push("default");
      } else {
        typeOnly = n.isTypeOnly;
        const c = n.exportClause;
        if (c && ts.isNamedExports(c)) {
          for (const el of c.elements) names.push((el.propertyName ?? el.name).text);
        } else names.push("*");
      }
      out.push({
        specifier: n.moduleSpecifier.text,
        names,
        typeOnly,
        reExport: ts.isExportDeclaration(n),
      });
    }
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      out.push({
        specifier: n.arguments[0].text,
        names: ["*"],
        typeOnly: false,
        reExport: false,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sourceOf(file, text));
  return out;
}

/**
 * A specifier as a repository path without its extension: "@/x" and relative paths resolved from
 * the importing file; any .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts ending and a trailing "/index"
 * removed — so every spelling of one module compares equal. A package name is returned as is.
 */
export function resolveSpecifier(from: string, spec: string): string {
  // The compiler's own answer first (R4, R3-A M-3); then the one normaliser (R2, B-H2) for what it
  // cannot place (a planted file in a self-test).
  const p = specifierPath(from, spec);
  if (p === null) return spec;
  const c = compilerResolve(from, spec);
  return moduleKey(c !== null && c !== "outside" ? c : p);
}

/**
 * G11's type rules (R7B), over one checker: what a key can be, whether a value may be a function,
 * and the destructuring and global-object forms. `strings` holds the file's string constants.
 */
function g11TypeRules(
  checker: ts.TypeChecker,
  strings: ReadonlyMap<string, ReadonlySet<string>>,
  LOADING_MEMBERS: ReadonlySet<string>
) {
  const unwrap = unwrapExpression;
  const isTypePosition = (node: ts.Node) =>
    ts.isTypeReferenceNode(node.parent) ||
    ts.isExpressionWithTypeArguments(node.parent) ||
    ts.isTypeQueryNode(node.parent);
  /** Every string a constant expression can be, or undefined when it is not one. */
  const folded = (e: ts.Expression, depth = 0): string[] | undefined => {
    const x = unwrap(e);
    if (depth > 8) return undefined;
    if (ts.isStringLiteralLike(x)) return [x.text];
    if (ts.isNumericLiteral(x)) return [String(Number(x.text))];
    if (ts.isIdentifier(x)) {
      const known = strings.get(x.text);
      if (known) return [...known];
      const declared = constInitializer(x);
      return declared ? folded(declared, depth + 1) : undefined;
    }
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const a = folded(x.left, depth + 1);
      const b = folded(x.right, depth + 1);
      return a && b ? a.flatMap((l) => b.map((r) => l + r)) : undefined;
    }
    if (ts.isTemplateExpression(x)) {
      let out = [x.head.text];
      for (const span of x.templateSpans) {
        const part = folded(span.expression, depth + 1);
        if (!part) return undefined;
        out = out.flatMap((l) => part.map((r) => l + r + span.literal.text));
      }
      return out;
    }
    if (ts.isConditionalExpression(x)) {
      const a = folded(x.whenTrue, depth + 1);
      const b = folded(x.whenFalse, depth + 1);
      return a && b ? [...a, ...b] : undefined;
    }
    return undefined;
  };
  /** A `const`'s initializer, by the checker's symbol (any scope). */
  const constInitializer = (id: ts.Identifier): ts.Expression | undefined => {
    const decl = checker.getSymbolAtLocation(id)?.valueDeclaration;
    return decl &&
      ts.isVariableDeclaration(decl) &&
      ts.isIdentifier(decl.name) &&
      decl.initializer &&
      ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const
      ? decl.initializer
      : undefined;
  };
  /** The types a type stands for: a union's or an intersection's members, a generic's bound. */
  const partsOf = (t: ts.Type, depth = 0): ts.Type[] => {
    if (depth > 8) return [t];
    if (t.isUnion() || t.isIntersection())
      return t.types.flatMap((p) => partsOf(p, depth + 1));
    if (t.flags & (ts.TypeFlags.TypeParameter | ts.TypeFlags.Index)) {
      const bound = checker.getBaseConstraintOfType(t);
      return bound && bound !== t ? partsOf(bound, depth + 1) : [t];
    }
    return [t];
  };
  const SAFE_KEY =
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.Undefined |
    ts.TypeFlags.Null |
    ts.TypeFlags.Never;
  /**
   * R7B: whether a computed key provably names no loading member — a constant that is not one, or a
   * type the checker proves is a number, a symbol, or string literals none of which is one. A
   * `string`, `any`, `unknown`, a template type or an unbounded generic is not proof.
   */
  const keySafe = (e: ts.Expression): boolean => {
    const constant = folded(e);
    if (constant) return !constant.some((k) => LOADING_MEMBERS.has(k));
    // The key as written and under its casts: a cast proves nothing (`k as keyof typeof f`).
    return [e, unwrap(e)].every((x) =>
      partsOf(checker.getTypeAtLocation(x)).every(
        (p) =>
          (p.flags & SAFE_KEY) !== 0 ||
          (p.isStringLiteral() && !LOADING_MEMBERS.has(p.value))
      )
    );
  };
  /** Whether a type is the global object's (`typeof globalThis`, `Window`). */
  const isGlobalType = (t: ts.Type) =>
    partsOf(t).some((p) => {
      const name = p.getSymbol()?.getName();
      return name === "globalThis" || name === "Window";
    });
  /**
   * R7B: whether a value may be a function at run time (its `constructor` is Function): the checker
   * says it is callable or constructible, or cannot say (`any`, `unknown`, `object`, `{}`,
   * `Function`, `Object`, an unbounded generic) — or it is itself read by a computed key not proved
   * safe (whose answer may be any member, `constructor` included), or a `const` holding such a
   * read.
   */
  const unsafeRead = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    return ts.isElementAccessExpression(x) && !keySafe(x.argumentExpression);
  };
  const mayBeFunction = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    if (unsafeRead(x)) return true;
    if (ts.isIdentifier(x)) {
      const declared = constInitializer(x);
      if (declared && unsafeRead(declared)) return true;
    }
    return partsOf(checker.getTypeAtLocation(x)).some((p) => {
      if (
        p.flags &
        (ts.TypeFlags.Any |
          ts.TypeFlags.Unknown |
          ts.TypeFlags.NonPrimitive |
          ts.TypeFlags.TypeParameter)
      )
        return true;
      if (p.getCallSignatures().length > 0 || p.getConstructSignatures().length > 0)
        return true;
      const name = p.getSymbol()?.getName();
      if (
        name === "Function" ||
        name === "Object" ||
        name === "globalThis" ||
        name === "Window"
      )
        return true;
      return (
        (p.flags & ts.TypeFlags.Object) !== 0 &&
        checker.getPropertiesOfType(p).length === 0 &&
        checker.getIndexInfosOfType(p).length === 0
      );
    });
  };
  /** Whether an element access is only written (`o[k] = v`, `delete o[k]`): no value is read. */
  const assignedTo = (node: ts.ElementAccessExpression): boolean => {
    let x: ts.Node = node;
    while (ts.isParenthesizedExpression(x.parent) || ts.isNonNullExpression(x.parent))
      x = x.parent;
    const up = x.parent;
    return (
      (ts.isBinaryExpression(up) &&
        up.left === x &&
        up.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
      ts.isDeleteExpression(up)
    );
  };
  /** R7B: a destructured member that is a loading member, or a computed one not proved safe. */
  const loadingName = (name: ts.PropertyName | ts.BindingName | undefined): boolean => {
    if (!name) return false;
    if (ts.isComputedPropertyName(name)) return !keySafe(name.expression);
    if (
      ts.isIdentifier(name) ||
      ts.isStringLiteralLike(name) ||
      ts.isNumericLiteral(name)
    )
      return LOADING_MEMBERS.has(name.text);
    return false;
  };
  /** R7B: an object pattern that is the target of an assignment (`({ constructor: C } = f)`). */
  const assignedPattern = (node: ts.ObjectLiteralExpression): boolean => {
    let x: ts.Node = node;
    while (ts.isParenthesizedExpression(x.parent)) x = x.parent;
    const p = x.parent;
    return (
      (ts.isBinaryExpression(p) &&
        p.left === x &&
        p.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
      ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === x) ||
      // nested: `({ a: { constructor: C } } = o)`, `[{ constructor: C }] = [f]`
      ((ts.isPropertyAssignment(p) || ts.isArrayLiteralExpression(p)) && patternRoot(p))
    );
  };
  const patternRoot = (p: ts.Node): boolean => {
    let x: ts.Node = p;
    while (
      ts.isPropertyAssignment(x) ||
      ts.isArrayLiteralExpression(x) ||
      ts.isObjectLiteralExpression(x) ||
      ts.isParenthesizedExpression(x) ||
      ts.isSpreadElement(x)
    ) {
      const up: ts.Node = x.parent;
      if (
        (ts.isBinaryExpression(up) &&
          up.left === x &&
          up.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
        ((ts.isForOfStatement(up) || ts.isForInStatement(up)) && up.initializer === x)
      )
        return true;
      x = up;
    }
    return false;
  };
  /** Identifiers counted by the identifier rule below wherever they stand as a binding. */
  const isLoadingIdentifier = (name: ts.PropertyName) =>
    ts.isIdentifier(name) &&
    (name.text === "eval" || name.text === "Function" || name.text === "require");
  /**
   * R7B: whether a global object's name, here, hands the global object on as a value: not a member
   * access on it (the rules above), `typeof`, `in`, a comparison, a local declaration's own name or
   * a local of that name, nor the `const g = globalThis` / `g = globalThis` forms counted above.
   */
  const handedOn = (id: ts.Identifier): boolean => {
    const decls = checker.getSymbolAtLocation(id)?.declarations ?? [];
    if (decls.some((d) => !d.getSourceFile().isDeclarationFile)) return false;
    if (isTypePosition(id)) return false;
    let x: ts.Node = id;
    while (
      ts.isParenthesizedExpression(x.parent) ||
      ts.isAsExpression(x.parent) ||
      ts.isNonNullExpression(x.parent) ||
      ts.isTypeAssertionExpression(x.parent) ||
      ts.isSatisfiesExpression(x.parent)
    )
      x = x.parent;
    const up = x.parent;
    if (ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up))
      return up.expression !== x;
    if (ts.isTypeOfExpression(up) || ts.isTypeQueryNode(up) || ts.isModuleDeclaration(up))
      return false;
    if (ts.isVariableDeclaration(up) && up.initializer === x) return false;
    if (ts.isBinaryExpression(up)) {
      const op = up.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsToken && up.right === x) return false;
      if (op === ts.SyntaxKind.InKeyword && up.right === x) return false;
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken
      )
        return false;
    }
    return true;
  };
  return {
    folded,
    keySafe,
    isGlobalType,
    mayBeFunction,
    assignedTo,
    loadingName,
    assignedPattern,
    isLoadingIdentifier,
    handedOn,
  };
}

/** Where a rule counted: `file:line` and the start of the node's text. */
function siteOf(file: string, source: ts.SourceFile, node: ts.Node): string {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${file}:${line + 1} ${node.getText(source).slice(0, 80)}`;
}

/** An expression under its parentheses and casts. */
function unwrapExpression(e: ts.Expression): ts.Expression {
  let x = e;
  while (
    ts.isParenthesizedExpression(x) ||
    ts.isAsExpression(x) ||
    ts.isNonNullExpression(x) ||
    ts.isTypeAssertionExpression(x) ||
    ts.isSatisfiesExpression(x)
  )
    x = x.expression;
  return x;
}

/**
 * G11 (R3, review R2-A NF-3; R4, review R3-A M-2): every way code is loaded other than a literal
 * static import or a literal `import()` / `require()` call. No guard can tell what such a load
 * reaches (a bundler turns `import("@/platform/voice/" + x)` or `require.context(dir)` into a
 * context module holding every file there), so outside a registered exception it is refused.
 * Counted, each once:
 *   - `import(x)` / `require(x)` whose specifier is not a literal (no-substitution templates are);
 *   - `require` used other than as the callee of a literal call: as a value (`const r = require`,
 *     `(0, require)(x)`), `require.call` / `.apply` / `.context` / `.resolve` (not `require.main`,
 *     a script's "am I run directly" check, which loads nothing), and
 *     `module.require`, `globalThis.require`, `global.require`, `window.require`;
 *   - `createRequire`, `getBuiltinModule`, `__non_webpack_require__`, any use;
 *   - `import.meta.webpackContext` and `import.meta.glob`;
 *   - `eval`, any use; `Function(…)` and `new Function(…)`;
 *   - R6 (review R5-A M-2): `new Worker(…)` / `new SharedWorker(…)` and
 *     `navigator.serviceWorker.register(…)` (a bundler follows a worker's module with no import
 *     edge), any `new URL(…, import.meta.url)` (an asset or module URL the bundler resolves);
 *     `Function` used as any value (`const F = Function`, `Reflect.construct(Function, …)`) and a
 *     `.constructor` reached for anything but its `.name` (`(() => {}).constructor(src)`,
 *     `module.constructor._load`); an element access on `globalThis` / `global` / `window` /
 *     `self` (`globalThis["require"]`, `globalThis["eval"]`); an import of `vm` / `node:vm`;
 *     `process.binding` / `process.dlopen`; `__webpack_require__`, `importScripts`; and
 *     `setTimeout` / `setInterval` given a string to evaluate;
 *   - R7 (review R6-A M-2): by shape, not spelling — a member eval / Function / constructor /
 *     require reached by a dot or by any string-valued key (a literal, a template, or a string
 *     constant: `f["constructor"]`, `const k = "constructor"; f[k]`, `module["require"]`), on any
 *     object, through parentheses or a cast; any computed member of the global object or of a
 *     local alias of it; a string-named member of `module`, `process` or `navigator`
 *     (`process["binding"]`, `navigator["serviceWorker"]`); a global object held in a local
 *     (`const g = globalThis`; not one used only as `g[<symbol>]`, a per-process slot whose key
 *     names no loader); `Reflect.get/apply/construct` or
 *     `Object.getOwnPropertyDescriptor(s)` on a global object, eval or require; a string handed
 *     to `setTimeout` / `setInterval` / `setImmediate` however reached (`window.setTimeout("…")`);
 *     `new window.Worker(…)`; `document.createElement("script")`; `import.meta["url"]`;
 *   - R7B (the four respellings the R7 audit found, and their class): a key folded from a
 *     concatenation or a template of constants (`"con" + "structor"`); a computed key the type
 *     checker cannot prove names no loading member (a `string` parameter, `any`, a generic key)
 *     on a value that may be a function, the global object, or the result of such an access; a
 *     destructured loading member (`const { constructor: C } = f`, `({ [k]: C } = f)`); and the
 *     global object handed on as a value (`{ a: globalThis }`, `f(window)`), but for a member
 *     access on it, `typeof`, `in` and a comparison. The checker comes from `program` (one built
 *     by `g11Program` over the repository) or, without one, from a program over `text` alone;
 *     `sites`, when given, receives each counted place (`file:line text`).
 */
export function g11DynamicSpecifiers(
  file: string,
  text: string,
  program?: ts.Program,
  sites?: string[]
): number {
  let n = 0;
  const LOADERS = new Set([
    "createRequire",
    "getBuiltinModule",
    "__non_webpack_require__",
    "__webpack_require__",
    "importScripts",
  ]);
  const GLOBALS = new Set(["globalThis", "global", "window", "self"]);
  /** R7 (review R6-A M-2): the members that reach a loader or an evaluator, by any spelling. */
  const LOADING_MEMBERS = new Set(["eval", "Function", "constructor", "require"]);
  /** Objects whose members are refused when named by a string (a computed spelling). */
  const GUARDED_OWNERS = new Set([...GLOBALS, "module", "process", "navigator"]);
  const typed = typedSource(file, text, program);
  const source = typed.source;
  const checker = typed.checker;
  const unwrap = (e: ts.Expression): ts.Expression => {
    let x = e;
    while (
      ts.isParenthesizedExpression(x) ||
      ts.isAsExpression(x) ||
      ts.isNonNullExpression(x) ||
      ts.isTypeAssertionExpression(x) ||
      ts.isSatisfiesExpression(x)
    )
      x = x.expression;
    return x;
  };
  // R7: string constants and local aliases of the global objects, from the whole file (a
  // `const k = "constructor"` names the member as surely as the literal does).
  const strings = new Map<string, Set<string>>();
  const aliases = new Set<string>();
  /** Consts holding a symbol (`Symbol.for("…")`): a symbol key names no loader. */
  const symbols = new Set<string>();
  const uses = new Map<string, ts.Identifier[]>();
  const collect = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = unwrap(node.initializer);
      if (ts.isStringLiteralLike(init))
        strings.set(
          node.name.text,
          new Set([...(strings.get(node.name.text) ?? []), init.text])
        );
      if (
        ts.isIdentifier(init) &&
        (GUARDED_OWNERS.has(init.text) || aliases.has(init.text))
      )
        aliases.add(node.name.text);
      if (
        ts.isCallExpression(init) &&
        ((ts.isIdentifier(init.expression) && init.expression.text === "Symbol") ||
          (ts.isPropertyAccessExpression(init.expression) &&
            ts.isIdentifier(init.expression.expression) &&
            init.expression.expression.text === "Symbol" &&
            init.expression.name.text === "for"))
      )
        symbols.add(node.name.text);
    } else if (ts.isIdentifier(node) && !ts.isVariableDeclaration(node.parent)) {
      uses.set(node.text, [...(uses.get(node.text) ?? []), node]);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const isSymbolKey = (e: ts.Expression) => {
    const x = unwrap(e);
    return ts.isIdentifier(x) && symbols.has(x.text);
  };
  /**
   * A global held in a local only to keep a per-process slot under a symbol key
   * (`const g = globalThis as Holder; g[KEY] ??= …`): every use of it is `g[<symbol>]`. Anything
   * else — a dot member, a string key, the alias handed on — makes the alias a way to reach the
   * global.
   */
  const symbolSlotOnly = (name: string) =>
    (uses.get(name) ?? []).every(
      (u) =>
        ts.isElementAccessExpression(u.parent) &&
        u.parent.expression === u &&
        isSymbolKey(u.parent.argumentExpression)
    );
  /**
   * The string(s) an expression names: a literal, a template, or a string constant — R7B: also a
   * concatenation or a template of those (`"con" + "structor"`, `` `con${"structor"}` ``).
   */
  const stringsOf = (e: ts.Expression): string[] => {
    const x = unwrap(e);
    if (ts.isStringLiteralLike(x)) return [x.text];
    if (ts.isIdentifier(x) && strings.has(x.text))
      return [...(strings.get(x.text) ?? [])];
    return folded(x) ?? [];
  };
  const typedRules = g11TypeRules(checker, strings, LOADING_MEMBERS);
  const { folded, keySafe, isGlobalType, mayBeFunction, assignedTo } = typedRules;
  const { loadingName, assignedPattern, isLoadingIdentifier, handedOn } = typedRules;
  /** A global object, `module`, `process` or `navigator`, or a local alias of one. */
  const isGuardedOwner = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    return ts.isIdentifier(x) && (GUARDED_OWNERS.has(x.text) || aliases.has(x.text));
  };
  const isGlobalObject = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    return (
      ts.isIdentifier(x) &&
      (GLOBALS.has(x.text) || (aliases.has(x.text) && !GUARDED_OWNERS.has(x.text)))
    );
  };
  const isImportMetaUrl = (e: ts.Expression | undefined) =>
    !!e &&
    ts.isPropertyAccessExpression(e) &&
    ts.isMetaProperty(e.expression) &&
    e.name.text === "url";
  const isTypePosition = (node: ts.Node) =>
    ts.isTypeReferenceNode(node.parent) ||
    ts.isExpressionWithTypeArguments(node.parent) ||
    ts.isTypeQueryNode(node.parent);
  const literalCall = (call: ts.CallExpression) =>
    !!call.arguments[0] && ts.isStringLiteralLike(call.arguments[0]);
  /** The member a call or `new` names: `f` for `x.f(…)`, `x["f"](…)` or `f(…)`. */
  const calleeName = (e: ts.Expression): string | undefined => {
    const x = unwrap(e);
    if (ts.isIdentifier(x)) return x.text;
    if (ts.isPropertyAccessExpression(x)) return x.name.text;
    if (ts.isElementAccessExpression(x)) return stringsOf(x.argumentExpression)[0];
    return undefined;
  };
  const visit = (node: ts.Node) => {
    const before = n;
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      if (!literalCall(node)) n++;
    } else if (ts.isNewExpression(node)) {
      const callee = calleeName(node.expression);
      // R6: a worker's module is loaded with no import edge; R7: `new window.Worker(…)` too.
      if (callee === "Worker" || callee === "SharedWorker") n++;
      if (
        callee === "URL" &&
        ts.isIdentifier(node.expression) &&
        isImportMetaUrl(node.arguments?.[1])
      )
        n++;
    } else if (ts.isElementAccessExpression(node)) {
      const keys = stringsOf(node.argumentExpression);
      if (ts.isMetaProperty(unwrap(node.expression))) {
        // R7: `import.meta["url"]` (and any computed member of import.meta).
        n++;
      } else if (isGlobalObject(node.expression)) {
        // R6: any computed member of the global object (R7: through parentheses or an alias) — but
        // a symbol key, which names no loader (a per-process slot: `globalThis[KEY]`).
        if (!isSymbolKey(node.argumentExpression)) n++;
      } else if (keys.some((k) => LOADING_MEMBERS.has(k))) {
        // R7: `f["constructor"]`, `x[k]` with `const k = "eval"`, `module["require"]`, on anything.
        n++;
      } else if (isGuardedOwner(node.expression) && keys.length > 0) {
        // R7: `process["binding"]`, `navigator["serviceWorker"]` — a guarded object's member named
        // by a string.
        n++;
      } else if (isGlobalType(checker.getTypeAtLocation(node.expression))) {
        // R7B: the global object reached by a path (`window.self["eval"]`, `document.defaultView`).
        n++;
      } else if (
        !assignedTo(node) &&
        !keySafe(node.argumentExpression) &&
        mayBeFunction(node.expression)
      ) {
        // R7B: `f[k]` with `k` a string parameter, a folded or unknown key, on a value that may be
        // a function (whose `constructor` is Function) or on such a read's answer.
        n++;
      }
    } else if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === "vm" || node.moduleSpecifier.text === "node:vm")
    ) {
      // R6: eval by another name.
      n++;
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      // R7: a global object held in a local (`const g = globalThis`, `const { eval: e } = window`).
      const init = unwrap(node.initializer);
      if (
        ts.isIdentifier(init) &&
        GLOBALS.has(init.text) &&
        !(ts.isIdentifier(node.name) && symbolSlotOnly(node.name.text))
      )
        n++;
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(unwrap(node.right)) &&
      GLOBALS.has((unwrap(node.right) as ts.Identifier).text)
    ) {
      n++;
    } else if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      const owner = node.expression;
      if (name === "register" && calleeName(owner) === "serviceWorker") n++;
      else if (
        (name === "binding" || name === "dlopen") &&
        ts.isIdentifier(unwrap(owner)) &&
        (unwrap(owner) as ts.Identifier).text === "process"
      )
        n++;
      else if (name === "constructor") {
        // Reading the class name (`e.constructor?.name`) loads nothing; anything else reaches a
        // constructor — Function's, or a module's — as a value (R6).
        const p = node.parent;
        const readsName = ts.isPropertyAccessExpression(p) && p.name.text === "name";
        if (!readsName) n++;
      } else if (name === "eval" || name === "Function") {
        // R7: a member named eval or Function, on any object (`x.eval`, `globalThis.Function`).
        n++;
      }
    } else if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const name = calleeName(callee);
      const first = node.arguments[0];
      const ownerOf = ts.isPropertyAccessExpression(callee)
        ? unwrap(callee.expression)
        : undefined;
      if (
        (name === "setTimeout" || name === "setInterval" || name === "setImmediate") &&
        first &&
        (ts.isStringLiteralLike(unwrap(first)) || ts.isTemplateExpression(unwrap(first)))
      ) {
        // R6/R7: a string handed to a timer is evaluated — `setTimeout("…")`,
        // `window.setTimeout("…")`, `globalThis.setInterval("…")`.
        n++;
      } else if (
        ownerOf &&
        ts.isIdentifier(ownerOf) &&
        ((ownerOf.text === "Reflect" &&
          (name === "get" ||
            name === "apply" ||
            name === "construct" ||
            name === "getOwnPropertyDescriptor")) ||
          (ownerOf.text === "Object" &&
            (name === "getOwnPropertyDescriptor" ||
              name === "getOwnPropertyDescriptors"))) &&
        node.arguments.some((a) => {
          const x = unwrap(a);
          return (
            isGuardedOwner(a) ||
            (ts.isIdentifier(x) && (LOADING_MEMBERS.has(x.text) || x.text === "eval"))
          );
        })
      ) {
        // R7: `Reflect.get(globalThis, "eval")`, `Reflect.apply(eval, …)`,
        // `Object.getOwnPropertyDescriptor(globalThis, "eval").value`.
        if (
          !node.arguments.some(
            (a) =>
              ts.isIdentifier(unwrap(a)) &&
              (unwrap(a) as ts.Identifier).text === "Function"
          )
        )
          n++;
      } else if (
        name === "createElement" &&
        first &&
        stringsOf(first).some((k) => k.toLowerCase() === "script")
      ) {
        // R7: a script element loads code with no import edge.
        n++;
      }
    } else if (ts.isBindingElement(node)) {
      // R7B: `const { constructor: C } = f`, `const { [k]: C } = f` (eval, Function and require as
      // a binding are counted as identifiers below).
      const named = node.propertyName;
      if (
        named
          ? loadingName(named) && !isLoadingIdentifier(named)
          : ts.isIdentifier(node.name) && node.name.text === "constructor"
      )
        n++;
    } else if (ts.isObjectLiteralExpression(node) && assignedPattern(node)) {
      // R7B: the same, as an assignment's target (`({ constructor: C } = f)`).
      for (const prop of node.properties)
        if (
          (ts.isPropertyAssignment(prop) && loadingName(prop.name)) ||
          (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "constructor")
        )
          n++;
    } else if (ts.isIdentifier(node)) {
      const p = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(p) && p.name === node) ||
        (ts.isPropertyAssignment(p) && p.name === node) ||
        ((ts.isPropertySignature(p) ||
          ts.isPropertyDeclaration(p) ||
          ts.isMethodDeclaration(p) ||
          ts.isMethodSignature(p)) &&
          p.name === node) ||
        ts.isImportSpecifier(p) ||
        ts.isExportSpecifier(p);
      if (node.text === "require") {
        // `require.main === module` asks whether a script runs directly; it loads nothing.
        const isMainCheck =
          ts.isPropertyAccessExpression(p) &&
          p.expression === node &&
          p.name.text === "main";
        if (isMainCheck) {
          // not a load
        } else if (ts.isCallExpression(p) && p.expression === node) {
          if (!literalCall(p)) n++;
        } else if (isPropertyName) {
          // `module.require`, `globalThis.require`: the property itself is the loader.
          if (ts.isPropertyAccessExpression(p)) n++;
        } else n++;
      } else if (LOADERS.has(node.text)) {
        if (!(ts.isImportSpecifier(p) || ts.isExportSpecifier(p))) n++;
      } else if (node.text === "eval") {
        // `eval(…)` and `eval` as a value; a member named eval is counted above (R7).
        if (!isPropertyName) n++;
      } else if (node.text === "Function" && !isPropertyName && !isTypePosition(node)) {
        // R6: any value use — a call, `new`, or the constructor handed on (`const F = Function`).
        n++;
      } else if (GLOBALS.has(node.text) && !isPropertyName && handedOn(node)) {
        // R7B: the global object handed on as a value (`{ a: globalThis }`, `f(window)`,
        // `return self`): whoever holds it can reach every member the rules above guard.
        n++;
      } else if (
        (node.text === "webpackContext" || node.text === "glob") &&
        ts.isPropertyAccessExpression(p) &&
        p.name === node &&
        ts.isMetaProperty(p.expression)
      ) {
        n++;
      }
    }
    if (sites && n > before) sites.push(siteOf(file, source, node));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return n;
}

/** The directories whose import specifiers G12 holds to one spelling (the app's own code). */
export const G12_DIRS = [
  "app/",
  "components/",
  "hooks/",
  "lib/",
  "platform/",
  "modules/",
  // R6 (review R5-A M-1): client code lives here too.
  "shared/",
  "games/",
];

/** Whether G12 holds `file` (G12_DIRS, and the app's TypeScript at the repository root — R6). */
export const isG12File = (file: string): boolean =>
  G12_DIRS.some((d) => file.startsWith(d)) || /^[^/]+\.tsx?$/.test(file);

/**
 * G12 (R4, review R3-A M-3): app code spells each import one way, whatever a bundler or the
 * compiler would also accept — no extension (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, …), no explicit
 * `/index`, no trailing slash, no doubled slash, no absolute path, no `.` or `..` segment after
 * `@/` or inside a relative path. `./index` (a directory's own index, from a file beside it) is the
 * one spelling of that module and is allowed. Returns each offending specifier with why.
 */
export function g12NonCanonicalSpecifiers(file: string, text: string): string[] {
  const out: string[] = [];
  for (const { specifier: spec } of importFacts(file, text)) {
    // R6 (review R5-A M-4): a query or fragment loads the module under another name — no guard keys
    // it, and a bundler loads it again. Refused in any specifier, a package's included.
    if (/[?#]/.test(spec)) {
      out.push(`${spec} (a query or fragment)`);
      continue;
    }
    if (!(spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("/")))
      continue;
    if (spec === "./index") continue;
    const why: string[] = [];
    if (spec.startsWith("/")) why.push("absolute");
    if (spec.includes("//")) why.push("a doubled slash");
    if (/[\\/]$/.test(spec)) why.push("a trailing slash");
    if (spec.includes("\\")) why.push("a backslash");
    if (/\/index(?:$|\.)/.test(spec)) why.push("an explicit /index");
    if (/\.[cm]?[jt]sx?$/.test(spec)) why.push("an extension");
    const rest = spec.startsWith("@/")
      ? spec.slice(2)
      : spec.replace(/^\.\//, "").replace(/^(?:\.\.\/)+/, "");
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(rest)) why.push("a . or .. segment");
    if (why.length > 0) out.push(`${spec} (${why.join(", ")})`);
  }
  return out;
}

/** A repository file path without its extension (the form resolveSpecifier returns). */
export const modulePath = (file: string) => moduleKey(file);

/** Does `file`'s text import (any form, values or types) the module at `target` (a repo path)? */
export function importsOfModule(
  file: string,
  text: string,
  target: string
): readonly ImportFact[] {
  const want = modulePath(target);
  return importFacts(file, text).filter(
    (i) => resolveSpecifier(file, i.specifier) === want
  );
}

/** Whether an import of `target` brings `name` (by name, by namespace, by `*`, by require). */
export function importsName(
  file: string,
  text: string,
  target: string,
  name: string
): boolean {
  return importsOfModule(file, text, target).some(
    (i) => !i.typeOnly && (i.names.includes(name) || i.names.includes("*"))
  );
}

/** Next's route handler file, anywhere. */
export const isRouteFile = (f: string) => /(?:^|\/)route\.[cm]?[jt]sx?$/.test(f);
/** The request middleware at the root (proxy.ts in Next 16, middleware.ts before). */
export const isMiddleware = (f: string) => /^(?:proxy|middleware)\.[cm]?[jt]s$/.test(f);
/** A file whose first statement is the "use server" directive (a server action module). */
export function isUseServer(file: string, text: string): boolean {
  const first = sourceOf(file, text).statements[0];
  return (
    !!first &&
    ts.isExpressionStatement(first) &&
    ts.isStringLiteral(first.expression) &&
    first.expression.text === "use server"
  );
}

/** String-literal texts (including template pieces) of a source, with nothing from comments. */
export function stringLiterals(file: string, text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n))
      out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(sourceOf(file, text));
  return out;
}

/** Numeric-literal values of a source. */
export function numericLiterals(file: string, text: string): number[] {
  const out: number[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isNumericLiteral(n)) out.push(Number(n.text));
    ts.forEachChild(n, visit);
  };
  visit(sourceOf(file, text));
  return out;
}

// ── The rules ───────────────────────────────────────────────────────────────────────────────

/**
 * G2: a cast to CanonicalWav (`as CanonicalWav`, `<CanonicalWav>x`,
 * `as unknown as … CanonicalWav`).
 */
export function g2Casts(file: string, text: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      /\bCanonicalWav\b/.test(node.type.getText())
    ) {
      n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return n;
}

/** G3: the WAV tags a parser needs (E9): "RIFF", "WAVE", "fmt " and their 32-bit forms. */
export function g3Tags(file: string, text: string): number {
  const TAGS = new Set(["RIFF", "WAVE", "fmt "]);
  const NUMS = new Set([0x46464952, 0x45564157]);
  return (
    stringLiterals(file, text).filter((s) => TAGS.has(s)).length +
    numericLiterals(file, text).filter((v) => NUMS.has(v)).length
  );
}

/**
 * G5 (a): the exact setting name AUDIO_CONVERTER read (`.AUDIO_CONVERTER`, `["AUDIO_CONVERTER"]`,
 * the string).
 */
export function g5SettingReads(file: string, text: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "AUDIO_CONVERTER") n++;
    else if (ts.isStringLiteralLike(node) && node.text === "AUDIO_CONVERTER") n++;
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return n;
}

/** G5 (b): the implementation ids as code ("passthrough"; 56f-3 adds "remote"). */
export function g5IdLiterals(file: string, text: string, ids: readonly string[]): number {
  return stringLiterals(file, text).filter((s) => ids.includes(s)).length;
}

const REGISTRY = "platform/voice/audio-converters.ts";
const DESCRIPTOR_NAMES = [
  "AUDIO_CONVERTERS",
  "PASSTHROUGH",
  "selectedAudioConverter",
  "composeAudioConverters",
];

/**
 * G5 (c): reads `.id` in a file that takes a descriptor from the registry (or names the descriptor
 * type) — a branch on which implementation runs.
 */
export function g5IdReads(file: string, text: string): number {
  const fromRegistry = importsOfModule(file, text, REGISTRY).some(
    (i) =>
      i.names.includes("*") ||
      i.names.some(
        (x) => DESCRIPTOR_NAMES.includes(x) || x === "AudioConverterDescriptor"
      )
  );
  if (!fromRegistry) return 0;
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "id") n++;
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "id"
    )
      n++;
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && key.text === "id") n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return n;
}

const BODY_METHODS = new Set(["formData", "arrayBuffer", "blob", "bytes"]);

/** `x.clone()` (any depth) to `x`: a cloned request reads the same body. */
function unclone(expr: ts.Expression): ts.Expression {
  while (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "clone"
  )
    expr = expr.expression.expression;
  return expr;
}

function isRequestReceiver(expr: ts.Expression): boolean {
  expr = unclone(expr);
  if (!ts.isIdentifier(expr)) return false;
  if (/^(?:request|req)$/.test(expr.text)) return true;
  // A parameter whose declared type names a Request, or has a formData method.
  let p: ts.Node | undefined = expr;
  while (p && !ts.isFunctionLike(p)) p = p.parent;
  if (!p || !ts.isFunctionLike(p)) return false;
  return p.parameters.some(
    (param) =>
      ts.isIdentifier(param.name) &&
      param.name.text === expr.text &&
      !!param.type &&
      /\bRequest\b|NextRequest|\bformData\s*\(/.test(param.type.getText())
  );
}

/** The method a call names: `x.m()` and `x["m"]()`. */
function calledMethod(
  node: ts.CallExpression
): { name: string; receiver: ts.Expression } | null {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee))
    return { name: callee.name.text, receiver: callee.expression };
  if (
    ts.isElementAccessExpression(callee) &&
    ts.isStringLiteralLike(callee.argumentExpression)
  )
    return { name: callee.argumentExpression.text, receiver: callee.expression };
  return null;
}

/** Where G6 counts a formData read on any receiver (R2, B-L3): the app's own server code. */
const isServerSource = (file: string) =>
  /^(?:app|lib|platform)\//.test(file) && !/(?:^|\/)__tests__\/|\.test\./.test(file);

/**
 * G6: the reads of an audio-capable body. In a route, a server action or the middleware: any
 * `.formData()`, `.arrayBuffer()`, `.blob()`, `.bytes()` (also as `x["formData"]()`), a request's
 * `.body` (also destructured: `const { body } = request`), and a base64 decode
 * (`Buffer.from(x, "base64" | "base64url")`, `Uint8Array.fromBase64(`, `atob(`). Elsewhere: those
 * calls on a Request parameter (also through `.clone()`), and (R2, reviews A-L19 / B-L3) any
 * `.formData()` in app/, lib/ or platform/ — a helper taking `{ formData() }` reads the same body.
 */
export function g6BodyReads(file: string, text: string): number {
  const wholeFile = isRouteFile(file) || isMiddleware(file) || isUseServer(file, text);
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const m = calledMethod(node);
      if (
        m &&
        BODY_METHODS.has(m.name) &&
        (wholeFile ||
          isRequestReceiver(m.receiver) ||
          (m.name === "formData" && isServerSource(file)))
      )
        n++;
      if (
        wholeFile &&
        m?.name === "from" &&
        ts.isIdentifier(m.receiver) &&
        m.receiver.text === "Buffer" &&
        node.arguments.some(
          (a) =>
            ts.isStringLiteralLike(a) && (a.text === "base64" || a.text === "base64url")
        )
      )
        n++;
      if (
        wholeFile &&
        m?.name === "fromBase64" &&
        ts.isIdentifier(m.receiver) &&
        m.receiver.text === "Uint8Array"
      )
        n++;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "body" &&
      isRequestReceiver(node.expression)
    )
      n++;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      (wholeFile || isRequestReceiver(node.initializer)) &&
      node.name.elements.some(
        (el) => ((el.propertyName ?? el.name) as ts.Identifier).text === "body"
      )
    )
      n++;
    if (
      wholeFile &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "atob"
    )
      n++;
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return n;
}

/** G6b: a provider built directly (only its slot module may). */
export const PROVIDER_CLASSES = [
  "GoogleSTTProvider",
  "MockSTTProvider",
  "ACRCloudIdentifier",
  "MockSongIdentifier",
];
export function g6bConstructions(file: string, text: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      PROVIDER_CLASSES.includes(node.expression.text)
    )
      n++;
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return n;
}

/** G7: the retired names (a text rule over every tracked file — code, tests, docs). */
export const RETIRED =
  /AUDIO_CONVERTER["']?\s*[:=]\s*["']?(?:mock|ffmpeg-service)\b|ffmpeg-service|FfmpegServiceConverter|ffmpeg\.datankare\.com|X-Conversion-Ms|MockAudioConverter|checkAudioConverterHealth|audio-convert-health|ffmpeg-converter|mock-audio-converter|MOCK_WAV_HEADER/g;
export function g7Retired(text: string): number {
  return (text.match(RETIRED) ?? []).length;
}

/** G10: the Speech-to-Text host (not texttospeech.googleapis.com — E10), in string literals. */
export const SPEECH_HOST = /(?<![A-Za-z0-9.-])speech\.googleapis\.com/;
export function g10SpeechHost(file: string, text: string): number {
  return stringLiterals(file, text).filter((s) => SPEECH_HOST.test(s)).length;
}
/** G10: ACRCLOUD_HOST read as a property (`.ACRCLOUD_HOST`, `["ACRCLOUD_HOST"]`). */
export function g10AcrHostReads(file: string, text: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "ACRCLOUD_HOST") n++;
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "ACRCLOUD_HOST"
    )
      n++;
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return n;
}
/** G10: ACRCloud's identify path, in string literals. */
export function g10IdentifyPath(file: string, text: string): number {
  return stringLiterals(file, text).filter((s) => s.includes("/v1/identify")).length;
}

/** The functions that mint or check canonical audio: never re-exported by another module (E6). */
export const MINT_NAMES: Readonly<Record<string, string>> = {
  checkCanonicalWav: "platform/voice/canonical-wav.ts",
  encodeCanonicalPcm: "platform/voice/canonical-wav.ts",
  canonicalSilence: "platform/voice/canonical-wav.ts",
  toCanonicalWav: "platform/voice/browser-audio.ts",
};
/**
 * Re-exports of a mint function from its module, in another file: `export … from` / `export *`, and
 * (R2, review A-M2) a local binding passed on — `import { m } …; export { m }`, `export default m`,
 * `export const x = m`, or an exported object or array holding it (also through a namespace import,
 * `W.m`). Calling a mint inside an exported function is not passing it on (G8 and R5 already limit
 * who may import it at all).
 */
export function mintReExports(file: string, text: string): string[] {
  const out = new Set<string>();
  for (const [name, home] of Object.entries(MINT_NAMES)) {
    if (file === home) continue;
    for (const i of importsOfModule(file, text, home)) {
      if (i.reExport && (i.names.includes(name) || i.names.includes("*"))) out.add(name);
    }
  }
  // Local bindings of a mint (name → mint) and namespaces (name → its home's mints).
  const sf = sourceOf(file, text);
  const local = new Map<string, string>();
  const spaces = new Map<string, string[]>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const key = resolveSpecifier(file, st.moduleSpecifier.text);
    const mints = Object.entries(MINT_NAMES)
      .filter(([, home]) => modulePath(home) === key && home !== file)
      .map(([m]) => m);
    if (mints.length === 0 || st.importClause?.isTypeOnly) continue;
    const b = st.importClause?.namedBindings;
    if (b && ts.isNamedImports(b)) {
      for (const el of b.elements) {
        const m = (el.propertyName ?? el.name).text;
        if (!el.isTypeOnly && mints.includes(m)) local.set(el.name.text, m);
      }
    } else if (b && ts.isNamespaceImport(b)) spaces.set(b.name.text, mints);
  }
  if (local.size === 0 && spaces.size === 0) return [...out];
  const exposes = (e: ts.Expression | undefined): void => {
    if (!e) return;
    while (
      ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isNonNullExpression(e)
    )
      e = e.expression;
    if (ts.isIdentifier(e)) {
      const m = local.get(e.text);
      if (m) out.add(m);
      for (const m2 of spaces.get(e.text) ?? []) out.add(m2);
    } else if (
      ts.isPropertyAccessExpression(e) &&
      ts.isIdentifier(e.expression) &&
      spaces.get(e.expression.text)?.includes(e.name.text)
    ) {
      out.add(e.name.text);
    } else if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) {
        if (ts.isPropertyAssignment(p)) exposes(p.initializer);
        else if (ts.isShorthandPropertyAssignment(p)) exposes(p.name);
        else if (ts.isSpreadAssignment(p)) exposes(p.expression);
      }
    } else if (ts.isArrayLiteralExpression(e)) {
      for (const el of e.elements) exposes(ts.isSpreadElement(el) ? el.expression : el);
    }
  };
  const exported = (n: ts.Node) =>
    ts.canHaveModifiers(n) &&
    (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause) {
      if (ts.isNamedExports(st.exportClause))
        for (const el of st.exportClause.elements) exposes(el.propertyName ?? el.name);
    } else if (ts.isExportAssignment(st)) exposes(st.expression);
    else if (ts.isVariableStatement(st) && exported(st)) {
      for (const d of st.declarationList.declarations) exposes(d.initializer);
    }
  }
  return [...out];
}

/** Import specifiers (`@/` or relative) that normalise to a path outside the repository. */
export function outsideSpecifiers(file: string, text: string): string[] {
  return importFacts(file, text)
    .map((i) => i.specifier)
    .filter((spec) => {
      const p = specifierPath(file, spec);
      return p !== null && outsideRepository(p);
    });
}
