/**
 * __tests__/account-delete-request.test.ts — a single sign-on account's deletion is a request,
 * recorded and alerted, never an erasure (TASK-232, T-S4; review CC2-1, CC2-2, C1)
 *
 * A session that signed in through a provider cannot prove the person is present here: the
 * provider's own session in that browser may answer for them (CC2-1). So the route records the
 * request — audit action `account_deletion_requested` (migration 077; review B-22: not
 * `admin_action`, which read as an administrator's act) with `{ via: "single_sign_on" }`, actor and
 * target the account — raises `account.deletion_requested`, and answers 202 `{ requested: true }`;
 * nothing else changes. Every request is recorded; only the first in 24 hours is alerted — the
 * check and the record one transaction under the account's advisory lock
 * (platform/auth/deletion-request.ts; reviews A-8, R2-B L-1, R2-A N-5: a repeat after a closed
 * case, or after a lost alert, is never dropped). Staff confirm it with the person and erase the
 * account through the dual-controlled admin erasure (docs/runbooks/accounts.md). A request whose
 * record cannot be written is not made (503). The path is the session's: a body never chooses it,
 * and a password session never takes it.
 *
 * @not-guard: one case reads the migrations directory to name the one file that adds this
 * route's audit action (077); an instance check, not a scan of a class
 *
 * hostile:role n/a: the permission check is the same as the erasure's
 *   (account-delete-route.test.ts)
 * hostile:self the request names only the session's own account; another account's address is
 *   refused before anything is recorded
 * hostile:store-down the audit log refuses the record: 503, no request, no alert
 * hostile:id-spelling n/a: the typed check is account-delete-route.test.ts's (the same function)
 */

import { NextRequest } from "next/server";

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));
jest.mock("@/platform/auth/permissions-cache", () =>
  require("@/__tests__/helpers/test-identities").mockPermissionsCache()
);
jest.mock("@/platform/rate-limit", () =>
  require("@/__tests__/helpers/test-identities").mockRateLimit()
);
/** The signed-in account the next request is from: its address and how its session signed in. */
const mockActor: { email: string; method: string } = {
  email: "ann@x.com",
  method: "sso",
};
jest.mock("@/platform/auth/middleware", () => {
  const actual = jest.requireActual("@/platform/auth/middleware");
  const { apiError } = jest.requireActual("@/platform/errors");
  const ids = jest.requireActual("@/__tests__/helpers/test-identities");
  return {
    ...actual,
    requireActor: jest.fn(async (request: NextRequest) => {
      const cookie = request.headers.get("cookie") ?? "";
      const identity = Object.values(
        ids.CALLERS as Record<string, { sub: string; userId: string }>
      ).find((c) => cookie.includes(`${ids.TEST_CALLER_COOKIE}=${c.sub}`));
      if (!identity) return { error: apiError("auth.required", { request }) };
      return {
        actor: {
          kind: "user",
          id: identity.userId,
          tenantId: "t",
          user: { sub: identity.sub, email: mockActor.email },
        },
        session: { method: mockActor.method },
      };
    }),
  };
});
const mockSoftDelete = jest.fn();
jest.mock("@/platform/auth/gdpr-deletion", () => ({
  // One call (TASK-231): the close's answer is what the route reads.
  eraseAccount: async (...a: unknown[]) => ({
    closed: await mockSoftDelete(...a),
    recorded: true,
    purged: true,
    mentionsErased: true,
    pending: [],
  }),
}));
const mockConfirm = jest.fn();
jest.mock("@/platform/auth/config", () => ({
  getAuthProvider: () => ({
    deleteUser: jest.fn(),
    confirmCurrentFactor: (...a: unknown[]) => mockConfirm(...a),
  }),
  hasAuthProvider: () => true,
  registerAuthProvider: jest.fn(),
}));
jest.mock("@/platform/auth/auth-init", () => ({ initAuth: jest.fn() }));
const mockAuthEvent = jest.fn();
jest.mock("@/platform/auth/auth-events", () => ({
  ...jest.requireActual("@/platform/auth/auth-events"),
  recordAuthEvent: (...a: unknown[]) => mockAuthEvent(...a),
}));
const mockAlert = jest.fn();
jest.mock("@/platform/observability/alert", () => ({
  raiseAlert: (...a: unknown[]) => mockAlert(...a),
}));
const mockAudit = jest.fn();
jest.mock("@/platform/auth/audit", () => ({
  ...jest.requireActual("@/platform/auth/audit"),
  recordAudit: (...a: unknown[]) => mockAudit(...a),
}));
const mockProvision = jest.fn();
jest.mock("@/platform/auth/user-provisioning", () => ({
  ...jest.requireActual("@/platform/auth/user-provisioning"),
  provisionAccount: (...args: unknown[]) => mockProvision(...args),
}));

