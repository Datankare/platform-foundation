/**
 * __tests__/approver-floor.test.ts — the two-approver floor's one guard, statement by statement
 * (TASK-232; the owner's decision of 2026-11-21; reviews R3-B M-1, L-1, L-2, N-2, R3-A L-1–L-3)
 *
 * platform/admin/erasure-approvers.ts keepApproverFloor on a scripted transaction: a change that
 * touches no approver runs with no lock; one that does takes the floor's lock (per tenant, its key
 * lower-cased; one key for a shared deployment) before reading again, decides a "leaves" change
 * before its write and a "changes" change after it (undone by a savepoint on a refusal); a shared
 * deployment's other tenants are read on the owner connection under the lock — their operators
 * count; ONE count before and after (active tenants only, every active tenant weighed — those with
 * no staff too); a leaving member is read again with its row locked (promoted meanwhile: the
 * floor's lock after all); withFloorOrder keeps the floor's lock before row locks (reviews R4-A
 * M-2, L-1, L-3, Nit-3, Nit-6, R4-B M-2, L-1, L-2). The same rules on Postgres, with every path and
 * the races: __tests__/db/approver-floor.db.test.ts.
 *
 * @not-guard: it reads platform/admin/erasure-approvers.ts once, to prove the floor opens no
 *   transaction of its own (R7-A Nit-1, R7-B L-2), and scans nothing else.
 *
 * hostile:role a member's change takes no lock; an operator elsewhere counts, a non-operator
 *   elsewhere does not
 * hostile:self the leaving account never counts among those left
 * hostile:store-down a read that fails throws (the caller fails closed): nothing written
 * hostile:id-spelling a tenant id or account id in another case is the same one
 */

const mockTenant: { ctx?: { tenantId: string; mode: "single" | "shared" } } = {};
jest.mock("@/platform/tenancy/context", () => ({
  ...jest.requireActual("@/platform/tenancy/context"),
  peekTenant: () => mockTenant.ctx,
}));
/**
 * What 077's functions answer on the transaction itself (a shared deployment's other tenants): the
 * staff and active tenants they count from — answered as counts only, per other active tenant
 * (R8: no account crosses tenants) — and what erasure_floor_missing() names.
 */
const across: { staff: StaffAccount[]; active: string[]; missing: string[] } = {
  staff: [],
  active: [],
  missing: [],
};
const mockAlert = jest.fn();
jest.mock("@/platform/observability/alert", () => ({
  raiseAlert: (...a: unknown[]) => mockAlert(...a),
}));

import {
  APPROVER_FLOOR,
  withFloorOrder,
  ApproverFloorRefused,
  approversOf,
  floorBreach,
  floorLockKey,
  FloorReadingsMissing,
  floorShortfall,
  floorState,
  keepApproverFloor,
  previewApproverFloor,
  resetFloorReadingsAlert,
  without,
} from "@/platform/admin/erasure-approvers";
import {
  FLOOR_READINGS_REFUSED,
  type StaffAccount,
} from "@/platform/admin/eligible-approvers";

const T1 = "00000000-0000-4000-8000-0000000000A1";
const T2 = "00000000-0000-4000-8000-0000000000a2";

const person = (
  id: string,
  tenant = T1,
  permissions: string[] = ["admin_purge_user_data", "can_access_admin"]
): StaffAccount => ({
  userId: id,
  sub: `sub-${id}`,
  tenantId: tenant,
  email: null,
  roleName: "safety_approver",
  permissions,
  // What 077's erasure_floor_lasting() answers for these permissions held with no end date (the
  // staff read's flags; the rule itself is proved on Postgres, migration-077.db.test.ts).
  floor: {
    approver:
      permissions.includes("*") ||
      (permissions.includes("admin_purge_user_data") &&
        permissions.includes("can_access_admin")),
    operator: permissions.includes("*") || permissions.includes("platform_operate"),
  },
});
const operator = (id: string, tenant = T2) => person(id, tenant, ["*"]);
const row = (s: StaffAccount) => ({
  id: s.userId,
  tenant_id: s.tenantId,
  sub: s.sub,
  email: s.email,
  role_name: s.roleName,
  permissions: s.permissions,
  floor_approver: s.floor?.approver,
  floor_operator: s.floor?.operator,
});
/** An approver whose approval rests on an entitlement that expires (R6): approves, not counted. */
const expiring = (id: string, tenant = T1): StaffAccount => ({
  ...person(id, tenant),
  floor: { approver: false, operator: false },
});

