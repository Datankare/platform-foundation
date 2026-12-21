/**
 * __tests__/helpers/secret-uses.ts — the scan behind the use-site register (TASK-241, ADR-063 C5;
 * round 3, M1)
 *
 * A Secret's value is reachable only through `revealSecret`, exported by one module
 * (platform/kernel/secret-reveal.ts). So the register is closed by the module's importers, not by a
 * search for call shapes: a file that does not load the module cannot reveal anything, whatever it
 * writes. This scan reads, in every app-code file (secret-scan.ts derives the files):
 *
 *   - every form that loads a module — a static `import`, `import x = require()`, `export … from`,
 *     `import()` and `require()` — and resolves each to a repository path. That set is closed: there
 *     is no other way to load a module in the app's code. A load by a computed name is refused
 *     (COMPUTED_LOADS lists the one that exists, with why), since it could name the module unseen;
 *   - any other mention of the module's path, anywhere in the file's text (a string, a comment):
 *     refused, so no tool, alias or loader can reach it under the scan;
 *   - in a file that imports it: the static, named import of `revealSecret` is the only form
 *     allowed; every reference to that binding must be the callee of a call whose second argument
 *     is a literal site, and the call must flow straight into another call's argument (never into a
 *     local, a property, a return or a discarded statement, N1), and the result of that call, and
 *     of any expression around it, is never stored (round 4, R3-N2: isStored). Anything else — `.call`, `.bind`,
 *     `Reflect.apply`, an alias, passing it on — is refused.
 *
 * The test (secret-uses.test.ts) then holds the importers equal to the register's files, and each
 * site to the file the register names for it.
 */

import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import * as ts from "typescript";
import { appCodeFiles, literalText, type Finding } from "./secret-scan";

/** The module that alone gives a Secret's value (repository path, no extension). */
export const REVEAL_MODULE = "platform/kernel/secret-reveal";
/** The one function of it the register's files may import. */
export const REVEAL_FUNCTION = "revealSecret";
/** The name of the reveal module's process-wide reader list: used by that module alone. */
export const READERS_KEY = "datankare.platform.kernel.SecretReaders.v1";
/** Files that load the reveal module other than the register's, each with why. */
export const KERNEL_IMPORTERS: Readonly<Record<string, string>> = {
  "platform/kernel/secret.ts":
    "the Secret class: registers its copy's reader of its private field (registerSecretReader) and reveals nothing",
};
/**
 * Files that load a module by a computed name, each with why (the name cannot be the reveal
 * module).
 */
export const COMPUTED_LOADS: Readonly<Record<string, string>> = {
  "platform/observability/error-reporting.ts":
    'loads the optional peer @sentry/nextjs as the constant "@sentry/" + "nextjs", so Turbopack does not bundle it',
};

/**
 * `spec` (a module specifier written in `file`) as a repository path without its extension, or
 * undefined for a package. `@/` is the repository root (tsconfig paths).
 */
export function resolveSpecifier(file: string, spec: string): string | undefined {
  let path: string;
  if (spec.startsWith("@/")) path = spec.slice(2);
  else if (spec.startsWith("./") || spec.startsWith("../"))
    path = join(dirname(file), spec);
  else return undefined;
  return normalize(path)
    .split("\\")
    .join("/")
    .replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "")
    .replace(/\/index$/, "");
}

export interface Reveal {
  readonly file: string;
  readonly line: number;
  /** The site's name, or null when it is not one string literal. */
  readonly site: string | null;
}

export interface FileUses {
  /** Whether the file loads the reveal module, in any form. */
  readonly imports: boolean;
  readonly reveals: Reveal[];
  readonly problems: Finding[];
}

/** Whether a reveal's result, starting at `call`, flows straight into another call's argument. */
function flowsIntoCall(call: ts.Node): boolean {
  let child: ts.Node = call;
  for (let p = call.parent; ; child = p, p = p.parent) {
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== child)
      return true;
    const passes =
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isTemplateSpan(p) ||
      ts.isTemplateExpression(p) ||
      ts.isConditionalExpression(p) ||
      ts.isObjectLiteralExpression(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isArrayLiteralExpression(p) ||
      ts.isSpreadElement(p) ||
      ts.isSpreadAssignment(p) ||
      ts.isAwaitExpression(p) ||
      ts.isPropertyAccessExpression(p) ||
      ts.isElementAccessExpression(p) ||
      // the callee of a method call on the value (`revealSecret(…).split(".")`)
      ts.isCallExpression(p) ||
      (ts.isBinaryExpression(p) &&
        (p.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
          p.operatorToken.kind > ts.SyntaxKind.LastAssignment));
    if (!passes) return false;
  }
}

