/**
 * __tests__/erasure-schema.test.ts — 074's interim gate is retired: no erasure path asks it, and a
 * dry run writes nothing (platform TASK-231, ADR-060; before: TASK-229, design 56e-3a §2.3, T8;
 * reviews A-6, B-12, B-13, SB-13)
 *
 * What it refuses: an erasure path that still asks `public.erasure_functions_missing()` (or 076's
 * gate lines) before it writes — the gate guarded the address rewrite, which no longer exists
 * (ADR-060 E4) — and a dry run that writes.
 *
 * A stand-in database records every statement, so "never asked" is asserted on what was sent.
 * Readiness (074's json_bound_missing, 076's lines) is driven in
 * __tests__/db/json-bound-readiness.db.test.ts.
 */

let gateRows: string[] = [];
/** 076's readiness lines (TASK-230): null = the function is missing (076 not applied). */
let stepRows: string[] | null = [];
/** 077's readiness (TASK-232): what erasure_floor_missing() names (empty: as 077 makes them). */
let floorRows: string[] = [];
const sent: string[] = [];
const gateAsked: string[] = [];
jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  generateRequestId: () => "req",
}));
jest.mock("@/platform/observability/alert", () => ({ raiseAlert: jest.fn() }));
jest.mock("@/platform/auth/audit", () => ({
  ...jest.requireActual("@/platform/auth/audit"),
  // The soft delete's record of its attempt: run the act, as audited() does once recorded.
  audited: async (
    _entry: unknown,
    act: (attempt: () => Promise<void>) => Promise<unknown>
  ) => act(async () => undefined),
}));
const stand = {
  query: async (text: string) => {
    if (
      text.includes("erasure_functions_missing") ||
      text.includes("json_bound_missing")
    ) {
      gateAsked.push(
        text.includes("erasure_functions_missing") ? "erasure gate" : "readiness"
      );
      return { rows: [{ missing: gateRows }], rowCount: 1 };
    }
    // 076's part (TASK-230): its function present or not, then its lines.
    if (text.includes("to_regprocedure('public.trajectory_steps_missing()')"))
      return {
        rows: [
          { missing: stepRows === null ? [`${STEPS_MIGRATION}: not applied`] : null },
        ],
        rowCount: 1,
      };
    if (text.includes("trajectory_steps_missing"))
      return { rows: [{ missing: stepRows ?? [] }], rowCount: 1 };
    // 077's functions asked first by every staff read (TASK-232, review R8-B M-1).
    if (text.includes("/* approver-floor readings */"))
      return { rows: [{ missing: floorRows }], rowCount: 1 };
    // The two-approver floor's read of who approves: no one (the account approves nothing).
    if (text.includes("/* eligible-approvers */")) return { rows: [], rowCount: 0 };
    sent.push(text.replace(/\s+/g, " ").trim().slice(0, 60));
    // The account being erased: its address, so the held actions' rewrite is asked (ADR-060 E4).
    if (text.startsWith("select email, account_status::text as status"))
      return { rows: [{ email: "ann@x.com", status: "active", sub: null }], rowCount: 1 };
    if (/^\s*select user_id from user_deletions/i.test(text))
      return { rows: [{ user_id: "11111111-1111-4111-8111-111111111111" }], rowCount: 1 };
    return { rows: [{ n: 0 }], rowCount: 1 };
  },
};
jest.mock("@/platform/data", () => ({
  ...jest.requireActual("@/platform/data"),
  hasDatabase: () => true,
  withPlatformTx: async (fn: (tx: unknown) => Promise<unknown>) => fn(stand),
  withTenantTx: async (fn: (tx: unknown) => Promise<unknown>) => fn(stand),
  withOwnerTx: async (_role: string, fn: (tx: unknown) => Promise<unknown>) => fn(stand),
}));

import { raiseAlert } from "@/platform/observability/alert";
import * as erasureSchema from "@/platform/auth/erasure-schema";
import { STEPS_MIGRATION } from "@/platform/auth/erasure-schema";
import { eraseUserData } from "@/platform/auth/user-data";
import { softDeleteUser } from "@/platform/auth/gdpr-deletion";
import { buildReadinessProbes } from "@/platform/providers/readiness-probes";
import {
  FLOOR_READINGS_UNREADABLE,
  HELD_ACTION_MENTIONS_SQL,
} from "@/platform/auth/gdpr-deletion";
import { logger } from "@/lib/logger";

