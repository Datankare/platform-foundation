/**
 * __tests__/helpers/secret-scan.ts — the scans behind the secret guards (TASK-241, ADR-063)
 *
 * Used by __tests__/secret-one-reader.test.ts (a secret setting is read by one file; the process
 * environment is reached only by a static name), __tests__/secret-uses.test.ts (the reveal module's
 * importers and the register agree) and __tests__/secret-columns-sql.test.ts (one module names the
 * table that holds secret columns).
 *
 * ## The app's code: derived, never a hand list (round 3, L1)
 *
 * The scanned roots are every top-level entry of the repository that holds a code file — found on
 * disk and in TypeScript's own file list for tsconfig.json (what `next build` type-checks) — minus
 * NOT_APP_CODE, where each excluded entry says why it is not the app. A new directory is therefore
 * scanned from the day it appears; excluding one needs a row here, which a review reads. Each scan
 * refuses to judge a tree in which it found no file, or in which proxy.ts or instrumentation.ts
 * (the two entries that run before or around every route) is missing from its list.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import * as ts from "typescript";
import { walkFiles } from "./repo-files";
import { ENVIRONMENT_CONTRACT } from "@/platform/providers/environment-contract";

/** A code file: what next build, tsc or Node would load. */
export const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/**
 * A test file inside a scanned root: never compiled into the app. `*.run.ts` is a Jest runner file
 * outside jest's testMatch (prompts/evals/live.run.ts, run only by `npm run eval:live`).
 */
export const TEST_FILE = /(?:^|\/)__tests__\/|\.test\.|\.spec\.|\.run\.ts$/;

/**
 * Top-level entries that hold code but are not the app's, each with why. Everything else that holds
 * a code file is scanned.
 */
export const NOT_APP_CODE: Readonly<Record<string, string>> = {
  __tests__: "the Jest tests: never compiled by next build, never served",
  e2e: "Playwright specs run against a built server; never compiled into it",
  "e2e-live": "Playwright journeys run against a deployment; never compiled into it",
  scripts:
    "operator and CI tools under plain Node, which read their own environment before any seal by design (INVENTORY A.4); next build compiles none of them",
  k6: "load-test scripts run by k6 against a deployment; never compiled into the app",
  "eslint-rules": "the lint rules, loaded by ESLint only",
  "eslint.config.mjs": "ESLint's configuration, loaded by ESLint only",
  "jest.core.config.cjs": "Jest's configuration, loaded by Jest only",
  "jest.setup.ts": "Jest's setup file, loaded by Jest only",
  "playwright.config.ts": "Playwright's configuration, loaded by Playwright only",
  "stryker.config.mjs": "Stryker's configuration, loaded by Stryker only",
  "stryker.secrets.config.mjs":
    "Stryker's configuration for the secret guards, loaded by Stryker only",
  coverage: "Jest's coverage report: generated output, git-ignored",
  reports: "Stryker's reports: generated output",
  "test-results": "Playwright's results: generated output, git-ignored",
  "playwright-report": "Playwright's report: generated output, git-ignored",
};

/** The entries the scans must always include: each runs before or around every route. */
export const REQUIRED_ENTRIES = ["proxy.ts", "instrumentation.ts"] as const;

/**
 * The register and the one reader: the only files that may name a secret or reach the env whole.
 */
export const READERS: Readonly<Record<string, string>> = {
  "platform/providers/environment-contract.ts":
    "the register: declares each secret setting (name, aliases, shape) and checks them at boot, before the seal",
  "platform/providers/secrets.ts":
    "the one reader: reads every secret into the store, empties the environment, hands out Secrets and the deployment's settings without them",
  "platform/providers/app-environment-contract.ts":
    "the app's part of the register (a consumer seam): declares the app's own secret settings",
};

/** Every secret setting's name and alias. */
export function secretNames(): ReadonlySet<string> {
  return new Set(
    ENVIRONMENT_CONTRACT.filter((d) => d.secret === true).flatMap((d) => [
      d.name,
      ...d.aliases,
    ])
  );
}

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly what: string;
}

