/**
 * @jest-environment node
 */
/**
 * __tests__/db/free-text-columns.db.test.ts — every text-like column is sorted into free text or
 * not, and 078's one-time conversion covers exactly the free-text register (platform TASK-231,
 * ADR-060 E4)
 *
 * @guard a text, varchar, text[], json or jsonb column of a table in public that neither
 * FREE_TEXT_COLUMNS nor NOT_FREE_TEXT_COLUMNS (with the app's own lists) names, an entry naming a
 * column that does not exist, or a free-text column 078's conversion does not list
 *
 * The register (platform/auth/free-text-columns.ts; the app's in app-free-text-columns.ts) is
 * compared with the database's catalogue, as the stored-JSON register is
 * (__tests__/db/json-columns.db.test.ts): a new column fails CI until it is sorted, and a free-text
 * one until its writers pass through the funnel (__tests__/free-text-writers.test.ts).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import {
  FREE_TEXT_COLUMNS,
  NOT_FREE_TEXT_COLUMNS,
} from "@/platform/auth/free-text-columns";
import {
  APP_FREE_TEXT_COLUMNS,
  APP_NOT_FREE_TEXT_COLUMNS,
} from "@/platform/auth/app-free-text-columns";
import { dbDescribe, DB_ENABLED } from "../helpers/db";

const FREE = { ...FREE_TEXT_COLUMNS, ...APP_FREE_TEXT_COLUMNS };
const NOT = { ...NOT_FREE_TEXT_COLUMNS, ...APP_NOT_FREE_TEXT_COLUMNS };

let owner: Client;
if (DB_ENABLED) {
  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
    await owner.connect();
  });
  afterAll(async () => {
    await owner?.end();
  });
}

/** The text-like columns of the catalogue (tables in public, not partitions). */
const catalogue = async (): Promise<string[]> =>
  (
    await owner.query<{ c: string }>(
      `select c.relname || '.' || a.attname as c
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid
        where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
          and a.attnum > 0 and not a.attisdropped
          and (a.atttypid in ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype,
                              'text[]'::regtype, 'varchar[]'::regtype, 'json'::regtype,
                              'jsonb'::regtype)
               or format_type(a.atttypid, a.atttypmod) like 'character%')
        order by 1`
    )
  ).rows.map((r) => r.c);

/** What is missing either way, and what is listed twice. */
export function drift(
  free: readonly string[],
  not: readonly string[],
  columns: readonly string[]
): { unsorted: string[]; notInDatabase: string[]; both: string[] } {
  const listed = new Set([...free, ...not]);
  return {
    unsorted: columns.filter((c) => !listed.has(c)),
    notInDatabase: [...listed].filter((c) => !columns.includes(c)).sort(),
    both: free.filter((c) => not.includes(c)),
  };
}

/** The (table, column) pairs 078's conversion lists, read from the migration's text. */
function conversionList(): string[] {
  const sql = readFileSync(
    join(
      __dirname,
      "..",
      "..",
      "supabase",
      "migrations",
      "078_account_erasure_one_stage.sql"
    ),
    "utf8"
  );
  const block = sql.slice(sql.indexOf("-- 6. The one-time conversion"));
  return [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)', (?:null|'[^']*')\)/g)]
    .map((m) => `${m[1]}.${m[2]}`)
    .sort();
}

dbDescribe(
  "stored free text: the register held to the schema (TASK-231, ADR-060 E4)",
  () => {
    it("every text-like column is sorted once, and nothing listed is missing", async () => {
      const columns = await catalogue();
      expect(columns.length).toBeGreaterThan(150); // self-test: the scan sees the schema
      expect(drift(Object.keys(FREE), Object.keys(NOT), columns)).toEqual({
        unsorted: [],
        notInDatabase: [],
        both: [],
      });
    });

    it("078's conversion lists exactly the platform's free-text register", () => {
      expect(conversionList()).toEqual(Object.keys(FREE_TEXT_COLUMNS).sort());
    });

    it("078's conversion converts a held action's input by its text keys only (HELD_INPUT_TEXT_KEYS)", () => {
      const sql = readFileSync(
        join(
          __dirname,
          "..",
          "..",
          "supabase",
          "migrations",
          "078_account_erasure_one_stage.sql"
        ),
        "utf8"
      );
      const keys = FREE_TEXT_COLUMNS["proposals.payload"].textKeys!;
      expect(sql).toContain(`('proposals', 'payload', '{${[...keys].join(",")}}')`);
    });

    it("[self-test] a planted column is found unsorted; a stale entry and a double one are found", () => {
      expect(drift(["a.x", "b.y"], ["b.y", "c.z"], ["a.x", "b.y", "d.w"])).toEqual({
        unsorted: ["d.w"],
        notInDatabase: ["c.z"],
        both: ["b.y"],
      });
    });

    it("[self-test] a column added to a table fails until it is sorted", async () => {
      await owner.query("begin");
      try {
        await owner.query("alter table public.groups add column planted_note text");
        const r = drift(Object.keys(FREE), Object.keys(NOT), await catalogue());
        expect(r.unsorted).toEqual(["groups.planted_note"]);
      } finally {
        await owner.query("rollback");
      }
    });
  }
);