/** A statement as the tests list it. */
function said(sql: string, values?: unknown[]): string {
  const s = sql.replace(/\s+/g, " ").trim();
  if (s.startsWith("/* eligible-approvers */")) return "staff";
  if (s.startsWith("/* approver-floor */"))
    return s.includes("for share") ? "share accounts" : "lock accounts";
  if (s.startsWith("select pg_advisory_xact_lock")) return `lock ${String(values?.[0])}`;
  if (s.includes("from pg_locks")) return "holds the floor's lock?";
  if (s.includes("from tenants where status = 'active'")) return "active tenants";
  if (s.includes("erasure_floor_missing()")) return "across missing";
  if (s.includes("erasure_floor_counts()")) return "across counts";
  if (s.includes("erasure_floor_settle()")) return "across settle";
  return s;
}

/**
 * A scripted transaction: who approves comes from `before` until the write, `after` after it (or
 * from `reads`, one list per staff read, when given). `active`: the active tenants an owner
 * transaction sees. `held`: the answer to "does this transaction hold the floor's lock?".
 */
function scripted(
  before: StaffAccount[],
  after: StaffAccount[] = before,
  options: {
    readonly reads?: StaffAccount[][];
    readonly active?: string[];
    readonly held?: boolean;
  } = {}
) {
  const sent: string[] = [];
  let written = false;
  let reads = 0;
  const tx = {
    query: jest.fn(async (sql: string, values?: unknown[]) => {
      const what = said(sql, values);
      sent.push(what);
      if (what === "staff") {
        const staff = options.reads
          ? options.reads[Math.min(reads, options.reads.length - 1)]
          : written
            ? after
            : before;
        reads++;
        return { rows: staff.map(row), rowCount: 0 };
      }
      if (what === "across missing")
        return { rows: [{ missing: across.missing }], rowCount: 1 };
      if (what === "across counts") {
        // Per active tenant other than the caller's: its lasting approvers and operators, counted.
        const me = mockTenant.ctx?.tenantId.toLowerCase();
        const counted = floorState(across.staff).approvers;
        return {
          rows: across.active
            .map((t) => t.toLowerCase())
            .filter((t) => t !== me)
            .map((t) => ({
              tenant_id: t,
              approvers: counted.filter((a) => a.tenantId === t).length,
              operators: counted.filter((a) => a.tenantId === t && a.operator).length,
            })),
          rowCount: 0,
        };
      }
      if (what === "across settle") return { rows: [{ held: 0 }], rowCount: 1 };
      if (what === "active tenants")
        return { rows: (options.active ?? [T1, T2]).map((id) => ({ id })), rowCount: 0 };
      if (what === "holds the floor's lock?")
        return {
          // Once taken, the floor's lock is held to the end (a savepoint rolled back keeps it).
          rows: [
            { held: options.held ?? sent.some((x) => x.startsWith("lock erasure")) },
          ],
          rowCount: 1,
        };
      return { rows: [], rowCount: 0 };
    }),
  };
  const write = jest.fn(async () => {
    written = true;
    sent.push("write");
    return "done";
  });
  return { tx, sent, write };
}

beforeEach(() => {
  mockTenant.ctx = { tenantId: T1, mode: "single" };
  across.staff = [];
  across.active = [T1, T2];
  across.missing = [];
  mockAlert.mockClear();
  resetFloorReadingsAlert();
});

