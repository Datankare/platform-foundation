/**
 * __tests__/floor-readings-refused.test.ts — what a build without 077 refuses is the code's own
 * list, said whole wherever it is said (TASK-232, reviews R9-B L-1, R10-B Nit-2)
 *
 * @guard a caller of the floor's readings that FLOOR_READINGS_PATHS does not name, a path it names
 * that no caller has, or a text on what fails without 077 that does not say all of it
 *
 * While migration 077's functions are not as it makes them, every staff read refuses
 * (platform/admin/eligible-approvers.ts requireFloorReadings), so every path that reads staff — the
 * two-approver floor's guard and its lock order, the preview, dual control's eligibility and
 * readiness — is refused. Round 10's texts left out the reviewer's overturn that restores a
 * restriction (review R10-B Nit-2), because the list was written by hand. Here the list is found:
 * every reference, in the production sources, to a function that reads staff through the floor
 * (FLOOR_READERS) is placed in its enclosing named function, and each must be in CALLERS with the
 * path it is — a new caller fails until it is placed, and a path no caller has any more fails too.
 * Then every text that says what fails without 077 must hold FLOOR_READINGS_REFUSED, the one
 * sentence built from the list: the alert and the error (the constant itself), the readiness line,
 * 077's header, the migration guide's 077 paragraph and TASK-232's design check. The owner
 * procedure (§2) is held by procedure-check against 077's header; Playform's promotion guide by its
 * own test (playform-runbook-order).
 *
 * hostile:role n/a: no route is called
 * hostile:self n/a: no account is read
 * hostile:store-down n/a: no store; the source is read
 * hostile:id-spelling n/a: no id is compared
 */

import * as ts from "typescript";
import { productionSources, read } from "./helpers/route-policy";
import {
  FLOOR_READINGS_PATHS,
  FLOOR_READINGS_READINESS,
  FLOOR_READINGS_REFUSED,
} from "@/platform/admin/eligible-approvers";

/** The functions that read staff through the floor's readings (each calls requireFloorReadings). */
const FLOOR_READERS = [
  "keepApproverFloor",
  "withFloorOrder",
  "previewApproverFloor",
  "underApproverFloor",
  "staffIn",
  "staffOfTenant",
  "staffOfDeployment",
  "requireFloorReadings",
  "floorReadingsMissing",
] as const;

/** The floor's own module: every reference inside it is the floor itself, not a path. */
const FLOOR_MODULE = "platform/admin/erasure-approvers.ts";

/** Which path each caller is: an entry of FLOOR_READINGS_PATHS, or readiness. */
type Path = (typeof FLOOR_READINGS_PATHS)[number] | typeof FLOOR_READINGS_READINESS;
const [
  DELETION,
  ROLE,
  SUSPENSION,
  OVERTURN,
  ENTITLEMENT,
  CATALOG,
  TENANT,
  ERASURE,
  DUAL,
] = FLOOR_READINGS_PATHS;

/** Every caller of a floor reader, as `file:function`, and the path it is. */
const CALLERS: Readonly<Record<string, Path>> = {
  "app/api/account/delete/route.ts:POST": DELETION,
  "platform/auth/gdpr-deletion.ts:softDeleteUser": ERASURE,
  "app/api/admin/ai/handlers/purge.ts:handlePurgeUserData": ERASURE,
  "platform/auth/role-assignment.ts:assignUserRole": ROLE,
  "platform/auth/role-assignment.ts:assignLocked": ROLE,
  "platform/tenancy/admin.ts:makeTenantAdmin": ROLE,
  "platform/moderation/sentinel.ts:updateUserStatus": SUSPENSION,
  "platform/auth/email-verification.ts:recordAddress": SUSPENSION,
  "platform/moderation/review-service.ts:restoreAccountStatus": OVERTURN,
  "platform/auth/entitlements.ts:grantEntitlement": ENTITLEMENT,
  "platform/auth/entitlements.ts:revokeEntitlement": ENTITLEMENT,
  "app/api/admin/ai/handlers/roles.ts:handleDeleteRole": CATALOG,
  "app/api/admin/ai/handlers/roles.ts:handleAssignPermissions": CATALOG,
  "app/api/admin/ai/handlers/entitlements.ts:handleSetEntitlementGroupActive": CATALOG,
  "app/api/admin/entitlements/route.ts:PATCH": CATALOG,
  "platform/tenancy/admin.ts:atTheFloor": TENANT,
  "platform/tenancy/admin.ts:decideTenantDeletion": TENANT,
  "platform/admin/eligible-approvers.ts:noApproverRefusal": DUAL,
  "platform/admin/dual-control-readiness.ts:checkDualControlReadiness":
    FLOOR_READINGS_READINESS,
};

/**
 * The name of the outermost named function around `node` — a declaration, a method, a named
 * function expression or `const f = () => …` — so a local helper is placed in the function it
 * serves (the path), not by its own name.
 */
function enclosingName(node: ts.Node): string | null {
  let name: string | null = null;
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (
      (ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isMethodDeclaration(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    )
      name = n.name.text;
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    )
      name = n.name.text;
  }
  return name;
}

