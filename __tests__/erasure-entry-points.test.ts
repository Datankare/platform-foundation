/**
 * __tests__/erasure-entry-points.test.ts — every erasure goes through one function (platform
 * TASK-231, ADR-060 E1)
 *
 * @guard a production caller of the erasure's internal stages (softDeleteUser, hardPurgeUser)
 * outside platform/auth/gdpr-deletion.ts, or an entry point that no longer calls eraseAccount
 *
 * The five entry points (INVENTORY A1: the account's own deletion, the admin erasure's pipeline —
 * which the command bar's purge runs too —, a child's consent expiry; the SSO request records only,
 * and staff then use the admin erasure) and the job's resume all call `eraseAccount`; the two
 * stages are internal to it. Every call expression in platform/, lib/, app/, components/ and
 * scripts/ is read (a comment naming them does not count); a new caller fails here.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { callsIn, sourceFiles } from "./helpers/sql-writers";

const ROOT = join(__dirname, "..");
const INTERNAL = ["softDeleteUser", "hardPurgeUser"];
const HOME = "platform/auth/gdpr-deletion.ts";

/** Each file outside HOME that calls an internal stage, with the stage. */
export function internalCallers(
  files: ReadonlyArray<{ file: string; source: string }>
): string[] {
  const out: string[] = [];
  for (const { file, source } of files) {
    if (file === HOME) continue;
    for (const fn of INTERNAL) if (callsIn(source, file, fn)) out.push(`${file}: ${fn}`);
  }
  return out.sort();
}

const files = () =>
  sourceFiles().map((file) => ({ file, source: readFileSync(join(ROOT, file), "utf8") }));

describe("ADR-060 E1: one erasure for every entry point", () => {
  it("no production file but gdpr-deletion.ts calls softDeleteUser or hardPurgeUser", () => {
    expect(internalCallers(files())).toEqual([]);
  });

  it.each([
    ["app/api/account/delete/route.ts", "the account's own deletion"],
    ["platform/gdpr/account-erasure.ts", "the admin erasure and the command bar's purge"],
    ["platform/auth/coppa.ts", "a child's consent expiry"],
    [HOME, "the job's resume and the reconcile (resumeErasures)"],
  ])("%s (%s) calls eraseAccount", (file) => {
    const source = readFileSync(join(ROOT, file), "utf8");
    expect(callsIn(source, file, "eraseAccount")).toBe(true);
  });

  it("the admin erasure and the command bar's purge both reach the pipeline that erases", () => {
    const purge = readFileSync(join(ROOT, "app/api/admin/ai/handlers/purge.ts"), "utf8");
    expect(callsIn(purge, "purge.ts", "createPlatformPurgePipeline")).toBe(true);
  });

  it("[self-test] a planted caller is found; a comment and the home file are not", () => {
    const planted = `import { softDeleteUser } from "@/platform/auth/gdpr-deletion";\nexport const f = () => softDeleteUser("u", "a");`;
    const comment = `// softDeleteUser(u) is internal\nexport const g = 1;`;
    const viaObject = `import * as g from "@/platform/auth/gdpr-deletion";\nexport const f = () => g.hardPurgeUser("u");`;
    expect(
      internalCallers([
        { file: "platform/x/a.ts", source: planted },
        { file: "platform/x/b.ts", source: comment },
        { file: "platform/x/c.ts", source: viaObject },
        { file: HOME, source: planted },
      ])
    ).toEqual(["platform/x/a.ts: softDeleteUser", "platform/x/c.ts: hardPurgeUser"]);
  });
});
