/**
 * scripts/identity-scan.cjs — every identity check in the bundled code, and whether it holds across
 * the build's module copies (TASK-240, ADR-062)
 *
 * A production build bundles `instrumentation.ts` apart from the routes, and the route layers apart
 * from each other, so a module they share exists as more than one copy in one process. An object
 * made by one copy and checked by another fails `instanceof`, a private-field brand (`#x in y`) and
 * a module's own WeakMap or WeakSet, though it is the same class in the source. The objects
 * installed at boot (ADR-032's process-wide singletons) are the boot copy's, so every error they
 * throw and every value they return is too (playform-dev, 2026-12-19: a WAV with an 8 kHz header
 * answered 500, not 422, because the route did not recognise the boot copy's AudioConversionError).
 *
 * This scan reads the code that is bundled (SCAN_ROOTS, less tests) with the TypeScript parser and
 * finds:
 *
 *   classes            every class declared, and its mark: a static block that calls
 *                      `recogniseAcrossCopies(this, "<key>")` (platform/kernel/identity.ts);
 *   checks             every `instanceof` and the class it names (an import alias or a namespace
 *                      member resolved to its exported name);
 *   brands             every private-field brand check: `#x in y`, and `other.#x` read on an object
 *                      that is not `this` (another copy's instance throws there — R2);
 *   brandRegistrations every `brandAcrossCopies("<key>", …)` call;
 *   registries         every WeakMap, WeakSet, WeakRef, FinalizationRegistry and AsyncLocalStorage
 *                      made, bare or through globalThis, window, self, global or a namespace (R2),
 *                      renamed by its import or held in a top-level `const` (R3);
 *   sentinels          every module-private `Symbol(…)` (not `Symbol.for`);
 *   moduleState        every top-level `let`/`var`; every top-level `const` made by `new` other than
 *                      a Map, a Set or an immutable runtime object (R3); every top-level binding
 *                      that any reference changes in place or hands where the scan cannot follow
 *                      it (R4: moduleStateByReference, below); every object literal whose own
 *                      methods change or hand on `this` (R4); and every mutable static field — one
 *                      per module copy unless held in ADR-032's registry (a `const` made by
 *                      `getSingleton(…)` is the process's) (R2);
 *   prototypeChecks    every identity check that bypasses `instanceof` against a class declared
 *                      here (`.constructor ===`, `isPrototypeOf`, a comparison with `X.prototype`);
 *   nameChecks         every comparison of a `.name` or `["name"]` with a string (`err.name ===
 *                      "X"`, a `case` of `switch (err.name)`);
 *   nameLiterals       every capitalised text or regex word: one naming a class declared here is
 *                      listed with its reason (a set of names, a map, a regex, a label — R2);
 *   minifiedNameReads  every `x.constructor.name` and `X.name` (R2);
 *   detachedImports    the kernel's identity or singleton import after a doc comment (R2);
 *   imports            every import's top-level directory, which must be a scan root or NOT_CODE
 *                      (R2);
 *   unreadForms        every reference to a top-level binding in a syntactic position the
 *                      module-state reading has no rule for (R4).
 *
 * `identityProblems(root, register)` holds the rules: the seventeen the guard's header lists
 * (__tests__/identity-across-copies.test.ts), with the same numbers in ADR-062 D5 and TASK-240.
 * `node scripts/identity-scan.cjs` prints the inventory as JSON; `--write` rewrites the register's
 * classes (the reasons are written by hand).
 */
"use strict";

const { existsSync, readdirSync, readFileSync, statSync, writeFileSync } = require("fs");
const { join, relative, sep } = require("path");
const ts = require("typescript");

/**
 * The code a build bundles: the server's and the browser's. Tests and scripts are not. Every
 * top-level directory or file a scanned file imports is one of these or of NOT_CODE (the guard
 * refuses an import from anywhere else, so a new bundled directory cannot go unread — REVIEW-A L3,
 * REVIEW-B L1, R2).
 */
const SCAN_ROOTS = [
  "platform",
  "lib",
  "app",
  "components",
  "hooks",
  "games",
  "shared",
  "prompts",
  "types",
  "vendor",
  "proxy.ts",
  "instrumentation.ts",
];
/** Top-level entries a bundled file may import that hold no code: data the build reads. */
const NOT_CODE = {
  messages: "the screen words (JSON catalogues), read as data",
  "package.json": "the package manifest, read as data",
};
const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  ".git",
  "coverage",
  "__tests__",
  "__mocks__",
]);
const SOURCE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const NOT_BUNDLED = /\.d\.ts$|\.test\.|\.spec\./;

/** The function that marks a class (platform/kernel/identity.ts). */
const MARK_FN = "recogniseAcrossCopies";
/** The function that shares a private brand across copies (platform/kernel/identity.ts). */
const BRAND_FN = "brandAcrossCopies";
/** A key: datankare, the directory's segments, the class, a version (ADR-062 D2). */
const KEY_SHAPE = /^datankare(?:\.[A-Za-z0-9-]+)+\.v[1-9]\d*$/;
/**
 * Constructors whose instances hold per-copy identity state: weak collections keyed by object, and
 * the async context a module reads back (AsyncLocalStorage — one store per copy unless held in
 * ADR-032's registry; REVIEW-A L2, R2).
 */
const WEAK = new Set([
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "FinalizationRegistry",
  "AsyncLocalStorage",
]);
/** Names under which the runtime's own constructors are reached: `new globalThis.WeakSet()`. */
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);
/**
 * Constructors whose instances hold no state a module changes. A top-level `const` made by any
 * other `new` is module state, whether or not a file changes it: its own methods can (R3,
 * REVIEW-R2-A L2). `Intl.*` is matched by its namespace. A `Map` or `Set` is a collection: module
 * state when any file changes it (COLLECTIONS).
 */
const IMMUTABLE = new Set(["RegExp", "TextEncoder", "TextDecoder", "URL"]);
/** Collections whose changes the scan reads, in the declaring file and in every importer (R3). */
const COLLECTIONS = new Set(["Map", "Set"]);
/** Methods that change a Map, Set or array in place (module state: REVIEW-B M1, R2). */
const MUTATORS = new Set([
  "set",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);
/** The kernel imports this batch adds to a file: they sit with the file's other imports. */
const KERNEL_IMPORT = /^@\/platform\/kernel\/(?:identity|singleton)$/;

const REGISTER_FILE = "identity-register.json";
const LISTED_SECTIONS = [
  "packageClasses",
  "brands",
  "brandRegistrations",
  "registries",
  "sentinels",
  "moduleState",
  "nameLiterals",
];

/** Every bundled source file under `root`, repository-relative with `/`. */
function bundledFiles(root) {
  const out = [];
  const walk = (abs) => {
    for (const name of readdirSync(abs)) {
      if (SKIP_DIRS.has(name)) continue;
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (SOURCE.test(name) && !NOT_BUNDLED.test(name)) out.push(p);
    }
  };
  for (const r of SCAN_ROOTS) {
    const abs = join(root, r);
    if (!existsSync(abs)) continue;
    if (statSync(abs).isDirectory()) walk(abs);
    else out.push(abs);
  }
  return out.map((p) => relative(root, p).split(sep).join("/")).sort();
}

const scriptKind = (file) =>
  file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : file.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : /\.[mc]?js$/.test(file)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

/**
 * The name a value is bound to: the nearest `const x = …`, `x: …` in an object or class, or
 * `this.x = …` around it — so `const cache = () => getSingleton(K, () => new WeakMap())` is
 * `cache`.
 */
function boundName(node) {
  for (let p = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))
      return p.name && ts.isIdentifier(p.name) ? p.name.text : null;
    if (
      ts.isBinaryExpression(p) &&
      p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(p.left)
    )
      return p.left.name.text;
    if (
      ts.isFunctionDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isClassDeclaration(p)
    )
      return p.name && ts.isIdentifier(p.name) ? p.name.text : null;
  }
  return null;
}

/** The innermost class around `node`, or null. */
function enclosingClass(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isClassDeclaration(p) || ts.isClassExpression(p)) return p;
  }
  return null;
}

/** A class's name: its own, or the binding a class expression is assigned to. */
function className(node) {
  if (node.name) return node.name.text;
  return boundName(node);
}

/** `x.name` or `x["name"]`. */
const isNameRead = (n) =>
  (ts.isPropertyAccessExpression(n) && n.name.text === "name") ||
  (ts.isElementAccessExpression(n) &&
    ts.isStringLiteralLike(n.argumentExpression) &&
    n.argumentExpression.text === "name");

/** The identifiers a declaration binds (`const { a, b: [c] } = …` → a, c). */
function bindings(name, out) {
  if (ts.isIdentifier(name)) out.push(name);
  else
    for (const el of name.elements || [])
      if (!ts.isOmittedExpression(el)) bindings(el.name, out);
  return out;
}

/** `getSingleton(…)`: one value per process (ADR-032), never module state. */
const isSingletonCall = (init) =>
  init &&
  ts.isCallExpression(init) &&
  ts.isIdentifier(init.expression) &&
  init.expression.text === "getSingleton";

/**
 * The kernel import a mark brought (N1, R2): never between a doc comment and its declaration. A doc
 * comment right before it documents the import; the first statement's first comment is the file's
 * header.
 */
function detachedKernelImports(sf, text, file, lineOf) {
  const out = [];
  sf.statements.forEach((st, i) => {
    if (
      !ts.isImportDeclaration(st) ||
      !ts.isStringLiteral(st.moduleSpecifier) ||
      !KERNEL_IMPORT.test(st.moduleSpecifier.text)
    )
      return;
    const comments = ts.getLeadingCommentRanges(text, st.pos) || [];
    const last = comments[comments.length - 1];
    const header = i === 0 && comments.length === 1;
    if (last && !header && text.slice(last.pos, last.end).startsWith("/**"))
      out.push({ file, line: lineOf(st), spec: st.moduleSpecifier.text });
  });
  return out;
}

/** The top-level directory an `@/` or relative import reaches from `file`, or null (a package). */
function importRoot(file, spec) {
  if (spec.startsWith("@/")) return spec.slice(2).split("/")[0];
  if (!/^\.\.?\//.test(spec)) return null;
  const parts = file.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts[0] ?? null;
}

/**
 * The constructor a `new` names: `X`, `globalThis.X`, `window.X`, `ns.X`, `globalThis["X"]`; an
 * import renamed (`import { X as Y }`: Y → X) and a top-level `const Y = X` naming one of WEAK
 * resolved to X (R3, REVIEW-R2-B L1).
 */
function constructedName(
  e,
  namespaces,
  aliases = new Map(),
  heldConstructors = new Map()
) {
  if (ts.isIdentifier(e))
    return heldConstructors.get(e.text) || aliases.get(e.text) || e.text;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
    const o = e.expression.text;
    if (GLOBAL_OBJECTS.has(o) || namespaces.has(o)) return e.name.text;
  }
  if (
    ts.isElementAccessExpression(e) &&
    ts.isIdentifier(e.expression) &&
    GLOBAL_OBJECTS.has(e.expression.text) &&
    ts.isStringLiteralLike(e.argumentExpression)
  )
    return e.argumentExpression.text;
  return null;
}

/**
 * Every top-level `const Y = X` (or `globalThis.X`, `ns.X`) where X is one of WEAK: Y → X, so
 * `new Y()` is that registry (R3, REVIEW-R2-B L1).
 */
function heldWeakConstructors(sf, namespaces, aliases) {
  const held = new Map();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!d.initializer || !ts.isIdentifier(d.name)) continue;
      const name = constructedName(d.initializer, namespaces, aliases, held);
      if (WEAK.has(name)) held.set(d.name.text, name);
    }
  }
  return held;
}

/**
 * An instance that holds no state a module changes (`new Intl.X(…)`, `new RegExp(…)`…), or a
 * collection whose changes the scan reads (`new Map`, `new Set`).
 */
function isReadInstance(init, constructed) {
  const e = init.expression;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression))
    if (e.expression.text === "Intl") return true;
  const name = constructed(e);
  return IMMUTABLE.has(name) || COLLECTIONS.has(name);
}

/**
 * Module state made at the top level (REVIEW-B M1, R2; REVIEW-R2-A L2, R3) — one per module copy
 * unless held in ADR-032's registry (a `getSingleton(…)` call) or one of WEAK (listed as a
 * registry): every top-level `let`/`var`, and every top-level `const` made by `new X(…)` with X
 * neither IMMUTABLE nor a collection ("instance": its own methods can change it). Every other
 * top-level binding is read by reference (moduleStateByReference, R4).
 */
function topLevelState(sf, file, lineOf, constructed, state) {
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const d of st.declarationList.declarations) {
      const init = d.initializer;
      const isNew = init && ts.isNewExpression(init);
      const kept =
        isSingletonCall(init) || (isNew && WEAK.has(constructed(init.expression)));
      const instance = !kept && isNew && !isReadInstance(init, constructed);
      for (const id of bindings(d.name, [])) {
        if (!isConst) state.push({ file, line: lineOf(id), name: id.text, how: "let" });
        else if (instance)
          state.push({ file, line: lineOf(id), name: id.text, how: "instance" });
      }
    }
  }
}

/*
 * Module state, read by reference (R4, REVIEW-R3 L1). Every top-level binding of every bundled file
 * whose value can hold state is a root; each reference to it the scan finds — in its own file and
 * in the files that import it, through the import forms, aliases, holders and calls it models — is
 * classified as a read, a change or an escape; a reference in a syntactic position the classifier
 * has no rule for is "unread" and fails the guard (rule 17). The call summaries below (the reading,
 * passing, callback and changing lists, the runtime constructors' reading list) are a trusted
 * table: a call whose summary is wrong reads as a read, not as unread (REVIEW-R4 L1 found ten such
 * forms; R5 taught the scan each). ADR-062 D6 states what is read and these limits.
 */

/** `(x)`, `x!`, `x as T`, `<T>x`, `x satisfies T`: the same value. */
const isWrapper = (n) =>
  ts.isParenthesizedExpression(n) ||
  ts.isNonNullExpression(n) ||
  ts.isAsExpression(n) ||
  ts.isTypeAssertionExpression(n) ||
  ts.isSatisfiesExpression(n);
