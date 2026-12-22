/**
 * __tests__/free-text-writers.test.ts — no listed free-text column is written without the funnel,
 * statement by statement (platform TASK-231, ADR-060 E4; review M-3)
 *
 * @guard a statement whose SQL writes a column of FREE_TEXT_COLUMNS from the code's values and
 * whose own call passes nothing through `storedFreeText` / `storedFreeJson` /
 * `sanitizeAuditDetails` (directly, or through a name declared in the file or imported from another
 * that does), and does not use the SQL twin `stored_free_text(` / `stored_free_json(` in its text,
 * unless it carries a `free-text-writer: <reason>` comment; the exemptions each file holds are
 * pinned here
 *
 * Every source file under platform/, lib/, app/, components/ and scripts/ is parsed; the decisions
 * are in __tests__/helpers/free-text-sites.ts (so mutation testing reaches them, review N-5). Per
 * statement, not per file (review M-3): a file that funnels one write and not another fails. A
 * statement's call with two funnels, one per column, passes here with either removed; the address
 * plants through every writer (__tests__/db/free-text-plants.db.test.ts) catch that. What this does
 * not read: SQL assembled at run time from pieces, an update whose table and `set` are in two
 * pieces of one `+` concatenation, and a column written only through a SQL function.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callsIn, columnsWrittenIn, sourceFiles } from "./helpers/sql-writers";
import {
  assignments,
  carriesInput,
  columnValues,
  columnsOfSql,
  exemptionAt,
  importedFile,
  parenthesised,
  parametersOf,
  selectList,
  unfunnelledSites,
  writeSites,
  type ReadSource,
} from "./helpers/free-text-sites";
import {
  FREE_TEXT_COLUMNS,
  NOT_FREE_TEXT_COLUMNS,
  type FreeTextColumn,
} from "@/platform/auth/free-text-columns";
import {
  APP_FREE_TEXT_COLUMNS,
  APP_NOT_FREE_TEXT_COLUMNS,
} from "@/platform/auth/app-free-text-columns";

const ROOT = join(__dirname, "..");
const REGISTER: Readonly<Record<string, FreeTextColumn>> = {
  ...FREE_TEXT_COLUMNS,
  ...APP_FREE_TEXT_COLUMNS,
};

/**
 * The statements exempted, per file: each an erasure's rewrite (it replaces an id or the erased
 * account's own address, and adds no one's words) or a record the platform writes from constants. A
 * new exemption is a change to this list, seen in review. An app adds its own in APP_EXEMPT_SITES
 * below (none in PF).
 */
const EXEMPT_SITES: Readonly<Record<string, number>> = {
  "platform/auth/user-data.ts": 9,
  "platform/auth/gdpr-deletion.ts": 1,
  "platform/agents/postgres-trajectory-store.ts": 1,
  "platform/tenancy/admin.ts": 1,
};

export function tablesOf(
  register: Readonly<Record<string, unknown>>
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(register)) {
    const [table, column] = key.split(".");
    (out[table] ??= []).push(column);
  }
  return out;
}

const read: ReadSource = (file) => {
  try {
    return readFileSync(join(ROOT, file), "utf8");
  } catch {
    return undefined;
  }
};

const files = () =>
  sourceFiles().map((file) => ({ file, source: readFileSync(join(ROOT, file), "utf8") }));