/**
 * The database beneath the request's record (reviews A-8, R2-B L-1): off by default (no database,
 * as the rest of this suite); on, it answers the account lookup as the session's own account and
 * the count of the account's requests of the last 24 hours with `prior`, or fails the read when
 * `fails`. `inTx` is true while a transaction's callback runs; `sql` keeps every statement, and
 * "record" where the audit record was written (inside a transaction or not).
 */
const mockDb: {
  on: boolean;
  prior: number;
  fails: boolean;
  sql: string[];
  inTx: boolean;
} = {
  on: false,
  prior: 0,
  fails: false,
  sql: [],
  inTx: false,
};
jest.mock("@/platform/data", () => {
  const actual = jest.requireActual("@/platform/data");
  const ids = jest.requireActual("@/__tests__/helpers/test-identities");
  const query = async (sql: string) => {
    mockDb.sql.push(sql);
    if (/pg_advisory_xact_lock/.test(sql)) return { rows: [], rowCount: 1 };
    if (/from audit_log/.test(sql)) {
      if (mockDb.fails) throw new Error("audit_log unreadable");
      return { rows: [{ n: mockDb.prior }], rowCount: 1 };
    }
    if (/from users where cognito_sub/.test(sql)) {
      const row = {
        id: ids.CALLERS.free.userId,
        cognito_sub: ids.CALLERS.free.sub,
        email: "ann@x.com",
        email_verified: true,
        account_status: "active",
        deleted: false,
      };
      return { rows: [row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    ...actual,
    hasDatabase: () => mockDb.on,
    withTenantTx: async (fn: (tx: unknown) => unknown) => {
      mockDb.inTx = true;
      try {
        return await fn({ query });
      } finally {
        mockDb.inTx = false;
      }
    },
  };
});

import { POST } from "@/app/api/account/delete/route";
import { sanitizeAuditDetails } from "@/platform/auth/audit-details";
import { CALLERS, authAs } from "@/__tests__/helpers/test-identities";

const send = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/account/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authAs("free") },
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockActor, { email: "ann@x.com", method: "sso" });
  mockSoftDelete.mockResolvedValue({ success: true, errors: [], externalPending: [] });
  mockConfirm.mockResolvedValue({ success: true });
  Object.assign(mockDb, { on: false, prior: 0, fails: false, sql: [], inTx: false });
  mockAudit.mockImplementation(async () => {
    mockDb.sql.push(mockDb.inTx ? "record (in the transaction)" : "record (outside)");
  });
  mockProvision.mockResolvedValue({
    outcome: "existing",
    accountId: CALLERS.free.userId,
  });
});

