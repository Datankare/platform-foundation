/**
 * __tests__/module-state-across-copies.test.ts — the platform's registries, caches and counters are
 * one per process, whichever module copy writes or reads them (TASK-240 R2, the class of REVIEW-A
 * L2 and REVIEW-B M1: per-copy module state)
 *
 * A production build loads a platform module once for instrumentation and once per route layer, so
 * a module-level `const x = []` is one array per copy. Playform's instrumentation registers its
 * agent-delegation tables with the platform's erasure and export (`registerDeletionModule`,
 * `registerExportModule`) — into the boot copy's arrays — while /api/account/delete and
 * /api/account/export run their own copies, whose arrays were empty: the delegation data was
 * neither erased nor exported. Every such piece of state now lives in ADR-032's registry; the scan
 * (scripts/identity-scan.cjs, `moduleState`) lists every module-level binding that is written, so a
 * new one is reviewed. Copy A stands for the boot copy, copy B for a route's.
 *
 * hostile:role n/a: no route or role, the process's state
 * hostile:self n/a: no account is acted on
 * hostile:id-spelling n/a: no id is read
 *
 * @not-guard: behaviour across module copies; the guard is __tests__/identity-across-copies.test.ts
 *
 * @jest-environment node
 */

/** Every copy's logger warns through this one (each isolated registry makes its own mock). */
const mockWarn = jest.fn();
jest.mock("@/lib/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: (...a: unknown[]) => mockWarn(...a),
    error: jest.fn(),
    debug: jest.fn(),
  },
  generateRequestId: () => "req",
}));
jest.mock("@/platform/data", () => require("./helpers/fake-data").fakeDataModule());
const mockAlert = jest.fn();
jest.mock("@/platform/observability/alert", () => ({
  raiseAlert: (...a: unknown[]) => mockAlert(...a),
}));
jest.mock("@/platform/auth/permissions", () => ({
  resolveAccountPermissions: jest.fn(async () => null),
  resolvePermissions: jest.fn(async () => null),
  resolveRolePermissions: jest.fn(async () => ({ permissions: ["play"] })),
}));

import { fakeData } from "./helpers/fake-data";

type Mod = Record<string, (...args: never[]) => unknown>;
const FILES = {
  deletion: "@/platform/auth/gdpr-deletion",
  exporting: "@/platform/auth/data-export",
  external: "@/platform/gdpr/external-erasure",
  tools: "@/platform/agents/tools",
  metrics: "@/platform/ai/instrumentation",
  realtime: "@/platform/realtime/connection-guard",
  permissions: "@/platform/auth/permissions-cache",
  config: "@/platform/auth/platform-config",
  session: "@/platform/app-framework/session",
  appFramework: "@/platform/app-framework",
  moderation: "@/platform/moderation/middleware",
  valkey: "@/platform/cache/valkey-connector",
  policy: "@/platform/agents/approval-policy-store",
  floor: "@/platform/admin/eligible-approvers",
  schema: "@/platform/auth/erasure-schema",
} as const;
type Copy = Record<keyof typeof FILES, Mod>;

function copy(): Copy {
  let out = {} as Copy;
  jest.isolateModules(() => {
    out = Object.fromEntries(
      Object.entries(FILES).map(([k, f]) => [k, require(f) as Mod])
    ) as Copy;
  });
  return out;
}
const call = <T>(m: Mod, name: string, ...args: unknown[]): T =>
  (m[name] as unknown as (...a: unknown[]) => T)(...args);

const A = copy();
const B = copy();

beforeEach(() => {
  fakeData().reset();
  mockAlert.mockClear();
});