const unwrap = (e) => {
  while (e && isWrapper(e)) e = e.expression;
  return e;
};

/**
 * What a value can hold. `primitive`: nothing (a string, a number, a symbol…). `kept`: what another
 * rule reads (a registry, ADR-032's process-wide value, an IMMUTABLE instance, a React element).
 * `code`: a function, a class or an enum — only a member assigned or deleted changes it. `data`:
 * anything else; `props` (an object literal's members), `elems` (an array's elements) and `coll`
 * with `values` (a Map's values, a Set's members) when its initializer shows them, otherwise
 * opaque.
 */
const PRIM = { kind: "primitive" };
const KEPT = { kind: "kept" };
const CODE = { kind: "code" };
const OPAQUE = { kind: "data" };
/** A value made by a call or by `new`: its methods are its own, so only MUTATORS are read. */
const MADE = { kind: "data", made: true };
const isData = (s) => s.kind === "data";
/** A data value whose parts the scan does not see (neither a literal's nor a collection's). */
const isOpaque = (s) => isData(s) && !s.made && !s.props && !s.elems && !s.coll;
/** A value of either shape: parts merged, a made value made, a function or a primitive code. */
function union(a, b, depth = 0) {
  if (a === b) return a;
  if (!isData(a) && !isData(b)) return a.kind === b.kind ? a : CODE;
  if (!isData(a)) return b;
  if (!isData(b)) return a;
  if (a.made || b.made) return MADE;
  if (depth > 3) return OPAQUE;
  if (a.props && b.props) {
    const props = new Map(a.props);
    for (const [k, v] of b.props)
      props.set(k, props.has(k) ? union(props.get(k), v, depth + 1) : v);
    return { kind: "data", props };
  }
  if (a.elems && b.elems)
    return { kind: "data", elems: union(a.elems, b.elems, depth + 1) };
  if (a.coll && a.coll === b.coll)
    return { kind: "data", coll: a.coll, values: union(a.values, b.values, depth + 1) };
  return OPAQUE;
}
/**
 * A type written as a primitive (`string`, `number | undefined`, `"a" | "b"`, a template literal
 * type, `Promise<string>`): TypeScript (the typecheck gate) holds the value to it.
 */
function isPrimitiveType(t) {
  if (!t) return false;
  switch (t.kind) {
    case ts.SyntaxKind.StringKeyword:
    case ts.SyntaxKind.NumberKeyword:
    case ts.SyntaxKind.BooleanKeyword:
    case ts.SyntaxKind.BigIntKeyword:
    case ts.SyntaxKind.SymbolKeyword:
    case ts.SyntaxKind.UndefinedKeyword:
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.NeverKeyword:
    case ts.SyntaxKind.LiteralType:
    case ts.SyntaxKind.TemplateLiteralType:
      return true;
    case ts.SyntaxKind.ParenthesizedType:
      return isPrimitiveType(t.type);
    case ts.SyntaxKind.UnionType:
      return t.types.every(isPrimitiveType);
    case ts.SyntaxKind.TypeReference:
      return (
        ts.isIdentifier(t.typeName) &&
        t.typeName.text === "Promise" &&
        !!t.typeArguments &&
        t.typeArguments.length === 1 &&
        isPrimitiveType(t.typeArguments[0])
      );
    default:
      return false;
  }
}

/** The shape of member `name` (null: a name computed at run time) of a value of shape `s`. */
function member(s, name) {
  if (s.kind === "code") return CODE;
  if (!isData(s) || s.made) return s;
  if (s.props) {
    // `*`: what a computed key or a spread of an unknown value put there, under any name.
    const any = s.props.get("*") || PRIM;
    if (name !== null) return union(s.props.get(name) || PRIM, any);
    let u = PRIM;
    for (const v of s.props.values()) u = u === PRIM ? v : union(u, v);
    return u;
  }
  if (s.elems) return name === null || /^\d+$/.test(name) ? s.elems : PRIM;
  if (s.coll) return PRIM;
  return OPAQUE;
}
/** The shape of what iterating a value of shape `s` yields. */
const elementsOf = (s) =>
  !isData(s) ? s : s.elems || s.values || (s.props ? member(s, null) : OPAQUE);

/** Calls whose result holds no state: a primitive made from their arguments. */
const PRIMITIVE_CALLS = new Set([
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Symbol.for",
  "parseInt",
  "parseFloat",
  "encodeURIComponent",
  "encodeURI",
  "decodeURIComponent",
  "decodeURI",
  "JSON.stringify",
  "Date.now",
  "Number.parseInt",
  "Number.parseFloat",
]);
/**
 * The runtime's own objects: one per process (or per page), whichever module copy reads them — so a
 * top-level binding holding one is not module state.
 */
const RUNTIME_OBJECTS = new Set([
  ...GLOBAL_OBJECTS,
  "process",
  "process.env",
  "document",
  "navigator",
  "console",
  "localStorage",
  "sessionStorage",
  "crypto",
  "globalThis.crypto",
]);
/** Calls that change their first argument in place. */
const CHANGING_CALLS = new Set([
  "Object.assign",
  "Object.defineProperty",
  "Object.defineProperties",
  "Object.setPrototypeOf",
  "Reflect.set",
  "Reflect.defineProperty",
  "Reflect.deleteProperty",
  "Reflect.setPrototypeOf",
]);
/** Calls that read their arguments and keep nothing of them (or freeze them). */
const READING_CALLS = new Set([
  ...PRIMITIVE_CALLS,
  "Object.keys",
  "Object.getOwnPropertyNames",
  "Object.getOwnPropertySymbols",
  "Object.hasOwn",
  "Object.is",
  "Object.isFrozen",
  "Object.isSealed",
  "Object.isExtensible",
  "Object.freeze",
  "Object.getPrototypeOf",
  "Array.isArray",
  "Reflect.has",
  "Reflect.ownKeys",
  "Number.isFinite",
  "Number.isInteger",
  "Number.isNaN",
  "Number.isSafeInteger",
  "isNaN",
  "isFinite",
  "structuredClone",
  "console.log",
  "console.info",
  "console.warn",
  "console.error",
  "console.debug",
  "Object.prototype.hasOwnProperty.call",
  "Object.prototype.propertyIsEnumerable.call",
  "NextResponse.json",
  "Response.json",
]);
/**
 * Calls whose result holds their argument's parts (its values, its elements). `Array.of` and
 * `Object.fromEntries` are read apart (classifyCall): the first holds each argument itself, the
 * second each entry's second item (R5, REVIEW-R4 L1).
 */
const PASSING_CALLS = new Set([
  "Object.values",
  "Object.entries",
  "Array.from",
  "Promise.resolve",
  "Promise.all",
  "Promise.allSettled",
  "Promise.race",
  "Promise.any",
  "Reflect.get",
]);
/** Array methods that read and keep nothing; their callbacks get the elements. */
const ARRAY_READS = new Set([
  "includes",
  "indexOf",
  "lastIndexOf",
  "findIndex",
  "findLastIndex",
  "join",
  "every",
  "some",
  "forEach",
  "keys",
  "toString",
  "toLocaleString",
]);
/** Array methods whose result holds elements; their callbacks get the elements. */
const ARRAY_PASSES = new Set([
  "at",
  "find",
  "findLast",
  "filter",
  "slice",
  "concat",
  "flat",
  "flatMap",
  "map",
  "reduce",
  "reduceRight",
  "values",
  "entries",
  "toSorted",
  "toReversed",
  "toSpliced",
  "with",
]);
/** How many ways (paths, shapes) one name is followed for one root before it is generalised. */
const ALIAS_WAYS = 8;
/** How deep a value is followed inside holders (an object in an array in an object…). */
const MAX_PATH = 6;
/**
 * Array methods whose first argument is a callback given the elements (`sort`'s comparator, on the
 * value or a copy of it, too: R5, REVIEW-R4 L1).
 */
const CALLBACK_METHODS = new Set([
  "every",
  "some",
  "forEach",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "filter",
  "flatMap",
  "map",
  "reduce",
  "reduceRight",
  "toSorted",
  "sort",
]);
/** A Map's or a Set's reading methods, and those whose result holds its values. */
const COLLECTION_READS = new Set(["has", "forEach", "keys"]);
const COLLECTION_PASSES = new Set(["get", "values", "entries"]);
/**
 * Methods that read, by name, on a value whose shape the scan lost (a part of a literal reached
 * through a merge, an element of a collection filled at run time): the runtime's own reading
 * methods of strings, arrays, Maps, Sets, numbers, dates and regular expressions. A value made by a
 * call or `new` is never read by name (its methods are its own): MADE.
 */
const READ_NAMES = new Set([
  ...ARRAY_READS,
  "has",
  "test",
  "startsWith",
  "endsWith",
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
  "split",
  "charAt",
  "charCodeAt",
  "codePointAt",
  "localeCompare",
  "match",
  "matchAll",
  "replace",
  "replaceAll",
  "search",
  "padStart",
  "padEnd",
  "repeat",
  "normalize",
  "substring",
  "toFixed",
  "toPrecision",
  "toISOString",
  "getTime",
  "valueOf",
]);
const PASS_NAMES = new Set([...ARRAY_PASSES, "get"]);
/** Methods that take a key or a value to compare, and keep nothing of it. */
const KEY_READS = new Set([
  "has",
  "get",
  "includes",
  "indexOf",
  "lastIndexOf",
  "test",
  "startsWith",
  "endsWith",
  "localeCompare",
]);
/** Methods that hand back one element of the value, not a new array. */
const ONE_ELEMENT = new Set(["at", "find", "findLast", "get"]);
/** A holder's methods that hand back one of its elements (taking it out). */
const HOLDER_TAKES = new Set(["pop", "shift"]);
/** Methods that put their argument into the value they are called on (a holder). */
const HOLDING = new Set(["push", "unshift", "add", "set", "splice", "fill"]);
/** Every object's own reading methods (Object.prototype). */
const OBJECT_READS = new Set([
  "hasOwnProperty",
  "propertyIsEnumerable",
  "isPrototypeOf",
  "toString",
  "toLocaleString",
  "valueOf",
]);
/**
 * Calls that hand back what a callback returns, holding nothing else of it: a promise's `then`,
 * `catch` and `finally`, and React's memo, state and ref hooks (which keep the value and never
 * change it).
 */
const CALLBACK_PASSES = new Set([
  "then",
  "catch",
  "finally",
  "useMemo",
  "React.useMemo",
  "useState",
  "React.useState",
  "useRef",
  "React.useRef",
]);

const FUNCTION_LIKE = (n) =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n) ||
  ts.isClassStaticBlockDeclaration(n);

/** `a.b.c` as text when it is identifiers only, else null. */
function dotted(e) {
  e = unwrap(e);
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) {
    const head = dotted(e.expression);
    return head === null ? null : `${head}.${e.name.text}`;
  }
  return null;
}

/** A member's name: `.x`, `["x"]`, `[0]`; null when computed at run time. */
function memberName(n) {
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  const a = n.argumentExpression;
  return ts.isStringLiteralLike(a) || ts.isNumericLiteral(a) ? a.text : null;
}
/** A property's name in a literal or a binding pattern; null when computed. */
function propertyName(name) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    return name.text;
  if (ts.isPrivateIdentifier(name)) return name.text;
  return null;
}

/**
 * Whether a path segment matches a member name: `#` is any element of an array (a numeric or
 * computed name), `*` any member (a computed key), otherwise the name itself; a name computed at
 * run time (null) matches every segment.
 */
const segmentMatches = (seg, name) =>
  name === null ||
  seg === "*" ||
  seg === DEEP ||
  (seg === "#" ? /^\d+$/.test(name) : seg === name);
/** A path past MAX_PATH: the value is somewhere inside, at any depth; it stays so. */
const DEEP = "**";
const restOf = (path) => (path[0] === DEEP ? path : path.slice(1));
/**
 * A value held deeper than MAX_PATH, or inside something held at DEEP: strictly inside what is
 * followed (`copy`: its own top level is not the value), at a depth the scan no longer counts.
 */
const bounded = (ctx) =>
  ctx.path.length > MAX_PATH || (ctx.path.length > 1 && ctx.path.includes(DEEP))
    ? { ...ctx, path: [DEEP], copy: true }
    : ctx;

const ASSIGNMENT = (k) =>
  k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
/**
 * `node` (through wrappers) is written: assigned, `++`/`--`, deleted, or a destructuring target.
 */
function isWritten(node) {
  let q = node;
  while (q.parent && isWrapper(q.parent)) q = q.parent;
  const p = q.parent;
  if (ts.isBinaryExpression(p) && p.left === q && ASSIGNMENT(p.operatorToken.kind))
    return true;
  if (
    (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken ||
      p.operator === ts.SyntaxKind.MinusMinusToken)
  )
    return true;
  if (ts.isDeleteExpression(p)) return true;
  // `[x.a] = …`, `({ k: x.a } = …)`, `for (x.a of …)`: a target inside a destructuring pattern.
  let c = q;
  for (;;) {
    const up = c.parent;
    if (
      ts.isArrayLiteralExpression(up) ||
      ts.isObjectLiteralExpression(up) ||
      ts.isSpreadElement(up) ||
      ts.isSpreadAssignment(up) ||
      (ts.isPropertyAssignment(up) && up.initializer === c) ||
      (ts.isShorthandPropertyAssignment(up) && up.name === c) ||
      isWrapper(up)
    ) {
      c = up;
      continue;
    }
    if (c === q) return false;
    if (ts.isBinaryExpression(up) && up.left === c)
      return up.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    if ((ts.isForOfStatement(up) || ts.isForInStatement(up)) && up.initializer === c)
      return true;
    return false;
  }
}

