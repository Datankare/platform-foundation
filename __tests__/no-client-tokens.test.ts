/**
 * __tests__/no-client-tokens.test.ts — no credential where page script can read it (ADR-057 D1,
 * TASK-214, SEC-016)
 *
 * @guard a token read or written by client code in browser storage, a script-readable cookie or a response body
 *
 * SEC-016 was the session's access token in localStorage: any script in the page could take it
 * and act as the user. The session is now a server-side record behind an HttpOnly cookie, and
 * this guard keeps a credential from coming back to where script can read it. Four scans, parsed
 * (TypeScript's own parser), so a name in a comment is not a use:
 *
 *   storage    `localStorage`, `sessionStorage` and `indexedDB` in any production source: refused,
 *              except (a) platform/auth/legacy-session-cleanup.ts, which may only DELETE the keys
 *              a pre-ADR-057 sign-in left (removeItem, key, length — never getItem or setItem),
 *              and (b) a key listed in client-credential-register.json with what it holds — used
 *              only through a string constant equal to that key, and never one whose name or
 *              holding says token, secret, credential, password or session cookie.
 *   cookies    `document.cookie` in any production source: refused (script neither reads nor
 *              writes a cookie). And every cookie the server sets is HttpOnly, unless the call
 *              is clearing it (maxAge 0).
 *   bodies     client code — every "use client" file, every page and component, and everything
 *              they import at run time — never touches a property named like a token
 *              (accessToken, refreshToken, idToken, access_token, refresh_token, id_token,
 *              token, bearer), never writes an Authorization header and never builds "Bearer …".
 *              `csrfToken` is not one: the session's forgery token is useless without the
 *              HttpOnly cookie, and the page must send it back (platform/auth/session.ts). Nor
 *              are `mfaSession` / `challengeSession`: a sign-in challenge's handle, which signs
 *              no one in without the second factor it asks for.
 *   responses  no API route or platform module answers a body with such a property
 *              (NextResponse.json / Response.json of an object literal), except a route listed
 *              in the register's tokenResponses — a machine credential issued to a machine.
 *
 * One exception to "everything they import" (platform TASK-235, R2 and R3 of reviews A-H1/B-H1,
 * R2-A NF-1/R2-B M1; ADR-057 §4a): a server component page may read server data at render through a
 * module listed in the register's serverReads. That one edge is not followed into the client scope;
 * in its place the VALUE that crosses is rebuilt at the boundary
 * (__tests__/helpers/server-read.ts): every use of a registered export in the page is
 * `toClientPlain(await read(…), [the registered keys])` (platform/security/client-plain.ts), which
 * keeps only the registered keys and only booleans, finite numbers, null and plain objects of them
 * — so no extra property, string, getter or class instance reaches the client, whatever the
 * module's declared types say (__tests__/client-plain.test.ts runs every reviewer's probe). Further
 * layers: the module starts with import "server-only", passes no other module on, its own text
 * passes the body scan, the page imports only the registered names, and each export's declared
 * return type is a tree of booleans, numbers, null and plain objects with exactly the registered
 * keys, none named like a credential. A stale entry fails.
 *
 * The register is per repository (not synced): the platform's is empty.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import {
  productionSourceScope,
  trackedProductionSources,
} from "./helpers/module-identity";
import { resolveSpecifier } from "./helpers/import-graph";
import {
  repoText,
  serverReadBoundaryFindings,
  serverReadImporterFindings,
  serverReadModules,
  serverReadProgram,
  serverReadRegisterFindings,
  serverReadSourceFindings,
  serverReadTypeFindings,
  toClientPlainDeclarations,
  type ServerRead,
} from "./helpers/server-read";

const ROOT = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

export const LEGACY_CLEANUP = "platform/auth/legacy-session-cleanup.ts";

/** Property names that are a token. Exact, case-sensitive but for the last. */
const TOKEN_NAMES = new Set([
  "accessToken",
  "refreshToken",
  "idToken",
  "access_token",
  "refresh_token",
  "id_token",
  "token",
  "bearer",
  "Bearer",
]);
/** What a storage key or its holding may never say. */
const CREDENTIAL_WORDS =
  /token|jwt|bearer|secret|credential|password|passwd|cookie|csrf|api[\s_-]?key/i;

interface StorageKey {
  readonly file: string;
  readonly key: string;
  readonly holds: string;
  readonly reason: string;
}
interface TokenResponse {
  readonly file: string;
  readonly fields: readonly string[];
  readonly reason: string;
}
export interface Register {
  readonly storageKeys: readonly StorageKey[];
  readonly tokenResponses: readonly TokenResponse[];
  readonly serverReads?: readonly ServerRead[];
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
}

const lineOf = (sf: ts.SourceFile, n: ts.Node) =>
  sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

/** String constants declared in the file: `const NAME = "value"`. */
function stringConstants(sf: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      ts.isStringLiteralLike(n.initializer)
    ) {
      out.set(n.name.text, n.initializer.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const STORAGE = new Set(["localStorage", "sessionStorage", "indexedDB"]);

/** Whether an identifier is a use of the name (not a property name or a declaration of it). */
function isUse(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === id) {
    // `window.localStorage` and `globalThis.localStorage` are uses; `x.localStorage` is one too.
    return true;
  }
  if (ts.isPropertyAssignment(p) && p.name === id) return false;
  if (ts.isPropertySignature(p) || ts.isMethodSignature(p)) return false;
  return true;
}

/** Storage findings for one file: `<file>:<line>: <what>`. */
export function storageFindings(
  file: string,
  text: string,
  register: Register
): string[] {
  const sf = parse(file, text);
  const constants = stringConstants(sf);
  const allowedKeys = new Set(
    register.storageKeys.filter((k) => k.file === file).map((k) => k.key)
  );
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && STORAGE.has(n.text) && isUse(n)) {
      // The expression the storage object is used in: `<storage>.method(args)` or `.length`.
      let object: ts.Node = n;
      if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
        object = n.parent;
      const access = object.parent;
      const method =
        ts.isPropertyAccessExpression(access) && access.expression === object
          ? access.name.text
          : null;
      const call =
        method &&
        ts.isCallExpression(access.parent) &&
        access.parent.expression === access
          ? access.parent
          : null;
      const where = `${file}:${lineOf(sf, n)}`;
      if (file === LEGACY_CLEANUP) {
        if (method === null && ts.isVariableDeclaration(access)) {
          // `const storage = window.localStorage` — its uses are checked by name below.
        } else if (method !== "removeItem" && method !== "key" && method !== "length") {
          out.push(
            `${where}: ${n.text}.${method ?? "(value)"} — the cleanup may only remove`
          );
        }
      } else if (n.text === "indexedDB") {
        out.push(`${where}: indexedDB`);
      } else if (
        !call ||
        !method ||
        !["getItem", "setItem", "removeItem"].includes(method)
      ) {
        out.push(`${where}: ${n.text} used other than by getItem/setItem/removeItem`);
      } else {
        const arg = call.arguments[0];
        const key =
          arg && ts.isStringLiteralLike(arg)
            ? arg.text
            : arg && ts.isIdentifier(arg)
              ? constants.get(arg.text)
              : undefined;
        if (key === undefined) {
          out.push(
            `${where}: ${n.text}.${method} with a key that is not a string constant`
          );
        } else if (!allowedKeys.has(key)) {
          out.push(
            `${where}: ${n.text}.${method}("${key}") — not in client-credential-register.json`
          );
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (file === LEGACY_CLEANUP) {
    // An alias of the storage object in the cleanup may only remove, too.
    const aliases = new Set<string>();
    const findAliases = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        /\b(?:localStorage|sessionStorage)\b/.test(n.initializer.getText(sf))
      ) {
        aliases.add(n.name.text);
      }
      ts.forEachChild(n, findAliases);
    };
    findAliases(sf);
    const checkAliases = (n: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        aliases.has(n.expression.text) &&
        !["removeItem", "key", "length"].includes(n.name.text)
      ) {
        out.push(
          `${file}:${lineOf(sf, n)}: ${n.getText(sf)} — the cleanup may only remove`
        );
      }
      ts.forEachChild(n, checkAliases);
    };
    checkAliases(sf);
  }
  return out;
}