describe("the process's state, whichever copy writes it (TASK-240 R2)", () => {
  it("the two loads are distinct copies", () => {
    for (const k of Object.keys(FILES) as (keyof typeof FILES)[])
      expect(B[k]).not.toBe(A[k]);
  });

  it("a deletion module registered by copy A is erased by copy B (Playform's delegation tables)", () => {
    const mod = {
      moduleName: "delegation-across-copies",
      softDelete: async () => ({ success: true }),
      hardPurge: async () => ({ success: true }),
    };
    call(A.deletion, "registerDeletionModule", mod);
    // BECAUSE: with a module-level array per copy, copy B's list was empty.
    expect(call<unknown[]>(B.deletion, "getDeletionModules")).toContain(mod);
  });

  it("an export module registered by copy A is exported by copy B", () => {
    const mod = {
      moduleName: "delegation-across-copies",
      description: "d",
      collectData: async () => ({ data: {} }),
    };
    call(A.exporting, "registerExportModule", mod);
    expect(call<unknown[]>(B.exporting, "getExportModules")).toContain(mod);
  });

  it("an external store registered by copy A is erased by copy B; a reset by B is A's too", () => {
    const store = { name: "files-across-copies", erase: async () => ({ ok: true }) };
    call(A.external, "registerExternalErasure", store);
    expect(call<unknown[]>(B.external, "listExternalErasures")).toContain(store);
    call(B.external, "resetExternalErasures");
    expect(call<unknown[]>(A.external, "listExternalErasures")).not.toContain(store);
    expect(call<unknown[]>(A.external, "listExternalErasures")).toHaveLength(1);
  });

  it("a tool registered by copy A is resolved by copy B", () => {
    call(A.tools, "resetToolRegistry");
    call(A.tools, "registerTool", {
      id: "tool-across-copies",
      name: "t",
      execute: jest.fn(),
    });
    expect(call<boolean>(B.tools, "hasTool", "tool-across-copies")).toBe(true);
    // [hostile] the registry still refuses a different definition under the same id, from either
    // copy, and its refusal names the rule.
    expect(() =>
      call(B.tools, "registerTool", {
        id: "tool-across-copies",
        name: "another",
        execute: jest.fn(),
      })
    ).toThrow(/register tools at boot, not at module load \(ADR-062 D6\)/);
  });

  it("a tool registered at load by copy A and copy B is held once (TASK-240 R3, R2A-L1/R2B-L2)", () => {
    call(A.tools, "resetToolRegistry");
    // Each copy's module body makes its own literal and its own functions, as a load-time
    // registration in a module that instrumentation and a route both import does.
    const atLoad = () => ({
      id: "tool-at-load",
      name: "t",
      description: "d",
      inputSchema: { type: "object", properties: { a: { type: "string" } } },
      outputSchema: { type: "object" },
      effects: ["stateRead"],
      execute: jest.fn(),
    });
    call(A.tools, "registerTool", atLoad());
    // BECAUSE: before R3 copy B's load threw "Tool already registered: tool-at-load".
    expect(() => call(B.tools, "registerTool", atLoad())).not.toThrow();
    expect(call<string[]>(A.tools, "listTools")).toEqual(["tool-at-load"]);
    // [hostile] the same keys in another order are the same declaration; another schema is not.
    const reordered = {
      ...atLoad(),
      inputSchema: { properties: { a: { type: "string" } }, type: "object" },
    };
    expect(() => call(B.tools, "registerTool", reordered)).not.toThrow();
    const another = {
      ...atLoad(),
      inputSchema: { properties: { a: { type: "string" } } },
    };
    expect(() => call(B.tools, "registerTool", another)).toThrow(/ADR-062 D6/);
  });

  // One function object subscribed through both copies: the de-duplication, not the load-time case
  // (a subscriber made at module load is a different function in each copy; ADR-062 D6, R4
  // REVIEW-R3 N1).
  it("one function subscribed twice, through copy A and copy B, hears each event once (R2A-L1/R2B-L2)", async () => {
    call(A.session, "resetSessionEventSubscribers");
    call(A.appFramework, "resetActivityStateStore");
    const heard: unknown[] = [];
    const subscriber = (e: unknown) => heard.push(e);
    const offA = call<() => void>(A.session, "subscribeSessionEvents", subscriber);
    call(B.session, "subscribeSessionEvents", subscriber);
    const definition = {
      id: "counter-subscribed-twice",
      capabilities: ["persistent"],
      actions: [{ type: "increment", effects: ["stateWrite"] }],
      initialState: () => ({ count: 0 }),
      validateAction: () => true,
      applyAction: (s: { count: number }) => ({ count: s.count + 1 }),
    };
    const alice = { actorType: "user", actorId: "alice", agentRole: "player" };
    const s = await call<Promise<unknown>>(B.session, "createSession", {
      definition,
      config: {},
      participants: [alice],
    });
    const before = heard.length;
    await call<Promise<unknown>>(A.session, "dispatch", {
      session: s,
      definition,
      action: { type: "increment" },
      actor: alice,
    });
    // BECAUSE: before R3 the shared array held the subscriber twice and it heard the event twice.
    expect(heard.length - before).toBe(1);
    // [hostile] one unsubscribe removes it: no second copy of it is left behind.
    offA();
    await call<Promise<unknown>>(B.session, "dispatch", {
      session: s,
      definition,
      action: { type: "increment" },
      actor: alice,
    });
    expect(heard.length - before).toBe(1);
  });

  it("AI call metrics recorded by copy A are read by copy B", () => {
    call(B.metrics, "clearMetrics");
    call(A.metrics, "recordMetrics", { model: "m", tier: "fast", latencyMs: 1 });
    expect(call<unknown[]>(B.metrics, "getRecentMetrics")).toHaveLength(1);
  });

  it("a connection counted by copy A is counted by copy B", () => {
    call(B.realtime, "resetConnectionTracking");
    call(A.realtime, "trackConnection", "actor-1", "channel-1");
    expect(
      call<{ totalChannels: number }>(B.realtime, "getConnectionStats")
    ).toMatchObject({
      totalChannels: 1,
    });
    call(B.realtime, "releaseConnection", "actor-1", "channel-1");
    expect(call<{ totalConnections?: number }>(A.realtime, "getConnectionStats")).toEqual(
      call(B.realtime, "getConnectionStats")
    );
  });

  it("permissions cached by copy A are cleared by copy B", async () => {
    await call<Promise<void>>(B.permissions, "clearPermissionsCache");
    await call<Promise<boolean>>(A.permissions, "hasGuestPermission", "play");
    expect(call<{ size: number }>(B.permissions, "getCacheStats").size).toBe(1);
    await call<Promise<void>>(B.permissions, "clearPermissionsCache");
    expect(call<{ size: number }>(A.permissions, "getCacheStats").size).toBe(0);
  });

  it("a setting read by copy A is copy B's cached value; cleared by B, A reads it again", async () => {
    call(A.config, "clearConfigCache");
    fakeData().answer = (sql) => (/from platform_config/.test(sql) ? [{ value: 7 }] : []);
    const key = "copies.test_number";
    expect(await call<Promise<unknown>>(A.config, "getConfig", key)).toBe(7);
    const reads = () =>
      fakeData().statements.filter((s) => /from platform_config/.test(s.sql)).length;
    expect(reads()).toBe(1);
    expect(await call<Promise<unknown>>(B.config, "getConfig", key)).toBe(7);
    expect(reads()).toBe(1);
    call(B.config, "clearConfigCache");
    await call<Promise<unknown>>(A.config, "getConfig", key);
    expect(reads()).toBe(2);
  });

  it("a session event subscriber added by copy A hears copy B's sessions", async () => {
    call(A.session, "resetSessionEventSubscribers");
    call(A.appFramework, "resetActivityStateStore");
    const heard: unknown[] = [];
    call(A.session, "subscribeSessionEvents", (e: unknown) => heard.push(e));
    const definition = {
      id: "counter-across-copies",
      capabilities: ["persistent"],
      actions: [{ type: "increment", effects: ["stateWrite"] }],
      initialState: () => ({ count: 0 }),
      validateAction: () => true,
      applyAction: (s: { count: number }) => ({ count: s.count + 1 }),
    };
    const alice = { actorType: "user", actorId: "alice", agentRole: "player" };
    const s = await call<Promise<unknown>>(B.session, "createSession", {
      definition,
      config: {},
      participants: [alice],
    });
    await call<Promise<unknown>>(B.session, "dispatch", {
      session: s,
      definition,
      action: { type: "increment" },
      actor: alice,
    });
    expect(heard).toHaveLength(1);
  });

  it("unjudged screenings counted by copy A are read by copy B; reset by B is A's", async () => {
    const guardian = require("@/platform/moderation/guardian") as Mod;
    const previous = call(guardian, "setGuardian", {
      screen: async () => ({
        action: "escalate",
        screeningUnavailable: true,
        unjudgedReason: "unreadable",
      }),
    });
    try {
      call(B.moderation, "resetUnjudgedCounts");
      await call<Promise<unknown>>(A.moderation, "screenContent", "hello", {
        direction: "input",
        requestId: "r",
      });
      // BECAUSE: with a module-level record per copy, copy B (the readiness read) saw none.
      expect(call<Record<string, number>>(B.moderation, "getUnjudgedCounts")).toEqual({
        unavailable: 0,
        unreadable: 1,
      });
      call(B.moderation, "resetUnjudgedCounts");
      expect(
        call<Record<string, number>>(A.moderation, "getUnjudgedCounts").unreadable
      ).toBe(0);
    } finally {
      call(guardian, "setGuardian", previous);
    }
  });

  it("socket errors absorbed by copy A's connector are read by copy B", async () => {
    const before = call<number>(B.valkey, "valkeyLateSocketErrors");
    const { createServer } = await import("node:net");
    const server = createServer((s) => s.on("error", () => undefined));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const Connector = A.valkey.GuardedValkeyConnector as unknown as new (o: unknown) => {
      connect(): Promise<import("node:net").Socket>;
    };
    const stream = await new Connector({ host: "127.0.0.1", port }).connect();
    stream.emit("error", new Error("first"));
    stream.emit("error", new Error("late"));
    stream.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    // BECAUSE: with a module-level count per copy, copy B read 0 absorbed errors "in this process".
    expect(call<number>(B.valkey, "valkeyLateSocketErrors")).toBe(before + 1);
  });

  it("an overridden approval policy is said once per process, whichever copy applies it", () => {
    mockWarn.mockClear();
    const policy = { version: 909, default: "system", rules: [] };
    expect(call<{ default: string }>(A.policy, "appliedPolicy", policy).default).toBe(
      "user"
    );
    expect(call<{ default: string }>(B.policy, "appliedPolicy", policy).default).toBe(
      "user"
    );
    // BECAUSE: with a set per copy, copy B said it again.
    const said = mockWarn.mock.calls.filter((c) =>
      String(c[0]).startsWith("Approval policy default overridden")
    );
    expect(said).toHaveLength(1);
  });

  it("the floor readings' refusal is alerted once per window per process, whichever copy refuses", async () => {
    call(A.floor, "resetFloorReadingsAlert");
    const tx = {
      query: async () => ({ rows: [{ missing: ["erasure_floor_counts()"] }] }),
    };
    await expect(
      call<Promise<void>>(A.floor, "requireFloorReadings", tx)
    ).rejects.toThrow();
    await expect(
      call<Promise<void>>(B.floor, "requireFloorReadings", tx)
    ).rejects.toThrow();
    // BECAUSE: with a time per copy, copy B alerted a second time inside the window.
    expect(mockAlert).toHaveBeenCalledTimes(1);
    call(B.floor, "resetFloorReadingsAlert");
    await expect(
      call<Promise<void>>(A.floor, "requireFloorReadings", tx)
    ).rejects.toThrow();
    expect(mockAlert).toHaveBeenCalledTimes(2);
  });

  it("a refused erasure is alerted once per window per process, whichever copy refuses", () => {
    call(A.schema, "resetErasureSchemaAlert");
    call(A.schema, "alertErasureSchemaMissing", "an erasure", ["users.x"]);
    call(B.schema, "alertErasureSchemaMissing", "an erasure", ["users.x"]);
    // BECAUSE: with a time per copy, copy B alerted a second time inside the window.
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });
});