describe("the rule (pure)", () => {
  it("fewer than two, and fewer than before, is a breach; already below two and not lower is not", () => {
    const two = floorState([person("a"), person("b")]);
    expect(floorBreach(two, floorState([person("a")]).approvers, false)).toMatchObject({
      left: 1,
      counted: "tenant",
    });
    expect(floorBreach(two, [], false)).toMatchObject({ left: 0 });
    const one = floorState([person("a")]);
    expect(floorBreach(one, one.approvers, false)).toBeNull();
    expect(APPROVER_FLOOR).toBe(2);
  });

  it("shared: another tenant's operators count for this one; a non-operator elsewhere does not (R3-A L-1) [hostile:role]", () => {
    const state = floorState([person("a"), operator("x"), person("y", T2)]);
    expect(approversOf(state.approvers, T1, true)).toEqual({ count: 2, operators: 1 });
    expect(approversOf(state.approvers, T1, false)).toEqual({ count: 1, operators: 0 });
    // a leaving: T1 keeps only the operator elsewhere.
    const after = floorState([operator("x"), person("y", T2)]).approvers;
    expect(floorBreach(state, after, true)).toMatchObject({
      tenantId: T1.toLowerCase(),
      left: 1,
      counted: "with_operators",
    });
  });

  it("a tenant being deleted is not weighed; the request's own tenant is reported first", () => {
    const state = floorState([
      person("a"),
      person("b"),
      person("c", T2),
      person("d", T2),
    ]);
    const after = floorState([person("a"), person("c", T2)]).approvers;
    expect(floorBreach(state, after, false, { prefer: T2 })?.tenantId).toBe(
      T2.toLowerCase()
    );
    expect(
      floorBreach(state, after, false, { ignore: [T1, T2.toUpperCase()] })
    ).toBeNull();
  });

  it("the lock key: the tenant's, lower-cased; one for a shared deployment (R3-B N-2) [hostile:id-spelling]", () => {
    expect(floorLockKey(false)).toBe(`erasure_approvers:${T1.toLowerCase()}`);
    expect(floorLockKey(true)).toBe("erasure_approvers:deployment");
    // No tenant to name: refused, never one key shared by every unknown tenant.
    mockTenant.ctx = { tenantId: "", mode: "single" };
    expect(() => floorLockKey(false)).toThrow("approver floor: no tenant to lock");
  });
});

