/**
 * __tests__/free-text-plants.test.ts — every free-text store has an address plant through its real
 * writer, and every funnel's removal fails a test (platform TASK-231, review M-3)
 *
 * @guard a column of FREE_TEXT_COLUMNS written by a statement with no `[plant:<column>]` test on a
 * real database; a column with no writer whose reason does not say so; a funnel call whose removal
 * no static guard catches and that is not named, with the test that catches it, in CAUGHT_BY
 *
 * Plants live beside each module's own database suite (__tests__/db/*.db.test.ts, and the ledger's
 * conformance kit run there), tagged `[plant:table.column]` in the test's name. The removal check
 * takes each funnel call of the source in turn (storedFreeText, storedFreeJson,
 * sanitizeAuditDetails, the SQL twin), removes it in memory and runs the per-statement guard and
 * the cut guard over the tree: each removal must be found, or be one CAUGHT_BY names. Those are
 * proved by running the named test with the call removed (REPORT §R2, M-3: the scripted run).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles } from "./helpers/sql-writers";
import {
  cutsBeforeFunnel,
  funnelCalls,
  unfunnelledSites,
  writeSites,
  type ReadSource,
} from "./helpers/free-text-sites";
import { tablesOf } from "./free-text-writers.test";
import {
  FREE_TEXT_COLUMNS,
  type FreeTextColumn,
} from "@/platform/auth/free-text-columns";
import { APP_FREE_TEXT_COLUMNS } from "@/platform/auth/app-free-text-columns";

const ROOT = join(__dirname, "..");
const REGISTER: Readonly<Record<string, FreeTextColumn>> = {
  ...FREE_TEXT_COLUMNS,
  ...APP_FREE_TEXT_COLUMNS,
};
const TABLES = tablesOf(REGISTER);

/**
 * The funnel calls whose removal the static guards cannot see (the value is a constant or a stored
 * copy to them, or the funnel answers a caller rather than a statement), each with the test that
 * fails without it. An app adds its own in APP_CAUGHT_BY (none in PF).
 */
const CAUGHT_BY: Readonly<Record<string, string>> = {
  "platform/admin/config-approval.ts#stored_free_sql#1":
    "__tests__/db/platform-config.db.test.ts",
  "platform/admin/hold-expiry.ts#stored_free_sql#1":
    "__tests__/db/proposal-store.db.test.ts",
  "platform/admin/hold-expiry.ts#stored_free_sql#2":
    "__tests__/db/proposal-store.db.test.ts",
  "platform/admin/hold-expiry.ts#stored_free_sql#3":
    "__tests__/db/proposal-store.db.test.ts",
  "platform/app-framework/postgres-state-store.ts#storedFreeJson#2":
    "__tests__/db/stored-free-text.db.test.ts",
  "platform/auth/audit-details.ts#storedFreeText#1":
    "__tests__/audit-details-schema.test.ts",
  "platform/auth/audit-details.ts#storedFreeJson#1":
    "__tests__/audit-details-schema.test.ts",
  "platform/rag/ingest.ts#storedFreeText#1": "platform/rag/__tests__/ingest.test.ts",
  "platform/tenancy/admin.ts#storedFreeText#1": "__tests__/funnel-before-cut.test.ts",
};

const read: ReadSource = (file) => {
  try {
    return readFileSync(join(ROOT, file), "utf8");
  } catch {
    return undefined;
  }
};

/** Every `[plant:table.column]` tag in the database suites and the kits they run. */
function plantedColumns(): Set<string> {
  const out = new Set<string>();
  for (const dir of ["__tests__/db", "__tests__/contract"])
    for (const f of readdirSync(join(ROOT, dir)).filter((x) => x.endsWith(".ts")))
      for (const m of readFileSync(join(ROOT, dir, f), "utf8").matchAll(
        /\[plant:([a-z_]+\.[a-z_]+)\]/g
      ))
        out.add(m[1]);
  return out;
}

describe("review M-3: a plant through every writer, a failing test for every funnel removed", () => {
  const files = sourceFiles().map((file) => ({ file, source: read(file)! }));
  const written = new Set<string>();
  for (const { file, source } of files)
    for (const s of writeSites(source, file, TABLES, read))
      if (s.exempt === undefined) for (const c of s.columns) written.add(c);

  it("plants an address through a real writer of every written column", () => {
    const planted = plantedColumns();
    expect([...written].filter((c) => !planted.has(c)).sort()).toEqual([]);
    expect([...planted].filter((c) => !REGISTER[c]).sort()).toEqual([]);
  });

  it("names every column with no writer as such in its reason", () => {
    const silent = Object.keys(REGISTER).filter((c) => !written.has(c));
    expect(
      silent.filter((c) => !/no writer|no longer written/i.test(REGISTER[c].why)).sort()
    ).toEqual([]);
  });

  it("fails a test when any one funnel call is removed", () => {
    const writers = files.filter(
      (f) => writeSites(f.source, f.file, TABLES, read).length > 0
    );
    const missed: string[] = [];
    for (const { file, source } of files) {
      if (file === "platform/auth/stored-free-text.ts") continue;
      for (const call of funnelCalls(source, file)) {
        const swapped: ReadSource = (f) => (f === file ? call.without : read(f));
        const tree = writers.map((w) => ({
          file: w.file,
          source: w.file === file ? call.without : w.source,
        }));
        if (!writers.some((w) => w.file === file))
          tree.push({ file, source: call.without });
        const seen =
          unfunnelledSites(tree, TABLES, swapped).length > 0 ||
          cutsBeforeFunnel(call.without, file).length > 0;
        if (!seen) missed.push(call.key);
      }
    }
    expect(missed.sort()).toEqual(Object.keys(CAUGHT_BY).sort());
    for (const test of Object.values(CAUGHT_BY))
      expect([test, read(test) !== undefined]).toEqual([test, true]);
  }, 120_000);

  it("[self-test] a removal no guard sees is reported; one the guard sees is not", () => {
    const tables = { notes: ["body"] };
    const src = `import { storedFreeText } from "@/platform/auth/stored-free-text";
q("update notes set body = $1", [storedFreeText(x)]);
const shown = storedFreeText(y);`;
    const calls = funnelCalls(src, "platform/x/w.ts");
    expect(calls.map((c) => c.key)).toEqual([
      "platform/x/w.ts#storedFreeText#1",
      "platform/x/w.ts#storedFreeText#2",
    ]);
    const found = calls.map(
      (c) =>
        unfunnelledSites(
          [{ file: "platform/x/w.ts", source: c.without }],
          tables,
          () => undefined
        ).length > 0
    );
    expect(found).toEqual([true, false]);
  });
});