/** The top-level entry each of tsconfig.json's files sits under (dot-directories aside). */
export function tsconfigRoots(root: string): string[] {
  const path = join(root, "tsconfig.json");
  if (!existsSync(path)) return [];
  const config = ts.readConfigFile(path, (p) => readFileSync(p, "utf8"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const roots = new Set<string>();
  for (const f of parsed.fileNames) {
    const top = relative(root, f).split(sep)[0];
    if (!top.startsWith(".")) roots.add(top);
  }
  return [...roots].sort();
}

/**
 * Every top-level entry that holds code: on disk (a code file, or a directory with one) and in
 * tsconfig.json's file list. Dot-entries and node_modules are not the repository's code.
 */
export function codeRoots(root: string): string[] {
  const found = new Set<string>(tsconfigRoots(root));
  for (const name of readdirSync(root)) {
    if (name.startsWith(".") || name === "node_modules" || name in NOT_APP_CODE) continue;
    const abs = join(root, name);
    const code = statSync(abs).isDirectory()
      ? walkFiles(abs, (n) => CODE_FILE.test(n)).length > 0
      : CODE_FILE.test(name);
    if (code) found.add(name);
  }
  return [...found].sort();
}

/** The scanned roots: every code root not excluded, with a reason, in NOT_APP_CODE. */
export function appRoots(root: string): string[] {
  return codeRoots(root).filter((r) => !(r in NOT_APP_CODE));
}

/**
 * The app's code files, repository-relative with `/`, tests excluded. Throws when it finds none, or
 * when proxy.ts or instrumentation.ts is not among them: a scan of nothing proves nothing.
 */
export function appCodeFiles(root: string): string[] {
  const out: string[] = [];
  for (const p of appRoots(root)) {
    const abs = join(root, p);
    const files = statSync(abs).isFile()
      ? [abs]
      : walkFiles(abs, (n) => CODE_FILE.test(n));
    for (const f of files) {
      const r = relative(root, f).split(sep).join("/");
      if (!TEST_FILE.test(r)) out.push(r);
    }
  }
  if (out.length === 0)
    throw new Error(`the secret scans found no app code under ${root}`);
  for (const entry of REQUIRED_ENTRIES) {
    if (!out.includes(entry)) throw new Error(`the secret scans did not reach ${entry}`);
  }
  return out.sort();
}

/** The global objects: each reaches `process` (and everything else) as a property. */
const GLOBALS = new Set(["globalThis", "global", "window", "self"]);
/** Names that run text as code: `eval("process.env")`, `new Function("return process")`. */
const CODE_FROM_TEXT = new Set(["eval", "Function"]);

/**
 * The findings an app file may hold, each by its exact count and why (round 4, R3-L1). A count
 * other than the one given fails, so a second use in the same file is reviewed too.
 */
export const SCAN_EXCEPTIONS: Readonly<
  Record<string, { readonly what: string; readonly count: number; readonly why: string }>
> = {
  "platform/input/intent.ts": {
    what: 'names process in a string ("process")',
    count: 1,
    why: 'the standard "process the input" action\'s id (ACTION_PROCESS), shown as a button and sent back by the page: a word, never a property read',
  },
  "platform/kernel/identity.ts": {
    what: "uses globalThis as a value",
    count: 1,
    why: 'globalSlot, the one holder of the process-wide slots: reads and writes the global object by a symbol key only (typeof key === "symbol" is checked), never by a name',
  },
};

/** A string literal or a template with no substitution: its text; otherwise undefined. */
export function literalText(e: ts.Node | undefined): string | undefined {
  return e !== undefined &&
    (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
    ? e.text
    : undefined;
}

/** A name written statically (identifier, string or number): its text; computed: undefined. */
function staticName(n: ts.PropertyName | ts.BindingName): string | undefined {
  return ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)
    ? n.text
    : undefined;
}

/**
 * Whether the identifier `n` is a reference to a value, not a declared name, a property's or a
 * label's name, or a type. A shorthand property (`{ process }`) is a reference.
 */
export function isReference(n: ts.Identifier): boolean {
  const p = n.parent as ts.Node & { name?: ts.Node; propertyName?: ts.Node };
  if (ts.isShorthandPropertyAssignment(p)) return p.name === n;
  return !(
    p.name === n ||
    p.propertyName === n ||
    ts.isQualifiedName(p) ||
    ts.isTypeReferenceNode(p) ||
    ts.isTypeQueryNode(p) ||
    ts.isLabeledStatement(p) ||
    ts.isBreakOrContinueStatement(p)
  );
}

/** The names a binding declares (`a`, `{ a, b: [c] }`). */
function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((el) =>
    ts.isOmittedExpression(el) ? [] : boundNames(el.name)
  );
}

/** The names one scope node declares itself (its statements', parameters' and own names). */
function scopeNames(scope: ts.Node): string[] {
  const names: string[] = [];
  if (ts.isFunctionLike(scope)) {
    for (const prm of scope.parameters) names.push(...boundNames(prm.name));
    if (ts.isFunctionExpression(scope) && scope.name) names.push(scope.name.text);
  }
  if (ts.isClassExpression(scope) && scope.name) names.push(scope.name.text);
  if (ts.isCatchClause(scope) && scope.variableDeclaration) {
    names.push(...boundNames(scope.variableDeclaration.name));
  }
  if (
    (ts.isForStatement(scope) ||
      ts.isForInStatement(scope) ||
      ts.isForOfStatement(scope)) &&
    scope.initializer &&
    ts.isVariableDeclarationList(scope.initializer)
  ) {
    for (const d of scope.initializer.declarations) names.push(...boundNames(d.name));
  }
  const statements =
    ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)
      ? scope.statements
      : ts.isCaseClause(scope) || ts.isDefaultClause(scope)
        ? scope.statements
        : [];
  for (const st of statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) names.push(...boundNames(d.name));
    } else if (
      (ts.isFunctionDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      names.push(st.name.text);
    } else if (ts.isImportDeclaration(st) && st.importClause) {
      const c = st.importClause;
      if (c.name) names.push(c.name.text);
      const b = c.namedBindings;
      if (b && ts.isNamespaceImport(b)) names.push(b.name.text);
      if (b && ts.isNamedImports(b)) names.push(...b.elements.map((e) => e.name.text));
    }
  }
  return names;
}