describe("stored free text: every statement writing a listed column passes through the funnel", () => {
  it("lists no column twice, and gives each a reason", () => {
    const free = Object.keys(REGISTER);
    const not = Object.keys({ ...NOT_FREE_TEXT_COLUMNS, ...APP_NOT_FREE_TEXT_COLUMNS });
    expect(free.filter((c) => not.includes(c))).toEqual([]);
    for (const c of free) expect(REGISTER[c].why.length).toBeGreaterThan(10);
    for (const [c, why] of Object.entries(NOT_FREE_TEXT_COLUMNS))
      expect([c, why.length > 10]).toEqual([c, true]);
  });

  it("finds every write site funnelled in its own call, or exempted by name", () => {
    expect(unfunnelledSites(files(), tablesOf(REGISTER), read)).toEqual([]);
  });

  it("holds the exemptions to the pinned list", () => {
    const held: Record<string, number> = {};
    for (const { file, source } of files())
      for (const s of writeSites(source, file, tablesOf(REGISTER), read))
        if (s.exempt !== undefined) held[file] = (held[file] ?? 0) + 1;
    expect(held).toEqual(EXEMPT_SITES);
  });

  it("finds the free-text writers it is meant to see (the scan is not blind)", () => {
    const seen = new Set<string>();
    let sites = 0;
    for (const { file, source } of files())
      for (const s of writeSites(source, file, tablesOf(REGISTER), read)) {
        sites++;
        if (s.exempt === undefined) for (const c of s.columns) seen.add(c);
      }
    expect(sites).toBeGreaterThan(40);
    for (const c of [
      "proposals.decision_note",
      "review_queue.reviewer_notes",
      "user_feature_restrictions.reason",
      "tenant_lifecycle_requests.reason",
      "agent_trajectory_steps.step",
      "app_sessions.state",
      "user_devices.device_name",
      "groups.name",
      "effect_ledger.request",
      "effect_ledger.receipt",
    ])
      expect([c, seen.has(c)]).toEqual([c, true]);
  });
});