describe("keepApproverFloor", () => {
  it("a member leaving: no floor lock — read again with its row locked, then written [hostile:role]", async () => {
    const { tx, sent, write } = scripted([person("a"), person("b")]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["m"], how: "leaves" }, write)
    ).resolves.toBe("done");
    expect(sent).toEqual([
      "across missing",
      "staff",
      "savepoint approver_floor_leaving",
      "lock accounts",
      "across missing",
      "staff",
      "release savepoint approver_floor_leaving",
      "write",
    ]);
  });

  it("a member promoted while it leaves (R4-A L-1): its row let go, the floor's lock taken, refused at two", async () => {
    const two = [person("a"), person("m")];
    // First read: m is a member; with its row locked: an approver (the promotion committed).
    const { tx, sent, write } = scripted([], [], {
      reads: [[person("a")], two, two],
    });
    await expect(
      keepApproverFloor(tx as never, { affected: ["m"], how: "leaves" }, write)
    ).rejects.toMatchObject({ left: 1 });
    expect(write).not.toHaveBeenCalled();
    expect(sent).toEqual([
      "across missing",
      "staff",
      "savepoint approver_floor_leaving",
      "lock accounts",
      "across missing",
      "staff",
      "rollback to savepoint approver_floor_leaving",
      `lock erasure_approvers:${T1.toLowerCase()}`,
      "across missing",
      "staff",
      "share accounts",
      "across missing",
      "staff",
    ]);
  });

  it("a member's change of holdings: no lock, written, nothing more [hostile:role]", async () => {
    const { tx, sent, write } = scripted([person("a"), person("b")]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["m"], how: "changes" }, write)
    ).resolves.toBe("done");
    expect(sent).toEqual(["across missing", "staff", "write"]);
  });

  it("an approver leaving, three of them: the lock, read again, then written", async () => {
    const { tx, sent, write } = scripted([person("a"), person("b"), person("c")]);
    await keepApproverFloor(
      tx as never,
      { affected: ["A".toLowerCase()], how: "leaves" },
      write
    );
    expect(sent).toEqual([
      "across missing",
      "staff",
      `lock erasure_approvers:${T1.toLowerCase()}`,
      "across missing",
      "staff",
      // Every account counted, settled (its row held for share), then read again (R6).
      "share accounts",
      "across missing",
      "staff",
      "write",
    ]);
  });

  it("an approver leaving, two of them: refused before the write (named by its subject) [hostile:self]", async () => {
    const { tx, sent, write } = scripted([person("a"), person("b")]);
    await expect(
      keepApproverFloor(
        tx as never,
        { affected: ["SUB-A".toLowerCase()], how: "leaves" },
        write
      )
    ).rejects.toBeInstanceOf(ApproverFloorRefused);
    expect(write).not.toHaveBeenCalled();
    expect(sent).toEqual([
      "across missing",
      "staff",
      `lock erasure_approvers:${T1.toLowerCase()}`,
      "across missing",
      "staff",
      "share accounts",
      "across missing",
      "staff",
    ]);
  });

  it("decided on the read under the lock, never on the first (another approver left meanwhile)", async () => {
    let reads = 0;
    const three = [person("a"), person("b"), person("c")];
    const two = [person("a"), person("b")];
    const tx = {
      query: jest.fn(async (sql: string) =>
        sql.includes("/* eligible-approvers */")
          ? { rows: (reads++ === 0 ? three : two).map(row), rowCount: 0 }
          : { rows: [], rowCount: 0 }
      ),
    };
    const write = jest.fn(async () => "done");
    await expect(
      keepApproverFloor(tx as never, { affected: ["a"], how: "leaves" }, write)
    ).rejects.toMatchObject({ left: 1 });
    expect(write).not.toHaveBeenCalled();
  });

  it("a change of what an approver holds: written under a savepoint, read again, undone on a refusal", async () => {
    const { tx, sent, write } = scripted([person("a"), person("b")], [person("a")]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["b"], how: "changes" }, write)
    ).rejects.toMatchObject({ left: 1 });
    expect(sent).toEqual([
      "across missing",
      "staff",
      `lock erasure_approvers:${T1.toLowerCase()}`,
      "across missing",
      "staff",
      "share accounts",
      "across missing",
      "staff",
      "savepoint approver_floor",
      "write",
      "across missing",
      "staff",
      "share accounts",
      "across missing",
      "staff",
      "rollback to savepoint approver_floor",
    ]);
  });

  it("a change that keeps the floor: released, its result returned", async () => {
    const { tx, sent, write } = scripted(
      [person("a"), person("b"), person("c")],
      [person("a"), person("b")]
    );
    await expect(
      keepApproverFloor(tx as never, { affected: ["c"], how: "changes" }, write)
    ).resolves.toBe("done");
    expect(sent.at(-1)).toBe("release savepoint approver_floor");
  });

  it("a catalog change takes the floor's lock first, even with no approver yet: it can make one (R6)", async () => {
    const { tx, sent, write } = scripted([person("m", T1, ["can_access_admin"])]);
    await keepApproverFloor(
      tx as never,
      { affected: "all", how: "changes", scope: "deployment" },
      write
    );
    expect(sent.indexOf(`lock erasure_approvers:${T1.toLowerCase()}`)).toBeGreaterThan(
      -1
    );
    expect(sent.indexOf(`lock erasure_approvers:${T1.toLowerCase()}`)).toBeLessThan(
      sent.indexOf("write")
    );
  });

  it("an approver whose approval expires is not counted: the other's going is refused (R6)", async () => {
    // a holds it for good; e by an entitlement that expires. a leaving would leave no one lasting.
    const { tx, write } = scripted([person("a"), expiring("e")]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["a"], how: "leaves" }, write)
    ).rejects.toMatchObject({ left: 0 });
    expect(write).not.toHaveBeenCalled();
  });

  it("an entitlement that expires does not lift a tenant to two (R6)", () => {
    const state = floorState([person("a"), expiring("e")]);
    expect(approversOf(state.approvers, T1, false).count).toBe(1);
    // e leaving changes nothing the floor counts: never refused for it.
    expect(floorBreach(state, without(state.approvers, ["e"]), false)).toBeNull();
  });

  it("a catalog change is decided on the owner connection only: tenant scope is refused", async () => {
    const { tx, write } = scripted([person("a"), person("b")]);
    await expect(
      keepApproverFloor(tx as never, { affected: "all", how: "changes" }, write)
    ).rejects.toThrow('a catalog change is decided with scope "deployment"');
    expect(write).not.toHaveBeenCalled();
  });

  it("a read that fails throws: nothing written [hostile:store-down]", async () => {
    const tx = {
      query: jest.fn(async () => Promise.reject(new Error("users unavailable"))),
    };
    const write = jest.fn();
    await expect(
      keepApproverFloor(tx as never, { affected: ["a"], how: "leaves" }, write)
    ).rejects.toThrow("users unavailable");
    expect(write).not.toHaveBeenCalled();
  });
});

