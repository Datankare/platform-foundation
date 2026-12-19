/**
 * __tests__/readiness-floor.test.ts — readiness counts the two-approver floor as the floor does
 * (TASK-232; reviews R6-A L-1, R6-B L-3)
 *
 * platform/admin/dual-control-readiness.ts checkDualControlReadiness: beside each dual-controlled
 * action's two eligible accounts, every active tenant the floor counts below two is named — by the
 * floor's own count (countedState, floorShortfall): an approval that expires is not counted, a
 * tenant with only members (served by no one) is weighed. A purge_user_data with two eligible
 * accounts, one of them by an entitlement that expires, is "ready" as a held action, and still
 * named as the floor's: the floor would refuse the other's going.
 *
 * hostile:role an approver by an entitlement that expires is eligible to approve, not counted
 * hostile:self n/a: readiness changes no account
 * hostile:store-down a read that fails makes readiness unknown, never ready
 * hostile:id-spelling a tenant's id in upper case is still named by its slug
 *
 * @not-guard: it reads the alert's and readiness's sources for their comments, and scans nothing.
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/platform/auth/platform-config", () => ({
  getConfigOrThrow: async () => [],
  getPermissionTier: async () => "safety",
}));
const mockMode: { mode: "single" | "shared"; tenantId?: string } = { mode: "single" };
jest.mock("@/platform/providers/environment-contract", () => ({
  ...jest.requireActual("@/platform/providers/environment-contract"),
  getTenancySettings: () => mockMode,
}));

const T = "0000000a-0000-4000-8000-00000000000A";
const C = "0000000c-0000-4000-8000-00000000000c";
type Row = {
  id: string;
  tenant_id: string;
  permissions: string[];
  floor_approver: boolean;
  floor_operator: boolean;
};
const mockDb: { staff: Row[]; active: string[]; fail: boolean; readings: string[] } = {
  staff: [],
  active: [],
  fail: false,
  readings: [],
};
jest.mock("@/platform/data", () => ({
  ...jest.requireActual("@/platform/data"),
  hasDatabase: () => true,
  withOwnerTx: async (_p: string, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      query: async (sql: string) => {
        if (mockDb.fail) throw new Error("users is unavailable");
        if (sql.includes("/* eligible-approvers */"))
          return {
            rows: mockDb.staff.map((r) => ({
              ...r,
              sub: `sub-${r.id}`,
              email: null,
              role_name: "x",
            })),
            rowCount: mockDb.staff.length,
          };
        if (sql.includes("erasure_floor_missing()"))
          return { rows: [{ missing: mockDb.readings }], rowCount: 1 };
        if (sql.includes("from tenants where status = 'active'"))
          return { rows: mockDb.active.map((id) => ({ id })), rowCount: 0 };
        if (sql.includes("slug from tenants"))
          return {
            rows: [
              { id: T, slug: "acme" },
              { id: C, slug: "members-only" },
            ],
            rowCount: 2,
          };
        return { rows: [], rowCount: 0 };
      },
    }),
}));

import { renderShown } from "@/platform/errors/shown-text";
import { FLOOR_READINGS_REFUSED } from "@/platform/admin/eligible-approvers";
import {
  FLOOR_ACTION,
  checkDualControlReadiness,
  type DualControlledAction,
} from "@/platform/admin/dual-control-readiness";

const PURGE: DualControlledAction = {
  action: "purge_user_data",
  permissions: ["admin_purge_user_data", "can_access_admin"],
  across: "tenant",
};
const APPROVES = ["admin_purge_user_data", "can_access_admin"];
const ALL = [...APPROVES, "platform_operate"];

beforeEach(() => {
  mockDb.fail = false;
  mockDb.readings = [];
  mockDb.staff = [];
  mockDb.active = [];
});