describe("[self-test] the per-statement decisions (__tests__/helpers/free-text-sites.ts)", () => {
  const notes = { notes: ["title", "body"] };
  const none: ReadSource = () => undefined;
  const sites = (source: string, more: Record<string, string> = {}) =>
    unfunnelledSites([{ file: "platform/x/w.ts", source }], notes, (f) => more[f]);
  const IMPORT = `import { storedFreeText } from "@/platform/auth/stored-free-text";\n`;

  it("[self-test] a file that funnels one statement and not another fails on the other (review M-3)", () => {
    const src = `${IMPORT}async function a(tx, x) { await tx.query("update notes set body = $1", [storedFreeText(x)]); }
async function b(tx, x) {
  await tx.query("update notes set title = $1", [x]);
}`;
    expect(sites(src)).toEqual(["notes.title <- platform/x/w.ts:4"]);
  });

  it("[self-test] accepts a funnel in the call, in a declared name, in a same-file or imported wrapper", () => {
    const direct = `${IMPORT}q("insert into notes (id, body) values ($1, $2)", [1, storedFreeText(x)]);`;
    expect(sites(direct)).toEqual([]);
    const named = `${IMPORT}const v = storedFreeText(x);\nq("update notes set body = $1", [v]);`;
    expect(sites(named)).toEqual([]);
    const wrapper = `${IMPORT}function clean(x) { return storedFreeText(x); }\nq("update notes set body = $1", [clean(x)]);`;
    expect(sites(wrapper)).toEqual([]);
    const imported = `import { clean } from "./clean";\nq("update notes set body = $1", [clean(x)]);`;
    expect(
      sites(imported, {
        "platform/x/clean.ts": `${IMPORT}export function clean(x) { return storedFreeText(x); }`,
      })
    ).toEqual([]);
    expect(
      sites(imported, {
        "platform/x/clean.ts": `export function clean(x) { return x.trim(); }`,
      })
    ).toEqual(["notes.body <- platform/x/w.ts:2"]);
    const sql = `q("update notes set body = public.stored_free_text($1)", [x]);`;
    expect(sites(sql)).toEqual([]);
  });

  it("[self-test] resolves a name by its scope: a shadowing local or parameter hides a funnelled outer one", () => {
    const outer = `${IMPORT}const v = storedFreeText(x);\n`;
    expect(
      sites(`${outer}function f(v) {\n  q("update notes set body = $1", [v]);\n}`)
    ).toEqual(["notes.body <- platform/x/w.ts:4"]);
    expect(
      sites(
        `${outer}function f() {\n  const v = y;\n  q("update notes set body = $1", [v]);\n}`
      )
    ).toEqual(["notes.body <- platform/x/w.ts:5"]);
    expect(
      sites(
        `${outer}function f(w = storedFreeText(y)) {\n  q("update notes set body = $1", [w]);\n}`
      )
    ).toEqual([]);
    expect(
      sites(
        `function f() {\n  const v = storedFreeText(y);\n}\nq("update notes set body = $1", [v]);`
      )
    ).toEqual(["notes.body <- platform/x/w.ts:4"]);
    expect(
      sites(
        `${IMPORT}for (const r of rows) {\n  const v = storedFreeText(r);\n  q("update notes set body = $1", [v]);\n}`
      )
    ).toEqual([]);
  });

  it("[self-test] refuses a funnel only in a comment, outside the call, or on the SQL text itself", () => {
    expect(sites(`// storedFreeText(x)\nq("update notes set body = $1", [x]);`)).toEqual([
      "notes.body <- platform/x/w.ts:2",
    ]);
    expect(
      sites(
        `${IMPORT}const y = storedFreeText(x);\nq("update notes set body = $1", [x]);`
      )
    ).toEqual(["notes.body <- platform/x/w.ts:3"]);
    expect(sites(`q(storedFreeText("update notes set body = $1"), [x]);`)).toEqual([
      "notes.body <- platform/x/w.ts:1",
    ]);
  });

  it("[self-test] sites a statement held in a constant at every call naming it: one bare call fails", () => {
    const src = `${IMPORT}const SQL = "update notes set body = $1";
q(SQL, [storedFreeText(x)]);
q(SQL, [x]);`;
    expect(sites(src)).toEqual(["notes.body <- platform/x/w.ts:2"]);
    const both = src.replace("q(SQL, [x]);", "q(SQL, [storedFreeText(y)]);");
    expect(sites(both)).toEqual([]);
  });

  it("[self-test] an unsited statement (in an object, returned) needs its exemption, with a reason", () => {
    const obj = `const E = {\n  erase:\n    "update notes set body = $1",\n};`;
    expect(sites(obj)).toEqual(["notes.body <- platform/x/w.ts:3"]);
    const exempted = `const E = {\n  // free-text-writer: an erasure's rewrite of the id\n  erase:\n    "update notes set body = $1",\n};`;
    expect(sites(exempted)).toEqual([]);
    const short = exempted.replace("an erasure's rewrite of the id", "short");
    expect(sites(short)).toEqual(["notes.body <- platform/x/w.ts:4"]);
    const ret = `function f() {\n  return "update notes set body = $1";\n}`;
    expect(sites(ret)).toEqual(["notes.body <- platform/x/w.ts:2"]);
    const code = `const E = {\n  // free-text-writer: an erasure's rewrite of the id\n  x: 1,\n  erase: "update notes set body = $1",\n};`;
    expect(sites(code)).toEqual(["notes.body <- platform/x/w.ts:4"]);
    expect(exemptionAt(`q("x"); // free-text-writer: the reason for it`, 1)).toBe(
      "the reason for it"
    );
  });

  it("[self-test] counts a written value from the code, not a constant, a condition or a read", () => {
    expect(columnsOfSql("update notes set body = null, title = $1", notes)).toEqual([
      "notes.title",
    ]);
    expect(
      columnsOfSql(
        "update notes set body = case when $2 then null else body end where id = $1",
        notes
      )
    ).toEqual([]);
    expect(
      columnsOfSql("update notes set body = case when $2 then $3 else body end", notes)
    ).toEqual(["notes.body"]);
    expect(
      columnsOfSql("update notes set id = 1 where body = $1 returning body", notes)
    ).toEqual([]);
    expect(columnsOfSql("update notes as n set body = `${v}`", notes)).toEqual([
      "notes.body",
    ]);
    expect(
      columnsOfSql(
        "insert into notes (id, title) values ($1, $2) on conflict (id) do update set body = excluded.title",
        notes
      )
    ).toEqual(["notes.body", "notes.title"]);
    expect(columnsOfSql("insert into notes (id) values ($1)", notes)).toEqual([]);
    expect(columnsOfSql("insert into others (body) values ($1)", notes)).toEqual([]);
    expect(columnsOfSql("update notes where body = $1", notes)).toEqual([]);
    expect(columnsOfSql('UPDATE public.NOTES SET "body" = $1', notes)).toEqual([
      "notes.body",
    ]);
    expect(assignments("a = f(1, 2), b = 'x, y', c = 3")).toEqual([
      "a = f(1, 2)",
      " b = 'x, y'",
      " c = 3",
    ]);
    expect(carriesInput(" $1")).toBe(true);
    expect(carriesInput(" excluded.body")).toBe(true);
    expect(carriesInput(" null")).toBe(false);
  });

  it("[self-test] resolves an import by `@/` or a relative path, to .ts, .tsx or an index", () => {
    const has =
      (names: string[]): ReadSource =>
      (f) =>
        names.includes(f) ? "" : undefined;
    expect(importedFile("platform/x/w.ts", "@/platform/y", has(["platform/y.ts"]))).toBe(
      "platform/y.ts"
    );
    expect(importedFile("platform/x/w.ts", "../y/z", has(["platform/y/z.tsx"]))).toBe(
      "platform/y/z.tsx"
    );
    expect(importedFile("platform/x/w.ts", "./z", has(["platform/x/z/index.ts"]))).toBe(
      "platform/x/z/index.ts"
    );
    expect(importedFile("platform/x/w.ts", "pg", has(["pg.ts"]))).toBeUndefined();
    expect(importedFile("platform/x/w.ts", "./z", none)).toBeUndefined();
  });

  it("[self-test] finds nothing in a file with no write", () => {
    expect(writeSites(`const q = "select body from notes";`, "a.ts", notes)).toEqual([]);
  });
});