describe("a shared deployment (R3-B M-1, R3-A L-1, L-2)", () => {
  beforeEach(() => {
    mockTenant.ctx = { tenantId: T2, mode: "shared" };
  });

  /** 077's functions on the transaction itself: `others`' staff, T1 and T2 active. */
  function ownerAnswers(others: StaffAccount[]) {
    across.staff = others;
    across.active = [T1, T2];
  }

  it("an operator leaving its own tenant (three approvers) is refused for the tenant that counts it, under ONE deployment lock", async () => {
    ownerAnswers([person("a", T1)]);
    const own = [operator("x"), person("b1", T2), person("b2", T2)];
    const { tx, sent, write } = scripted(own);
    await expect(
      keepApproverFloor(tx as never, { affected: ["x"], how: "leaves" }, write)
    ).rejects.toMatchObject({
      tenantId: T1.toLowerCase(),
      left: 1,
      counted: "tenant",
      // Not x's own workspace (T2): said as another's (R4-A Nit-3, R4-B N-5).
      workspace: "another",
    });
    expect(sent).toContain("lock erasure_approvers:deployment");
    expect(write).not.toHaveBeenCalled();
  });

  it("an approver here, with an operator of another tenant counted: not refused (the operator re-read under the lock)", async () => {
    ownerAnswers([operator("x", T1)]);
    const { tx, sent, write } = scripted([person("a", T2), person("b", T2)]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["a"], how: "leaves" }, write)
    ).resolves.toBe("done");
    // The first read is this tenant's alone (a, an approver, is its own); under the lock the other
    // tenants are read on THIS transaction — read, their counted rows settled (held for share),
    // read again (R3-A L-1, R4-A Nit-6, R6; one connection: R7).
    // Settled, then counted: once (R8-A M-1 — never count, settle, count).
    expect(sent.filter((x) => x === "across counts")).toHaveLength(1);
    expect(sent).toContain("across settle");
    // Counts only: no other tenant's account is ever asked for (R7-A M-1).
    expect(sent.some((x) => /erasure_floor_(?:staff|tenants)/.test(x))).toBe(false);
  });

  it("a suspended or deleted tenant's operators do not count: they cannot act [hostile:role]", async () => {
    const T3 = "00000000-0000-4000-8000-0000000000a3";
    // x is an operator of T3, which is not active (077's function leaves it out; the db test proves
    // the function: approver-floor.db.test.ts).
    across.staff = [operator("x", T3)];
    across.active = [T1, T2];
    const { tx, write } = scripted([person("a", T2), person("b", T2)]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["a"], how: "leaves" }, write)
    ).rejects.toMatchObject({ left: 1, counted: "tenant" });
  });

  it("a catalog change as its callers make it (owner transaction, scope deployment): a suspended tenant's operators count neither before nor after (R4-A M-2, R4-B M-2) [hostile:role]", async () => {
    const T3 = "00000000-0000-4000-8000-0000000000a3";
    // T1: a1 (its role loses the erasure's permission) and x, an operator of active T2: 2. T3 is
    // suspended, its operators s1 and s2 cannot act.
    const before = [
      person("a1", T1),
      operator("x", T2),
      operator("s1", T3),
      operator("s2", T3),
    ];
    const after = [operator("x", T2), operator("s1", T3), operator("s2", T3)];
    const { tx, sent, write } = scripted(before, after, { active: [T1, T2] });
    await expect(
      keepApproverFloor(
        tx as never,
        { affected: "all", how: "changes", scope: "deployment" },
        write
      )
    ).rejects.toMatchObject({ tenantId: T1.toLowerCase(), left: 1 });
    expect(sent).toContain("rollback to savepoint approver_floor");
    // Every read of who approves came with the active tenants: before and after alike.
    expect(sent.filter((x) => x === "active tenants").length).toBe(
      sent.filter((x) => x === "staff").length
    );
    expect(sent).not.toContain("across counts");
  });

  it("a workspace with no staff of its own is weighed: its operators elsewhere are all it has (R4-B L-1)", async () => {
    const C = "00000000-0000-4000-8000-0000000000c1";
    // Operators x and y and approver z, all of T2; C (active) has only members, none of them staff.
    const before = [operator("x", T2), operator("y", T2), person("z", T2)];
    const after = [operator("y", T2), person("z", T2)];
    const { tx, write } = scripted(before, after, { active: [T2, C] });
    await expect(
      keepApproverFloor(
        tx as never,
        { affected: ["x"], how: "changes", scope: "deployment" },
        write
      )
    ).rejects.toMatchObject({
      tenantId: C.toLowerCase(),
      left: 1,
      counted: "with_operators",
      workspace: "another",
    });
  });

  it("an operator whose platform_operate expires is not counted by any other tenant (R6-A M-3) [hostile:role]", () => {
    // o1 approves by role, but operates only by an entitlement that expires; o2 operates for good.
    const o1: StaffAccount = {
      ...operator("o1", T1),
      floor: { approver: true, operator: false },
    };
    const state = floorState([o1, operator("o2", T1)], [T1, T2]);
    // T2 has no staff: o2 alone counts for it.
    expect(approversOf(state.approvers, T2, true)).toEqual({ count: 1, operators: 1 });
  });

  it("a staff reading without the floor's flags is refused, never guessed from its permissions (R6-A Nit-1, R8-A M-2) [hostile:store-down]", () => {
    const bare: StaffAccount = { ...person("a"), floor: undefined };
    expect(() => floorState([bare])).toThrow(
      "approver floor: a staff reading without the floor's flags"
    );
  });

  it("readiness's count is the floor's: every weighed tenant below two, those with no staff included (R6-A L-1, R6-B L-3)", () => {
    const C = "00000000-0000-4000-8000-0000000000c1";
    // T1: a (lasting) and e (expiring: approves, not counted). C: members only, one operator
    // elsewhere.
    const state = floorState(
      [person("a", T1), expiring("e", T1), operator("o", T2), person("p", T2)],
      [T1, T2, C]
    );
    expect(floorShortfall(state, true)).toEqual([
      { tenantId: C.toLowerCase(), counted: 1 },
    ]);
    expect(floorShortfall(state, false)).toEqual([
      { tenantId: T1.toLowerCase(), counted: 1 },
      { tenantId: C.toLowerCase(), counted: 0 },
    ]);
  });

  it("077's readings not as 077 makes them: the floor refuses to decide, writes nothing, alerts once a window (R7-A L-2) [hostile:store-down]", async () => {
    ownerAnswers([operator("x", T1)]);
    across.missing = [
      "public.erasure_floor_counts(): not as migration 077 makes it (definition, owner or grants)",
    ];
    for (let i = 0; i < 2; i++) {
      const { tx, sent, write } = scripted([person("a", T2), person("b", T2)]);
      await expect(
        keepApproverFloor(tx as never, { affected: ["a"], how: "leaves" }, write)
      ).rejects.toBeInstanceOf(FloorReadingsMissing);
      expect(write).not.toHaveBeenCalled();
      expect(sent).not.toContain("across counts");
    }
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toMatchObject({
      name: "approvals.floor_readings_missing",
    });
    // What is refused, whole (members' changes too: review R9-B L-1), and the remedy as it is —
    // pasting 077 again as postgres makes all five afresh (review R9-B Nit-2).
    const message = (mockAlert.mock.calls[0][0] as { message: string }).message;
    expect(message).toContain(
      `Until 077 is pasted again as postgres, ${FLOOR_READINGS_REFUSED}.`
    );
    for (const words of [
      "members' too",
      "every account's own deletion (each answers 503, password and single sign-on alike; a request records nothing)",
      "every suspension and ban (the moderation agent's, a ban carried to a new address)",
      "every reviewer's overturn that restores an earlier standing (a restriction in force among them)",
      "every dual-controlled request",
    ])
      expect(FLOOR_READINGS_REFUSED).toContain(words);
    expect(message).toContain(
      "Pasting it makes all five afresh, owned by postgres and run by app_tenant alone (docs/MIGRATION_v5_to_v6.md)."
    );
  });

  it("the preview of an approver's going takes the floor's lock before 077's readings; a member's takes none (R7-A M-1)", async () => {
    ownerAnswers([operator("x", T1)]);
    const approver = scripted([person("a", T2), person("b", T2)]);
    await expect(previewApproverFloor(approver.tx as never, ["a"])).resolves.toBeNull();
    const lock = approver.sent.indexOf("lock erasure_approvers:deployment");
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(approver.sent.indexOf("across counts")).toBeGreaterThan(lock);
    const member = scripted([person("a", T2), person("b", T2)]);
    await expect(previewApproverFloor(member.tx as never, ["m"])).resolves.toBeNull();
    expect(member.sent.some((x) => x.startsWith("lock "))).toBe(false);
    expect(member.sent).not.toContain("across counts");
  });

  it("no separate owner transaction is offered for the floor to reach for: the data layer exports none, and the floor reads other tenants only through 077 on its own transaction (R7-A Nit-1, R7-B L-2)", () => {
    const data = jest.requireActual<Record<string, unknown>>("@/platform/data");
    expect(Object.keys(data)).not.toContain("withSeparateOwnerTx");
    const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
    const floor = readFileSync(
      `${process.cwd()}/platform/admin/erasure-approvers.ts`,
      "utf8"
    );
    expect(floor).not.toMatch(/with(Separate)?(Owner|Tenant)Tx\(/);
  });

  it("a member of this tenant leaving in a shared deployment: the other tenants are never read (R4-A Nit-6) [hostile:role]", async () => {
    ownerAnswers([operator("x", T1)]);
    const { tx, sent, write } = scripted([person("a", T2), person("b", T2)]);
    await expect(
      keepApproverFloor(tx as never, { affected: ["m"], how: "leaves" }, write)
    ).resolves.toBe("done");
    expect(sent).not.toContain("across counts");
  });
});