/**
 * Every reference to a floor reader in `files` (a call, or the function passed as a value), as
 * `file:function` — outside the floor's own module and outside the readers' own definitions.
 */
export function floorCallers(files: readonly { path: string; text: string }[]): string[] {
  const readers = new Set<string>(FLOOR_READERS);
  const found = new Set<string>();
  for (const { path, text } of files) {
    if (path === FLOOR_MODULE || !FLOOR_READERS.some((r) => text.includes(r))) continue;
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && readers.has(n.text)) {
        const p = n.parent;
        const declaration =
          ts.isImportSpecifier(p) ||
          ts.isExportSpecifier(p) ||
          ((ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p)) && p.name === n);
        if (!declaration) {
          const where = enclosingName(n);
          if (where === null || (!readers.has(where) && where !== "readStaff"))
            found.add(`${path}:${where ?? "(top level)"}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...found].sort();
}

/** A text with its comment leads and line breaks taken out: one line of words. */
const flat = (text: string): string =>
  text
    .replace(/^\s*(?:--|\/\/|\*|#)\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim();

describe("what a build without 077 refuses: the code's list, said whole (R9-B L-1, R10-B Nit-2)", () => {
  const sources = () => productionSources().map((p) => ({ path: p, text: read(p) }));

  it("every caller of the floor's readings is a path the list names — no more, no fewer", () => {
    expect(floorCallers(sources())).toEqual(Object.keys(CALLERS).sort());
  });

  it("every path the list names has a caller", () => {
    const used = new Set<string>(Object.values(CALLERS));
    for (const path of [...FLOOR_READINGS_PATHS, FLOOR_READINGS_READINESS])
      expect([path, used.has(path)]).toEqual([path, true]);
  });

  it("the one sentence holds every path, members' own changes first", () => {
    expect(FLOOR_READINGS_REFUSED).toMatch(
      /^every change the two-approver floor guards is refused, members' too, nothing written: /
    );
    for (const path of FLOOR_READINGS_PATHS)
      expect(FLOOR_READINGS_REFUSED).toContain(path);
    expect(FLOOR_READINGS_REFUSED).toContain(FLOOR_READINGS_READINESS);
  });

  it("each text that says what fails without 077 says the sentence whole: readiness, 077's header, the guide, TASK-232", () => {
    const en = JSON.parse(read("messages/en.json")) as {
      screens: { readiness: { floor_readings: string } };
    };
    const header = read(
      "supabase/migrations/077_account_deletion_request_action.sql"
    ).split("\ndo $")[0];
    const guide = read("docs/MIGRATION_v5_to_v6.md");
    const at = guide.indexOf("#### 077");
    const tasks = read("docs/TASKS.md");
    const dependencies = tasks.slice(
      tasks.indexOf("- **Dependencies down:** without 077")
    );
    const texts: Record<string, string> = {
      readiness: en.screens.readiness.floor_readings,
      "077's header": header ?? "",
      "the guide's 077": guide.slice(at, guide.indexOf("**Step 0", at)),
      "TASK-232's dependencies down": dependencies.slice(
        0,
        dependencies.indexOf("\n- **")
      ),
    };
    for (const [name, text] of Object.entries(texts))
      expect([name, flat(text).includes(FLOOR_READINGS_REFUSED)]).toEqual([name, true]);
  });

  it("[self-test] a new caller of the floor's guard, placed nowhere, is found", () => {
    const planted = {
      path: "platform/moderation/new-consequence.ts",
      text: [
        'import { keepApproverFloor } from "@/platform/admin/erasure-approvers";',
        "export async function muteAccount(tx: never, id: string) {",
        '  return keepApproverFloor(tx, { affected: [id], how: "leaves" }, async () => 1);',
        "}",
      ].join("\n"),
    };
    expect(floorCallers([planted])).toEqual([
      "platform/moderation/new-consequence.ts:muteAccount",
    ]);
    expect(floorCallers([...sources(), planted])).not.toEqual(
      Object.keys(CALLERS).sort()
    );
  });

  it("[self-test] a reader passed as a value is found; its import and the floor's module are not", () => {
    const planted = {
      path: "platform/admin/new-check.ts",
      text: [
        'import { staffOfTenant } from "@/platform/admin/eligible-approvers";',
        "export const whoApproves = () => Promise.resolve().then(staffOfTenant);",
      ].join("\n"),
    };
    expect(floorCallers([planted])).toEqual(["platform/admin/new-check.ts:whoApproves"]);
    expect(
      floorCallers([{ path: FLOOR_MODULE, text: "export const x = () => staffIn(tx);" }])
    ).toEqual([]);
  });

  it("[self-test] round 10's sentence, without the reviewer's overturn, is not the whole of it", () => {
    const round10 =
      "every change the two-approver floor guards is refused, members' too — every account's own deletion (each answers 503, password and single sign-on alike), role change, suspension and ban (the moderation agent's included), entitlement grant and revocation, role, permission and entitlement-group change, tenant suspension and deletion, and erasure — and so is every dual-controlled request";
    expect(flat(round10).includes(FLOOR_READINGS_REFUSED)).toBe(false);
    expect(round10).not.toContain(OVERTURN);
  });
});