// Review N-5: the guard's own decisions are mutation-tested; each case below pins one edge.
describe("[self-test] the per-statement decisions' edges (review N-5)", () => {
  const notes = { notes: ["title", "body"] };
  const sites = (source: string, more: Record<string, string> = {}) =>
    unfunnelledSites([{ file: "platform/x/w.ts", source }], notes, (f) => more[f]);
  const IMPORT = `import { storedFreeText } from "@/platform/auth/stored-free-text";\n`;

  it("[self-test] a constant of the code: a literal, through `as` and parentheses, or a `const` chain to MAX_DEPTH", () => {
    const write = (pre: string, value: string) =>
      sites(`${pre}q("update notes set body = $1", [${value}]);`);
    expect(write("", `("fixed" as string)`)).toEqual([]);
    expect(write("", "Z")).toEqual(["notes.body <- platform/x/w.ts:1"]);
    expect(write(`const F = "x";\n`, "F")).toEqual([]);
    expect(write(`let F = "x";\n`, "F")).toEqual(["notes.body <- platform/x/w.ts:2"]);
    expect(write(`const F = "x";\nconst F = y;\n`, "F")).toEqual([
      "notes.body <- platform/x/w.ts:3",
    ]);
    expect(write(`function f(F = "x") {}\n`, "F")).toEqual([
      "notes.body <- platform/x/w.ts:2",
    ]);
    expect(write(`const A = B;\nconst B = A;\n`, "A")).toEqual([
      "notes.body <- platform/x/w.ts:3",
    ]);
    const chain = (n: number, end: string) =>
      Array.from(
        { length: n },
        (_, i) => `const c${i + 1} = ${i + 1 < n ? `c${i + 2}` : end};`
      )
        .join("\n")
        .concat("\n");
    expect(write(chain(4, `"lit"`), "c1")).toEqual([]);
    expect(write(chain(5, `"lit"`), "c1")).toEqual(["notes.body <- platform/x/w.ts:6"]);
    // A funnel reached through names, to the same depth.
    expect(write(IMPORT + chain(4, "storedFreeText(x)"), "c1")).toEqual([]);
    expect(write(IMPORT + chain(5, "storedFreeText(x)"), "c1")).toEqual([
      "notes.body <- platform/x/w.ts:7",
    ]);
  });

  it("[self-test] each parameter a value names must be funnelled or constant; the parameter array is the last", () => {
    const q = (sql: string, args: string) =>
      sites(`${IMPORT}q(${args.replace("SQL", `"${sql}"`)});`);
    expect(q("update notes set body = $1 || $2", "SQL, [storedFreeText(x), y]")).toEqual([
      "notes.body <- platform/x/w.ts:2",
    ]);
    expect(
      q("update notes set body = $1 || $2", `SQL, [storedFreeText(x), "-"]`)
    ).toEqual([]);
    expect(q("update notes set body = $1", `["tag"], SQL, [y]`)).toEqual([
      "notes.body <- platform/x/w.ts:2",
    ]);
    // A spread: a parameter at or past it cannot be matched, so any funnel in the call answers.
    expect(
      q("update notes set body = $1", "SQL, [x, ...rest, storedFreeText(y)]")
    ).toEqual(["notes.body <- platform/x/w.ts:2"]);
    expect(q("update notes set body = $2", "SQL, [storedFreeText(y), ...rest]")).toEqual(
      []
    );
    expect(q("update notes set body = $1", "SQL, [...rest, storedFreeText(y)]")).toEqual(
      []
    );
    expect(q("update notes set body = $0", "SQL, [storedFreeText(y)]")).toEqual([]);
    // A value interpolated into the text is never taken as funnelled by the text itself.
    expect(
      sites(`${IMPORT}q(\`update notes set body = '${"$"}{storedFreeText(x)}'\`);`)
    ).toEqual(["notes.body <- platform/x/w.ts:2"]);
  });

  it("[self-test] where a text is sited: a whole concatenation once, through a method on it, never through a default or an object", () => {
    expect(sites(`q("update notes " +\n  "set body = $1", [x]);`)).toEqual([
      "notes.body <- platform/x/w.ts:1",
    ]);
    expect(
      sites(`${IMPORT}q("update notes set body = $1".trim(), [storedFreeText(x)]);`)
    ).toEqual([]);
    expect(
      sites(
        `${IMPORT}function f(s = "update notes set body = $1") {\n  q(s, [storedFreeText(x)]);\n}`
      )
    ).toEqual(["notes.body <- platform/x/w.ts:2"]);
    expect(
      sites(`${IMPORT}run({ sql: "update notes set body = $1" }, [storedFreeText(x)]);`)
    ).toEqual(["notes.body <- platform/x/w.ts:2"]);
    expect(sites(`q("insert  into notes (body) values ($1)", [x]);`)).toEqual([
      "notes.body <- platform/x/w.ts:1",
    ]);
    expect(
      unfunnelledSites(
        [
          { file: "platform/x/b.ts", source: `q("update notes set body = $1", [x]);` },
          { file: "platform/x/a.ts", source: `q("update notes set title = $1", [x]);` },
        ],
        notes
      )
    ).toEqual(
      ["notes.body <- platform/x/b.ts:1", "notes.title <- platform/x/a.ts:1"].sort()
    );
  });

  it("[self-test] an exemption: on the line or in the comment lines above, in any comment form, trimmed", () => {
    const sql = `"update notes set body = $1"`;
    const reason = "an erasure's rewrite of the id";
    expect(exemptionAt(`/* free-text-writer: ${reason} */ ${sql}`, 1)).toBe(
      `${reason} */ ${sql}`
    );
    expect(exemptionAt(`// free-text-writer:${reason}`, 1)).toBe(reason);
    expect(exemptionAt(`// free-text-writer: ${reason}   `, 1)).toBe(reason);
    expect(exemptionAt(`/**\n    * free-text-writer: ${reason}\n    */\n${sql}`, 4)).toBe(
      reason
    );
    expect(exemptionAt(`// free-text-writer: ${reason}\n${sql}`, 2)).toBe(reason);
    expect(exemptionAt(`// free-text-writer: ${reason}\n  erase:  \n${sql}`, 3)).toBe(
      reason
    );
    expect(
      exemptionAt(`// free-text-writer: ${reason}\n// more about it\n${sql}`, 3)
    ).toBe(reason);
    expect(
      exemptionAt(`// free-text-writer: ${reason}\nx: 1, // a note\n${sql}`, 3)
    ).toBeUndefined();
    expect(
      exemptionAt(`// free-text-writer: ${reason}\nfoo erase:\n${sql}`, 3)
    ).toBeUndefined();
    expect(exemptionAt(sql, 9)).toBeUndefined();
  });

  it("[self-test] reads a statement's parts: parentheses, a select list, a value's parameters", () => {
    expect(parenthesised("x (a, (b), ')') y", 2)).toBe("a, (b), ')'");
    expect(parenthesised("(a (b)", 0)).toBeUndefined();
    expect(parenthesised("(a)", 0)).toBe("a");
    expect(selectList("values ($1)")).toBeUndefined();
    expect(
      selectList("  SELECT  DISTINCT  a, f(b, c), 'x, y' FROM t where (z from q)")
    ).toEqual(["a", " f(b, c)", " 'x, y'"]);
    expect(selectList("select (a from b), c\tfrom t")).toEqual(["(a from b)", " c"]);
    expect(selectList("select ')from', d from t")).toEqual(["')from'", " d"]);
    expect(selectList("select a, b")).toEqual(["a", " b"]);
    expect(selectList("x select a from t")).toBeUndefined();
    expect(parametersOf("case when $1 then $2 else $3 end")).toEqual([2, 3]);
    expect(parametersOf("coalesce($4, $10)")).toEqual([4, 10]);
    expect(parametersOf("`${x}`")).toBeUndefined();
    expect(parametersOf(undefined)).toBeUndefined();
    expect(carriesInput("case when $1 then 'a' else 'b' end")).toBe(false);
    expect(carriesInput("case when x then $1 end")).toBe(true);
    expect(carriesInput("when\n$1\nthen null")).toBe(false);
    expect(carriesInput("a || ${b}")).toBe(true);
  });

  it("[self-test] the value written to each column: an insert's values, its select, an upsert's set", () => {
    const v = (sql: string) => [...columnValues(sql, notes)];
    expect(v("insert into notes (id, Body, \"title\") values ($1, $2, 'x')")).toEqual([
      ["notes.body", " $2"],
    ]);
    expect(v("INSERT  INTO  ONLY  public.notes  AS n (body) VALUES (f($1, 2))")).toEqual([
      ["notes.body", "f($1, 2)"],
    ]);
    // Values not matched to the list (or a select that takes its input elsewhere): unknown.
    expect(v("insert into notes (body, title) values ($1)")).toEqual([
      ["notes.title", undefined],
      ["notes.body", undefined],
    ]);
    expect(v("insert into notes (body) select $1 from t")).toEqual([
      ["notes.body", "$1"],
    ]);
    expect(v("insert into notes (body) select n.body from t n where n.id = $1")).toEqual([
      ["notes.body", undefined],
    ]);
    expect(v("insert into notes (body) select 'x' from t")).toEqual([]);
    expect(v("insert into notes (body) select 'x'")).toEqual([]);
    expect(
      v(
        "insert into notes (title) values ($1) on conflict (id) do  update set body = EXCLUDED.Title"
      )
    ).toEqual([
      ["notes.title", "$1"],
      ["notes.body", "$1"],
    ]);
    expect(
      v(
        "insert into notes (title) values ($1) on conflict do update set body = excluded.title || $2"
      )
    ).toEqual([
      ["notes.title", "$1"],
      ["notes.body", " excluded.title || $2"],
    ]);
    expect(v("update  notes  n  set body = $1 where id = $2")).toEqual([
      ["notes.body", " $1 "],
    ]);
    expect(v("update notes set title == $1")).toEqual([]);
    expect(v("update notes set body = $1 from x where y")).toEqual([
      ["notes.body", " $1 "],
    ]);
    expect(v("update notes as n set body = $1")).toEqual([["notes.body", " $1"]]);
    expect(v("update notes n where set body = $1")).toEqual([]);
    expect(v("update notes set id = $1; update notes set body = $2")).toEqual([
      ["notes.body", " $2"],
    ]);
  });

  it("[self-test] declarations: a function, a method, an assignment, an import; a block's own name; true, false and null", () => {
    const write = (pre: string, value: string) =>
      sites(`${IMPORT}${pre}q("update notes set body = $1", [${value}]);`);
    expect(
      write(`function clean(x) { return storedFreeText(x); }\n`, "clean(y)")
    ).toEqual([]);
    expect(
      write(`class C { clean(x) { return storedFreeText(x); } }\n`, "c.clean(y)")
    ).toEqual([]);
    expect(write(`let v;\nv = storedFreeText(y);\n`, "v")).toEqual([]);
    expect(write("", "null")).toEqual([]);
    expect(write("", "true")).toEqual([]);
    expect(write("", "false")).toEqual([]);
    expect(write(`{\n  const v = storedFreeText(y);\n}\n`, "v")).toEqual([
      "notes.body <- platform/x/w.ts:5",
    ]);
    expect(write(`const v = y;\n{\n  const v = storedFreeText(y);\n}\n`, "v")).toEqual([
      "notes.body <- platform/x/w.ts:6",
    ]);
    const imported = (spec: string) =>
      sites(
        `import { clean } from "${spec}";\nq("update notes set body = $1", [clean(x)]);`,
        {
          "platform/x/clean.ts": `${IMPORT}export function clean(x) { return storedFreeText(x); }`,
          "clean.ts": `${IMPORT}export function clean(x) { return storedFreeText(x); }`,
        }
      );
    expect(imported("./clean")).toEqual([]);
    expect(imported("clean")).toEqual(["notes.body <- platform/x/w.ts:2"]);
  });
});