/**
 * Whether the result of the expression that wraps a reveal (starting at `call`, through every
 * enclosing expression up to the statement) is stored: kept in a variable, a field, a parameter's
 * or a binding's default, an export, or assigned (round 4, R3-N2). A result that is returned,
 * passed on as a statement, or tested in a condition is not stored. A function body is the boundary
 * — a reveal inside a callback is judged within the callback — except a function called where it is
 * written (`(() => …)()`), whose result is its call's.
 */
export function isStored(call: ts.Node): boolean {
  for (let p = call.parent; ; p = p.parent) {
    if (
      ts.isVariableDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isBindingElement(p) ||
      ts.isExportAssignment(p) ||
      ts.isEnumMember(p) ||
      (ts.isBinaryExpression(p) &&
        p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        p.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
    ) {
      return true;
    }
    if (ts.isReturnStatement(p)) {
      // A return from a function called where it is written (an IIFE) is that call's result.
      const fn = ts.findAncestor(p, ts.isFunctionLike);
      const called = fn && invokedAt(fn);
      if (!called) return false;
      p = called;
      continue;
    }
    if (ts.isFunctionLike(p) || ts.isClassLike(p)) {
      const called = invokedAt(p);
      if (!called) return false;
      p = called;
      continue;
    }
    const passes =
      ts.isExpression(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isShorthandPropertyAssignment(p) ||
      ts.isSpreadAssignment(p) ||
      ts.isTemplateSpan(p) ||
      ts.isJsxExpression(p) ||
      ts.isJsxAttribute(p) ||
      ts.isJsxAttributes(p);
    if (!passes) return false;
  }
}

/** The call that invokes the function `fn` where it is written (`(() => …)()`), if any. */
function invokedAt(fn: ts.Node): ts.CallExpression | undefined {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return undefined;
  let top: ts.Node = fn;
  while (ts.isParenthesizedExpression(top.parent)) top = top.parent;
  const call = top.parent;
  return ts.isCallExpression(call) && call.expression === top ? call : undefined;
}

/** What one file does with the reveal module (`file` is repository-relative). */
export function revealUsesIn(file: string, text: string): FileUses {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const problems: Finding[] = [];
  const reveals: Reveal[] = [];
  const locals = new Set<string>();
  let imports = false;
  let specifiersNaming = 0;
  const lineOf = (n: ts.Node) =>
    sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const problem = (n: ts.Node, what: string) =>
    problems.push({ file, line: lineOf(n), what });
  /** Whether a written specifier names the reveal module; counts it as a seen mention. */
  const isReveal = (spec: ts.Node | undefined): boolean => {
    const text = literalText(spec);
    if (text === undefined || resolveSpecifier(file, text) !== REVEAL_MODULE)
      return false;
    specifiersNaming += 1;
    imports = true;
    return true;
  };

  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) {
      if (isReveal(n.moduleSpecifier)) {
        const clause = n.importClause;
        const named = clause?.namedBindings;
        if (!clause || clause.name || !named || !ts.isNamedImports(named)) {
          problem(n, "loads the reveal module other than by a named import");
        } else {
          for (const el of named.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (imported === REVEAL_FUNCTION) locals.add(el.name.text);
            else if (!(file in KERNEL_IMPORTERS)) {
              problem(el, `imports ${imported} from the reveal module`);
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(n) && isReveal(n.moduleSpecifier)) {
      problem(n, "re-exports the reveal module");
    } else if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference)
    ) {
      if (isReveal(n.moduleReference.expression)) {
        problem(n, "loads the reveal module with import = require()");
      }
    } else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      const arg = n.arguments[0];
      if (isReveal(arg)) problem(n, "loads the reveal module dynamically");
      else if (literalText(arg) === undefined && !(file in COMPUTED_LOADS)) {
        problem(n, "loads a module by a computed name");
      }
    } else if (
      ts.isIdentifier(n) &&
      locals.has(n.text) &&
      !ts.isImportSpecifier(n.parent)
    ) {
      const call = n.parent;
      if (
        !ts.isCallExpression(call) ||
        call.expression !== n ||
        call.arguments.length !== 2
      ) {
        problem(n, `uses ${n.text} other than by calling it with a secret and a site`);
      } else {
        const site = literalText(call.arguments[1]) ?? null;
        reveals.push({ file, line: lineOf(call), site });
        if (!flowsIntoCall(call)) {
          problem(
            call,
            "stores or returns a revealed value: pass it straight into the call"
          );
        } else if (isStored(call)) {
          problem(
            call,
            "stores the result of the call a revealed value is passed into: return it or pass it on"
          );
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  const mentions = text.split("secret-reveal").length - 1;
  if (mentions > specifiersNaming) {
    problems.push({
      file,
      line: 0,
      what: "mentions the reveal module's path outside an import",
    });
  }
  if (text.includes(READERS_KEY)) {
    problems.push({ file, line: 0, what: "names the reveal module's reader list" });
  }
  return { imports, reveals, problems };
}

/** Where each site is revealed in `root`'s app code, which files load the module, and problems. */
export function revealSites(root: string): {
  bySite: Map<string, string[]>;
  computed: Reveal[];
  importers: string[];
  problems: Finding[];
} {
  const bySite = new Map<string, string[]>();
  const computed: Reveal[] = [];
  const importers: string[] = [];
  const problems: Finding[] = [];
  for (const f of appCodeFiles(root)) {
    if (f === `${REVEAL_MODULE}.ts`) continue;
    const uses = revealUsesIn(f, readFileSync(join(root, f), "utf8"));
    if (uses.imports) importers.push(f);
    problems.push(...uses.problems);
    for (const r of uses.reveals) {
      if (r.site === null) {
        computed.push(r);
        continue;
      }
      const files = bySite.get(r.site) ?? [];
      if (!files.includes(f)) files.push(f);
      bySite.set(r.site, files.sort());
    }
  }
  return { bySite, computed, importers, problems };
}

/** The register's rows: site → files, from the tables' `| \`site\` | \`file\`, … | … |` lines. */
export function registerRows(
  markdown: string,
  name = "the register"
): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of markdown.split("\n")) {
    const m = /^\|\s*`([a-z0-9.-]+)`\s*\|([^|]+)\|/.exec(line);
    if (!m) continue;
    if (rows.has(m[1])) throw new Error(`${name} lists ${m[1]} twice`);
    rows.set(m[1], [...m[2].matchAll(/`([^`]+)`/g)].map((f) => f[1]).sort());
  }
  return rows;
}

/**
 * The platform's register with the app's rows over it: an app row for a site the platform lists
 * replaces the platform's row (the app replaced the file that reveals it); any other app row is
 * added. A site listed twice within one document is refused (registerRows).
 */
export function mergedRegister(
  platform: Map<string, string[]>,
  app: Map<string, string[]>
): Map<string, string[]> {
  const merged = new Map(platform);
  for (const [site, files] of app) merged.set(site, files);
  return merged;
}

/** What disagrees between the list, the register, the code's reveals and the module's importers. */
export function useSiteProblems(
  list: readonly string[],
  register: Map<string, string[]>,
  code: Map<string, string[]>,
  importers: readonly string[] = []
): string[] {
  const problems: string[] = [];
  for (const s of list)
    if (!register.has(s)) problems.push(`${s}: listed, no register row`);
  for (const s of register.keys()) {
    if (!list.includes(s)) problems.push(`${s}: a register row, not in SECRET_USE_SITES`);
  }
  for (const s of list) {
    if (!code.has(s)) problems.push(`${s}: listed, revealed nowhere`);
  }
  for (const [s, files] of code) {
    if (!list.includes(s))
      problems.push(`${s}: revealed in ${files.join(", ")}, not listed`);
    const row = register.get(s);
    if (row && row.join(",") !== files.join(",")) {
      problems.push(
        `${s}: the register says ${row.join(", ")}, the code reveals in ${files.join(", ")}`
      );
    }
  }
  const registered = new Set([...register.values()].flat());
  for (const f of importers) {
    if (!registered.has(f) && !(f in KERNEL_IMPORTERS)) {
      problems.push(
        `${f}: loads the reveal module, and the register names it for no site`
      );
    }
  }
  return problems;
}