/** An identifier that names a declaration, a member or a label, not a value read here. */
function isDeclarationName(id) {
  const p = id.parent;
  if (!p) return true;
  if (
    (ts.isPropertyAccessExpression(p) && p.name === id) ||
    (ts.isQualifiedName(p) && p.right === id) ||
    (ts.isPropertyAssignment(p) && p.name === id) ||
    (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) ||
    (ts.isJsxAttribute(p) && p.name === id) ||
    (ts.isMetaProperty(p) && p.name === id) ||
    ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) &&
      (p.name === id || p.propertyName === id)) ||
    ts.isImportClause(p) ||
    ts.isNamespaceImport(p) ||
    ts.isNamespaceExport(p) ||
    ts.isImportEqualsDeclaration(p) ||
    ts.isLabeledStatement(p) ||
    ts.isBreakOrContinueStatement(p)
  )
    return true;
  return (
    p.name === id &&
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isMethodSignature(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isEnumMember(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isTypeParameterDeclaration(p) ||
      ts.isModuleDeclaration(p))
  );
}
/** An identifier inside a type (`x: T`, `typeof X` as a type, `implements I`): no value. */
function inType(id) {
  for (let p = id.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (ts.isExpressionWithTypeArguments(p)) {
      const clause = p.parent;
      return (
        ts.isHeritageClause(clause) && clause.token === ts.SyntaxKind.ImplementsKeyword
      );
    }
    if (ts.isTypeNode(p)) return true;
    if (ts.isExpression(p) || ts.isStatement(p)) {
      if (!ts.isTypeNode(p.parent || p)) continue;
    }
  }
  return false;
}

/** The scope a declared name belongs to. */
function scopeOf(nameId) {
  let d = nameId.parent;
  while (
    ts.isBindingElement(d) ||
    ts.isObjectBindingPattern(d) ||
    ts.isArrayBindingPattern(d)
  )
    d = d.parent;
  const block = (n) => (ts.isCaseClause(n) || ts.isDefaultClause(n) ? n.parent : n);
  if (ts.isVariableDeclaration(d)) {
    if (ts.isCatchClause(d.parent)) return d.parent;
    const list = d.parent;
    const holder = list.parent;
    if ((list.flags & ts.NodeFlags.BlockScoped) !== 0) {
      if (
        (ts.isForStatement(holder) ||
          ts.isForInStatement(holder) ||
          ts.isForOfStatement(holder)) &&
        holder.initializer === list
      )
        return holder;
      return block(holder.parent);
    }
    for (let p = holder; p; p = p.parent)
      if (FUNCTION_LIKE(p) || ts.isSourceFile(p)) return p;
  }
  if (ts.isParameter(d)) return d.parent;
  if (ts.isFunctionExpression(d) || ts.isClassExpression(d)) return d;
  if (
    ts.isImportClause(d) ||
    ts.isImportSpecifier(d) ||
    ts.isNamespaceImport(d) ||
    ts.isImportEqualsDeclaration(d)
  )
    return d.getSourceFile();
  return block(d.parent);
}

/**
 * One file's names: every declaration's scope, and every reference resolved to the declaration it
 * reads (the nearest enclosing scope that declares the name; none: a global).
 */
function fileNames(sf) {
  const scopes = new Map();
  const refs = new Map();
  const declare = (id) => {
    const s = scopeOf(id);
    if (!scopes.has(s)) scopes.set(s, new Map());
    if (!scopes.get(s).has(id.text)) scopes.get(s).set(id.text, id);
  };
  const ids = [];
  const visit = (n) => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      if (
        p &&
        p.name === n &&
        (ts.isVariableDeclaration(p) ||
          ts.isParameter(p) ||
          ts.isBindingElement(p) ||
          ts.isFunctionDeclaration(p) ||
          ts.isFunctionExpression(p) ||
          ts.isClassDeclaration(p) ||
          ts.isClassExpression(p) ||
          ts.isEnumDeclaration(p) ||
          ts.isImportClause(p) ||
          ts.isImportSpecifier(p) ||
          ts.isNamespaceImport(p) ||
          ts.isImportEqualsDeclaration(p))
      )
        declare(n);
      else if (!isDeclarationName(n) && !inType(n)) ids.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const resolve = (id) => {
    for (let p = id.parent; p; p = p.parent) {
      const s = scopes.get(p);
      if (s && s.has(id.text)) return s.get(id.text);
    }
    return null;
  };
  for (const id of ids) {
    const d = resolve(id);
    if (!d) continue;
    if (!refs.has(d)) refs.set(d, []);
    refs.get(d).push(id);
  }
  return { refs, resolve };
}

/** The file a module specifier names, among `files`, or null (a package, or not code). */
function resolveSpecifier(from, spec, files) {
  let base;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (/^\.\.?\//.test(spec)) {
    const parts = from.split("/").slice(0, -1);
    for (const seg of spec.split("/")) {
      if (seg === "..") parts.pop();
      else if (seg !== ".") parts.push(seg);
    }
    base = parts.join("/");
  } else return null;
  for (const c of [
    base,
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].map((x) => base + x),
    ...["/index.ts", "/index.tsx", "/index.js"].map((x) => base + x),
  ])
    if (files.has(c)) return c;
  return null;
}
const isOwnSpecifier = (spec) => /^(?:@\/|\.\.?\/)/.test(spec);

/**
 * A file's module record: its names, its top-level bindings, what it imports from this repository's
 * code (local declaration → the file and the exported name, `*` for a namespace) and what it
 * exports (exported name → a local binding, or a file and a name it re-exports; `*` re-exports).
 */
function moduleRecord(file, sf) {
  const names = fileNames(sf);
  const top = new Map();
  const imports = new Map();
  const exports = new Map();
  const stars = [];
  const isExported = (st) =>
    (ts.getCombinedModifierFlags(st) & ts.ModifierFlags.Export) !== 0;
  const isDefault = (st) =>
    (ts.getCombinedModifierFlags(st) & ts.ModifierFlags.Default) !== 0;
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) {
      const blockScoped = st.declarationList.flags & ts.NodeFlags.Const;
      for (const d of st.declarationList.declarations)
        for (const id of bindings(d.name, [])) {
          top.set(id.text, { id, decl: d, isConst: blockScoped !== 0 });
          if (isExported(st)) exports.set(id.text, { local: id.text });
        }
    } else if (
      (ts.isFunctionDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      top.set(st.name.text, { id: st.name, decl: st, isConst: true });
      if (isExported(st))
        exports.set(isDefault(st) ? "default" : st.name.text, {
          local: st.name.text,
        });
    } else if (ts.isExportAssignment(st)) {
      const e = unwrap(st.expression);
      if (ts.isIdentifier(e)) exports.set("default", { local: e.text });
      else {
        top.set("default", { id: null, decl: st, isConst: true, expr: st.expression });
        exports.set("default", { local: "default" });
      }
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      const spec =
        st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)
          ? st.moduleSpecifier.text
          : null;
      const clause = st.exportClause;
      if (!clause) {
        if (spec) stars.push(spec);
      } else if (ts.isNamespaceExport(clause)) {
        exports.set(clause.name.text, { spec, name: "*" });
      } else {
        for (const el of clause.elements) {
          if (el.isTypeOnly) continue;
          const from = (el.propertyName || el.name).text;
          exports.set(el.name.text, spec ? { spec, name: from } : { local: from });
        }
      }
    } else if (
      ts.isImportDeclaration(st) &&
      st.importClause &&
      !st.importClause.isTypeOnly
    ) {
      const spec = ts.isStringLiteral(st.moduleSpecifier)
        ? st.moduleSpecifier.text
        : null;
      if (!spec || !isOwnSpecifier(spec)) continue;
      const c = st.importClause;
      if (c.name) imports.set(c.name, { spec, name: "default" });
      const nb = c.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) imports.set(nb.name, { spec, name: "*" });
      if (nb && ts.isNamedImports(nb))
        for (const el of nb.elements)
          if (!el.isTypeOnly)
            imports.set(el.name, { spec, name: (el.propertyName || el.name).text });
    } else if (
      ts.isExpressionStatement(st) &&
      ts.isBinaryExpression(st.expression) &&
      st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      dotted(st.expression.left) === "module.exports" &&
      ts.isIdentifier(unwrap(st.expression.right))
    ) {
      // CommonJS (vendor/deepmerge): `module.exports = x` is the default export.
      exports.set("default", { local: unwrap(st.expression.right).text });
    }
  }
  return { file, sf, names, top, imports, exports, stars };
}

/**
 * The module-state engine over every bundled file's record (`mods`: file → record) and the data
 * files the code imports (`data`: file → parsed JSON). Returns per root (`file#name`) what was
 * found: changes in its own file, changes by another file, escapes, and unread forms; and the
 * object literals whose own methods change `this` (instances).
 */
function moduleStateByReference(mods, data) {
  const E = {
    mods,
    data,
    files: new Set([...mods.keys(), ...data.keys()]),
    // What was found, per root: file#name → { changed, imported, escapes, unread }.
    notes: new Map(),
    // Shapes of top-level bindings, computed once (a cycle reads as opaque).
    shapes: new Map(),
    // The own functions whose result is being read (a recursive one reads as made).
    factoriesRead: new Set(),
    // How many ways each name was followed for each root (ALIAS_WAYS).
    aliasWays: new Map(),
    // Every alias made of a root (or of a part of it), once per declaration and path.
    seen: new Set(),
    // References still to classify: [module, node, context].
    queue: [],
    // A parameter called as a function → the functions its callers pass (passedFunctions).
    passedCache: new Map(),
    // Every getSingleton call by its key (singletonReads), made when first needed.
    singletonCalls: null,
    // Every reference to a top-level binding, by its own file and by every importer: file#name →
    // [mod, node] (the calls of a function that returns a root are read through it).
    referencesOf: new Map(),
  };
  // Every reference to a top-level binding or an own import, and every dynamic import or require of
  // an own file.
  for (const mod of E.mods.values()) {
    for (const [decl, refs] of mod.names.refs) {
      const top = mod.top.get(decl.text);
      let r = null;
      if (top && top.id === decl) r = { file: mod.file, name: decl.text };
      else if (mod.imports.has(decl)) {
        const imp = mod.imports.get(decl);
        const file = resolveSpecifier(mod.file, imp.spec, E.files);
        r = file && resolveExport(E, file, imp.name);
      }
      if (r) for (const ref of refs) reference(E, mod, ref, r);
    }
    const visit = (n) => {
      if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
        n.arguments[0] &&
        ts.isStringLiteralLike(n.arguments[0])
      ) {
        const file = resolveSpecifier(mod.file, n.arguments[0].text, E.files);
        if (file) classifyNamespace(E, mod, n, file);
      }
      // `import a = require("./a")`: `a` is the module's namespace, as a require's is (R5,
      // REVIEW-R4 L1).
      if (
        ts.isImportEqualsDeclaration(n) &&
        !n.isTypeOnly &&
        ts.isExternalModuleReference(n.moduleReference) &&
        ts.isStringLiteralLike(n.moduleReference.expression)
      ) {
        const file = resolveSpecifier(
          mod.file,
          n.moduleReference.expression.text,
          E.files
        );
        if (file) namespaceAlias(E, mod, n.name, file);
      }
      ts.forEachChild(n, visit);
    };
    visit(mod.sf);
  }
  // An object literal whose own methods change `this` (or hand it on) is an instance (R4, REVIEW-R3
  // L1 item 7).
  const instances = new Map();
  for (const mod of E.mods.values()) {
    for (const [name, b] of mod.top) {
      const init =
        b.expr ||
        (b.decl && ts.isVariableDeclaration(b.decl) && b.isConst
          ? b.decl.initializer
          : null);
      const methods = literalMethods(E, mod, init, []);
      if (!methods.length) continue;
      const sink = { changed: [], imported: [], escapes: [], unread: [] };
      for (const [m, shape] of methods) {
        const ctx = {
          root: `${mod.file}#${name}`,
          rootFile: mod.file,
          shape,
          path: [],
          copy: false,
          sink,
        };
        const visit = (n) => {
          if (n.kind === ts.SyntaxKind.ThisKeyword) classifyThis(E, mod, n, ctx);
          if (
            n === m ||
            (!(FUNCTION_LIKE(n) && !ts.isArrowFunction(n)) && !ts.isClassLike(n))
          )
            ts.forEachChild(n, visit);
        };
        visit(m);
      }
      // A form reached from `this` that the scan has no rule for is the root's unread form (rule
      // 17), never a listable hit (R5, REVIEW-R4 L2).
      if (sink.unread.length)
        noteOf(E, `${mod.file}#${name}`).unread.push(...sink.unread);
      const hits = [...sink.changed, ...sink.imported, ...sink.escapes];
      if (hits.length) instances.set(`${mod.file}#${name}`, hits);
    }
  }
  drain(E);
  return { notes: E.notes, instances };
}

function noteOf(E, rootKey) {
  if (!E.notes.has(rootKey))
    E.notes.set(rootKey, { changed: [], imported: [], escapes: [], unread: [] });
  return E.notes.get(rootKey);
}

function lineIn(E, mod, n) {
  return mod.sf.getLineAndCharacterOfPosition(n.getStart(mod.sf)).line + 1;
}

// An exported name of a file → its binding: { file, name } (name "*": the whole module).
function resolveExport(E, file, name, visited = new Set()) {
  if (E.data.has(file))
    return name === "default" || name === "*" ? { file, name: "default" } : null;
  const mod = E.mods.get(file);
  if (!mod || visited.has(`${file}#${name}`)) return null;
  visited.add(`${file}#${name}`);
  if (name === "*") return { file, name: "*" };
  const e = mod.exports.get(name);
  if (e && e.local !== undefined)
    return mod.top.has(e.local) ? { file, name: e.local } : null;
  if (e) {
    const target = resolveSpecifier(file, e.spec, E.files);
    return target ? resolveExport(E, target, e.name, visited) : null;
  }
  for (const spec of mod.stars) {
    const target = resolveSpecifier(file, spec, E.files);
    const r = target && resolveExport(E, target, name, visited);
    if (r) return r;
  }
  return null;
}

function shapeOfBinding(E, file, name) {
  const key = `${file}#${name}`;
  if (E.shapes.has(key)) return E.shapes.get(key) || OPAQUE;
  E.shapes.set(key, null);
  let s = OPAQUE;
  if (E.data.has(file)) s = jsonShape(E.data.get(file));
  else {
    const mod = E.mods.get(file);
    const b = mod && mod.top.get(name);
    if (b) s = bindingShape(E, mod, b);
  }
  E.shapes.set(key, s);
  return s;
}