describe("[self-test] the scan the guards share (__tests__/helpers/sql-writers.ts)", () => {
  const notes = { notes: ["title", "body"] };
  const written = (source: string) => columnsWrittenIn(source, "platform/x/w.ts", notes);

  it("reads every source file but tests, node_modules and files that are not code; sorted", () => {
    const root = mkdtempSync(join(tmpdir(), "sql-writers-"));
    try {
      const put = (path: string) => {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), "");
      };
      for (const f of [
        "src/z.ts",
        "src/a/b.tsx",
        "src/c.mjs",
        "src/d.cjs",
        "src/e.js",
        "src/f.test.ts",
        "src/g.json",
        "src/h.md",
        "src/__tests__/i.ts",
        "src/node_modules/j.ts",
        "src/deep/node_modules_x/k.ts",
        "other/l.ts",
      ])
        put(f);
      expect(sourceFiles(root, ["src", "missing"])).toEqual([
        "src/a/b.tsx",
        "src/c.mjs",
        "src/d.cjs",
        "src/deep/node_modules_x/k.ts",
        "src/e.js",
        "src/z.ts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds a write in any spacing, alias, schema or `only`; only the columns it names; sorted", () => {
    expect(written(`q("insert   into notes (title, body) values ($1, $2)")`)).toEqual([
      "notes.body",
      "notes.title",
    ]);
    expect(written(`q("insert into notes (id, body) values ($1, $2)")`)).toEqual([
      "notes.body",
    ]);
    for (const sql of [
      "update  notes set body = $1",
      "update only notes set body = $1",
      "update only   notes set body = $1",
      "update public.notes set body = $1",
      "update notes  set body = $1",
      "update notes as  n set body = $1",
      "update notes as n set body = $1",
      "update notes nn set body = $1",
      "update notes nn  set body = $1",
      'update notes set "body" = $1',
      "UPDATE NOTES SET BODY = $1",
    ])
      expect([sql, written(`q("${sql.replace(/"/g, '\\"')}")`)]).toEqual([
        sql,
        ["notes.body"],
      ]);
  });

  it("takes a `+` concatenation whole, and nothing else around a literal", () => {
    // Not seen: a table and its `set` split across two pieces ("update notes" + " set …"), as the
    // header says of SQL assembled from pieces.
    expect(written(`q("update notes" + " set body = $1")`)).toEqual([]);
    expect(written(`q("update notes set id = 1, " + "body = $1")`)).toEqual([
      "notes.body",
    ]);
    expect(
      written(`q("insert into notes " + "(id, " + "body) values ($1, $2)")`)
    ).toEqual(["notes.body"]);
    expect(written(`const s = "update notes set title = $1" && "body";`)).toEqual([
      "notes.title",
    ]);
  });

  it("does not count an update with no set, a read, a comment, or a column of another table", () => {
    expect(written(`q("update notes where body = $1")`)).toEqual([]);
    expect(written(`q("select body from notes for update")`)).toEqual([]);
    expect(written(`// update notes set body = $1\nconst x = 1;`)).toEqual([]);
    expect(written(`q("update others set body = $1")`)).toEqual([]);
    expect(written(`q("update notes set notes_body = $1, x.body = 2")`)).toEqual([]);
  });

  it("callsIn: a call by name or as a method, not a mention", () => {
    expect(callsIn("f(1);", "a.ts", "f")).toBe(true);
    expect(callsIn("x.y.f(1);", "a.ts", "f")).toBe(true);
    expect(callsIn("const f = 1; g(f); // f(1)", "a.ts", "f")).toBe(false);
  });
});