const USER = "22222222-2222-4222-8222-222222222222";
const NOT_074 = [
  "public.jsonb_erase_id_text(jsonb,text): not as migration 074 makes it (definition, owner or grants)",
];
const asked = () => [...sent, ...gateAsked];

beforeEach(() => {
  gateRows = [];
  stepRows = [];
  floorRows = [];
  sent.length = 0;
  gateAsked.length = 0;
  (raiseAlert as jest.Mock).mockClear();
});

describe("ADR-060: the interim gate is retired (TASK-231)", () => {
  it("the module no longer offers the gate, its error or its alert", () => {
    for (const gone of [
      "requireErasureFunctions",
      "missingErasureFunctions",
      "ErasureSchemaMissing",
      "ERASURE_SCHEMA_MISSING",
      "ERASURE_FUNCTIONS_MISSING_SQL",
      "TRAJECTORY_STEPS_GATE_LINES_SQL",
    ])
      expect([gone, gone in erasureSchema]).toEqual([gone, false]);
  });

  it("the soft delete never asks the gate, even with 074's functions not as it made them [hostile:store-down]", async () => {
    gateRows = NOT_074;
    stepRows = null;
    await softDeleteUser(USER, "admin");
    expect(gateAsked).not.toContain("erasure gate");
    expect(sent.some((s) => /^update users/i.test(s))).toBe(true);
  });

  it("the purge's statements (eraseUserData) never ask the gate and run", async () => {
    gateRows = NOT_074;
    stepRows = null;
    await eraseUserData(stand as never, USER);
    expect(gateAsked).toEqual([]);
    expect(sent.some((s) => /^(?:update|delete)/i.test(s))).toBe(true);
  });

  it("no erasure statement calls 074's address functions (review L-4); the held actions' read is the one address search", async () => {
    await softDeleteUser(USER, "admin");
    await eraseUserData(stand as never, USER);
    expect(
      asked().filter((s) => /jsonb_erase_address_text|jsonb_may_mention_text/.test(s))
    ).toEqual([]);
    expect(HELD_ACTION_MENTIONS_SQL).toMatch(
      /^select id::text as id, payload, effects from proposals/
    );
    expect(HELD_ACTION_MENTIONS_SQL).not.toMatch(
      /jsonb_erase_address_text|jsonb_may_mention_text/
    );
  });

  it("077's functions not as it makes them: the soft delete is refused in its own words — who approves cannot be read — never a generic write failure, nothing written (review R9-B L-1) [hostile:store-down]", async () => {
    floorRows = [
      "public.erasure_floor_effective(): not as migration 077 makes it (definition, owner or grants)",
    ];
    const r = await softDeleteUser(USER, "admin");
    expect(r.success).toBe(false);
    expect(r.errors).toEqual([`users: ${FLOOR_READINGS_UNREADABLE}`]);
    expect(r.errors.join(" ")).not.toContain("the write did not complete");
    // Nothing of the account is written; the request is recorded as pending, retried by the job and
    // alerted (review L-4).
    expect(sent.filter((s) => /^(?:update|insert|delete)/i.test(s))).toEqual([
      "insert into user_deletions (user_id, requested_by, purge_aft",
    ]);
    expect(raiseAlert).toHaveBeenCalledWith(
      expect.objectContaining({ name: "gdpr.erasure_close_failed" })
    );
    expect(logger.error).toHaveBeenCalledWith(
      "Erasure refused: who approves cannot be read (migration 077)",
      expect.objectContaining({ what: floorRows })
    );
  });

  it("(B-12) a dry run writes nothing", async () => {
    const steps = await eraseUserData(stand as never, USER, { dryRun: true });
    expect(steps.length).toBeGreaterThan(0);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((s) => /^select/i.test(s))).toBe(true);
  });

  it("no gate alert is raised by an erasure", async () => {
    gateRows = NOT_074;
    await softDeleteUser(USER, "admin");
    expect(raiseAlert).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "gdpr.erasure_schema_missing" })
    );
  });
});

describe("T8: readiness carries the bound (SB-17), degraded only", () => {
  it("json-bound is a readiness probe that degrades, never one that takes the instance out", () => {
    const { required, degradedOnly } = buildReadinessProbes({
      AI_PROVIDER: "mock",
      AUTH_PROVIDER: "mock",
    } as never);
    expect(degradedOnly.map((p) => p.name)).toContain("json-bound");
    expect(required.map((p) => p.name)).not.toContain("json-bound");
  });
});