/** Whether the identifier `n` names something declared in a scope around it (not the global). */
function declaredAround(n: ts.Identifier): boolean {
  for (let s: ts.Node | undefined = n.parent; s; s = s.parent) {
    if (scopeNames(s).includes(n.text)) return true;
  }
  return false;
}

/**
 * Whether `p` wraps its operand without changing the value: `( )`, `as`, `!`, `satisfies`, `<T>`.
 */
function isOuter(p: ts.Node): boolean {
  return (
    ts.isParenthesizedExpression(p) ||
    ts.isAsExpression(p) ||
    ts.isNonNullExpression(p) ||
    ts.isSatisfiesExpression(p) ||
    ts.isTypeAssertionExpression(p)
  );
}

/**
 * `e` with every wrapper inside it (`isOuter`) taken off: TypeScript's own skipOuterExpressions,
 * which its public API does not export.
 */
export function skipOuter(e: ts.Expression): ts.Expression {
  let x = e;
  while (isOuter(x)) x = (x as ts.ParenthesizedExpression).expression;
  return x;
}

/** `e` with every wrapper around it (`isOuter`) climbed: the expression its parent sees. */
function outermost(e: ts.Node): ts.Node {
  let top = e;
  while (isOuter(top.parent)) top = top.parent;
  return top;
}

/**
 * Whether `e` (wrappers climbed) is the object of a member read by name: `e.name`, `(e as T).name`.
 */
function isMemberObject(e: ts.Node): ts.PropertyAccessExpression | undefined {
  const top = outermost(e);
  const p = top.parent;
  return ts.isPropertyAccessExpression(p) && p.expression === top ? p : undefined;
}

/**
 * What one source file does that the one-reader guard refuses (READERS are not exempted here; the
 * rule is closed, round 4 R3-L1):
 *
 *   - a secret setting's name as a string literal, a property, an object key or a destructured name;
 *   - `process` other than as `process.env.NAME` (NAME static) or `process.<member>` (a member
 *     other than env), or under `typeof`: never a value, an alias, an argument, a computed member;
 *   - a property named `process` on anything (`globalThis.process`, `(g as T).process`, `x.process`)
 *     and `"process"` / `"node:process"` as a string, wherever written;
 *   - the global object (`globalThis`, `global`, `window`, `self`, when not declared locally) other
 *     than as the object of a member read by name (`globalThis.fetch`) or under `typeof`;
 *   - `eval` and `Function` (text run as code);
 *   - an `env` object read by a computed key (`env[x]`, `options.env[x]`).
 *
 * Every test sees through casts, parentheses, `!` and `satisfies` (skipOuter, outermost).
 */