/** `document.cookie`, and a cookie set without HttpOnly that is not being cleared. */
export function cookieFindings(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      n.name.text === "cookie" &&
      /(?:^|\.)document$/.test(n.expression.getText(sf))
    ) {
      out.push(`${file}:${lineOf(sf, n)}: document.cookie`);
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "set" &&
      /\bcookies$/.test(n.expression.expression.getText(sf)) &&
      n.arguments.length >= 2
    ) {
      const options = n.arguments[2];
      const prop = (name: string): ts.Expression | undefined =>
        options && ts.isObjectLiteralExpression(options)
          ? options.properties.find(
              (p): p is ts.PropertyAssignment =>
                ts.isPropertyAssignment(p) && p.name.getText(sf) === name
            )?.initializer
          : undefined;
      const httpOnly = prop("httpOnly");
      const maxAge = prop("maxAge");
      const clearing = maxAge !== undefined && maxAge.getText(sf) === "0";
      // A single argument that is a whole cookie object (copying one a callee set) is not a
      // cookie this call defines.
      const defines = n.arguments.length >= 2;
      if (defines && !clearing && httpOnly?.kind !== ts.SyntaxKind.TrueKeyword) {
        out.push(`${file}:${lineOf(sf, n)}: a cookie set without httpOnly: true`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const nameOf = (sf: ts.SourceFile, n: ts.PropertyName | ts.BindingName): string | null =>
  ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : null;

/** Token-named properties, Authorization headers and "Bearer …" in a client file. */
export function bodyFindings(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  const add = (n: ts.Node, what: string) => out.push(`${file}:${lineOf(sf, n)}: ${what}`);
  const visit = (n: ts.Node): void => {
    // Types describe; they neither read nor write a value.
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isTypeNode(n))
      return;
    if (ts.isPropertyAccessExpression(n) && TOKEN_NAMES.has(n.name.text)) {
      add(n, `.${n.name.text}`);
    } else if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      TOKEN_NAMES.has(n.argumentExpression.text)
    ) {
      add(n, `["${n.argumentExpression.text}"]`);
    } else if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const name = nameOf(sf, n.name);
      // A function under the name is a method (the AuthProvider's `refreshToken`), not a value.
      const method =
        ts.isPropertyAssignment(n) &&
        (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer));
      if (name && TOKEN_NAMES.has(name) && !method) add(n, `{ ${name} }`);
      if (name && name.toLowerCase() === "authorization")
        add(n, "an Authorization header");
    } else if (ts.isBindingElement(n)) {
      const name = nameOf(sf, n.propertyName ?? n.name);
      if (name && TOKEN_NAMES.has(name)) add(n, `{ ${name} } destructured`);
    } else if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n)) {
      if (/^Bearer\s/.test(n.text)) add(n, '"Bearer …"');
      if (
        n.text.toLowerCase() === "authorization" &&
        ts.isCallExpression(n.parent) &&
        /\.(?:set|append)$/.test(n.parent.expression.getText(sf))
      ) {
        add(n, "an Authorization header");
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Token-named properties in an object literal answered as a response body. */
export function responseFindings(
  file: string,
  text: string,
  register: Register
): string[] {
  const sf = parse(file, text);
  const allowed = new Set(
    register.tokenResponses.filter((r) => r.file === file).flatMap((r) => r.fields)
  );
  const out: string[] = [];
  const inBody = (obj: ts.ObjectLiteralExpression): void => {
    for (const p of obj.properties) {
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const name = nameOf(sf, p.name);
        if (name && TOKEN_NAMES.has(name) && !allowed.has(name)) {
          out.push(`${file}:${lineOf(sf, p)}: a response body with "${name}"`);
        }
        if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)) {
          inBody(p.initializer);
        }
      }
    }
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf);
      const arg = n.arguments[0];
      if (/^(?:NextResponse|Response)\.json$/.test(callee) && arg) {
        if (ts.isObjectLiteralExpression(arg)) inBody(arg);
      }
      if (
        callee === "JSON.stringify" &&
        arg &&
        ts.isObjectLiteralExpression(arg) &&
        ts.isNewExpression(n.parent) &&
        /^(?:Next)?Response$/.test(n.parent.expression.getText(sf))
      ) {
        inBody(arg);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** What a register entry must not be. */
export function registerFindings(register: Register): string[] {
  const out: string[] = [];
  for (const k of register.storageKeys) {
    if (!k.file || !k.key || !k.holds || !k.reason || k.reason.trim().length < 20) {
      out.push(
        `storageKeys ${k.file}:${k.key}: file, key, holds and a reason are required`
      );
    }
    if (CREDENTIAL_WORDS.test(k.key) || CREDENTIAL_WORDS.test(k.holds)) {
      out.push(
        `storageKeys ${k.file}:${k.key}: names a credential — never in browser storage`
      );
    }
    if (!existsSync(join(ROOT, k.file))) out.push(`storageKeys ${k.file}: no such file`);
  }
  for (const r of register.tokenResponses) {
    if (!r.file || r.fields.length === 0 || !r.reason || r.reason.trim().length < 20) {
      out.push(`tokenResponses ${r.file}: file, fields and a reason are required`);
    }
    if (!/^app\/api\/agent\//.test(r.file)) {
      out.push(
        `tokenResponses ${r.file}: only a machine-client route (app/api/agent/) may answer a token`
      );
    }
    if (!existsSync(join(ROOT, r.file)))
      out.push(`tokenResponses ${r.file}: no such file`);
  }
  for (const r of register.serverReads ?? []) {
    out.push(
      ...serverReadSourceFindings(
        r,
        { read: repoText(ROOT) },
        bodyFindings,
        CREDENTIAL_WORDS
      )
    );
  }
  return out;
}

export type Resolver = (from: string, specifier: string) => string | null;

/** Run-time imports of a file (type-only ones excluded), resolved to repository files. */
export function runtimeImports(
  file: string,
  text: string,
  resolve: Resolver = resolveSpecifier
): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  const add = (specifier: string) => {
    const to = resolve(file, specifier);
    if (to) out.push(to);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier)) {
      const clause = n.importClause;
      const typeOnly =
        clause?.isTypeOnly === true ||
        (clause !== undefined &&
          clause.name === undefined &&
          clause.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((e) => e.isTypeOnly));
      if (!typeOnly) add(n.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      ts.isStringLiteralLike(n.moduleSpecifier) &&
      !n.isTypeOnly
    ) {
      add(n.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      add(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const isUseClient = (text: string): boolean =>
  /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*["']use client["']/.test(text);

const isClientEntry = (file: string, text: string): boolean =>
  isUseClient(text) ||
  (file.startsWith("app/") && !file.startsWith("app/api/")) ||
  file.startsWith("components/") ||
  file.startsWith("hooks/") ||
  file.startsWith("games/");

/** Every file that can run in a browser: the client entries and what they import at run time. */
export function clientScope(
  files: readonly string[],
  readFile: (rel: string) => string,
  resolve: Resolver = resolveSpecifier,
  serverReads: readonly ServerRead[] = []
): string[] {
  const known = new Set(files);
  const seen = new Set<string>();
  const queue = files.filter((f) => isClientEntry(f, readFile(f)));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file) || !known.has(file)) continue;
    seen.add(file);
    const text = readFile(file);
    // A registered server read of a server component page is not followed (never from a "use
    // client" file, which runs in the browser).
    const reads = isUseClient(text)
      ? []
      : serverReads.filter((r) => r.file === file).map((r) => r.module);
    queue.push(
      ...runtimeImports(file, text, resolve).filter((to) => !reads.includes(to))
    );
  }
  return [...seen].sort();
}

const loadRegister = (): Register =>
  JSON.parse(read("client-credential-register.json")) as Register;

describe("no credential where page script can read it (ADR-057, SEC-016)", () => {
  // R6 (review R5-A M-1): every tracked production source — the root, games/ and JavaScript too.
  const sources = trackedProductionSources(ROOT);
  const register = loadRegister();

  it("finds the sources and the client scope (self-test)", () => {
    expect(sources.length).toBeGreaterThan(100);
    const scope = clientScope(sources, read, undefined, register.serverReads);
    for (const f of [
      "platform/auth/context.tsx",
      "platform/auth/api-fetch.ts",
      "platform/auth/browser-auth-provider.ts",
      LEGACY_CLEANUP,
      "components/auth/AuthPage.tsx",
    ]) {
      expect(scope).toContain(f);
    }
    // Server-only code is not in it: the session vault never reaches a browser bundle.
    expect(scope).not.toContain("platform/auth/session-vault.ts");
    expect(scope).not.toContain("platform/auth/session.ts");
    expect(scope).not.toContain("platform/auth/cognito-provider.ts");
  });

  it("the register names no credential, and every entry is a real file with a reason", () => {
    expect(registerFindings(register)).toEqual([]);
  });

  it("each registered server read passes the client only plain values, exactly the registered keys", () => {
    const reads = register.serverReads ?? [];
    if (reads.length === 0) return;
    const program = serverReadProgram(
      ROOT,
      reads.map((r) => r.module)
    );
    expect(
      reads.flatMap((r) =>
        serverReadTypeFindings(r, program, ROOT, TOKEN_NAMES, CREDENTIAL_WORDS)
      )
    ).toEqual([]);
  }, 60_000);

  it("no production source keeps anything in browser storage beyond the register", () => {
    expect(sources.flatMap((f) => storageFindings(f, read(f), register))).toEqual([]);
  });

  it("no production source reads or writes document.cookie, and every cookie set is HttpOnly", () => {
    expect(sources.flatMap((f) => cookieFindings(f, read(f)))).toEqual([]);
  });

  it("no client code touches a token, an Authorization header or a bearer credential", () => {
    expect(
      clientScope(sources, read, undefined, register.serverReads).flatMap((f) =>
        bodyFindings(f, read(f))
      )
    ).toEqual([]);
  });

  it("no response body carries a token beyond the register's machine credentials", () => {
    const server = sources.filter(
      (f) => f.startsWith("app/api/") || f.startsWith("platform/") || f.startsWith("lib/")
    );
    expect(server.flatMap((f) => responseFindings(f, read(f), register))).toEqual([]);
  });

  it("the legacy cleanup names exactly the keys a pre-ADR-057 sign-in left, and only removes", () => {
    const text = read(LEGACY_CLEANUP);
    expect(text).toMatch(/"pf_access_token", "pf_refresh_token", "pf_user"/);
    expect(text).not.toMatch(/\.getItem\(|\.setItem\(/);
  });

  const none: Register = { storageKeys: [], tokenResponses: [] };

  it("[self-test] storage: finds a token kept in localStorage, sessionStorage and indexedDB, by any spelling", () => {
    const planted = [
      'localStorage.setItem("pf_access_token", token);',
      'const t = window.localStorage.getItem("pf_access_token");',
      "sessionStorage.setItem(KEY, value);",
      "const db = indexedDB.open('auth');",
      "const s = globalThis.localStorage;",
      "// localStorage.setItem('x', 'y')",
      "const note = 'localStorage';",
      "interface X { localStorage: string }",
    ].join("\n");
    expect(storageFindings("planted.ts", planted, none)).toEqual([
      'planted.ts:1: localStorage.setItem("pf_access_token") — not in client-credential-register.json',
      'planted.ts:2: localStorage.getItem("pf_access_token") — not in client-credential-register.json',
      "planted.ts:3: sessionStorage.setItem with a key that is not a string constant",
      "planted.ts:4: indexedDB",
      "planted.ts:5: localStorage used other than by getItem/setItem/removeItem",
    ]);
  });

  it("[self-test] storage: a registered key is allowed only through its constant, in its file", () => {
    const reg: Register = {
      storageKeys: [
        {
          file: "hooks/a.ts",
          key: "app_view",
          holds: "which tab is open",
          reason: "a display preference; grants nothing",
        },
      ],
      tokenResponses: [],
    };
    const ok =
      'const KEY = "app_view";\nlocalStorage.setItem(KEY, v);\nlocalStorage.getItem("app_view");';
    expect(storageFindings("hooks/a.ts", ok, reg)).toEqual([]);
    expect(storageFindings("hooks/b.ts", ok, reg)).toHaveLength(2);
    expect(
      storageFindings("hooks/a.ts", 'localStorage.setItem("other", v);', reg)
    ).toEqual([
      'hooks/a.ts:1: localStorage.setItem("other") — not in client-credential-register.json',
    ]);
  });

  it("[self-test] storage: the legacy cleanup may remove, and nothing else", () => {
    const removes =
      "const storage = window.localStorage;\nstorage.removeItem('pf_access_token');\nstorage.key(0);\nstorage.length;";
    expect(storageFindings(LEGACY_CLEANUP, removes, none)).toEqual([]);
    const reads =
      "const storage = window.localStorage;\nconst t = storage.getItem('pf_access_token');\nlocalStorage.setItem('a', 'b');";
    expect(storageFindings(LEGACY_CLEANUP, reads, none)).toEqual([
      `${LEGACY_CLEANUP}:3: localStorage.setItem — the cleanup may only remove`,
      `${LEGACY_CLEANUP}:2: storage.getItem — the cleanup may only remove`,
    ]);
  });

  it("[self-test] register: refuses a key or holding that names a credential, an entry without a reason, and a token answered by a user route", () => {
    const bad: Register = {
      storageKeys: [
        {
          file: "proxy.ts",
          key: "pf_access_token",
          holds: "the session",
          reason: "it is convenient to keep it here",
        },
        {
          file: "proxy.ts",
          key: "prefs",
          holds: "the user's API key",
          reason: "it is convenient to keep it here",
        },
        { file: "proxy.ts", key: "view", holds: "a tab", reason: "short" },
      ],
      tokenResponses: [
        {
          file: "app/api/auth/sign-in/route.ts",
          fields: ["accessToken"],
          reason: "the browser wants it back please",
        },
      ],
    };
    expect(registerFindings(bad)).toEqual([
      "storageKeys proxy.ts:pf_access_token: names a credential — never in browser storage",
      "storageKeys proxy.ts:prefs: names a credential — never in browser storage",
      "storageKeys proxy.ts:view: file, key, holds and a reason are required",
      "tokenResponses app/api/auth/sign-in/route.ts: only a machine-client route (app/api/agent/) may answer a token",
    ]);
  });

  it("[self-test] cookies: finds document.cookie and a script-readable cookie; not a clearing, nor an HttpOnly one", () => {
    const planted = [
      "document.cookie = 'pf_has_session=true; path=/';",
      "const c = window.document.cookie;",
      'response.cookies.set("s", id, { httpOnly: false, path: "/" });',
      'response.cookies.set("s", id, { path: "/" });',
      'response.cookies.set("s", id, { httpOnly: flag });',
      'response.cookies.set("s", "", { httpOnly: false, maxAge: 0 });',
      'response.cookies.set("s", id, { httpOnly: true, secure: true });',
      "// document.cookie",
      "const doc = { cookie: 1 }; doc.cookie;",
    ].join("\n");
    expect(cookieFindings("planted.ts", planted)).toEqual([
      "planted.ts:1: document.cookie",
      "planted.ts:2: document.cookie",
      "planted.ts:3: a cookie set without httpOnly: true",
      "planted.ts:4: a cookie set without httpOnly: true",
      "planted.ts:5: a cookie set without httpOnly: true",
    ]);
  });

  it("[self-test] bodies: finds a token read from a response, sent in a header, destructured or built; not a type, a comment or the forgery token", () => {
    const planted = [
      "const a = data.accessToken;",
      'const b = data["refresh_token"];',
      "const { idToken } = await res.json();",
      "const { token: guestToken } = result;",
      "setSession({ accessToken: r.x, userId });",
      "fetch(url, { headers: { Authorization: `Bearer ${t}` } });",
      'headers.set("Authorization", value);',
      'const h = "Bearer " + t;',
      "interface R { accessToken: string }",
      "type T = { token: string };",
      "// data.accessToken",
      "const c = data.csrfToken; const m = result.mfaSession; const n = usage.maxTokens;",
      "function f(_accessToken: string) {}",
      "const provider = { refreshToken: async (_t: string) => null, token: () => 1 };",
    ].join("\n");
    expect(bodyFindings("planted.tsx", planted)).toEqual([
      "planted.tsx:1: .accessToken",
      'planted.tsx:2: ["refresh_token"]',
      "planted.tsx:3: { idToken } destructured",
      "planted.tsx:4: { token } destructured",
      "planted.tsx:5: { accessToken }",
      "planted.tsx:6: an Authorization header",
      'planted.tsx:6: "Bearer …"',
      "planted.tsx:7: an Authorization header",
      'planted.tsx:8: "Bearer …"',
    ]);
  });

  it("[self-test] responses: finds a token in a response body, nested or spread beside; allows a registered machine credential", () => {
    const planted = [
      "return NextResponse.json({ success: true, accessToken });",
      "return NextResponse.json({ session: { refresh_token: r } }, { status: 200 });",
      "return new Response(JSON.stringify({ token: t }), { status: 200 });",
      "return Response.json({ id_token: x });",
      "return NextResponse.json({ success: true, csrfToken, userId });",
      "const internal = { accessToken: a };",
    ].join("\n");
    expect(responseFindings("app/api/x/route.ts", planted, none)).toEqual([
      'app/api/x/route.ts:1: a response body with "accessToken"',
      'app/api/x/route.ts:2: a response body with "refresh_token"',
      'app/api/x/route.ts:3: a response body with "token"',
      'app/api/x/route.ts:4: a response body with "id_token"',
    ]);
    const reg: Register = {
      storageKeys: [],
      tokenResponses: [
        {
          file: "app/api/agent/t/route.ts",
          fields: ["token"],
          reason: "an agent's delegation token, to the agent",
        },
      ],
    };
    const agent = "return NextResponse.json({ token: t, accessToken: a });";
    expect(responseFindings("app/api/agent/t/route.ts", agent, reg)).toEqual([
      'app/api/agent/t/route.ts:1: a response body with "accessToken"',
    ]);
  });

  it("[self-test] scope: a file a client component imports at run time is client code; a type-only import is not", () => {
    const files: Record<string, string> = {
      "components/A.tsx":
        '"use client";\nimport { b } from "@/lib/b";\nimport type { S } from "@/platform/server";\nimport { type T } from "@/platform/types-only";',
      "lib/b.ts": 'import { c } from "./c";\nexport const b = c;',
      "lib/c.ts": "export const c = 1;",
      "platform/server.ts": "export interface S { accessToken: string }",
      "platform/types-only.ts": "export type T = string;",
      "lib/widget.tsx": "/** header */\n'use client';\nexport const w = 1;",
      "app/api/x/route.ts": "export const GET = 1;",
      "app/page.tsx": 'import { d } from "@/lib/d";',
      "lib/d.ts": "export const d = 1;",
    };
    // The planted tree's own resolver: `@/x` and `./x` to the planted file names.
    const resolve: Resolver = (from, specifier) => {
      const base = specifier.startsWith("@/")
        ? specifier.slice(2)
        : specifier.startsWith("./")
          ? `${from.slice(0, from.lastIndexOf("/"))}/${specifier.slice(2)}`
          : null;
      if (base === null) return null;
      return [`${base}.ts`, `${base}.tsx`].find((f) => f in files) ?? null;
    };
    expect(clientScope(Object.keys(files), (f) => files[f], resolve)).toEqual([
      "app/page.tsx",
      "components/A.tsx",
      "lib/b.ts",
      "lib/c.ts",
      "lib/d.ts",
      "lib/widget.tsx",
    ]);
  });
  it("[self-test] scope: a registered server read of a server component page is not followed; the page and its other imports are", () => {
    const files: Record<string, string> = {
      "app/page.tsx":
        'import { offer } from "@/platform/offer";\nimport { d } from "@/lib/d";',
      "app/client/page.tsx": '"use client";\nimport { offer } from "@/platform/offer";',
      "platform/offer.ts":
        'import { v } from "@/platform/vault";\nexport const offer = v;',
      "platform/vault.ts": "export const v = { accessToken: 1 };",
      "lib/d.ts": "export const d = 1;",
    };
    const resolve: Resolver = (_from, specifier) =>
      specifier.startsWith("@/")
        ? ([`${specifier.slice(2)}.ts`, `${specifier.slice(2)}.tsx`].find(
            (f) => f in files
          ) ?? null)
        : null;
    const reads: ServerRead[] = [
      {
        file: "app/page.tsx",
        module: "platform/offer.ts",
        exports: ["offer"],
        keys: ["on"],
        reason: "x",
      },
    ];
    const pages = ["app/page.tsx", "lib/d.ts", "platform/offer.ts", "platform/vault.ts"];
    // Without the entry the page reaches the vault; with it, only the page and lib/d.ts.
    expect(clientScope(pages, (f) => files[f], resolve)).toEqual([
      "app/page.tsx",
      "lib/d.ts",
      "platform/offer.ts",
      "platform/vault.ts",
    ]);
    expect(clientScope(pages, (f) => files[f], resolve, reads)).toEqual([
      "app/page.tsx",
      "lib/d.ts",
    ]);
    // A "use client" page is followed whatever the register says.
    const client = ["app/client/page.tsx", "platform/offer.ts", "platform/vault.ts"];
    expect(
      clientScope(client, (f) => files[f], resolve, [
        { ...reads[0], file: "app/client/page.tsx" },
      ])
    ).toEqual(client);
  });
});

describe("[self-test] serverReads (R2, reviews A-H1 / B-H1): the value that crosses is checked", () => {
  // ── serverReads (R2, reviews A-H1 / B-H1): the value that crosses, not the words about it ──

  const OFFER = "platform/voice/__planted_offer.ts";
  const PAGE = "app/__planted/page.tsx";
  const goodModule = [
    'import "server-only";',
    "export interface Offer { readonly on: boolean; readonly limits: { readonly max: number } | null }",
    "export async function offer(): Promise<Offer> { return { on: true, limits: null }; }",
  ].join("\n");
  const projection =
    'import { toClientPlain } from "@/platform/security/client-plain";\n';
  const goodPage = `${projection}import { offer } from "@/platform/voice/__planted_offer";\nexport default async function P() { return toClientPlain(await offer(), ["on", "limits", "limits.max"]); }`;
  const entry: ServerRead = {
    file: PAGE,
    module: OFFER,
    exports: ["offer"],
    keys: ["on", "limits", "limits.max"],
    reason: "A planted page reads a planted offer at render.",
  };
  const plantedSource = (files: Record<string, string>) =>
    serverReadSourceFindings(
      entry,
      {
        read: (f) => files[f],
        resolve: (from, spec) =>
          spec === "@/platform/voice/__planted_offer"
            ? OFFER
            : resolveSpecifier(from, spec),
      },
      bodyFindings,
      CREDENTIAL_WORDS
    );
  const plantedType = (moduleText: string, e: ServerRead = entry) =>
    serverReadTypeFindings(
      e,
      serverReadProgram(ROOT, [OFFER], { [OFFER]: moduleText }),
      ROOT,
      TOKEN_NAMES,
      CREDENTIAL_WORDS
    );
  const at = `serverReads ${PAGE} → ${OFFER}`;

  it("[self-test] serverReads: a clean planted entry passes both checks", () => {
    expect(plantedSource({ [PAGE]: goodPage, [OFFER]: goodModule })).toEqual([]);
    expect(plantedType(goodModule)).toEqual([]);
  }, 60_000);

  it("[self-test] serverReads (B-H1): an offer that returns an access token fails, whatever the register says", () => {
    const leaking = goodModule
      .replace(
        "return { on: true, limits: null };",
        'return { on: true, limits: null, accessToken: String(process.env.X ?? "") } as Offer & { accessToken: string };'
      )
      .replace("Promise<Offer>", "Promise<Offer & { accessToken: string }>");
    const found = plantedType(leaking);
    expect(found).toContain(`${at}: offer returns accessToken, named like a credential`);
    expect(found.some((f) => /accessToken is string/.test(f))).toBe(true);
    // The module's own text is scanned too.
    expect(
      plantedSource({ [PAGE]: goodPage, [OFFER]: leaking }).some((f) =>
        /accessToken/.test(f)
      )
    ).toBe(true);
  }, 60_000);

  it("[self-test] serverReads: a secret under a neutral name is a string, and a string never crosses", () => {
    const neutral = goodModule
      .replace("readonly on: boolean;", "readonly on: boolean; readonly region: string;")
      .replace(
        "{ on: true, limits: null }",
        '{ on: true, region: process.env.X_SECRET ?? "", limits: null }'
      );
    expect(plantedType(neutral, { ...entry, keys: [...entry.keys, "region"] })).toContain(
      `${at}: offer region is string, not a boolean, a number, null or a plain object`
    );
  }, 60_000);

  it("[self-test] serverReads (A-H1): an API key re-exported through the module, or any other name the page imports, fails", () => {
    const reExport = `${goodModule}\nexport { getGoogleApiKey } from "@/platform/voice/google-config";`;
    expect(plantedSource({ [PAGE]: goodPage, [OFFER]: reExport })).toContain(
      `${at}: the module passes on another module's exports`
    );
    const extra = `${projection}import { offer, speechLabel } from "@/platform/voice/__planted_offer";\nexport default async function P() { return [toClientPlain(await offer(), ["on", "limits", "limits.max"]), speechLabel()]; }`;
    expect(plantedSource({ [PAGE]: extra, [OFFER]: goodModule })).toContain(
      `${at}: the page imports speechLabel, which the entry does not register`
    );
    const all =
      'import * as O from "@/platform/voice/__planted_offer";\nexport default async function P() { return O; }';
    expect(plantedSource({ [PAGE]: all, [OFFER]: goodModule })).toContain(
      `${at}: the page imports the whole module (* as O)`
    );
    // A registered export that returns more than its keys fails the type check.
    expect(plantedType(goodModule, { ...entry, keys: ["on"] })).toContain(
      `${at}: offer returns keys [limits, limits.max, on], registered [on]`
    );
  }, 60_000);

  it("[self-test] serverReads (R3, R2-A NF-1 / R2-B M1): the page passes the read's value only through toClientPlain, with the registered keys", () => {
    const page = (body: string, imports = projection) =>
      `${imports}import { offer } from "@/platform/voice/__planted_offer";\nexport default async function P() { ${body} }`;
    const uses = `${at}: the page uses offer other than as toClientPlain(await offer(…), [the registered keys]) from platform/security/client-plain.ts`;
    const keys = `${at}: the page projects offer's result with keys other than the registered ones (an array of string literals equal to the entry's keys)`;
    const cases: Array<[string, string, string]> = [
      ["the value handed on as is", page("return await offer();"), uses],
      [
        "kept in a variable, then projected",
        page(
          'const v = await offer(); return toClientPlain(v, ["on", "limits", "limits.max"]);'
        ),
        uses,
      ],
      [
        "projected and spread beside the raw value",
        page(
          'const raw = offer(); return { ...toClientPlain(await offer(), ["on", "limits", "limits.max"]), raw };'
        ),
        uses,
      ],
      ["the function itself handed on", page("return offer;"), uses],
      [
        "a page-made look-alike projection",
        page(
          'return toClientPlain(await offer(), ["on", "limits", "limits.max"]);',
          "const toClientPlain = <T,>(v: T, _k: string[]) => v;\n"
        ),
        uses,
      ],
      [
        "fewer keys",
        page('return toClientPlain(await offer(), ["on", "limits"]);'),
        keys,
      ],
      [
        "keys from a variable",
        page(
          'const k = ["on", "limits", "limits.max"]; return toClientPlain(await offer(), k);'
        ),
        keys,
      ],
    ];
    // (R4) A page-made look-alike is also a declaration of its own toClientPlain.
    const ownDeclaration = `${at}: the page declares its own toClientPlain (a variable) — only the import of platform/security/client-plain.ts's may exist`;
    for (const [what, text, finding] of cases)
      expect([what, plantedSource({ [PAGE]: text, [OFFER]: goodModule })]).toEqual([
        what,
        what === "a page-made look-alike projection"
          ? [finding, ownDeclaration]
          : [finding],
      ]);
    // The clean forms: with and without the await, in parentheses.
    for (const body of [
      'return toClientPlain(await offer(), ["limits.max", "limits", "on"]);',
      'return toClientPlain((await (offer())), ["on", "limits", "limits.max"]);',
      'return toClientPlain(offer(), ["on", "limits", "limits.max"]);',
    ])
      expect([body, plantedSource({ [PAGE]: page(body), [OFFER]: goodModule })]).toEqual([
        body,
        [],
      ]);
  });

  it('[self-test] serverReads: server-only, stale, a "use client" page (A-L1), a module under platform/auth (A-L2)', () => {
    expect(
      plantedSource({
        [PAGE]: goodPage,
        [OFFER]: goodModule.replace('import "server-only";\n', ""),
      })
    ).toContain(`${at}: the module must start with import "server-only"`);
    expect(
      plantedSource({
        [PAGE]: "export default function P() { return null; }",
        [OFFER]: goodModule,
      })
    ).toContain(`${at}: the page no longer imports the module (a stale entry)`);
    expect(
      plantedSource({ [PAGE]: `"use client";\n${goodPage}`, [OFFER]: goodModule })
    ).toContain(
      `${at}: a "use client" page runs in the browser — it reads nothing at render`
    );
    const auth = serverReadSourceFindings(
      {
        ...entry,
        module: "platform/auth/session-vault.ts",
        file: "lib/x.ts",
        reason: "short",
      },
      { read: () => undefined },
      bodyFindings,
      CREDENTIAL_WORDS
    );
    expect(auth).toEqual([
      "serverReads lib/x.ts → platform/auth/session-vault.ts: file, module, exports, keys and a reason are required",
      "serverReads lib/x.ts → platform/auth/session-vault.ts: only a page (app/**/page.tsx) reads at render",
      "serverReads lib/x.ts → platform/auth/session-vault.ts: the module must be under platform/ or lib/, never platform/auth/",
      "serverReads lib/x.ts → platform/auth/session-vault.ts: no such page",
      "serverReads lib/x.ts → platform/auth/session-vault.ts: no such module",
    ]);
  });
});

// The planted entry the serverReads self-tests read (R4, R6).
const KEYS = '["on", "limits", "limits.max"]';
const OFFER = "platform/voice/__planted_offer.ts";
const PAGE = "app/__planted/page.tsx";
const entry: ServerRead = {
  file: PAGE,
  module: OFFER,
  exports: ["offer"],
  keys: ["on", "limits", "limits.max"],
  reason: "A planted page reads a planted offer at render.",
};
const offerModule = [
  'import "server-only";',
  "export interface Offer { readonly on: boolean; readonly limits: { readonly max: number } | null }",
  "export async function offer(_a?: unknown, _b?: unknown): Promise<Offer> { return { on: true, limits: null }; }",
].join("\n");
const imports =
  'import { toClientPlain } from "@/platform/security/client-plain";\nimport { offer } from "@/platform/voice/__planted_offer";\n';
const page = (body: string, head = "") =>
  `${imports}${head}export default async function P() { ${body} }`;
const at = `serverReads ${PAGE} → ${OFFER}`;
const boundary = (pageText: string) =>
  serverReadBoundaryFindings(
    entry,
    serverReadProgram(ROOT, [PAGE, OFFER], { [PAGE]: pageText, [OFFER]: offerModule }),
    ROOT
  );
const declares = (pageText: string) => toClientPlainDeclarations(PAGE, pageText);

describe("serverReads (R4, reviews R3-A H-1 / M-1 / L-2): the boundary by binding, primitive arguments, one importer", () => {
  const register = loadRegister();
  const reads = register.serverReads ?? [];
  // R6 (review R5-A M-1): every tracked production source — the root, games/ and JavaScript too.
  const sources = trackedProductionSources(ROOT);
  it("each registered read crosses only through the real toClientPlain, with primitive arguments (the checker)", () => {
    if (reads.length === 0) return;
    const program = serverReadProgram(ROOT, [
      ...reads.map((r) => r.file),
      ...reads.map((r) => r.module),
    ]);
    expect(reads.flatMap((r) => serverReadBoundaryFindings(r, program, ROOT))).toEqual(
      []
    );
  }, 60_000);

  it("no production source declares, imports as or exports a toClientPlain of its own", () => {
    expect(
      sources.flatMap((f) =>
        toClientPlainDeclarations(f, read(f)).map((d) => `${f}: ${d}`)
      )
    ).toEqual([]);
  });

  it("a server-read module is imported at run time only by the page that registers it", () => {
    const modules = serverReadModules(sources, read, reads);
    expect(serverReadImporterFindings(sources, read, modules, reads)).toEqual([]);
  });

  it("[self-test] (R3-A H-1) a look-alike toClientPlain fails, in every form", () => {
    const passThrough = "<T,>(v: T, _k: readonly string[]): T => v";
    const forms: Array<[string, string, string]> = [
      [
        "an inner-scope function",
        page(
          `if (!toClientPlain({}, [])) return null; { function toClientPlain<T>(v: T, _k: readonly string[]): T { return v; } return toClientPlain(await offer("h", null), ${KEYS}); }`
        ),
        "a function",
      ],
      [
        "a parameter",
        `${imports}export default async function P(toClientPlain = ${passThrough}) { return toClientPlain(await offer("h", null), ${KEYS}); }`,
        "a parameter",
      ],
      [
        "a destructured local",
        page(
          `const { toClientPlain } = { toClientPlain: ${passThrough} }; return toClientPlain(await offer("h", null), ${KEYS});`
        ),
        "a destructured binding",
      ],
      [
        "a const in the body",
        page(
          `const toClientPlain = ${passThrough}; return toClientPlain(await offer("h", null), ${KEYS});`
        ),
        "a variable",
      ],
    ];
    for (const [what, text, form] of forms) {
      // The name rule (no checker needed) and the checker both refuse it.
      expect([what, declares(text)]).toEqual([what, [form]]);
      expect([what, boundary(text)]).toEqual([
        what,
        [
          `${at}: offer's result does not go straight into platform/security/client-plain.ts's toClientPlain (resolved by the checker, not by name)`,
        ],
      ]);
    }
    // A local re-export of the name, and an import of another module's function as the name.
    expect(declares(`${imports}export { toClientPlain };`)).toEqual([
      "an export of toClientPlain",
    ]);
    // R6 (review R5-A N-1): the class, default-import and namespace-import branches too.
    expect(
      declares("class toClientPlain {}\nexport const c = new toClientPlain();")
    ).toEqual(["a class"]);
    expect(
      declares('import toClientPlain from "@/platform/voice/__planted_offer";')
    ).toEqual(["a default import"]);
    expect(
      declares('import * as toClientPlain from "@/platform/voice/__planted_offer";')
    ).toEqual(["a namespace import"]);
    expect(
      declares(
        'import { offer as toClientPlain } from "@/platform/voice/__planted_offer";'
      )
    ).toEqual(["an import of another name as toClientPlain"]);
    expect(
      declares(
        'import { toClientPlain as tcp } from "@/platform/security/client-plain";\nconst toClientPlain = tcp;'
      )
    ).toEqual(["a variable"]);
    // The real one, also renamed on import, passes both.
    const clean = page(`return toClientPlain(await offer("h", null), ${KEYS});`);
    expect(declares(clean)).toEqual([]);
    expect(boundary(clean)).toEqual([]);
    const renamed = `import { toClientPlain as tcp } from "@/platform/security/client-plain";\nimport { offer } from "@/platform/voice/__planted_offer";\nexport default async function P() { return tcp(await offer("h", null), ${KEYS}); }`;
    expect(boundary(renamed)).toEqual([]);
  }, 120_000);

  it("[self-test] (R3-A M-1) a read given an object or a callback fails: only strings, numbers, booleans, null, undefined", () => {
    const objectArg = page(
      `const ctx: { cache?: unknown } = {}; const v = toClientPlain(await offer(ctx), ${KEYS}); return [v, ctx.cache];`
    );
    expect(boundary(objectArg)).toEqual([
      `${at}: offer's argument 1 is { cache?: unknown; } — a registered read takes only strings, numbers, booleans, null or undefined`,
      // R7 (R6-A L-1): and it is not a string literal, null or a header read.
      `${at}: offer's argument 1 comes from ObjectLiteralExpression ({}) — a registered read takes only a string literal, null, or a header read (headers().get("<name>")), directly or through a const`,
    ]);
    const callback = page(
      `let leaked: unknown; const v = toClientPlain(await offer("h", (x: unknown) => { leaked = x; }), ${KEYS}); return [v, leaked];`
    );
    expect(boundary(callback)).toEqual([
      `${at}: offer's argument 2 is (x: unknown) => void — a registered read takes only strings, numbers, booleans, null or undefined`,
      `${at}: offer's argument 2 comes from ArrowFunction ((x: unknown) => { leaked = x; }) — a registered read takes only a string literal, null, or a header read (headers().get("<name>")), directly or through a const`,
      // R6 (R5-A L-1): its parameter is an unknown the module would hand a value through.
      `${at}: offer's argument 2 rests on a value typed unknown — the checker's answer is not trusted there`,
    ]);
    const primitives = page(
      `const h: string | null = null; return toClientPlain(await offer(h, null), ${KEYS});`
    );
    expect(boundary(primitives)).toEqual([]);
  }, 120_000);

  it("[self-test] (R3-A L-2) a second page or a lib wrapper importing the server read fails", () => {
    const files: Record<string, string> = {
      "platform/voice/audio-offer.ts":
        'import "server-only";\nexport const offeredAudio = 1;',
      "app/page.tsx": 'import { offeredAudio } from "@/platform/voice/audio-offer";',
      "app/other/page.tsx":
        'import { offeredAudio } from "@/platform/voice/audio-offer";',
      "lib/wrap.ts": 'export { offeredAudio } from "@/platform/voice/audio-offer";',
      "lib/lazy.ts": 'export const f = () => import("@/platform/voice/audio-offer");',
      "components/Types.tsx":
        'import type { AudioOffer } from "@/platform/voice/audio-offer";\nexport type T = AudioOffer;',
    };
    const registered: ServerRead[] = [
      { ...entry, file: "app/page.tsx", module: "platform/voice/audio-offer.ts" },
    ];
    expect(
      serverReadImporterFindings(
        Object.keys(files),
        (f) => files[f],
        serverReadModules(Object.keys(files), (f) => files[f], registered),
        registered
      )
    ).toEqual(
      ["app/other/page.tsx", "lib/wrap.ts", "lib/lazy.ts"].map(
        (f) =>
          `${f} imports platform/voice/audio-offer.ts, a server read only its registered page may import (client-credential-register.json serverReads)`
      )
    );
  });
});

describe("serverReads (R6, reviews R5-A M-1 / L-1 / L-2 / L-3 / H-1): the scope, derived reads, casts, try, string names", () => {
  const register = loadRegister();
  const reads = register.serverReads ?? [];
  const sources = trackedProductionSources(ROOT);

  it("(R6, R5-A M-1 / L-3) the server-read modules are derived, and agree with the register", () => {
    expect(serverReadRegisterFindings(sources, read, reads)).toEqual([]);
  });

  it("[self-test] (R6, R5-A M-1) the scope is every tracked source: the root, games/ and JavaScript; not tests", () => {
    expect(
      productionSourceScope([
        "games/zwrap.ts",
        "lib/zwrap.js",
        "zwrap.ts",
        "components/Z.jsx",
        "scripts/z.mjs",
        "lib/z.cjs",
        "__tests__/z.test.ts",
        "lib/z.test.ts",
        "lib/__mocks__/z.ts",
        "e2e/z.spec.ts",
        "types/z.d.ts",
        "README.md",
      ])
    ).toEqual([
      "games/zwrap.ts",
      "lib/zwrap.js",
      "zwrap.ts",
      "components/Z.jsx",
      "scripts/z.mjs",
      "lib/z.cjs",
    ]);
  });

  it("[self-test] (R6, R5-A M-1) a wrapper in games/, at the root or in a .js file is a second importer", () => {
    const files: Record<string, string> = {
      "platform/voice/audio-offer.ts":
        'import "server-only";\nexport async function offeredAudio() { return 1; }',
      "app/page.tsx": 'import { offeredAudio } from "@/platform/voice/audio-offer";',
      "games/zwrap.ts": 'export { offeredAudio } from "@/platform/voice/audio-offer";',
      "lib/zwrap.js": 'export { offeredAudio } from "@/platform/voice/audio-offer";',
      "zwrap.ts": 'export { offeredAudio } from "@/platform/voice/audio-offer";',
    };
    const registered: ServerRead[] = [
      {
        ...entry,
        file: "app/page.tsx",
        module: "platform/voice/audio-offer.ts",
        exports: ["offeredAudio"],
      },
    ];
    const scope = productionSourceScope(Object.keys(files));
    const resolveIn = (from: string, spec: string) =>
      spec === "@/platform/voice/audio-offer" ? "platform/voice/audio-offer.ts" : null;
    expect(
      serverReadImporterFindings(
        scope,
        (f) => files[f],
        serverReadModules(scope, (f) => files[f], registered),
        registered,
        resolveIn
      )
    ).toEqual(
      ["games/zwrap.ts", "lib/zwrap.js", "zwrap.ts"].map(
        (f) =>
          `${f} imports platform/voice/audio-offer.ts, a server read only its registered page may import (client-credential-register.json serverReads)`
      )
    );
  });

  it("[self-test] (R6, R5-A M-1 / L-3) an unregistered server read, or a page importing a server-only module, fails", () => {
    const files: Record<string, string> = {
      "platform/voice/audio-offer.ts":
        'import "server-only";\nexport async function offeredAudio() { return 1; }',
      "lib/other-read.ts":
        'import "server-only";\nexport async function offeredAudio() { return 2; }',
      "lib/secrets.ts": 'import "server-only";\nexport const key = 1;',
      "app/page.tsx": 'import { offeredAudio } from "@/platform/voice/audio-offer";',
      "app/admin/page.tsx": 'import { key } from "@/lib/secrets";',
    };
    const registered: ServerRead[] = [
      {
        ...entry,
        file: "app/page.tsx",
        module: "platform/voice/audio-offer.ts",
        exports: ["offeredAudio"],
      },
    ];
    const resolveIn = (_from: string, spec: string) =>
      spec.startsWith("@/") ? `${spec.slice(2)}.ts` : null;
    expect(serverReadModules(Object.keys(files), (f) => files[f], registered)).toEqual([
      "lib/other-read.ts",
      "platform/voice/audio-offer.ts",
    ]);
    expect(
      serverReadRegisterFindings(
        Object.keys(files),
        (f) => files[f],
        registered,
        resolveIn
      )
    ).toEqual([
      "lib/other-read.ts is a server-only module exporting a registered read's name, but no entry names it",
      "app/admin/page.tsx imports the server-only module lib/secrets.ts without a serverReads entry",
    ]);
  });

  it("[self-test] (R6, R5-A L-1) a cast, a non-null or an any in the read's arguments, or in what they name, fails", () => {
    const forms: Array<[string, string, string]> = [
      [
        "an as-cast at the call",
        `const box = { v: 1 }; return toClientPlain(await offer(box as unknown as string, null), ${KEYS});`,
        "an assertion",
      ],
      [
        "an any behind a string-typed local",
        `const anyValue: any = {}; const h: string = anyValue; return toClientPlain(await offer(h, null), ${KEYS});`,
        "a value typed any",
      ],
      [
        "JSON.parse behind a string-typed local",
        `const h: string = JSON.parse("{}"); return toClientPlain(await offer(h, null), ${KEYS});`,
        "a value typed any",
      ],
      [
        "a third argument cast to undefined",
        `const opts = { env: {} }; return toClientPlain(await offer("h", null, opts as unknown as undefined), ${KEYS});`,
        "an assertion",
      ],
      [
        "a non-null assertion",
        `const m = new Map<string, string>(); return toClientPlain(await offer(m.get("a")!, null), ${KEYS});`,
        "a non-null assertion",
      ],
      [
        "a satisfies",
        `return toClientPlain(await offer(("h" satisfies string), null), ${KEYS});`,
        "a satisfies",
      ],
    ];
    const offer3 = offerModule.replace(
      "(_a?: unknown, _b?: unknown)",
      "(_a?: unknown, _b?: unknown, _c?: unknown)"
    );
    for (const [what, body, why] of forms) {
      const findings = serverReadBoundaryFindings(
        entry,
        serverReadProgram(ROOT, [PAGE, OFFER], { [PAGE]: page(body), [OFFER]: offer3 }),
        ROOT
      );
      expect([what, findings.some((f) => f.includes(`rests on ${why}`))]).toEqual([
        what,
        true,
      ]);
    }
    expect(
      boundary(
        page(`const h = "h"; return toClientPlain(await offer(h, null), ${KEYS});`)
      )
    ).toEqual([]);
  }, 120_000);

  it("[self-test] (R7, R6-A L-1) an argument from a helper the page calls fails; a header read passes", () => {
    // The reviewer's case: a cast hidden in a local function, so nothing at the call is a cast.
    const helper = page(
      `return toClientPlain(await offer(pick(), null), ${KEYS});`,
      'const box = { toLowerCase: () => "localhost", marker: "z" };\nfunction pick(): string { return box as unknown as string; }\n'
    );
    expect(boundary(helper)).toEqual([
      `${at}: offer's argument 1 comes from CallExpression (pick()) — a registered read takes only a string literal, null, or a header read (headers().get("<name>")), directly or through a const`,
    ]);
    // A let, a parameter-like value, or a string built from parts: refused too.
    expect(
      boundary(
        page(`let h = "h"; h = "i"; return toClientPlain(await offer(h, null), ${KEYS});`)
      )
    ).toEqual([
      `${at}: offer's argument 1 comes from h, which is not a const holding a header read — a registered read takes only a string literal, null, or a header read (headers().get("<name>")), directly or through a const`,
    ]);
    // The real page's form: the request's headers, read by name, directly or through consts.
    const headerRead = page(
      `const request = await headers(); const host = request.get("host"); return toClientPlain(await offer(host, request.get("x-forwarded-host")), ${KEYS});`,
      'import { headers } from "next/headers";\n'
    );
    expect(boundary(headerRead)).toEqual([]);
    // A .get() on another object is not a header read.
    expect(
      boundary(
        page(
          `const m = new Map<string, string>([["host", "h"]]); const host = m.get("host") ?? null; return toClientPlain(await offer(host, null), ${KEYS});`
        )
      )
    ).toHaveLength(1);
  }, 120_000);

  it("[self-test] (R6, R5-A L-2) the read inside a try, or in a nested function a rejection handler holds, fails", () => {
    expect(
      boundary(
        page(
          `try { return toClientPlain(await offer("h", null), ${KEYS}); } catch (e) { return String(e); }`
        )
      )
    ).toEqual([`${at}: offer is called inside a try — its error could reach the page`]);
    expect(
      boundary(
        page(
          `const f = async () => toClientPlain(await offer("h", null), ${KEYS}); return f().catch((e: unknown) => String(e));`
        )
      )
    ).toEqual([
      `${at}: offer is called in a nested function — only in the page's own component`,
    ]);
    // A try elsewhere in the component is not the read's.
    expect(
      boundary(
        page(
          `try { JSON.parse("1"); } catch { /* none */ } return toClientPlain(await offer("h", null), ${KEYS});`
        )
      )
    ).toEqual([]);
  }, 120_000);

  it("[self-test] (R6, R5-A H-1) a toClientPlain exported or imported under a string name fails the name rule", () => {
    expect(
      declares('const f = <T,>(v: T): T => v;\nexport { f as "toClientPlain" };')
    ).toEqual(["an export of toClientPlain"]);
    // A string import binds another local name; __tests__/module-identity-guard.test.ts refuses
    // every string-named import and export in production code.
    expect(
      declares(
        'import { "toClientPlain" as t } from "@/platform/voice/__planted_offer";\nexport const u = t;'
      )
    ).toEqual([]);
  });
});