function jsonShape(v) {
  if (v === null || typeof v !== "object") return PRIM;
  if (Array.isArray(v))
    return { kind: "data", elems: v.reduce((u, x) => union(u, jsonShape(x)), PRIM) };
  return {
    kind: "data",
    props: new Map(Object.entries(v).map(([k, x]) => [k, jsonShape(x)])),
  };
}

function bindingShape(E, mod, b) {
  const d = b.decl;
  if (ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d))
    return CODE;
  if (b.expr) return shapeOf(E, mod, b.expr);
  if (!b.isConst) return KEPT; // a top-level let or var: module state by rule 14 already
  if (!d.initializer) return KEPT;
  if (ts.isIdentifier(d.name) && isPrimitiveType(d.type)) return PRIM;
  if (ts.isIdentifier(d.name)) return shapeOf(E, mod, d.initializer);
  // `const { a } = X`: a part of X (X's references make `a` its alias too).
  let s = shapeOf(E, mod, d.initializer);
  for (let p = b.id.parent; p !== d; p = p.parent)
    if (ts.isBindingElement(p)) s = member(s, propertyName(p.propertyName || p.name));
  return s;
}

/** The shape of an expression's value, read from its syntax and the literals it names. */
function shapeOf(E, mod, expr) {
  const e = unwrap(expr);
  if (!e) return OPAQUE;
  if (
    ts.isStringLiteralLike(e) ||
    ts.isTemplateExpression(e) ||
    ts.isNumericLiteral(e) ||
    ts.isBigIntLiteral(e) ||
    e.kind === ts.SyntaxKind.TrueKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    e.kind === ts.SyntaxKind.NullKeyword ||
    ts.isPrefixUnaryExpression(e) ||
    ts.isPostfixUnaryExpression(e) ||
    ts.isTypeOfExpression(e) ||
    ts.isVoidExpression(e) ||
    ts.isDeleteExpression(e)
  )
    return PRIM;
  if (
    ts.isRegularExpressionLiteral(e) ||
    ts.isJsxElement(e) ||
    ts.isJsxSelfClosingElement(e) ||
    ts.isJsxFragment(e)
  )
    return KEPT;
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e))
    return CODE;
  if (ts.isIdentifier(e)) {
    if (e.text === "undefined" || e.text === "NaN" || e.text === "Infinity") return PRIM;
    const d = mod.names.resolve(e);
    if (!d) return RUNTIME_OBJECTS.has(e.text) ? KEPT : MADE;
    const own = [...mod.top.values()].find((b) => b.id === d);
    if (own) return shapeOfBinding(E, mod.file, d.text);
    const imp = mod.imports.get(d);
    if (imp) {
      const target = resolveSpecifier(mod.file, imp.spec, E.files);
      const r = target && resolveExport(E, target, imp.name);
      if (r && r.name !== "*") return shapeOfBinding(E, r.file, r.name);
    }
    // A local, a parameter, a package's import: a value the scan does not see made.
    return MADE;
  }
  if (ts.isBinaryExpression(e)) {
    const k = e.operatorToken.kind;
    if (
      k === ts.SyntaxKind.AmpersandAmpersandToken ||
      k === ts.SyntaxKind.BarBarToken ||
      k === ts.SyntaxKind.QuestionQuestionToken
    )
      return union(shapeOf(E, mod, e.left), shapeOf(E, mod, e.right));
    if (k === ts.SyntaxKind.CommaToken || ASSIGNMENT(k)) return shapeOf(E, mod, e.right);
    return PRIM;
  }
  if (ts.isConditionalExpression(e))
    return union(shapeOf(E, mod, e.whenTrue), shapeOf(E, mod, e.whenFalse));
  if (ts.isObjectLiteralExpression(e)) {
    const props = new Map();
    const methods = [];
    for (const p of e.properties) {
      if (ts.isSpreadAssignment(p)) {
        const s = shapeOf(E, mod, p.expression);
        if (isData(s) && s.props) for (const [k, v] of s.props) props.set(k, v);
        else if (s.kind !== "primitive") props.set("*", union(props.get("*") || PRIM, s));
        continue;
      }
      const k = propertyName(p.name);
      const key = k === null ? "*" : k;
      if (ts.isPropertyAssignment(p)) props.set(key, shapeOf(E, mod, p.initializer));
      else if (ts.isShorthandPropertyAssignment(p))
        props.set(key, shapeOf(E, mod, p.name));
      else {
        props.set(key, CODE);
        methods.push(p);
      }
    }
    return { kind: "data", props, methods };
  }
  if (ts.isArrayLiteralExpression(e)) {
    let u = null;
    for (const el of e.elements) {
      const s = ts.isSpreadElement(el)
        ? elementsOf(shapeOf(E, mod, el.expression))
        : shapeOf(E, mod, el);
      u = u ? union(u, s) : s;
    }
    return { kind: "data", elems: u || OPAQUE };
  }
  if (ts.isNewExpression(e)) {
    const name = constructedName(e.expression, new Set(), new Map(), new Map());
    if (
      ts.isPropertyAccessExpression(e.expression) &&
      dotted(e.expression.expression) === "Intl"
    )
      return KEPT;
    if (WEAK.has(name) || IMMUTABLE.has(name)) return KEPT;
    const arg = e.arguments && e.arguments[0];
    if (name === "Map") {
      const s = arg ? elementsOf(shapeOf(E, mod, arg)) : OPAQUE;
      return { kind: "data", coll: "Map", values: arg ? member(s, "1") : OPAQUE };
    }
    if (name === "Set")
      return {
        kind: "data",
        coll: "Set",
        values: arg ? elementsOf(shapeOf(E, mod, arg)) : OPAQUE,
      };
    return MADE;
  }
  if (ts.isCallExpression(e)) {
    const callee = dotted(e.expression);
    if (callee === "getSingleton" || callee === BRAND_FN) return KEPT;
    const factory = callable(E, mod, e.expression);
    if (factory) return resultShape(E, factory, e, mod);
    if (PRIMITIVE_CALLS.has(callee)) return PRIM;
    if (callee === "Object.freeze" && e.arguments[0])
      return shapeOf(E, mod, e.arguments[0]);
    if (
      callee === "require" &&
      e.arguments[0] &&
      ts.isStringLiteralLike(e.arguments[0]) &&
      !isOwnSpecifier(e.arguments[0].text)
    )
      return KEPT; // a package's own binding
    return MADE;
  }
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    const head = dotted(e.expression);
    if (head === "process.env" || head === "import.meta") return PRIM;
    if (RUNTIME_OBJECTS.has(dotted(e))) return KEPT;
    return member(shapeOf(E, mod, e.expression), memberName(e));
  }
  return OPAQUE;
}

/** A declared name (or pattern) in `mod` now holds the value `ctx` follows: read its references. */
function alias(E, mod, name, ctx0) {
  let ctx = bounded(ctx0);
  if (!isData(ctx.shape) && ctx.shape.kind !== "code") return;
  // A name declared as a primitive holds no part of the value (`(code: string) => …`).
  const declared = name.parent;
  if (
    (ts.isVariableDeclaration(declared) || ts.isParameter(declared)) &&
    declared.name === name &&
    isPrimitiveType(declared.type)
  )
    return;
  if (ts.isIdentifier(name)) {
    const k = `${ctx.root}|${mod.file}|${name.pos}|${ctx.path.join(".")}|${ctx.copy}`;
    if (E.seen.has(k)) return;
    E.seen.add(k);
    // A constructor's parameter property (`constructor(private x)`) also keeps the value in
    // `this.x`, as an explicit `this.x = x` does (R5, REVIEW-R4 L1).
    if (
      ts.isParameter(declared) &&
      declared.name === name &&
      ts.isParameterPropertyDeclaration(declared, declared.parent)
    )
      note(
        E,
        ctx,
        "escapes",
        mod,
        declared,
        `held by a parameter property (this.${name.text})`
      );
    // A name aliased in more than ALIAS_WAYS ways is followed once more in a way that covers
    // each: the value itself, of an unknown shape, if any way was the value itself; otherwise
    // somewhere inside it (DEEP).
    const one = `${ctx.root}|${mod.file}|${name.pos}`;
    const was = E.aliasWays.get(one) || { n: 0, self: false };
    const ways = { n: was.n + 1, self: was.self || (!ctx.path.length && !ctx.copy) };
    E.aliasWays.set(one, ways);
    if (ways.n > ALIAS_WAYS + 1) return;
    if (ways.n === ALIAS_WAYS + 1)
      ctx = {
        ...ctx,
        path: ways.self ? [] : [DEEP],
        copy: !ways.self,
        shape: ctx.shape.made ? MADE : OPAQUE,
      };
    for (const ref of mod.names.refs.get(name) || []) E.queue.push([mod, ref, ctx]);
    return;
  }
  const elements = name.elements || [];
  elements.forEach((el, i) => {
    if (ts.isOmittedExpression(el)) return;
    const key = ts.isObjectBindingPattern(name)
      ? propertyName(el.propertyName || el.name)
      : String(i);
    if (el.dotDotDotToken)
      return alias(E, mod, el.name, { ...ctx, copy: ctx.path.length === 0 });
    if (ctx.path.length) {
      if (!segmentMatches(ctx.path[0], key)) return;
      return alias(E, mod, el.name, { ...ctx, path: restOf(ctx.path), copy: false });
    }
    alias(E, mod, el.name, { ...ctx, shape: member(ctx.shape, key), copy: false });
  });
}

/**
 * A parameter called as a function: the functions its function's callers pass there, when every
 * caller passes an inline or own function ({ mod, fn } each), else null.
 */
function passedFunctions(E, mod, id) {
  const d = mod.names.resolve(id);
  const param = d && d.parent;
  if (!param || !ts.isParameter(param) || param.name !== d) return null;
  if (E.passedCache.has(d)) return E.passedCache.get(d);
  E.passedCache.set(d, null); // a cycle reads as unknown
  const found = callersPass(E, mod, param);
  E.passedCache.set(d, found);
  return found;
}

/**
 * A value held in ADR-032's registry under a literal key (made by getSingleton's factory, or put by
 * setSingleton): every getSingleton call with that key, in any file, gives it back. False when the
 * key is not a literal the scan can read.
 */
function singletonReads(E, mod, call, ctx) {
  const key = keyText(E, mod, call.arguments[0]);
  if (key === null) return false;
  if (!E.singletonCalls) {
    E.singletonCalls = new Map();
    for (const m of E.mods.values()) {
      const visit = (n) => {
        if (ts.isCallExpression(n) && dotted(n.expression) === "getSingleton") {
          const k = keyText(E, m, n.arguments[0]);
          if (k !== null) {
            if (!E.singletonCalls.has(k)) E.singletonCalls.set(k, []);
            E.singletonCalls.get(k).push([m, n]);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(m.sf);
    }
  }
  for (const [m, n] of E.singletonCalls.get(key) || []) E.queue.push([m, n, ctx]);
  return true;
}

/** A key's text: a string literal, or a const (own or imported) holding one; else null. */
function keyText(E, mod, e) {
  const u = unwrap(e);
  if (!u) return null;
  if (ts.isStringLiteralLike(u)) return u.text;
  if (!ts.isIdentifier(u)) return null;
  const d = mod.names.resolve(u);
  if (!d) return null;
  let tmod = mod;
  let b = mod.top.get(d.text);
  if (!(b && b.id === d)) {
    const imp = mod.imports.get(d);
    const file = imp && resolveSpecifier(mod.file, imp.spec, E.files);
    const r = file && resolveExport(E, file, imp.name);
    tmod = r && E.mods.get(r.file);
    b = tmod && tmod.top.get(r.name);
  }
  const init =
    b && b.isConst && b.decl && ts.isVariableDeclaration(b.decl) && b.decl.initializer;
  return init && ts.isStringLiteralLike(unwrap(init)) ? unwrap(init).text : null;
}

/**
 * A callback that returns the value, passed as parameter `index` of an own function: each call of
 * that parameter there gives the value back (and a further own function it is passed to, in turn).
 * False when the parameter is used any other way.
 */
function callbackCalls(E, target, index, ctx) {
  let fn = target.fn;
  if (ts.isClassLike(fn)) return false;
  const param = fn.parameters[index];
  if (!param || !ts.isIdentifier(param.name)) return false;
  const k = `${ctx.root}|cb|${target.mod.file}|${param.pos}|${ctx.path.join(".")}|${ctx.copy}`;
  if (E.seen.has(k)) return true;
  E.seen.add(k);
  for (const r of target.mod.names.refs.get(param.name) || []) {
    let q = r;
    while (isWrapper(q.parent)) q = q.parent;
    const call = q.parent;
    if (ts.isCallExpression(call) && call.expression === q) {
      E.queue.push([target.mod, call, ctx]);
      continue;
    }
    const next = ts.isCallExpression(call)
      ? callable(E, target.mod, call.expression)
      : null;
    if (!next || !callbackCalls(E, next, call.arguments.indexOf(q), ctx)) return false;
  }
  return true;
}

function callersPass(E, mod, param) {
  const fn = param.parent;
  const index = fn.parameters.indexOf(param);
  let nameId = null;
  if (ts.isFunctionDeclaration(fn) && fn.name) nameId = fn.name;
  else if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name))
    nameId = fn.parent.name;
  if (!nameId) return null;
  const top = mod.top.get(nameId.text);
  const refs =
    top && top.id === nameId
      ? E.referencesOf.get(`${mod.file}#${nameId.text}`) || []
      : (mod.names.refs.get(nameId) || []).map((r) => [mod, r]);
  const out = [];
  for (const [m, r] of refs) {
    let q = r;
    while (isWrapper(q.parent)) q = q.parent;
    const call = q.parent;
    if (ts.isExportAssignment(call)) continue;
    if (!ts.isCallExpression(call) || call.expression !== q) return null;
    const a = call.arguments[index];
    if (!a) continue;
    const f = unwrap(a);
    if (ts.isArrowFunction(f) || ts.isFunctionExpression(f)) out.push({ mod: m, fn: f });
    else {
      const t = callable(E, m, a);
      const passed = !t && ts.isIdentifier(f) ? passedFunctions(E, m, f) : null;
      if (t) out.push(t);
      else if (passed) out.push(...passed);
      else return null;
    }
  }
  return out;
}

/**
 * What a call of an own function (`target`) gives back. A function that returns a closure (a
 * function, or a literal holding one) and keeps a `let`, a `var`, a data `const` or a parameter
 * default in its own scope makes state its closures keep (REVIEW-R3 L1: a factory, an IIFE): MADE.
 * Otherwise its returns' shapes: a parameter returned is the argument passed there.
 */
function resultShape(E, target, call, mod) {
  const fn = target.fn;
  if (fn.type && isPrimitiveType(fn.type)) return PRIM;
  if (
    !(
      ts.isArrowFunction(fn) ||
      ts.isFunctionExpression(fn) ||
      ts.isFunctionDeclaration(fn)
    ) ||
    !fn.body ||
    fn.asteriskToken ||
    E.factoriesRead.has(fn)
  )
    return MADE;
  E.factoriesRead.add(fn);
  const fmod = target.mod;
  const returns = [];
  let state = fn.parameters.some((p) => p.initializer);
  const visit = (n) => {
    if ((n !== fn && FUNCTION_LIKE(n)) || ts.isClassLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) returns.push(n.expression);
    if (ts.isVariableDeclarationList(n) && (n.flags & ts.NodeFlags.Const) === 0)
      state = true;
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer &&
      isData(shapeOf(E, fmod, n.initializer))
    )
      state = true;
    ts.forEachChild(n, visit);
  };
  if (ts.isBlock(fn.body)) visit(fn.body);
  else returns.push(fn.body);
  const closes = (e) => {
    let found = false;
    const look = (n) => {
      if (FUNCTION_LIKE(n) || ts.isClassLike(n)) found = true;
      else ts.forEachChild(n, look);
    };
    look(e);
    return found;
  };
  let out = returns.length ? null : PRIM;
  for (const r of returns) {
    if (state && closes(r)) {
      out = MADE;
      break;
    }
    const u = unwrap(r);
    const d = ts.isIdentifier(u) ? fmod.names.resolve(u) : null;
    const at = d && ts.isParameter(d.parent) ? fn.parameters.indexOf(d.parent) : -1;
    const s =
      at >= 0
        ? call.arguments[at]
          ? shapeOf(E, mod, call.arguments[at])
          : PRIM
        : literalMethods(E, fmod, r, []).length
          ? MADE
          : shapeOf(E, fmod, r);
    out = out ? union(out, s) : s;
  }
  E.factoriesRead.delete(fn);
  return out;
}

