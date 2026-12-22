/**
 * __tests__/json-id-fields.test.ts — every key under which a writer stores an id in JSON is known
 * (platform TASK-231, review M-1)
 *
 * @guard a writer that stores an id-named key in JSON (a platform note's params, a SQL write's
 * jsonb_build_object) that is neither an account's id key (JSON_ACCOUNT_ID_KEYS: erased wherever it
 * is stored — every JSON column is claimed or listed without account ids, held to the schema by
 * __tests__/db/json-id-erasure.db.test.ts) nor another id's (JSON_OTHER_ID_KEYS), each with why
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { idKeysIn } from "./helpers/json-id-keys";
import { sourceFiles } from "./helpers/sql-writers";
import { JSON_ACCOUNT_ID_KEYS, JSON_OTHER_ID_KEYS } from "@/platform/auth/json-id-fields";

const ROOT = join(__dirname, "..");

describe("review M-1: the keys an id is stored under inside JSON", () => {
  const found = new Map<string, string[]>();
  for (const file of sourceFiles())
    for (const key of idKeysIn(readFileSync(join(ROOT, file), "utf8"), file))
      found.set(key, [...(found.get(key) ?? []), file]);

  it("every id-named key a writer stores is an account's or another id's, with why", () => {
    const unknown = [...found]
      .filter(([k]) => !(k in JSON_ACCOUNT_ID_KEYS) && !(k in JSON_OTHER_ID_KEYS))
      .map(([k, files]) => `${k} (${files.join(", ")})`);
    expect(unknown).toEqual([]);
    for (const why of [
      ...Object.values(JSON_ACCOUNT_ID_KEYS),
      ...Object.values(JSON_OTHER_ID_KEYS),
    ])
      expect(why.length).toBeGreaterThan(10);
    expect(
      Object.keys(JSON_ACCOUNT_ID_KEYS).filter((k) => k in JSON_OTHER_ID_KEYS)
    ).toEqual([]);
  });

  it("the scan sees the writers review M-1 named (it is not blind)", () => {
    expect(found.get("approvedBy")?.sort()).toEqual(
      expect.arrayContaining([
        "platform/admin/hold-expiry.ts",
        "platform/errors/recorded-text.ts",
      ])
    );
    expect(found.has("by")).toBe(true);
  });

  it("[self-test] a planted writer of an unknown id key is found, in params, shown() and SQL; others are not", () => {
    expect(
      idKeysIn(
        `const n = { key: "k", params: { reviewerId: x, note: "n", by: who.decidedBy } };
         shown("k", { owner: row.ownerId, count: 3 });
         q("update t set d = jsonb_build_object('grantedBy', $1::text, 'n', 2) where x");
         const other = { approverId: 1 };
         q("select jsonb_build_object('readerId', u.id) from t");`,
        "w.ts"
      )
    ).toEqual(["by", "grantedBy", "owner", "reviewerId"]);
  });
});
