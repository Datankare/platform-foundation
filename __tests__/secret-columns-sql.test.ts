/**
 * __tests__/secret-columns-sql.test.ts — the table that holds secret columns is named by one
 * platform/data file only, and no export gives a secret column (TASK-241 round 3, L3; round 4,
 * R3-L2; ADR-063 C6)
 *
 * @guard the name auth_sessions (the table of csrf_token and sealed_tokens), in any letter case, in
 * a string, template, JSX text or identifier of the app's code outside
 * platform/data/auth-sessions.ts; a migration that starts naming it unreviewed; an export register
 * that gives a secret column
 *
 * Every read of a column needs its table named: by a FROM (comma-joined or not), a JOIN, a
 * subquery, under an alias or whole-row (`to_jsonb(s)`, `s.*`). The rule is on the name, not on
 * SQL's shape, so a comment, parentheses, a comma join or a template substitution change nothing;
 * that file reads the secret columns only through its named functions, whose rows platform/data
 * maps to Secrets (secret-columns.ts). A view or a database function over the table would be a
 * second way in: the migrations that name it are held to a reviewed list. A function that takes the
 * table as a parameter (tenant_export_rows, migration 071) names it nowhere: the tenant export asks
 * it only for the columns tenantExportColumns gives, which refuses every secret column.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SECRET_TABLES,
  secretTableProblems,
  tablesNamed,
  textsNamingTables,
} from "./helpers/secret-scan";
import { withPlantedRoot } from "./helpers/plant-root";
import {
  AUTH_SESSIONS_ERASURE,
  AUTH_SESSIONS_RETENTION_SQL,
  AUTH_SESSIONS_TABLE,
} from "@/platform/data/auth-sessions";
import { SECRET_COLUMNS } from "@/platform/data/secret-columns";
import {
  TENANT_EXPORT_COLUMNS,
  refuseSecretColumns,
  tenantExportColumns,
} from "@/platform/auth/user-data";

const ROOT = join(__dirname, "..");
/** The migrations whose text names a secret table, each with why it opens no second way in. */
const MIGRATIONS_NAMING: Readonly<Record<string, string>> = {
  "070_auth_sessions.sql":
    "creates the table, its row-level security and its indexes; defines no view or function over it",
};
const ENTRIES = { "proxy.ts": "export {};\n", "instrumentation.ts": "export {};\n" };