export function scanSource(
  file: string,
  text: string,
  names: ReadonlySet<string>,
  instrumented = false
): Finding[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: Finding[] = [];
  const at = (n: ts.Node, what: string) =>
    out.push({
      file,
      line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
      what,
    });
  const visit = (n: ts.Node): void => {
    const literal = literalText(n);
    if (literal !== undefined) {
      if (names.has(literal)) at(n, `names the secret setting ${literal}`);
      else if (literal === "process" || literal === "node:process") {
        at(n, `names process in a string ("${literal}")`);
      }
    } else if (ts.isPropertyAccessExpression(n)) {
      const name = n.name.text;
      if (names.has(name)) {
        at(n, `reads the secret setting ${name} as a property`);
      } else if (name === "process") {
        at(n, `reads a property named process (${n.getText(sf).slice(0, 60)})`);
      } else if (name === "env" && isNamedProcess(n.expression)) {
        if (!isMemberObject(n))
          at(n, `uses the whole process environment (${n.getText(sf).slice(0, 60)})`);
      }
    } else if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const key = staticName(n.name);
      if (key !== undefined && names.has(key)) {
        at(n, `names the secret setting ${key} as a key`);
      }
    } else if (ts.isBindingElement(n)) {
      const key = staticName(n.propertyName ?? n.name);
      if (key !== undefined && names.has(key)) {
        at(n, `destructures the secret setting ${key}`);
      } else if (key === "process") {
        at(n, "destructures process from an object");
      }
    } else if (
      ts.isElementAccessExpression(n) &&
      literalText(n.argumentExpression) === undefined &&
      (isNamedEnv(n.expression) ||
        (ts.isPropertyAccessExpression(skipOuter(n.expression)) &&
          (skipOuter(n.expression) as ts.PropertyAccessExpression).name.text === "env" &&
          !isNamedProcess(
            (skipOuter(n.expression) as ts.PropertyAccessExpression).expression
          )))
    ) {
      // process.env[x] is reported as a whole-environment use; this is any other env object.
      at(n, `reads a setting by a computed name (${n.getText(sf)})`);
    } else if (ts.isIdentifier(n) && isReference(n)) {
      const id = n.text;
      const typeOf = ts.isTypeOfExpression(outermost(n).parent);
      if (id === "process") {
        if (!isMemberObject(n) && !typeOf) {
          at(
            n,
            `uses process as a value (${outermost(n).parent.getText(sf).slice(0, 60)})`
          );
        }
      } else if (GLOBALS.has(id) && !declaredAround(n)) {
        if (!isMemberObject(n) && !typeOf) at(n, `uses ${id} as a value`);
      } else if (CODE_FROM_TEXT.has(id) && !declaredAround(n)) {
        at(n, `runs text as code (${id})`);
      }
    }
    ts.forEachChild(n, visit);
  };
  for (const st of sf.statements) if (!(instrumented && isStrykerHeader(st))) visit(st);
  return out;
}

/** The three functions Stryker writes at the top of a file it instruments, and the call of one. */
const STRYKER_HEADER = new Set(["stryNS_9fa48", "stryCov_9fa48", "stryMutAct_9fa48"]);

/**
 * Whether a top-level statement is Stryker's instrumentation header (it reads the active mutant
 * from `globalThis.process.env`). Skipped only in a Stryker sandbox (`isStrykerSandbox`), never in
 * the repository itself, so the guard's own mutation run can scan the instrumented files.
 */
function isStrykerHeader(st: ts.Statement): boolean {
  if (ts.isFunctionDeclaration(st)) return STRYKER_HEADER.has(st.name?.text ?? "");
  return (
    ts.isExpressionStatement(st) &&
    ts.isCallExpression(st.expression) &&
    ts.isIdentifier(st.expression.expression) &&
    STRYKER_HEADER.has(st.expression.expression.text)
  );
}

/**
 * Whether `root` is a Stryker sandbox: a directory under `.stryker-tmp…` (the mutation run's copy).
 */
export function isStrykerSandbox(root: string): boolean {
  return root.split(/[\\/]/).some((segment) => segment.startsWith(".stryker-tmp"));
}

/** Whether `e`, wrappers aside, is the identifier `process`. */
function isNamedProcess(e: ts.Expression): boolean {
  const x = skipOuter(e);
  return ts.isIdentifier(x) && x.text === "process";
}

/** Whether `e`, wrappers aside, is an identifier named `env`. */
function isNamedEnv(e: ts.Expression): boolean {
  const x = skipOuter(e);
  return ts.isIdentifier(x) && x.text === "env";
}