describe("a single sign-on session asks; nothing is erased (E2)", () => {
  it("202 { requested: true }: one audit record, one alert, no erasure, no proof asked, still signed in", async () => {
    const res = await send({ confirm: "Ann@x.com" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ requested: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith({
      action: "account_deletion_requested",
      actorId: CALLERS.free.userId,
      targetId: CALLERS.free.userId,
      details: { via: "single_sign_on" },
    });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toMatchObject({
      name: "account.deletion_requested",
      tags: { accountId: CALLERS.free.userId },
    });
    expect(mockSoftDelete).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockAuthEvent).not.toHaveBeenCalled();
    // The session stays: the person is told what happens next on the same page.
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/pf_session=;/);
  });

  it("a request spends no credential try: only the deletion's own limit, by the subject (R2-B L-7)", async () => {
    const { DEFAULT_RULES } = jest.requireActual<typeof import("@/platform/rate-limit")>(
      "@/platform/rate-limit"
    );
    await send({ confirm: "ann@x.com" });
    const limiter = jest.requireMock<{ enforceRateLimit: jest.Mock }>(
      "@/platform/rate-limit"
    ).enforceRateLimit;
    expect(limiter.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [DEFAULT_RULES.API_GLOBAL, undefined],
      [DEFAULT_RULES.ACCOUNT_DELETE, { actorId: CALLERS.free.sub }],
    ]);
  });

  it("a password sent along changes nothing: still a request, the provider not asked", async () => {
    const res = await send({
      confirm: "ann@x.com",
      password: "pw",
      currentCode: "123456",
    });
    expect(res.status).toBe(202);
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("its own audit action, known to the code and added to the database's enum by 077 alone (review B-22)", () => {
    const { AUDIT_ACTIONS } = jest.requireActual<
      typeof import("@/platform/auth/audit-actions")
    >("@/platform/auth/audit-actions");
    expect(AUDIT_ACTIONS).toContain("account_deletion_requested");
    const { readFileSync, readdirSync } =
      jest.requireActual<typeof import("node:fs")>("node:fs");
    const dir = `${process.cwd()}/supabase/migrations`;
    const adds = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .filter((f) =>
        /add value if not exists ''account_deletion_requested''/.test(
          readFileSync(`${dir}/${f}`, "utf8")
        )
      );
    expect(adds).toEqual(["077_account_deletion_request_action.sql"]);
  });

  it("the migration guide's check of 077 is the owner's: value, record, its stamp and the floor's functions (review R2-A N-12)", () => {
    const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
    const m077 = readFileSync(
      `${process.cwd()}/supabase/migrations/077_account_deletion_request_action.sql`,
      "utf8"
    );
    const stamp = /'(sha256:[0-9a-f]{64})'/.exec(m077)?.[1];
    const guide = readFileSync(`${process.cwd()}/docs/MIGRATION_v5_to_v6.md`, "utf8");
    const section = guide.slice(guide.indexOf("#### 077"));
    const check =
      /\*\*Step 2 — the check[\s\S]*?```sql\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
    expect(check).toMatch(/as value_present/);
    expect(check).toMatch(/as recorded_077/);
    expect(check).toContain(`select checksum = '${stamp}'`);
    expect(check).toMatch(/as checksum_matches,/);
    // And the floor's five readings as 077 makes them: fingerprints, exact grants, an owner that
    // bypasses row-level security, 077's own readiness empty (reviews R6-A M-2, R7-A L-1, L-2).
    expect(check).toMatch(/as floor_functions,/);
    expect(check).toMatch(/as fingerprints_match,/);
    expect(check).toMatch(/as acl_exact,/);
    expect(check).toMatch(/as owner_bypasses_rls,/);
    expect(check).toMatch(/as floor_missing,/);
    // And 077's index, the readings' bound (review R9-B Nit-4): 1 after 077.
    expect(check).toMatch(/indexname = 'idx_user_entitlements_group'\) as floor_index;/);
  });

  it("what a build without 077 refuses is said whole — members' changes too — in 077's header and the migration guide (review R9-B L-1)", () => {
    const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
    const flat = (text: string) => text.replace(/^-- ?/gm, "").replace(/\s+/g, " ");
    const header = flat(
      readFileSync(
        `${process.cwd()}/supabase/migrations/077_account_deletion_request_action.sql`,
        "utf8"
      ).split("\ndo $")[0] ?? ""
    );
    const guide = readFileSync(`${process.cwd()}/docs/MIGRATION_v5_to_v6.md`, "utf8");
    const at = guide.indexOf("#### 077");
    const section = flat(guide.slice(at, guide.indexOf("**Step 0", at)));
    // Word for word, the code's own list (R10-B Nit-2: floor-readings-refused.test.ts derives it).
    const { FLOOR_READINGS_REFUSED } = jest.requireActual<
      typeof import("@/platform/admin/eligible-approvers")
    >("@/platform/admin/eligible-approvers");
    for (const text of [header, section]) expect(text).toContain(FLOOR_READINGS_REFUSED);
  });

  it("the stored record keeps `via` (the audit writer's own schema, review B-18)", () => {
    const { details, dropped } = sanitizeAuditDetails("account_deletion_requested", {
      via: "single_sign_on",
    });
    expect(details).toEqual({ via: "single_sign_on" });
    expect(dropped).toEqual([]);
  });

  it("asked again within 24 hours (a case closed meanwhile, an alert lost): the same 202, recorded again, not alerted again (reviews A-8, R2-B L-1, R2-A N-5)", async () => {
    mockDb.on = true;
    mockDb.prior = 1;
    const res = await send({ confirm: "ann@x.com" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ requested: true });
    // Never dropped: the record is the request, in the audit log staff review every day.
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith({
      action: "account_deletion_requested",
      actorId: CALLERS.free.userId,
      targetId: CALLERS.free.userId,
      details: { via: "single_sign_on" },
    });
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("the first in 24 hours: recorded and alerted — the account's lock, then the count, then the record, in one transaction (R2-B L-1)", async () => {
    mockDb.on = true;
    expect((await send({ confirm: "ann@x.com" })).status).toBe(202);
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const steps = mockDb.sql.filter(
      (q) => !/from users|eligible-approvers|erasure_floor_missing/.test(q)
    );
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
    expect(steps[1]).toMatch(/from audit_log/);
    expect(steps[1]).toMatch(/action = 'account_deletion_requested'/);
    expect(steps[1]).toMatch(/target_id = \$1::uuid/);
    expect(steps[1]).toMatch(/make_interval\(hours => \$2::int\)/);
    expect(steps[2]).toBe("record (in the transaction)");
  });

  it("the count unreadable: 503 (audit), logged, nothing recorded, no alert — never a request without its record [hostile:store-down]", async () => {
    mockDb.on = true;
    mockDb.fails = true;
    const res = await send({ confirm: "ann@x.com" });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { params: unknown }).params).toEqual({
      service: "audit",
    });
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("the audit log refuses the record: 503 (audit), logged, no request, no alert [hostile:store-down]", async () => {
    mockAudit.mockImplementation(async () => {
      throw new Error("audit down");
    });
    const res = await send({ confirm: "ann@x.com" });
    expect(res.status).toBe(503);
    const { logger } = jest.requireMock<{ logger: { error: jest.Mock } }>("@/lib/logger");
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Deletion request not recorded/),
      expect.objectContaining({ userId: CALLERS.free.userId, error: "Error: audit down" })
    );
    expect(((await res.json()) as { params: unknown }).params).toEqual({
      service: "audit",
    });
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it("another account's address is refused before anything is recorded [hostile:self]", async () => {
    const res = await send({ confirm: "joann@x.com" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe(
      "account.delete_confirm_mismatch"
    );
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("a password session never takes the request path", async () => {
    mockActor.method = "password";
    const res = await send({ confirm: "ann@x.com", password: "pw" });
    expect(res.status).toBe(200);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockSoftDelete).toHaveBeenCalledTimes(1);
  });

  it.each(["migrated", "mfa", "new_password"])(
    "a %s session is stepped up as a password session (fails closed), never a request",
    async (method) => {
      mockActor.method = method;
      const res = await send({ confirm: "ann@x.com" });
      expect(((await res.json()) as { code: string }).code).toBe("auth.step_up_required");
      expect(mockAudit).not.toHaveBeenCalled();
    }
  );

  it("a migrated session of a provider-only account that sends a password: the provider's refusal, nothing changed (review B-3)", async () => {
    mockActor.method = "migrated";
    mockConfirm.mockResolvedValue({
      success: false,
      error: "a federated account has no password to confirm",
      errorCode: "auth.step_up_unavailable",
    });
    const res = await send({ confirm: "ann@x.com", password: "anything" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe(
      "auth.step_up_unavailable"
    );
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });
});