describe("readiness counts the two-approver floor as the floor does (R6-A L-1, R6-B L-3)", () => {
  it("two eligible to approve, one by an approval that expires: the held action ready, the floor named with one counted [hostile:role]", async () => {
    mockMode.mode = "single";
    mockMode.tenantId = T;
    mockDb.active = [T.toLowerCase()];
    mockDb.staff = [
      {
        id: "a",
        tenant_id: T.toLowerCase(),
        permissions: ALL,
        floor_approver: true,
        floor_operator: true,
      },
      // e approves until its entitlement ends: eligible to approve, not counted by the floor.
      {
        id: "e",
        tenant_id: T.toLowerCase(),
        permissions: APPROVES,
        floor_approver: false,
        floor_operator: false,
      },
    ];
    const r = await checkDualControlReadiness(async () => [PURGE]);
    expect(r.state).toBe("not_ready");
    // purge_user_data has its two; the floor is its own check, not ready, and the dual-control
    // line does not carry it.
    expect(renderShown(r.detail)).not.toMatch(/Fewer than two people/);
    expect(r.floor.state).toBe("not_ready");
    expect(r.unapprovable.filter((u) => u.action === "purge_user_data")).toEqual([]);
    expect(r.unapprovable.filter((u) => u.action === FLOOR_ACTION)).toEqual([
      { action: FLOOR_ACTION, permissions: APPROVES, tenant: "acme", eligible: 1 },
    ]);
  });

  it("two that last: the floor is not named", async () => {
    mockMode.mode = "single";
    mockMode.tenantId = T;
    mockDb.active = [T.toLowerCase()];
    mockDb.staff = [
      {
        id: "a",
        tenant_id: T.toLowerCase(),
        permissions: ALL,
        floor_approver: true,
        floor_operator: true,
      },
      {
        id: "b",
        tenant_id: T.toLowerCase(),
        permissions: APPROVES,
        floor_approver: true,
        floor_operator: false,
      },
    ];
    const r = await checkDualControlReadiness(async () => [PURGE]);
    expect(r.unapprovable.filter((u) => u.action === FLOOR_ACTION)).toEqual([]);
  });

  it("shared: a workspace with only members, one operator elsewhere — named, as the floor weighs it [hostile:id-spelling]", async () => {
    mockMode.mode = "shared";
    mockMode.tenantId = undefined;
    // T (named in upper case by the tenants read) has a and an operator o; C has no staff.
    mockDb.active = [T.toLowerCase(), C.toLowerCase()];
    mockDb.staff = [
      {
        id: "a",
        tenant_id: T.toLowerCase(),
        permissions: APPROVES,
        floor_approver: true,
        floor_operator: false,
      },
      {
        id: "o",
        tenant_id: T.toLowerCase(),
        permissions: ALL,
        floor_approver: true,
        floor_operator: true,
      },
    ];
    const r = await checkDualControlReadiness(async () => [PURGE]);
    expect(r.unapprovable.filter((u) => u.action === FLOOR_ACTION)).toEqual([
      {
        action: FLOOR_ACTION,
        permissions: APPROVES,
        tenant: "members-only",
        eligible: 1,
      },
    ]);
  });

  it("a read that fails: unknown, never ready [hostile:store-down]", async () => {
    mockMode.mode = "single";
    mockDb.fail = true;
    const r = await checkDualControlReadiness(async () => [PURGE]);
    expect(r.state).toBe("unknown");
    // The floor's own line in its own words, never dual control's (R8-B Nit-4).
    expect(renderShown(r.floor.detail)).toMatch(
      /^Who is counted toward the two-approver floor could not be read/
    );
  });

  it("the floor's line in its own words: two people counted, no end date — never the dual-control hand-over (R7-B L-1)", async () => {
    mockMode.mode = "shared";
    mockMode.tenantId = undefined;
    mockDb.active = [T.toLowerCase()];
    mockDb.staff = [
      {
        id: "a",
        tenant_id: T.toLowerCase(),
        permissions: ALL,
        floor_approver: true,
        floor_operator: true,
      },
      {
        id: "e",
        tenant_id: T.toLowerCase(),
        permissions: APPROVES,
        floor_approver: false,
        floor_operator: false,
      },
    ];
    const r = await checkDualControlReadiness(async () => [PURGE]);
    const text = renderShown(r.floor.detail);
    // And the dual-control line never carries the floor (it was one of its actions in round 7).
    expect(renderShown(r.detail)).not.toMatch(/two-approver floor|Fewer than two people/);
    expect(text).toMatch(
      /Fewer than two people are counted who can approve an erasure \(an approval with no end date\): tenant acme \(one counted\)\. Give the permission to approve erasures, by a role or an entitlement with no end date/
    );
    // The floor's sentence is its own: never the dual-control line's "requester" or hand-over.
    const floorPart = text.slice(text.indexOf("Fewer than two people are counted"));
    expect(floorPart).not.toMatch(
      /the requester could not be approved|Give a second person those/
    );
    expect(text).not.toMatch(/two-approver floor \(purge_user_data/);
  });

  it("077's readings not as 077 makes them: not ready, named, in the floor's words (R7-A L-2) [hostile:store-down]", async () => {
    mockMode.mode = "shared";
    mockMode.tenantId = undefined;
    mockDb.active = [T.toLowerCase()];
    // Two who hold everything for good: every held action and the floor are ready — so the
    // readings alone decide the state.
    mockDb.staff = [
      {
        id: "a",
        tenant_id: T.toLowerCase(),
        permissions: ["*"],
        floor_approver: true,
        floor_operator: true,
      },
      {
        id: "b",
        tenant_id: T.toLowerCase(),
        permissions: ["*"],
        floor_approver: true,
        floor_operator: true,
      },
    ];
    expect((await checkDualControlReadiness(async () => [PURGE])).state).toBe("ready");
    mockDb.readings = [
      "public.erasure_floor_counts(): its owner does not bypass row-level security",
    ];
    const r = await checkDualControlReadiness(async () => [PURGE]);
    expect(r.state).toBe("not_ready");
    expect(r.floor.state).toBe("not_ready");
    expect(renderShown(r.floor.detail)).toMatch(
      /^Migration 077's functions are not as it makes them \(public\.erasure_floor_counts\(\): its owner does not bypass row-level security\): who approves cannot be read/
    );
  });

  it("the comments say what the code does: 077's functions are asked by every staff read, in every mode — not only readings across workspaces (review R9-B Nit-1)", () => {
    const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
    for (const file of [
      "platform/admin/dual-control-readiness.ts",
      "platform/observability/alert.ts",
    ]) {
      const text = readFileSync(`${process.cwd()}/${file}`, "utf8").replace(
        /\n \* ?/g,
        " "
      );
      expect(text).not.toMatch(/readings across workspaces/);
      expect(text).toMatch(/077's functions not as (it|077) makes them/);
      expect(text).toContain("in every mode");
      expect(text).toContain("every change the floor guards is refused");
    }
  });

  it("077's functions not as it makes them, single-tenant: the same true words — nothing said of other workspaces, and what is refused is what the staff read refuses (R8-B L-1)", async () => {
    mockMode.mode = "single";
    mockMode.tenantId = T;
    mockDb.readings = [
      "public.erasure_floor_effective(): not as migration 077 makes it (definition, owner or grants)",
    ];
    const r = await checkDualControlReadiness(async () => [PURGE]);
    expect(r.floor.state).toBe("not_ready");
    expect(r.dualState).toBe("unknown");
    const text = renderShown(r.floor.detail);
    expect(text).toMatch(
      /^Migration 077's functions are not as it makes them \(public\.erasure_floor_effective\(\): .*\): who approves cannot be read, so until 077 is pasted again every change the two-approver floor guards is refused/
    );
    expect(text).not.toMatch(/across workspaces/);
    // The whole of what is refused, members' changes too (review R9-B L-1), every path the code
    // has (R10-B Nit-2: __tests__/floor-readings-refused.test.ts derives the list).
    expect(text).toContain(FLOOR_READINGS_REFUSED);
  });
});