/** Whether a file has a "use server" directive (the module's or a function's). */
export function hasServerAction(file: string, text: string): boolean {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let found = false;
  const directive = (s: ts.Statement) =>
    ts.isExpressionStatement(s) &&
    ts.isStringLiteral(s.expression) &&
    s.expression.text === "use server";
  const visit = (n: ts.Node): void => {
    if (found) return;
    if ((ts.isSourceFile(n) || ts.isBlock(n)) && n.statements.some(directive))
      found = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/**
 * `found` (one file's findings) less the file's SCAN_EXCEPTIONS entry, when the file holds exactly
 * the count it allows; otherwise every finding stays, with one more that says the count is off.
 */
export function withoutExceptions(file: string, found: Finding[]): Finding[] {
  const ex = SCAN_EXCEPTIONS[file];
  if (ex === undefined) return found;
  const matching = found.filter((f) => f.what === ex.what);
  if (matching.length === ex.count) return found.filter((f) => f.what !== ex.what);
  return [
    ...found,
    {
      file,
      line: 0,
      what: `holds ${matching.length} of "${ex.what}"; SCAN_EXCEPTIONS allows ${ex.count}`,
    },
  ];
}

/** Every finding in `root`'s app code outside the READERS. */
export function oneReaderProblems(root: string): Finding[] {
  const names = secretNames();
  return appCodeFiles(root)
    .filter((f) => !(f in READERS))
    .flatMap((f) =>
      withoutExceptions(
        f,
        scanSource(f, readFileSync(join(root, f), "utf8"), names, isStrykerSandbox(root))
      )
    );
}

// ── Secret columns (round 3, L3; round 4, R3-L2) ──────────────────────────────────────────────

/**
 * The tables that hold a secret column, each with the one platform/data module that may write its
 * name. The rule is on the name, not on SQL's shape: the name, in any letter case, in any string,
 * template part, JSX text or identifier of the app's code, outside that module, fails. A read of a
 * column needs its table named somewhere — by a FROM, a comma-joined FROM, a JOIN, a subquery, a
 * comment-split clause or a template's substitution — so holding the name to one file holds every
 * such read to it, however the SQL is written. A register that needs the name imports the module's
 * constant (AUTH_SESSIONS_TABLE).
 *
 * Two ways in name no table in the app's text, and are closed elsewhere: a database function that
 * takes the table as a parameter (public.tenant_export_rows, migration 071: the tenant export names
 * its columns from TENANT_EXPORT_COLUMNS, and tenantExportColumns refuses any column of
 * SECRET_COLUMNS, platform/auth/user-data.ts), and a migration that defines a view or function over
 * the table (secret-columns-sql.test.ts holds the migrations that name it to a reviewed list). A
 * name built from parts (`"auth_" + "sessions"`) is deliberate evasion, outside the threat model.
 */
export const SECRET_TABLES: Readonly<Record<string, string>> = {
  auth_sessions: "platform/data/auth-sessions.ts",
};

/** Each table of `tables` whose name `text` holds as a word, in any letter case. */
export function tablesNamed(text: string, tables: readonly string[]): string[] {
  return tables.filter((t) => new RegExp(`\\b${t}\\b`, "i").test(text));
}

/**
 * Every text in one file (string, template part, JSX text, identifier) that names a table of
 * `tables`.
 */
export function textsNamingTables(
  file: string,
  text: string,
  tables: readonly string[]
): (Finding & { readonly table: string })[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: (Finding & { readonly table: string })[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isStringLiteralLike(n) ||
      ts.isTemplateLiteralToken(n) ||
      ts.isJsxText(n) ||
      ts.isIdentifier(n) ||
      ts.isPrivateIdentifier(n)
    ) {
      for (const table of tablesNamed(n.text, tables)) {
        out.push({
          file,
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          what: `names the table ${table}`,
          table,
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Every text in `root`'s app code that names a secret table outside that table's module. */
export function secretTableProblems(root: string): Finding[] {
  const tables = Object.keys(SECRET_TABLES);
  return appCodeFiles(root)
    .flatMap((f) => textsNamingTables(f, readFileSync(join(root, f), "utf8"), tables))
    .filter((x) => SECRET_TABLES[x.table] !== x.file)
    .map(({ file, line, what }) => ({ file, line, what }));
}