describe("077's functions not as it makes them: every staff read refuses, in every mode, before any account is read (R8-B M-1, R8-A L-2)", () => {
  for (const mode of ["single", "shared"] as const) {
    it(`${mode}: a member's change (the fast path), an approver's going and the preview are each refused, nothing written [hostile:store-down]`, async () => {
      mockTenant.ctx = { tenantId: T1, mode };
      across.missing = [
        "public.erasure_floor_effective(): not as migration 077 makes it (definition, owner or grants)",
      ];
      for (const affected of [["m"], ["a"]]) {
        const { tx, sent, write } = scripted([person("a"), person("b")]);
        await expect(
          keepApproverFloor(tx as never, { affected, how: "leaves" }, write)
        ).rejects.toBeInstanceOf(FloorReadingsMissing);
        expect(write).not.toHaveBeenCalled();
        // Asked before the first staff read, and nothing read after it.
        expect(sent[0]).toBe("across missing");
        expect(sent).not.toContain("staff");
      }
      const preview = scripted([person("a"), person("b")]);
      await expect(
        previewApproverFloor(preview.tx as never, ["a"])
      ).rejects.toBeInstanceOf(FloorReadingsMissing);
      expect(preview.sent).not.toContain("staff");
    });
  }
});

describe("withFloorOrder: the floor's lock before row locks (R4-A L-3, R4-B L-2)", () => {
  it("an approver's change: the floor's lock first, then the change (which locks the row)", async () => {
    const { tx, sent } = scripted([person("a"), person("b"), person("c")]);
    await withFloorOrder(tx as never, ["a"], "tenant", async () => {
      sent.push("row lock");
      await keepApproverFloor(
        tx as never,
        { affected: ["a"], how: "changes" },
        async () => {
          sent.push("write");
        }
      );
    });
    expect(sent.indexOf(`lock erasure_approvers:${T1.toLowerCase()}`)).toBeLessThan(
      sent.indexOf("row lock")
    );
  });

  it("promoted after the first read: the rows let go (savepoint), the floor's lock taken, run again", async () => {
    // First read (withFloorOrder): b is a member. Inside, b approves: the guard needs the lock it
    // does not hold — the rows are let go and the change runs again with the lock taken first.
    const { tx, sent } = scripted([], [], {
      reads: [[person("a")], [person("a"), person("b"), person("c")]],
    });
    let runs = 0;
    await withFloorOrder(tx as never, ["b"], "tenant", async () => {
      runs++;
      sent.push("row lock");
      await keepApproverFloor(
        tx as never,
        { affected: ["b"], how: "changes" },
        async () => {
          sent.push("write");
        }
      );
    });
    expect(runs).toBe(2);
    const second = sent.lastIndexOf("row lock");
    const rolledBack = sent.indexOf("rollback to savepoint approver_floor_order");
    expect(rolledBack).toBeGreaterThan(-1);
    expect(rolledBack).toBeLessThan(second);
    // The floor's lock is taken after the rows were let go and before they are locked again.
    const lock = sent.indexOf(`lock erasure_approvers:${T1.toLowerCase()}`, rolledBack);
    expect(lock).toBeGreaterThan(rolledBack);
    expect(lock).toBeLessThan(second);
  });
});