/** Whether `holder` names a WeakMap or WeakSet: a key put in it cannot be read back. */
function holdsWeakly(E, mod, holder) {
  const d = ts.isIdentifier(holder) ? mod.names.resolve(holder) : null;
  const decl = d && d.parent;
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return false;
  const init = unwrap(decl.initializer);
  if (!ts.isNewExpression(init)) return false;
  const made = constructedName(init.expression, new Set(), new Map(), new Map());
  return made === "WeakMap" || made === "WeakSet";
}

/** The function a callee names, in this repository's code: { mod, fn } or null. */
function callable(E, mod, callee) {
  const e = unwrap(callee);
  let target = null;
  if (ts.isIdentifier(e)) {
    const d = mod.names.resolve(e);
    if (!d) return null;
    const imp = mod.imports.get(d);
    if (imp) {
      const file = resolveSpecifier(mod.file, imp.spec, E.files);
      target = file && resolveExport(E, file, imp.name);
    } else target = { local: d };
  } else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
    const d = mod.names.resolve(e.expression);
    const imp = d && mod.imports.get(d);
    if (imp && imp.name === "*") {
      const file = resolveSpecifier(mod.file, imp.spec, E.files);
      target = file && resolveExport(E, file, e.name.text);
    }
  }
  if (!target) return null;
  let tmod = mod;
  let decl;
  if (target.local) decl = target.local.parent;
  else {
    tmod = E.mods.get(target.file);
    const b = tmod && tmod.top.get(target.name);
    decl = b && b.decl;
  }
  if (!decl) return null;
  if (ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl))
    return { mod: tmod, fn: decl };
  if (ts.isVariableDeclaration(decl) && decl.initializer) {
    const init = unwrap(decl.initializer);
    if (
      ts.isArrowFunction(init) ||
      ts.isFunctionExpression(init) ||
      ts.isClassExpression(init)
    )
      return { mod: tmod, fn: init };
  }
  return null;
}

/**
 * The value reaches parameter `index` of an own function: the parameter is its alias. A class with
 * no constructor hands its arguments to its base's; a function that reads `arguments` may reach any
 * of them (R5, REVIEW-R4 L1).
 */
function toParameter(E, target, index, ctx, classes = new Set()) {
  let fn = target.fn;
  if (ts.isClassDeclaration(fn) || ts.isClassExpression(fn)) {
    const ctors = fn.members.filter((m) => ts.isConstructorDeclaration(m));
    const ctor = ctors.find((m) => m.body) || ctors[0];
    if (!ctor) {
      const ext = (fn.heritageClauses || []).find(
        (h) => h.token === ts.SyntaxKind.ExtendsKeyword
      );
      if (!ext || !ext.types.length) return true; // no base, no constructor: dropped
      const baseExpr = ext.types[0].expression;
      const base = callable(E, target.mod, baseExpr);
      if (base && ts.isClassLike(base.fn) && !classes.has(base.fn))
        return toParameter(E, base, index, ctx, new Set([...classes, fn]));
      const made = constructedName(baseExpr, new Set(), new Map(), new Map());
      if (!base && runtimeReads(made, index)) return true;
      note(
        E,
        ctx,
        "escapes",
        target.mod,
        ext,
        `passed to the constructor of ${baseExpr.getText(target.mod.sf)}`
      );
      return true;
    }
    fn = ctor;
  }
  if (usesArguments(fn)) {
    note(E, ctx, "escapes", target.mod, fn, "reachable through `arguments`");
    return true;
  }
  const params = fn.parameters;
  const last = params[params.length - 1];
  if (last && last.dotDotDotToken && index >= params.length - 1)
    return (alias(E, target.mod, last.name, { ...ctx, path: ["*", ...ctx.path] }), true);
  if (index < params.length) return (alias(E, target.mod, params[index].name, ctx), true);
  return true; // past the parameters, and no `arguments`: dropped
}

/**
 * Whether the runtime's constructor `made` only reads its argument at `index`: the explicit reading
 * list (IMMUTABLE, `Date`, an `Error`'s message). Any other runtime constructor may keep
 * it: an `Error` keeps its second argument's `cause` (R5, REVIEW-R4 L1).
 */
function runtimeReads(made, index) {
  return IMMUTABLE.has(made) || made === "Date" || (made === "Error" && index === 0);
}

function usesArguments(fn) {
  let found = false;
  const visit = (n) => {
    if (ts.isIdentifier(n) && n.text === "arguments") found = true;
    else if (!(n !== fn && FUNCTION_LIKE(n) && !ts.isArrowFunction(n)))
      ts.forEachChild(n, visit);
  };
  visit(fn);
  return found;
}

/** The calls of the function `fn` (declared in `mod`): its result is the value it returned. */
function callsOf(E, mod, fn, ctx, at) {
  let nameId = null;
  if (ts.isFunctionDeclaration(fn) && fn.name) nameId = fn.name;
  else if (
    (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
    ts.isVariableDeclaration(fn.parent) &&
    fn.parent.initializer === fn &&
    ts.isIdentifier(fn.parent.name)
  )
    nameId = fn.parent.name;
  if (!nameId)
    return note(
      E,
      ctx,
      "escapes",
      mod,
      at,
      "returned by a function the scan cannot follow"
    );
  const k = `${ctx.root}|calls|${mod.file}|${nameId.pos}|${ctx.path.join(".")}|${ctx.copy}`;
  if (E.seen.has(k)) return;
  E.seen.add(k);
  const top = mod.top.get(nameId.text);
  const refs =
    top && top.id === nameId
      ? E.referencesOf.get(`${mod.file}#${nameId.text}`) || []
      : (mod.names.refs.get(nameId) || []).map((r) => [mod, r]);
  for (const [m, r] of refs) {
    let q = r;
    while (isWrapper(q.parent)) q = q.parent;
    const call = q.parent;
    if (ts.isCallExpression(call) && call.expression === q) E.queue.push([m, call, ctx]);
    else if (ts.isExportAssignment(call)) continue;
    else note(E, ctx, "escapes", m, r, `returned by ${nameId.text}, which is passed on`);
  }
}

function note(E, ctx, how, mod, node, why) {
  const sink = ctx.sink || noteOf(E, ctx.root);
  const kind = how === "changed" && mod.file !== ctx.rootFile ? "imported" : how;
  sink[kind].push({ file: mod.file, line: lineIn(E, mod, node), why });
}

/** A method call `x.name(…)` on a value of shape `shape`: classified, or the result to follow. */
function methodCall(E, mod, call, name, shape, ctx) {
  if (shape.kind === "code") return null;
  if (name !== null && MUTATORS.has(name)) {
    if (CALLBACK_METHODS.has(name)) {
      const elem = elementsOf(shape);
      callback(E, mod, call, [elem, elem], ctx); // `sort`'s comparator (R5)
    }
    if (!ctx.copy) note(E, ctx, "changed", mod, call, `${name}()`);
    return null;
  }
  if (shape.props && name !== null && shape.props.has(name)) {
    if (shape.props.get(name).kind === "code") return null; // its own method (instance rule)
    note(E, ctx, "escapes", mod, call, `calls its member ${name}`);
    return null;
  }
  // A literal with no such member (and none computed): `x.m?.()` calls nothing.
  if (shape.props && name !== null && !shape.props.has("*") && !OBJECT_READS.has(name))
    return null;
  if (name !== null && OBJECT_READS.has(name)) return null;
  const elem = elementsOf(shape);
  const known = shape.coll || (shape.elems ? "Array" : null);
  const values = shape.values || OPAQUE;
  if (known === "Map" || known === "Set") {
    if (name === "forEach") {
      callback(E, mod, call, [values, known === "Set" ? values : PRIM, "self"], ctx);
      return null;
    }
    if (COLLECTION_READS.has(name)) return null;
    if (name === "get") return { cur: call, shape: values };
    if (COLLECTION_PASSES.has(name))
      return {
        cur: call,
        shape: { kind: "data", elems: name === "values" ? values : OPAQUE },
        copy: true,
      };
  }
  if (known === "Array" && name === "entries")
    // `[index, element]` pairs, each fresh (R5, REVIEW-R4 L1).
    return {
      cur: call,
      shape: { kind: "data", elems: { kind: "data", elems: union(PRIM, elem) } },
      copy: true,
    };
  if (known === "Array" && (ARRAY_READS.has(name) || ARRAY_PASSES.has(name))) {
    const isReduce = name === "reduce" || name === "reduceRight";
    if (CALLBACK_METHODS.has(name))
      callback(
        E,
        mod,
        call,
        isReduce ? [null, elem, PRIM, "self"] : [elem, PRIM, "self"],
        ctx
      );
    if (ARRAY_READS.has(name)) return null;
    const one = ONE_ELEMENT.has(name);
    // Any other passing method makes a new array (`copy`: its own top level is not the value).
    return {
      cur: call,
      shape: one ? elem : isReduce ? OPAQUE : { kind: "data", elems: elem },
      copy: !one && !isReduce,
    };
  }
  if (!shape.made && !known && !shape.props && name !== null) {
    // A value whose shape the scan lost: the runtime's reading methods, by name.
    if (CALLBACK_METHODS.has(name)) callback(E, mod, call, [OPAQUE, PRIM, "self"], ctx);
    if (READ_NAMES.has(name)) return null;
    if (PASS_NAMES.has(name))
      return {
        cur: call,
        shape: OPAQUE,
        copy: !ONE_ELEMENT.has(name) && !name.startsWith("reduce"),
      };
  }
  note(E, ctx, "escapes", mod, call, `method ${name === null ? "[computed]" : name}()`);
  return null;
}

/**
 * A callback method's first argument (or argument `at`) gets the value's parts: an inline
 * function's parameters become their aliases (`params`: the shape each gets, "self" the value
 * itself, null nothing); an own function's too; any other function gets them (an escape, unless
 * they are primitive).
 */
function callback(E, mod, call, params, ctx, at = 0) {
  const a = call.arguments[at];
  if (!a) return;
  const f = unwrap(a);
  const shapeAt = (s) => (s === "self" ? ctx.shape : s);
  if (ts.isArrowFunction(f) || ts.isFunctionExpression(f)) {
    f.parameters.forEach((p, i) => {
      if (params[i])
        alias(E, mod, p.name, { ...ctx, shape: shapeAt(params[i]), copy: false });
    });
    return;
  }
  const target = callable(E, mod, a);
  if (target) {
    params.forEach((s, i) => {
      if (s) toParameter(E, target, i, { ...ctx, shape: shapeAt(s), copy: false });
    });
    return;
  }
  if (READING_CALLS.has(dotted(a))) return;
  if (params.some((s) => s && isData(shapeAt(s))))
    note(
      E,
      ctx,
      "escapes",
      mod,
      call,
      `its parts passed to ${dotted(a) || "a function"}`
    );
}

/** Where the value at `cur` goes, up the tree, until it is read, changed or escapes. */
function classify(E, mod, start, ctx0) {
  let ctx = ctx0;
  let cur = start;
  for (;;) {
    const shape = ctx.shape;
    if (!isData(shape) && shape.kind !== "code") return;
    const p = cur.parent;
    if (!p) return;
    if (isWrapper(p) || (ts.isAwaitExpression(p) && p.expression === cur)) {
      cur = p;
      continue;
    }
    if (
      (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
      p.expression === cur
    ) {
      const next = classifyMember(E, mod, p, cur, ctx);
      if (!next) return;
      ({ cur, ctx } = next);
      continue;
    }
    if (shape.kind === "code") {
      // A function, class or enum: changed only by a member written (above) or a changing call.
      if (ts.isCallExpression(p) && p.arguments.includes(cur)) {
        const callee = dotted(p.expression);
        if (CHANGING_CALLS.has(callee) && p.arguments[0] === cur)
          note(E, ctx, "changed", mod, p, `${callee}()`);
      }
      return;
    }
    if (ts.isElementAccessExpression(p) && p.argumentExpression === cur) return;
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
      const next = classifyCall(E, mod, p, cur, ctx);
      if (!next) return;
      ({ cur, ctx } = next);
      continue;
    }
    if (ts.isSpreadElement(p)) {
      const g = p.parent;
      if (ts.isArrayLiteralExpression(g)) {
        if (ctx.path.length && !segmentMatches(ctx.path[0], "0")) return;
        // `[...x]`: a new array of x's elements (a Map's entries, a Set's members).
        const elems = { kind: "data", elems: elementsOf(shape) };
        ctx = { ...ctx, shape: ctx.path.length ? shape : elems, copy: true };
        cur = g;
        continue;
      }
      if (ts.isCallExpression(g) || ts.isNewExpression(g)) {
        if (
          READING_CALLS.has(dotted(g.expression)) ||
          dotted(g.expression)?.startsWith("Math.")
        )
          return;
        return note(
          E,
          ctx,
          "escapes",
          mod,
          g,
          `spread into ${dotted(g.expression) || "a call"}`
        );
      }
      return note(E, ctx, "unread", mod, cur, ts.SyntaxKind[g.kind]);
    }
    if (ts.isSpreadAssignment(p)) {
      ctx = { ...ctx, copy: true };
      cur = p.parent;
      continue;
    }
    if (
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      (ts.isShorthandPropertyAssignment(p) && p.name === cur)
    ) {
      const k = propertyName(p.name);
      ctx = { ...ctx, path: [k === null ? "*" : k, ...ctx.path], copy: false };
      cur = p.parent;
      continue;
    }
    if (ts.isArrayLiteralExpression(p)) {
      ctx = { ...ctx, path: ["#", ...ctx.path], copy: false };
      cur = p;
      continue;
    }
    if (
      (ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isParameter(p)) &&
      p.initializer === cur
    )
      return alias(E, mod, p.name, ctx);
    if (ts.isBinaryExpression(p)) {
      const k = p.operatorToken.kind;
      if (p.right === cur && k === ts.SyntaxKind.EqualsToken) {
        const left = unwrap(p.left);
        if (ts.isIdentifier(left)) {
          const d = mod.names.resolve(left);
          if (d) alias(E, mod, d, ctx);
          cur = p;
          continue;
        }
        // Into a member of a local holder (`out[k] = x`): the holder holds it there.
        const segs = [];
        let h = left;
        while (ts.isPropertyAccessExpression(h) || ts.isElementAccessExpression(h)) {
          const n = memberName(h);
          segs.unshift(n === null ? "*" : n);
          h = unwrap(h.expression);
        }
        const d = ts.isIdentifier(h) && segs.length ? mod.names.resolve(h) : null;
        if (d) {
          alias(E, mod, d, { ...ctx, path: [...segs, ...ctx.path], copy: false });
          cur = p;
          continue;
        }
        return note(E, ctx, "escapes", mod, p, "stored in a member or a pattern");
      }
      if (p.left === cur && ASSIGNMENT(k)) return;
      if (
        k === ts.SyntaxKind.AmpersandAmpersandToken ||
        k === ts.SyntaxKind.BarBarToken ||
        k === ts.SyntaxKind.QuestionQuestionToken ||
        (k === ts.SyntaxKind.CommaToken && p.right === cur)
      ) {
        cur = p;
        continue;
      }
      if (ASSIGNMENT(k))
        return note(E, ctx, "escapes", mod, p, "combined into an assignment");
      return; // a comparison, `in`, `instanceof`, arithmetic: a read
    }
    if (ts.isConditionalExpression(p)) {
      if (p.condition === cur) return;
      cur = p;
      continue;
    }
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === cur)) {
      const next = classifyReturn(E, mod, p, cur, ctx);
      if (!next) return;
      ({ cur, ctx } = next);
      continue;
    }
    if (ts.isForOfStatement(p) && p.expression === cur) {
      const init = p.initializer;
      const target = ts.isVariableDeclarationList(init)
        ? init.declarations[0].name
        : null;
      if (!target) return note(E, ctx, "escapes", mod, p, "iterated into a member");
      if (ctx.path.length) {
        if (!segmentMatches(ctx.path[0], "0")) return;
        return alias(E, mod, target, { ...ctx, path: restOf(ctx.path) });
      }
      return alias(E, mod, target, { ...ctx, shape: elementsOf(shape), copy: false });
    }
    if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) && p.tagName === cur)
      return ctx.path.length
        ? undefined
        : note(E, ctx, "escapes", mod, p, "rendered as a component");
    if (ts.isJsxClosingElement(p)) return;
    if (ts.isJsxExpression(p)) {
      const g = p.parent;
      if (ts.isJsxAttribute(g)) {
        const el = g.parent.parent;
        const tag = el.tagName;
        if (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)) return; // a DOM element's attribute: read
        const target = callable(E, mod, tag);
        const prop = propertyName(g.name);
        if (
          target &&
          toParameter(E, target, 0, { ...ctx, path: [prop, ...ctx.path], copy: false })
        )
          return;
        return note(E, ctx, "escapes", mod, g, `passed to <${tag.getText(mod.sf)}>`);
      }
      return; // a child rendered: read
    }
    if (ts.isJsxSpreadAttribute(p)) {
      const tag = p.parent.parent.tagName;
      if (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)) return;
      const target = callable(E, mod, tag);
      if (target && toParameter(E, target, 0, { ...ctx, copy: !ctx.path.length })) return;
      return note(E, ctx, "escapes", mod, p, `spread into <${tag.getText(mod.sf)}>`);
    }
    if (ts.isPropertyDeclaration(p) && p.initializer === cur)
      return note(E, ctx, "escapes", mod, p, "held by a class field");
    if (ts.isYieldExpression(p) || ts.isThrowStatement(p))
      return note(
        E,
        ctx,
        "escapes",
        mod,
        p,
        ts.isThrowStatement(p) ? "thrown" : "yielded"
      );
    if (
      ts.isTaggedTemplateExpression(p) ||
      (ts.isTemplateSpan(p) && ts.isTaggedTemplateExpression(p.parent.parent))
    )
      return note(E, ctx, "escapes", mod, p, "passed to a tag");
    if (
      ts.isTemplateSpan(p) ||
      ts.isExpressionStatement(p) ||
      ts.isIfStatement(p) ||
      ts.isWhileStatement(p) ||
      ts.isDoStatement(p) ||
      ts.isSwitchStatement(p) ||
      ts.isCaseClause(p) ||
      ts.isForInStatement(p) ||
      ts.isForStatement(p) ||
      ts.isPrefixUnaryExpression(p) ||
      ts.isPostfixUnaryExpression(p) ||
      ts.isTypeOfExpression(p) ||
      ts.isVoidExpression(p) ||
      ts.isDeleteExpression(p) ||
      ts.isComputedPropertyName(p) ||
      ts.isExportAssignment(p) ||
      ts.isExportSpecifier(p) ||
      ts.isDecorator(p) ||
      ts.isEnumMember(p) ||
      ts.isExpressionWithTypeArguments(p)
    )
      return;
    return note(E, ctx, "unread", mod, cur, ts.SyntaxKind[p.kind]);
  }
}