describe("one file names the secret columns' table (round 3, L3)", () => {
  it("no text in the app's code names auth_sessions outside platform/data/auth-sessions.ts", () => {
    expect(secretTableProblems(ROOT)).toStrictEqual([]);
    expect(SECRET_TABLES).toStrictEqual({
      auth_sessions: "platform/data/auth-sessions.ts",
    });
  });

  it("that file does name it (the guard reads the right file)", () => {
    const f = SECRET_TABLES.auth_sessions;
    expect(
      textsNamingTables(f, readFileSync(join(ROOT, f), "utf8"), ["auth_sessions"]).length
    ).toBeGreaterThanOrEqual(8);
    expect(AUTH_SESSIONS_TABLE).toBe("auth_sessions");
  });

  it("the retention and erasure SQL it lends out read no secret column", () => {
    for (const sql of [
      AUTH_SESSIONS_RETENTION_SQL,
      ...Object.values(AUTH_SESSIONS_ERASURE),
    ]) {
      expect(sql).not.toMatch(
        /csrf_token|sealed_tokens|\.\*|select \*|returning \*|row_to_json\(|to_jsonb\(auth_sessions/
      );
    }
    // The export's whole-row to_jsonb is over its own column list, which excludes both.
    expect(AUTH_SESSIONS_ERASURE.exportSql).toMatch(
      /^select to_jsonb\(t\) - '_k' as r, t\._k::text as k from \(select method, created_at, last_seen_at, revoked_at, revoked_reason, ctid as _k from auth_sessions where/
    );
  });

  it("the migrations that name it are the reviewed ones", () => {
    const dir = join(ROOT, "supabase/migrations");
    const naming = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .filter((f) => /\bauth_sessions\b/i.test(readFileSync(join(dir, f), "utf8")));
    expect(naming.sort()).toStrictEqual(Object.keys(MIGRATIONS_NAMING).sort());
    for (const why of Object.values(MIGRATIONS_NAMING)) {
      expect(why.split(/\s+/).length).toBeGreaterThanOrEqual(4);
    }
  });
});

describe("every way a text names the table (round 4, R3-L2)", () => {
  it.each([
    "select csrf_token as t from auth_sessions",
    "select to_jsonb(s) from auth_sessions s",
    "select row_to_json(s) from public.auth_sessions s",
    'select s.* from "auth_sessions" s',
    'select 1 from "public"."auth_sessions"',
    "SELECT x FROM users u JOIN auth_sessions a ON a.subject = u.sub",
    "insert into auth_sessions (id_hash) values ($1)",
    "update auth_sessions set sealed_tokens = $1 returning sealed_tokens",
    "delete from x using auth_sessions where true",
    "table auth_sessions",
    "copy auth_sessions to stdout",
    "truncate auth_sessions",
    "lock table auth_sessions",
    "select 1 from only auth_sessions",
    "select 1 from\n  auth_sessions",
    // The review's round-3 plants (REVIEW-R3 R3-L2): each passed the clause rule.
    "select s.csrf_token from users u, auth_sessions s where s.subject = u.sub",
    "select csrf_token from /* x */ auth_sessions",
    "select csrf_token from (auth_sessions)",
    "with t as (select * from auth_sessions) select * from t",
    'select 1 from "AUTH_SESSIONS"',
    'select 1 from "public" . "auth_sessions"',
    "select csrf_token from pg_catalog.pg_class, lateral (select * from auth_sessions) x",
    "select to_jsonb(x) from (select * from only public.auth_sessions) x",
    "select * from users natural join auth_sessions",
    "delete from auth_sessions returning *",
    "select * from users, lateral auth_sessions",
    "Auth_Sessions",
    "auth_sessions.csrf_token",
    "a sign-in session (auth_sessions — ADR-057)",
  ])("[self-test] %s", (sql) => {
    expect(tablesNamed(sql, ["auth_sessions"])).toStrictEqual(["auth_sessions"]);
  });

  it.each([
    "retention.auth_sessions_days",
    "select 1 from auth_sessions_archive",
    "select 1 from my_auth_sessions",
    "select csrf_token from auth_",
  ])("[self-test] not (another name): %s", (text) => {
    expect(tablesNamed(text, ["auth_sessions"])).toStrictEqual([]);
  });

  it("[self-test] finds it in a string, a template, each part of a template, JSX text and a name", () => {
    const text = [
      'q("select 1 from auth_sessions");',
      "q(`select 1 from auth_sessions`);",
      "q(`select ${a} from auth_sessions where ${b}`);",
      "q(`select ${a} from x where ${b} and y in (select 1 from auth_sessions)`);",
      "q(`with x as (${a}) select 1 from auth_sessions`);",
      "q('select 1 from other');",
      'const t = "auth_sessions"; q(`select csrf_token from ${t}`);',
      'q("select csrf_token from " + "AUTH_SESSIONS");',
      'q(["select csrf_token from", "auth_sessions"].join(" "));',
      "const r = { auth_sessions: 1 };",
      "const el = <p>auth_sessions</p>;",
      "const ok = `retention.auth_sessions_days`;",
    ].join("\n");
    expect(
      textsNamingTables("lib/q.tsx", text, ["auth_sessions", "other"]).map(
        (f) => `${f.line} ${f.table} ${f.what}`
      )
    ).toStrictEqual([
      "1 auth_sessions names the table auth_sessions",
      "2 auth_sessions names the table auth_sessions",
      "3 auth_sessions names the table auth_sessions",
      "4 auth_sessions names the table auth_sessions",
      "5 auth_sessions names the table auth_sessions",
      "6 other names the table other",
      "7 auth_sessions names the table auth_sessions",
      "8 auth_sessions names the table auth_sessions",
      "9 auth_sessions names the table auth_sessions",
      "10 auth_sessions names the table auth_sessions",
      "11 auth_sessions names the table auth_sessions",
    ]);
  });

  it("[self-test] on a planted tree: the table's own file is exempt, every other file is reported", () => {
    const sql = 'q("select s.csrf_token from users u, auth_sessions s");\n';
    withPlantedRoot(
      {
        ...ENTRIES,
        "platform/data/auth-sessions.ts": sql,
        "platform/auth/elsewhere.ts": `const ok = 1;\n${sql}`,
        "prompts/p.ts": sql,
        "lib/zz-sql.ts": 'q(`select csrf_token from ${"AUTH_SESSIONS"}`);\n',
      },
      (root) => {
        expect(secretTableProblems(root)).toStrictEqual([
          { file: "lib/zz-sql.ts", line: 1, what: "names the table auth_sessions" },
          {
            file: "platform/auth/elsewhere.ts",
            line: 2,
            what: "names the table auth_sessions",
          },
          { file: "prompts/p.ts", line: 1, what: "names the table auth_sessions" },
        ]);
      }
    );
    withPlantedRoot({ "README.md": "x" }, (root) => {
      expect(() => secretTableProblems(root)).toThrow(/found no app code/);
    });
  });
});

describe("no export gives a secret column, by construction (round 4, R3-L2)", () => {
  it("SECRET_COLUMNS is the one list: csrf_token and sealed_tokens", () => {
    expect(Object.keys(SECRET_COLUMNS).sort()).toStrictEqual([
      "csrf_token",
      "sealed_tokens",
    ]);
  });

  it("the tenant export's register gives no secret column of any table; auth_sessions gives none", () => {
    const given = Object.entries(TENANT_EXPORT_COLUMNS)
      .filter(([, v]) => v.exported)
      .map(([k]) => k.slice(k.indexOf(".") + 1));
    for (const c of Object.keys(SECRET_COLUMNS))
      expect([c, given.includes(c)]).toEqual([c, false]);
    expect(tenantExportColumns(AUTH_SESSIONS_TABLE)).toStrictEqual([]);
    for (const c of ["csrf_token", "sealed_tokens"]) {
      expect(TENANT_EXPORT_COLUMNS[`${AUTH_SESSIONS_TABLE}.${c}`]?.exported).toBe(false);
    }
  });

  it("[hostile] an app's register that gives a secret column, in any table or letter case, is refused", () => {
    const apps: Readonly<Record<string, string>>[] = [
      { "auth_sessions.csrf_token": "exported: planted" },
      { "auth_sessions.sealed_tokens": "exported: planted" },
      { "auth_sessions.CSRF_TOKEN": "exported: planted" },
      { "app_planted.sealed_tokens": "exported: a copy elsewhere" },
    ];
    for (const app of apps) {
      const table = Object.keys(app)[0].split(".")[0];
      expect(() => tenantExportColumns(table, app)).toThrow(
        /an export never gives a secret column \(SECRET_COLUMNS\)/
      );
    }
    // Not given: the same columns classified "not exported" are fine.
    expect(
      tenantExportColumns("app_planted", {
        "app_planted.sealed_tokens": "not exported: x",
      })
    ).toStrictEqual([]);
    expect(() =>
      refuseSecretColumns(["t.csrf_tokens", "t.constructor", "t.x"])
    ).not.toThrow();
    expect(() => refuseSecretColumns(["t.x", "u.csrf_token"])).toThrow(/u\.csrf_token$/);
  });

  it("[hostile] user-data.ts with auth_sessions flipped to exported: true does not load", () => {
    const src = readFileSync(join(ROOT, "platform/auth/user-data.ts"), "utf8");
    const marker = "    AUTH_SESSIONS_TABLE,\n    false,\n";
    expect(src.split(marker)).toHaveLength(2);
    const dir = mkdtempSync(join(tmpdir(), "flip-"));
    try {
      const flipped = join(dir, "user-data.ts");
      writeFileSync(
        flipped,
        src.replace(marker, "    AUTH_SESSIONS_TABLE,\n    true,\n")
      );
      const control = join(dir, "user-data-control.ts");
      writeFileSync(control, src);
      jest.isolateModules(() => {
        expect(() => require(control)).not.toThrow();
      });
      jest.isolateModules(() => {
        expect(() => require(flipped)).toThrow(
          /an export never gives a secret column \(SECRET_COLUMNS\): auth_sessions\.csrf_token, auth_sessions\.sealed_tokens/
        );
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