describe("withFloorOrder across module copies (TASK-240 R2, REVIEW-A L2)", () => {
  type FloorModule = typeof import("@/platform/admin/erasure-approvers");
  const copyOf = (): FloorModule => {
    let m = {} as FloorModule;
    jest.isolateModules(() => {
      m = require("@/platform/admin/erasure-approvers") as FloorModule;
    });
    return m;
  };

  it("copy B's guard, run inside copy A's withFloorOrder, knows it is inside: rows let go, lock first, run again", async () => {
    const A = copyOf();
    const B = copyOf();
    expect(B.keepApproverFloor).not.toBe(A.keepApproverFloor);
    const { tx, sent } = scripted([], [], {
      reads: [[person("a")], [person("a"), person("b"), person("c")]],
    });
    let runs = 0;
    await A.withFloorOrder(tx as never, ["b"], "tenant", async () => {
      runs++;
      sent.push("row lock");
      await B.keepApproverFloor(
        tx as never,
        { affected: ["b"], how: "changes" },
        async () => {
          sent.push("write");
        }
      );
    });
    // BECAUSE: with one AsyncLocalStorage per copy, copy B read no store, took the floor's lock
    // after the row lock and ran once — the lock order withFloorOrder exists to prevent.
    expect(runs).toBe(2);
    const rolledBack = sent.indexOf("rollback to savepoint approver_floor_order");
    expect(rolledBack).toBeGreaterThan(-1);
    const lock = sent.indexOf(`lock erasure_approvers:${T1.toLowerCase()}`, rolledBack);
    expect(lock).toBeGreaterThan(rolledBack);
    expect(lock).toBeLessThan(sent.lastIndexOf("row lock"));
  });

  it("[hostile] outside any withFloorOrder, copy B's guard does not think it is inside", async () => {
    const A = copyOf();
    const B = copyOf();
    await A.withFloorOrder(
      scripted([person("a")]).tx as never,
      ["a"],
      "tenant",
      async () => undefined
    );
    const { tx, sent } = scripted([person("a"), person("b"), person("c")]);
    await B.keepApproverFloor(
      tx as never,
      { affected: ["b"], how: "changes" },
      async () => {
        sent.push("write");
      }
    );
    expect(sent).toContain("write");
    expect(sent.join("\n")).not.toMatch(/savepoint approver_floor_order/);
  });
});

describe("the floor's chaos suite says what it asserts (review R9-B Nit-6)", () => {
  it("after every round, A and D — not every workspace — count two or more; A has exactly two of its own", () => {
    const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
    const source = readFileSync(
      `${process.cwd()}/__tests__/db/approver-floor-chaos.db.test.ts`,
      "utf8"
    );
    const start = source.indexOf("/**\n * __tests__/db/approver-floor-chaos");
    const header = source
      .slice(start, source.indexOf("*/", start))
      .replace(/\n \* ?/g, " ");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(header).not.toMatch(/no workspace counts fewer than two/);
    expect(header).toContain("neither A nor D counts fewer than two lasting approvers");
    expect(header).toContain("exactly two approvers of its own");
    expect(header).toContain("E, suspended and resumed, never had two and is not asked");
    // What the suite asserts is what its header says: A and D, nothing else.
    expect(source).toMatch(/for \(const t of \[A\.id, D\.id\]\)/);
  });
});