/** A member of the value read, called or written. Returns where to go on, or null: classified. */
function classifyMember(E, mod, p, cur, ctx) {
  const shape = ctx.shape;
  const name = memberName(p);
  const g = p.parent;
  const called = ts.isCallExpression(g) && g.expression === p;
  if (ctx.path[0] === DEEP) {
    // Somewhere inside: any change may be the value's own; reads pass it on. (A fresh copy's own
    // members are not the value's: `copy`.)
    if (isWritten(p))
      return ctx.copy
        ? undefined
        : note(E, ctx, "changed", mod, p, "a member written (held deep)");
    if (called) {
      if (CALLBACK_METHODS.has(name))
        callback(E, mod, g, ["self", "self", "self", "self"], ctx);
      if (MUTATORS.has(name))
        return ctx.copy
          ? undefined
          : note(E, ctx, "changed", mod, g, `${name}() (held deep)`);
      if (READ_NAMES.has(name) || OBJECT_READS.has(name)) return null;
      if (!PASS_NAMES.has(name))
        return note(E, ctx, "escapes", mod, g, `method ${name}() (held deep)`);
      ctx = { ...ctx, copy: false };
      return { cur: g, ctx };
    }
    ctx = { ...ctx, copy: false };
    return { cur: p, ctx };
  }
  if (ctx.path.length) {
    // A holder of the value: an array holding it as an element hands it to its callbacks and its
    // passing methods; any other member is not the value.
    if (ctx.path[0] === "#" && called && name !== null && !/^\d+$/.test(name)) {
      const rest = { ...ctx, path: restOf(ctx.path) };
      if (CALLBACK_METHODS.has(name) || name === "forEach")
        callback(
          E,
          mod,
          g,
          name.startsWith("reduce")
            ? [null, "self", null, null]
            : name === "sort"
              ? ["self", "self"]
              : ["self", null, null],
          rest
        );
      // `entries()`: `[index or key, element]` pairs, each holding an element (R5).
      if (name === "entries")
        return { cur: g, ctx: { ...ctx, path: ["#", ...ctx.path] } };
      // Its holder's own reads, and its changes (to the holder, not the value).
      if (READ_NAMES.has(name) || (MUTATORS.has(name) && !HOLDER_TAKES.has(name)))
        return null;
      if (
        HOLDER_TAKES.has(name) ||
        name === "at" ||
        name === "find" ||
        name === "findLast" ||
        name === "get"
      ) {
        ctx = rest;
        return { cur: g, ctx };
      }
      if (PASS_NAMES.has(name)) {
        return { cur: g, ctx };
      }
      return note(E, ctx, "escapes", mod, g, `its holder's method ${name}()`);
    }
    if (!segmentMatches(ctx.path[0], name)) return null;
    ctx = { ...ctx, path: restOf(ctx.path), copy: false };
    if (!ctx.path.length && isWritten(p)) return null; // replaced in its holder, not changed
    return { cur: p, ctx };
  }
  if (called) {
    const next = methodCall(E, mod, g, name, shape, ctx);
    if (!next) return null;
    ctx = { ...ctx, shape: next.shape, copy: !!next.copy };
    return { cur: next.cur, ctx };
  }
  if (isWritten(p)) {
    if (!ctx.copy) note(E, ctx, "changed", mod, p, "a member written");
    return null;
  }
  ctx = { ...ctx, shape: member(shape, name), copy: false };
  return { cur: p, ctx };
}

/**
 * The value calls, or is passed to, a call or a `new`. Returns where to go on, or null: classified.
 */
function classifyCall(E, mod, p, cur, ctx) {
  const shape = ctx.shape;
  if (p.expression === cur) {
    // A literal is never called (a `typeof x === "function"` branch); a made value may be.
    if (ctx.path.length || ts.isNewExpression(p) || !(shape.made || isOpaque(shape)))
      return null;
    return note(E, ctx, "escapes", mod, p, "called");
  }
  const index = p.arguments ? p.arguments.indexOf(cur) : -1;
  if (index < 0) return note(E, ctx, "unread", mod, cur, ts.SyntaxKind[p.kind]);
  const callee = dotted(p.expression);
  if (ts.isCallExpression(p)) {
    if (CHANGING_CALLS.has(callee) && index === 0) {
      if (!ctx.copy && (!ctx.path.length || ctx.path[0] === DEEP))
        note(E, ctx, "changed", mod, p, `${callee}()`);
      return null;
    }
    if (READING_CALLS.has(callee)) return null;
    // `Array.of(a, b)`: an array holding each argument itself, as `[a, b]` does (R5, REVIEW-R4 L1).
    if (callee === "Array.of")
      return { cur: p, ctx: { ...ctx, path: ["#", ...ctx.path], copy: false } };
    if (callee === "Object.fromEntries") {
      // Each entry's second item, held under the entry's key; a key is made a text (R5).
      const [entry, item] = ctx.path;
      if (ctx.path.length >= 2 && entry !== DEEP && segmentMatches(entry, "0")) {
        if (!segmentMatches(item, "1")) return null;
        return {
          cur: p,
          ctx: { ...ctx, path: ["*", ...ctx.path.slice(2)], copy: false },
        };
      }
      // The entries themselves, or an entry: somewhere inside the result, below its own top level.
      return { cur: p, ctx: { ...ctx, path: [DEEP], copy: true } };
    }
    if (callee === "Array.from" && p.arguments.length > 1) {
      // Its second argument is a callback given the elements; its third, that callback's `this`.
      if (index >= 2)
        return note(E, ctx, "escapes", mod, p, "the this of Array.from's callback");
      if (index === 0 && !ctx.path.length)
        callback(E, mod, p, [elementsOf(ctx.shape), PRIM], ctx, 1);
      else if (index === 0 && segmentMatches(ctx.path[0], "0"))
        callback(E, mod, p, ["self", null], { ...ctx, path: restOf(ctx.path) }, 1);
    }
    if (PASSING_CALLS.has(callee)) {
      // Object.values(x): x's values are its elements; Object.entries(x): each value is the second
      // of a pair; the others keep their argument's parts as they are.
      const parts =
        callee === "Object.values"
          ? ["#"]
          : callee === "Object.entries"
            ? ["#", "1"]
            : [];
      const path = ctx.path.length
        ? [...parts, ...ctx.path.slice(parts.length ? 1 : 0)]
        : [];
      const parts0 = member(ctx.shape, null);
      const shape =
        callee === "Object.values"
          ? { kind: "data", elems: parts0 }
          : callee === "Object.entries"
            ? { kind: "data", elems: { kind: "data", elems: union(PRIM, parts0) } }
            : callee === "Promise.resolve"
              ? ctx.shape
              : callee === "Reflect.get"
                ? parts0
                : { kind: "data", elems: elementsOf(ctx.shape) };
      // Each but Promise.resolve makes a new holder: its own top level is not the value.
      const fresh = callee !== "Promise.resolve" && callee !== "Reflect.get";
      ctx = {
        ...ctx,
        shape: ctx.path.length ? ctx.shape : shape,
        path,
        copy: fresh,
      };
      return { cur: p, ctx };
    }
  } else {
    const made = constructedName(p.expression, new Set(), new Map(), new Map());
    if (made === "Map" || made === "Set" || made === "Array") {
      ctx = {
        ...ctx,
        shape: { kind: "data", coll: made, values: OPAQUE },
        copy: true,
      };
      return { cur: p, ctx };
    }
    if (runtimeReads(made, index)) return null;
  }
  const recv = unwrap(p.expression);
  if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(recv)) {
    const m = recv.name.text;
    // A key compared or looked up: nothing of it is kept.
    if (KEY_READS.has(m) && index === 0) return null;
    if (HOLDING.has(m) && (m !== "splice" || index >= 2)) {
      const holder = unwrap(recv.expression);
      const hs = shapeOf(E, mod, holder);
      const key = (m === "set" && index === 0) || m === "add";
      if (hs.kind === "kept" && key && holdsWeakly(E, mod, holder)) return null;
      const d = ts.isIdentifier(holder) ? mod.names.resolve(holder) : null;
      if (d) {
        alias(E, mod, d, { ...ctx, path: ["#", ...ctx.path], copy: false });
        return null;
      }
      return note(E, ctx, "escapes", mod, p, `stored by ${callee || `${m}()`}`);
    }
  }
  if (callee === "setSingleton" && index === 1 && singletonReads(E, mod, p, ctx))
    return null;
  const target = callable(E, mod, p.expression);
  if (target && toParameter(E, target, index, ctx)) return null;
  const passed = ts.isIdentifier(recv) && passedFunctions(E, mod, recv);
  if (passed) {
    for (const t of passed) toParameter(E, t, index, ctx);
    return null;
  }
  return note(E, ctx, "escapes", mod, p, `passed to ${callee || "a function"}`);
}

/** The value returned from a function. Returns where to go on, or null: classified. */
function classifyReturn(E, mod, p, cur, ctx) {
  let fn = p;
  while (fn && !FUNCTION_LIKE(fn)) fn = fn.parent;
  if (!fn) return note(E, ctx, "unread", mod, cur, "ReturnStatement");
  const holder = fn.parent;
  if (
    (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
    ts.isCallExpression(holder) &&
    holder.arguments.includes(fn)
  ) {
    // An inline callback: what the call hands back holds the value.
    const callee = holder.expression;
    const member = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
    const name = dotted(callee);
    if (
      CALLBACK_PASSES.has(name) ||
      (member &&
        (CALLBACK_PASSES.has(member) ||
          ARRAY_PASSES.has(member) ||
          ARRAY_READS.has(member) ||
          COLLECTION_READS.has(member)))
    ) {
      return { cur: holder, ctx };
    }
    const target = callable(E, mod, callee);
    const index = holder.arguments.indexOf(fn);
    if (name === "getSingleton" && index === 1 && singletonReads(E, mod, holder, ctx))
      return null;
    if (target && callbackCalls(E, target, index, ctx)) return null;
    return note(E, ctx, "escapes", mod, p, `returned to ${name || "a function"}`);
  }
  if (
    ts.isMethodDeclaration(fn) ||
    ts.isGetAccessorDeclaration(fn) ||
    ts.isConstructorDeclaration(fn)
  )
    return note(E, ctx, "escapes", mod, p, "returned by a method");
  return callsOf(E, mod, fn, ctx, p);
}

/** A reference to a whole module (a namespace, a dynamic import, a require of an own file). */
function classifyNamespace(E, mod, start, target) {
  let cur = start;
  for (;;) {
    const p = cur.parent;
    if (isWrapper(p) || (ts.isAwaitExpression(p) && p.expression === cur)) {
      cur = p;
      continue;
    }
    if (
      (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
      p.expression === cur
    ) {
      const name = memberName(p);
      const g = p.parent;
      if (
        name === "then" &&
        ts.isCallExpression(g) &&
        g.expression === p &&
        !ts.isIdentifier(start)
      ) {
        const cb = unwrap(g.arguments[0]);
        if (
          cb &&
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          cb.parameters[0]
        )
          return namespaceAlias(E, mod, cb.parameters[0].name, target);
        return rootNote(E, target, "*", "escapes", mod, p, "a dynamic import handed on");
      }
      if (name === null)
        return rootNote(E, target, "*", "escapes", mod, p, "a member named at run time");
      const r = resolveExport(E, target, name);
      if (r) reference(E, mod, p, r);
      return;
    }
    if (
      (ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isParameter(p)) &&
      p.initializer === cur
    )
      return namespaceAlias(E, mod, p.name, target);
    if (
      ts.isExportSpecifier(p) ||
      ts.isExportAssignment(p) ||
      ts.isExpressionStatement(p) ||
      (ts.isBinaryExpression(p) && p.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
    )
      return;
    return rootNote(E, target, "*", "escapes", mod, cur, "a module namespace handed on");
  }
}

function namespaceAlias(E, mod, name, target) {
  if (ts.isIdentifier(name)) {
    for (const ref of mod.names.refs.get(name) || [])
      classifyNamespace(E, mod, ref, target);
    return;
  }
  if (ts.isObjectBindingPattern(name))
    for (const el of name.elements) {
      const key = propertyName(el.propertyName || el.name);
      if (el.dotDotDotToken || key === null)
        return rootNote(
          E,
          target,
          "*",
          "escapes",
          mod,
          el,
          "a module namespace destructured by rest or a computed name"
        );
      const r = resolveExport(E, target, key);
      if (r) aliasRoot(E, mod, el.name, r);
    }
}

function rootNote(E, file, name, how, mod, node, why) {
  return note(E, { root: `${file}#${name}`, rootFile: file }, how, mod, node, why);
}

function rootContext(E, r) {
  return {
    root: `${r.file}#${r.name}`,
    rootFile: r.file,
    shape: shapeOfBinding(E, r.file, r.name),
    path: [],
    copy: false,
  };
}

/** `node` reads the binding `r` (a file and a top-level name, or `*`). */
function reference(E, mod, node, r) {
  if (r.name === "*") return classifyNamespace(E, mod, node, r.file);
  const k = `${r.file}#${r.name}`;
  if (!E.referencesOf.has(k)) E.referencesOf.set(k, []);
  E.referencesOf.get(k).push([mod, node]);
  E.queue.push([mod, node, rootContext(E, r)]);
}

function aliasRoot(E, mod, name, r) {
  if (r.name === "*") return namespaceAlias(E, mod, name, r.file);
  for (const ref of ts.isIdentifier(name) ? mod.names.refs.get(name) || [] : [])
    reference(E, mod, ref, r);
  if (!ts.isIdentifier(name)) alias(E, mod, name, rootContext(E, r));
}

/** The functions with their own `this` in an object or array literal, at any depth. */
function literalMethods(E, mod, expr, out) {
  const e = unwrap(expr);
  if (!e) return out;
  if (ts.isArrayLiteralExpression(e))
    for (const el of e.elements) literalMethods(E, mod, el, out);
  if (ts.isObjectLiteralExpression(e))
    for (const p of e.properties) {
      if (
        ts.isMethodDeclaration(p) ||
        ts.isGetAccessorDeclaration(p) ||
        ts.isSetAccessorDeclaration(p)
      )
        out.push([p, shapeOf(E, mod, e)]);
      else if (ts.isPropertyAssignment(p)) {
        const v = unwrap(p.initializer);
        if (ts.isFunctionExpression(v)) out.push([v, shapeOf(E, mod, e)]);
        else literalMethods(E, mod, v, out);
      }
    }
  return out;
}

function classifyThis(E, mod, node, ctx) {
  E.queue.push([mod, node, ctx]);
  drain(E);
}

function drain(E) {
  while (E.queue.length) {
    const [mod, node, ctx] = E.queue.pop();
    classify(E, mod, node, bounded(ctx));
  }
}

/** A scan with nothing found: one list per kind of item. */
const emptyScan = () => ({
  classes: [],
  checks: [],
  brands: [],
  brandRegistrations: [],
  registries: [],
  sentinels: [],
  prototypeChecks: [],
  nameChecks: [],
  misplacedMarks: [],
  moduleState: [],
  nameLiterals: [],
  minifiedNameReads: [],
  detachedImports: [],
  imports: [],
  unreadForms: [],
});

/**
 * A file's import bindings: `aliases` (local name → the exported name, `import { A as B }`: B → A)
 * and `namespaces` (`import * as ns`).
 */
function importBindings(sf) {
  const aliases = new Map();
  const namespaces = new Set();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const nb = st.importClause.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) namespaces.add(nb.name.text);
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        if (el.propertyName && ts.isIdentifier(el.propertyName))
          aliases.set(el.name.text, el.propertyName.text);
      }
    }
  }
  return { aliases, namespaces };
}

/** A file's syntax tree. */
const parseSource = (file, text) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));

/** The scan of one file's text. */
function scanSource(file, text, sf = parseSource(file, text)) {
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const { aliases, namespaces } = importBindings(sf);
  const found = emptyScan();
  const held = heldWeakConstructors(sf, namespaces, aliases);
  const constructed = (e) => constructedName(e, namespaces, aliases, held);
  topLevelState(sf, file, lineOf, constructed, found.moduleState);
  found.detachedImports.push(...detachedKernelImports(sf, text, file, lineOf));
  const noteImport = (node, spec) => {
    const root = importRoot(file, spec);
    if (root !== null) found.imports.push({ file, line: lineOf(node), spec, root });
  };
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      noteImport(node, node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      noteImport(node, node.arguments[0].text);
    // A class's own mutable static field is module state too.
    if (
      ts.isPropertyDeclaration(node) &&
      (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) !== 0 &&
      (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Readonly) === 0 &&
      node.parent &&
      (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent))
    ) {
      const owner = className(node.parent);
      const prop = node.name && node.name.getText(sf);
      found.moduleState.push({
        file,
        line: lineOf(node),
        name: `${owner}.${prop}`,
        how: "static",
      });
    }
    // A private field read on another object is a brand check too: another copy's instance throws a
    // TypeError there (REVIEW-B M1, R2).
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isPrivateIdentifier(node.name) &&
      node.expression.kind !== ts.SyntaxKind.ThisKeyword
    ) {
      const cls = enclosingClass(node);
      found.brands.push({
        file,
        line: lineOf(node),
        name: `${cls ? className(cls) : "?"}.${node.name.text} read on another object`,
      });
    }
    // Class names as text: a name check by a set, a map, a regex or a comparison (REVIEW-A N4, R2).
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      /^[A-Z]\w*$/.test(node.text) &&
      !ts.isImportDeclaration(node.parent) &&
      !ts.isExportDeclaration(node.parent) &&
      !ts.isExternalModuleReference(node.parent)
    ) {
      const p = node.parent;
      const cls = enclosingClass(node);
      const own =
        p &&
        ts.isBinaryExpression(p) &&
        p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        p.right === node &&
        ts.isPropertyAccessExpression(p.left) &&
        p.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
        p.left.name.text === "name" &&
        cls !== null &&
        className(cls) === node.text;
      if (!own) found.nameLiterals.push({ file, line: lineOf(node), text: node.text });
    }
    if (ts.isRegularExpressionLiteral(node)) {
      for (const word of node.text.match(/[A-Z]\w*/g) || [])
        found.nameLiterals.push({ file, line: lineOf(node), text: word, regex: true });
    }
    // A class's name read: minified in the production build (`av`), so it names nothing (REVIEW-B
    // L5, R2).
    if (ts.isPropertyAccessExpression(node) && node.name.text === "name") {
      const e = node.expression;
      if (ts.isPropertyAccessExpression(e) && e.name.text === "constructor")
        found.minifiedNameReads.push({ file, line: lineOf(node), name: null });
      else if (ts.isIdentifier(e))
        found.minifiedNameReads.push({ file, line: lineOf(node), name: e.text });
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const name = className(node);
      const keys = [];
      for (const m of node.members) {
        if (!ts.isClassStaticBlockDeclaration(m)) continue;
        for (const st of m.body.statements) {
          const call = ts.isExpressionStatement(st) ? st.expression : null;
          if (
            call &&
            ts.isCallExpression(call) &&
            ts.isIdentifier(call.expression) &&
            call.expression.text === MARK_FN &&
            call.arguments.length === 2 &&
            call.arguments[0].kind === ts.SyntaxKind.ThisKeyword &&
            ts.isStringLiteralLike(call.arguments[1])
          ) {
            keys.push(call.arguments[1].text);
          }
        }
      }
      found.classes.push({ name, file, line: lineOf(node), keys });
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const fn = node.expression.text;
      if (fn === MARK_FN) {
        // Only `recogniseAcrossCopies(this, "<key>")` as a statement of a class's static block.
        const st = node.parent;
        const block = st && st.parent && st.parent.parent;
        const ok =
          st &&
          ts.isExpressionStatement(st) &&
          block &&
          ts.isClassStaticBlockDeclaration(block) &&
          node.arguments.length === 2 &&
          node.arguments[0].kind === ts.SyntaxKind.ThisKeyword &&
          ts.isStringLiteralLike(node.arguments[1]);
        const declaring = file.endsWith("platform/kernel/identity.ts");
        if (!ok && !declaring) found.misplacedMarks.push({ file, line: lineOf(node) });
      }
      if (fn === BRAND_FN) {
        const key = node.arguments[0];
        found.brandRegistrations.push({
          file,
          line: lineOf(node),
          key: key && ts.isStringLiteralLike(key) ? key.text : null,
        });
      }
      if (fn === "Symbol") {
        found.sentinels.push({ file, line: lineOf(node), name: boundName(node) });
      }
    }
    if (ts.isNewExpression(node) && WEAK.has(constructed(node.expression))) {
      found.registries.push({
        file,
        line: lineOf(node),
        kind: constructed(node.expression),
        name: boundName(node),
      });
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.InstanceOfKeyword) {
        const r = node.right;
        let name = null;
        if (ts.isIdentifier(r)) name = aliases.get(r.text) || r.text;
        else if (
          ts.isPropertyAccessExpression(r) &&
          ts.isIdentifier(r.expression) &&
          namespaces.has(r.expression.text)
        )
          name = r.name.text;
        found.checks.push({
          file,
          line: lineOf(node),
          name,
          text: r.getText(sf),
        });
      }
      if (op === ts.SyntaxKind.InKeyword && ts.isPrivateIdentifier(node.left)) {
        const cls = enclosingClass(node);
        found.brands.push({
          file,
          line: lineOf(node),
          name: `${cls ? className(cls) : "?"}.${node.left.text}`,
        });
      }
      const equality = [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(op);
      if (equality) {
        for (const [read, text] of [
          [node.left, node.right],
          [node.right, node.left],
        ]) {
          if (isNameRead(read) && ts.isStringLiteralLike(text))
            found.nameChecks.push({ file, line: lineOf(node), name: text.text });
        }
        for (const side of [node.left, node.right]) {
          // `x.constructor === Y` or `… === Y.prototype`
          if (ts.isPropertyAccessExpression(side) && side.name.text === "constructor") {
            const other = side === node.left ? node.right : node.left;
            if (ts.isIdentifier(other))
              found.prototypeChecks.push({ file, line: lineOf(node), name: other.text });
          }
          if (
            ts.isPropertyAccessExpression(side) &&
            side.name.text === "prototype" &&
            ts.isIdentifier(side.expression)
          ) {
            found.prototypeChecks.push({
              file,
              line: lineOf(node),
              name: side.expression.text,
            });
          }
        }
      }
    }
    if (ts.isSwitchStatement(node) && isNameRead(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression))
          found.nameChecks.push({
            file,
            line: lineOf(clause),
            name: clause.expression.text,
          });
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "isPrototypeOf"
    ) {
      const target = node.expression.expression;
      const name =
        ts.isPropertyAccessExpression(target) &&
        target.name.text === "prototype" &&
        ts.isIdentifier(target.expression)
          ? target.expression.text
          : target.getText(sf);
      found.prototypeChecks.push({ file, line: lineOf(node), name });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The scan of every bundled file under `root`. */
function scanIdentity(root) {
  const all = emptyScan();
  const mods = new Map();
  for (const file of bundledFiles(root)) {
    const text = readFileSync(join(root, file), "utf8");
    const sf = parseSource(file, text);
    const one = scanSource(file, text, sf);
    for (const k of Object.keys(all)) all[k].push(...one[k]);
    mods.set(file, moduleRecord(file, sf));
  }
  // The data files the code imports (messages/*.json): read as values, so a change to one is seen.
  const data = new Map();
  for (const mod of mods.values())
    for (const imp of mod.imports.values()) {
      const base = imp.spec.startsWith("@/")
        ? imp.spec.slice(2)
        : join(mod.file, "..", imp.spec).split(sep).join("/");
      if (/\.json$/.test(base) && !data.has(base) && existsSync(join(root, base)))
        data.set(base, JSON.parse(readFileSync(join(root, base), "utf8")));
    }
  const { notes, instances } = moduleStateByReference(mods, data);
  // A top-level binding a file changes, an importer changes, or that escapes where the scan cannot
  // follow it, is module state (R3, R4); a form the scan has no rule for is a problem (rule 17).
  const lineOfRoot = (key) => {
    const at = key.lastIndexOf("#");
    const mod = mods.get(key.slice(0, at));
    const b = mod && mod.top.get(key.slice(at + 1));
    const node = b && (b.id || b.decl);
    return node
      ? mod.sf.getLineAndCharacterOfPosition(node.getStart(mod.sf)).line + 1
      : 1;
  };
  const listed = new Set(all.moduleState.map((m) => `${m.file}#${m.name}`));
  const state = (key, how, where, hits = [where]) => {
    if (listed.has(key)) return; // a let, a var or an instance: listed already
    listed.add(key);
    const at = key.lastIndexOf("#");
    all.moduleState.push({
      file: key.slice(0, at),
      line: lineOfRoot(key),
      name: key.slice(at + 1),
      how,
      where,
      hits,
    });
  };
  for (const [key, n] of notes) {
    for (const u of n.unread) all.unreadForms.push({ ...u, root: key });
    const how = ["changed", "imported", "escapes"].find((h) => n[h].length > 0);
    if (how) state(key, how, n[how][0], [...n.changed, ...n.imported, ...n.escapes]);
  }
  for (const [key, hits] of instances) state(key, "instance", hits[0]);
  return all;
}

/** The key a class declared in `file` must carry, version aside: datankare.<dir>.<Class>. */
function keyStem(file, name) {
  const dir = file.split("/").slice(0, -1);
  return ["datankare", ...dir, name].join(".");
}

/** Whether `name` is a constructor the runtime itself provides (Error, URL, Response…). */
function isRuntimeGlobal(name) {
  return (
    typeof name === "string" &&
    Object.prototype.hasOwnProperty.call(globalThis, name) &&
    typeof globalThis[name] === "function"
  );
}

/** A register entry's key for each listed item. */
const entryKey = {
  brands: (b) => `${b.file}#${b.name}`,
  brandRegistrations: (b) => `${b.file}#${b.key}`,
  registries: (r) => `${r.file}#${r.name ?? `${r.kind}@${r.line}`}`,
  sentinels: (s) => `${s.file}#${s.name ?? `Symbol@${s.line}`}`,
  moduleState: (m) => `${m.file}#${m.name}`,
  nameLiterals: (n) => `${n.file}#${n.text}`,
};

/** The text literals that name a class declared here (the scan keeps every capitalised word). */
function classNameLiterals(scan) {
  const declared = new Set(scan.classes.map((c) => c.name).filter(Boolean));
  return scan.nameLiterals.filter((n) => declared.has(n.text));
}

/** The register as the scan finds it: classes from the code, reasons kept from `previous`. */
function registerFrom(scan, previous) {
  const checked = new Set(scan.checks.map((c) => c.name).filter(Boolean));
  const declared = new Set(scan.classes.map((c) => c.name));
  const classes = {};
  for (const c of scan.classes) {
    if (c.keys.length > 0) classes[`${c.file}#${c.name}`] = c.keys[0];
  }
  const out = {
    $comment: previous && previous.$comment,
    classes: Object.fromEntries(Object.entries(classes).sort()),
  };
  const packages = {};
  for (const name of [...checked].sort()) {
    if (declared.has(name) || isRuntimeGlobal(name)) continue;
    packages[name] =
      (previous && previous.packageClasses && previous.packageClasses[name]) || "";
  }
  out.packageClasses = packages;
  for (const section of [
    "brands",
    "brandRegistrations",
    "registries",
    "sentinels",
    "moduleState",
    "nameLiterals",
  ]) {
    const entries = {};
    const items = section === "nameLiterals" ? classNameLiterals(scan) : scan[section];
    for (const item of items) {
      const k = entryKey[section](item);
      entries[k] = (previous && previous[section] && previous[section][k]) || "";
    }
    out[section] = Object.fromEntries(Object.entries(entries).sort());
  }
  return out;
}

/** A reason: four words or more. */
const reasoned = (s) => typeof s === "string" && s.trim().split(/\s+/).length >= 4;

/**
 * Everything wrong with `root`'s identity checks against `register` (the parsed
 * identity-register.json), each as a sentence naming the file and line.
 */
function identityProblems(root, register, scan = scanIdentity(root)) {
  const problems = [];
  const byName = new Map();
  for (const c of scan.classes) {
    if (!c.name) continue;
    if (!byName.has(c.name)) byName.set(c.name, []);
    byName.get(c.name).push(c);
  }
  // 1. Every class an `instanceof` names is marked, wherever it is declared.
  const reported = new Set();
  for (const check of scan.checks) {
    if (check.name === null) {
      problems.push(
        `${check.file}:${check.line} instanceof ${check.text}: not a class name the scan can resolve; check against a named class`
      );
      continue;
    }
    const decls = byName.get(check.name);
    if (decls) {
      for (const d of decls) {
        const id = `${d.file}#${d.name}`;
        if (d.keys.length === 0 && !reported.has(id)) {
          reported.add(id);
          problems.push(
            `${d.file}:${d.line} class ${d.name} is checked with instanceof (${check.file}:${check.line}) but is not recognised across module copies: add static { ${MARK_FN}(this, "${keyStem(d.file, d.name)}.v1"); }`
          );
        }
      }
    } else if (!isRuntimeGlobal(check.name)) {
      const reason = register.packageClasses && register.packageClasses[check.name];
      if (!reasoned(reason)) {
        problems.push(
          `${check.file}:${check.line} instanceof ${check.name}: not declared here and not a runtime global; list it in ${REGISTER_FILE} packageClasses with why it is one class in the process`
        );
      }
    }
  }
  // 2. Each mark: one, in its static block, with its file's key, unique.
  const owners = new Map();
  for (const c of scan.classes) {
    if (c.keys.length === 0) continue;
    if (c.keys.length > 1)
      problems.push(
        `${c.file}:${c.line} class ${c.name} is marked ${c.keys.length} times`
      );
    for (const key of c.keys) {
      const stem = keyStem(c.file, c.name);
      const v = key.slice(stem.length);
      if (!KEY_SHAPE.test(key) || !key.startsWith(stem) || !/^\.v[1-9]\d*$/.test(v)) {
        problems.push(
          `${c.file}:${c.line} class ${c.name} is marked "${key}": the key must be "${stem}.v<n>"`
        );
      }
      if (owners.has(key))
        problems.push(
          `${c.file}:${c.line} class ${c.name}'s key "${key}" is also ${owners.get(key)}'s`
        );
      else owners.set(key, `${c.file}#${c.name}`);
    }
  }
  for (const m of scan.misplacedMarks) {
    problems.push(
      `${m.file}:${m.line} ${MARK_FN} is called outside a class's static block, or not as (this, "<key>")`
    );
  }
  // 3. No identity check that bypasses instanceof names a class declared here.
  for (const p of scan.prototypeChecks) {
    if (byName.has(p.name)) {
      problems.push(
        `${p.file}:${p.line} compares a prototype or constructor with ${p.name}: use instanceof, which the mark makes hold across copies`
      );
    }
  }
  for (const n of scan.nameChecks) {
    if (byName.has(n.name)) {
      problems.push(
        `${n.file}:${n.line} compares a name with "${n.name}", a class declared here: use instanceof, which the mark makes hold across copies (a look-alike has the name)`
      );
    }
  }
  for (const r of scan.minifiedNameReads) {
    if (r.name === null || byName.has(r.name)) {
      problems.push(
        `${r.file}:${r.line} reads ${r.name === null ? "a constructor's" : `class ${r.name}'s`} name, which the production build minifies (\`av\`): read the error's own \`name\`, or use instanceof`
      );
    }
  }
  for (const d of scan.detachedImports) {
    problems.push(
      `${d.file}:${d.line} the import of "${d.spec}" follows a doc comment, which then documents the import: put it with the file's other imports`
    );
  }
  const roots = new Set(SCAN_ROOTS.map((r) => r.replace(/\.tsx?$/, "")));
  const seenRoot = new Set();
  for (const i of scan.imports) {
    const top = i.root.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, "");
    if (roots.has(top) || Object.prototype.hasOwnProperty.call(NOT_CODE, i.root))
      continue;
    if (seenRoot.has(i.root)) continue;
    seenRoot.add(i.root);
    problems.push(
      `${i.file}:${i.line} imports "${i.spec}" from ${i.root}/, which the scan does not read: add it to SCAN_ROOTS (or NOT_CODE, with why it holds no code)`
    );
  }
  // 4. The register is the scan, with a reason for every listed item.
  const expected = registerFrom(scan, register);
  const listedClasses = register.classes || {};
  for (const [k, key] of Object.entries(expected.classes)) {
    if (listedClasses[k] !== key)
      problems.push(
        `${REGISTER_FILE} classes: ${k} is marked "${key}" but the register says ${JSON.stringify(listedClasses[k])} (node scripts/identity-scan.cjs --write)`
      );
  }
  for (const k of Object.keys(listedClasses)) {
    if (!(k in expected.classes))
      problems.push(
        `${REGISTER_FILE} classes: ${k} is listed but not marked in the code`
      );
  }
  for (const section of LISTED_SECTIONS) {
    const listed = register[section] || {};
    for (const k of Object.keys(expected[section])) {
      if (!reasoned(listed[k]))
        problems.push(
          `${REGISTER_FILE} ${section}: ${k} has no reason (four words or more) why it holds across module copies or cannot cross${section === "moduleState" ? stateFound(scan, k) : ""}`
        );
    }
    for (const k of Object.keys(listed)) {
      if (!(k in expected[section]))
        problems.push(
          `${REGISTER_FILE} ${section}: ${k} is listed but the scan does not find it`
        );
    }
  }
  for (const b of scan.brandRegistrations) {
    if (b.key === null || !KEY_SHAPE.test(b.key))
      problems.push(
        `${b.file}:${b.line} ${BRAND_FN} needs a literal key "datankare.<…>.v<n>" as its first argument`
      );
  }
  // 17. A reference the module-state reading has no rule for: not listable (R4, REVIEW-R3 L1).
  for (const u of scan.unreadForms) {
    problems.push(
      `${u.file}:${u.line} reaches ${u.root} in a form the module-state scan does not read (${u.why}): read it into a form the scan reads, or teach the scan this form (scripts/identity-scan.cjs, classify)`
    );
  }
  return problems;
}

/** What the scan found for a module-state entry: how, and where first (R4). */
function stateFound(scan, key) {
  const m = scan.moduleState.find((x) => `${x.file}#${x.name}` === key);
  if (!m) return "";
  const at = m.where ? `: ${m.where.why} at ${m.where.file}:${m.where.line}` : "";
  return ` (${m.how}${at})`;
}

/** The register file, parsed; an empty one when the file is absent. */
function readRegister(root) {
  const p = join(root, REGISTER_FILE);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
}

module.exports = {
  SCAN_ROOTS,
  NOT_CODE,
  MARK_FN,
  BRAND_FN,
  KEY_SHAPE,
  REGISTER_FILE,
  bundledFiles,
  scanSource,
  scanIdentity,
  keyStem,
  isRuntimeGlobal,
  registerFrom,
  identityProblems,
  readRegister,
};

if (require.main === module) {
  const root = process.cwd();
  const scan = scanIdentity(root);
  if (process.argv.includes("--write")) {
    const next = registerFrom(scan, readRegister(root));
    writeFileSync(join(root, REGISTER_FILE), JSON.stringify(next, null, 2) + "\n");
    console.log(`wrote ${REGISTER_FILE}`);
  } else {
    process.stdout.write(JSON.stringify(scan, null, 2) + "\n");
  }
}
