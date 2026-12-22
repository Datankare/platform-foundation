/**
 * @jest-environment node
 */
/**
 * __tests__/data-sql-hygiene.test.ts — data access stays inside its rules (ADR-053 D4)
 *
 * @guard database access outside platform/data, SQL built from values, an unlisted owner transaction
 *
 *  1. Only platform/data talks to the Postgres driver.
 *  2. Only platform/data sets the tenant (app.tenant_id); a stray set_config elsewhere could put a
 *     transaction in another tenant (__tests__/db proves that the setting is what isolates).
 *  3. SQL text is never built from values: no template literal with a substitution, and no string
 *     concatenation, is passed to tx.query. Values go in as parameters.
 *  4. The owner connection (outside row-level security) is used only from the files listed here,
 *     each for a named purpose — directly, or through a function that lends its caller an owner
 *     transaction (catalogTx): every caller of such a lender is an owner caller too, traced to a
 *     fixed point with the compiler API (helpers/owner-scan.ts; TASK-194, audit C-12 — the list
 *     matched the literal `withOwnerTx(` text, so a lender's callers were never reviewed).
 *  5. Where a config write goes is the caller's explicit choice: no ConfigWriteTarget parameter
 *     is optional or defaulted (the platform default is written on the owner connection).
 */

import { productionSources, read } from "./helpers/route-policy";
import { scanOwnerLenders } from "./helpers/owner-scan";

const SOURCES = productionSources();
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Files allowed to open owner transactions, and why. A new one is a reviewed change. */
const OWNER_CALLERS: Readonly<Record<string, string>> = {
  "platform/data/tx.ts": "defines it",
  "platform/data/index.ts": "re-exports it",
  "platform/tenancy/postgres-directory.ts":
    "the tenant directory: listing and managing tenants is an operator's (ADR-053 D7)",
  "platform/tenancy/admin.ts":
    "operating tenants: provisioning, addresses, state, deletion, purge, export (ADR-053 D7)",
  "platform/tenancy/identity.ts":
    "an identity's existing account, in whichever tenant holds it, before assigning its tenant (ADR-053 D2)",
  "platform/auth/platform-config.ts":
    "platform defaults (single-tenant administrators, operators) and operator-set tenant values (ADR-053 D5)",
  "app/api/admin/ai/handlers/shared.ts":
    "command-bar changes to the shared role and entitlement catalog, after mayChangePlatformCatalog (ADR-053 D5)",
  "app/api/admin/ai/handlers/roles.ts":
    "catalogTx: role-catalog changes (create, delete, duplicate, permissions), each after mayChangePlatformCatalog and the role rules, and the reads they are checked against (ADR-053 D5)",
  "app/api/admin/ai/handlers/entitlements.ts":
    "catalogTx: entitlement-group changes (create, turn on or off), each after mayChangePlatformCatalog and the grant rule, and the reads they are checked against (ADR-053 D5)",
  "app/api/admin/entitlements/route.ts":
    "turning a shared entitlement group on or off, after mayChangePlatformCatalog (ADR-053 D5)",
  "platform/auth/gdpr-deletion.ts":
    "an account's erasure, in its own call (purpose erasure): its mentions in other tenants' audit records (an operator's act about it) and its attribution across the deployment erased with it (TASK-193, audit A-3; TASK-231, ADR-060 E2, E3)",
  "platform/admin/config-approval.ts":
    "the config.expire-approvals platform job: expiring stale approvals across tenants (TASK-036, ADR-056 D3)",
  "platform/admin/hold-withdrawal.ts":
    "a platform-scope reduction's withdrawal: finding the tenants holding platform-scope holds of the key, ids only — the withdrawal then runs as each tenant (review 14 L-4)",
  "platform/auth/identity-relink.ts":
    "the operator command re-linking accounts to a new identity pool: the address's accounts in whichever tenant holds them, changed with their audit record in one transaction (TASK-174)",
  "platform/gdpr/erasure-attestation.ts":
    "two operators attesting an external erasure the system cannot verify, on the erased account's tenant's record (TASK-193 round 1)",
  "platform/gdpr/erasure-status.ts":
    "the operators' Erasures view: the open erasures across tenants and the operators who may attest them, read-only, behind GET /api/operator/erasures (platform_operate; TASK-202, S3-E19)",
  "platform/auth/identity-relink-command.ts":
    "the operator's re-link command (scripts/relink-identities): calls relinkIdentities, which lends the owner transaction only to its `onChunk` hook — the command passes none (found by the round 1 scan, A5: a hook reached through an object parameter)",
  "platform/admin/eligible-approvers.ts":
    "who could approve a dual-controlled action across the deployment (staffOfDeployment: the accounts holding platform_operate in every tenant, read-only), for the refusal up front and operator readiness (TASK-203, N-24)",
  "platform/admin/dual-control-readiness.ts":
    "operator readiness's dual-control check: every tenant's name and its staff, read-only, to name each tenant where an action has no eligible approver (GET /api/operator/readiness, platform_operate; TASK-203, N-24)",
  "platform/agents/effect-settlement.ts":
    "the operator console's external calls of unknown outcome across tenants, read-only, and an operator's decision on one, recorded first — behind GET /api/operator/jobs and POST /api/operator/jobs/effects/[id] (platform_operate; TASK-215, audit B-12)",
  "platform/jobs/postgres-store.ts":
    "the job runner: claiming, settling and scheduling every tenant's jobs; operators' cross-tenant job views (ADR-056 D2)",
};

/** .query(`…${…}…`  or  .query("…" + x  or  .query(x + "…" — SQL text built from values. */
const SQL_FROM_VALUES =
  /\.query(?:\s*<[^>]*>)?\s*\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+|[\w.]+\s*\+)/;

describe("data access hygiene (ADR-053 D4)", () => {
  it("finds the sources (self-test)", () => {
    expect(SOURCES.length).toBeGreaterThan(100);
  });

  it("only platform/data imports the Postgres driver", () => {
    const offenders = SOURCES.filter(
      (f) =>
        !f.startsWith("platform/data/") &&
        /from\s+["']pg["']|require\(["']pg["']\)/.test(read(f))
    );
    expect(offenders).toEqual([]);
  });

  it("only platform/data sets app.tenant_id", () => {
    const offenders = SOURCES.filter(
      (f) => f !== "platform/data/tx.ts" && /app\.tenant_id/.test(strip(read(f)))
    );
    expect(offenders).toEqual([]);
  });

  it("never builds SQL text from values", () => {
    const hits: string[] = [];
    for (const f of SOURCES) {
      const src = strip(read(f));
      for (const m of src.matchAll(new RegExp(SQL_FROM_VALUES, "g")))
        hits.push(`${f}: ${m[0]}`);
    }
    expect(hits).toEqual([]);
  });

  it("opens owner transactions only from the listed files", () => {
    const offenders = SOURCES.filter(
      (f) =>
        !(f in OWNER_CALLERS) && /\bwithOwner(?:Tx|Snapshot)\s*\(/.test(strip(read(f)))
    );
    expect(offenders).toEqual([]);
    for (const f of Object.keys(OWNER_CALLERS)) expect(SOURCES).toContain(f);
  });

  const OWNER_SCAN = scanOwnerLenders(SOURCES.map((f) => ({ path: f, text: read(f) })));

  it("finds the owner lenders it means to (self-test)", () => {
    expect(OWNER_SCAN.lenders.catalogTx).toBe("app/api/admin/ai/handlers/shared.ts");
  });

  it("every caller of a function lending an owner transaction is a listed owner caller", () => {
    const unlisted = Object.entries(OWNER_SCAN.lenderCallers)
      .filter(([f]) => !(f in OWNER_CALLERS))
      .map(([f, lenders]) => `${f} → ${lenders.join(", ")}`);
    expect(unlisted).toEqual([]);
  });

  it("no ConfigWriteTarget parameter is optional or defaulted", () => {
    expect(OWNER_SCAN.defaultedTargets).toEqual([]);
  });

  it("traces lenders through lenders, and not fixed-statement owner functions (self-test)", () => {
    const scan = scanOwnerLenders([
      {
        path: "a.ts",
        text:
          "export function lend(fn) { return withOwnerTx('x', fn); }\n" +
          "export function lend2(cb) { return lend((tx) => cb(tx)); }\n" +
          "export function fixed(id) { return withOwnerTx('x', (tx) => tx.query('q', [id])); }\n" +
          "export function sink(w) { return withOwnerTx('x', async (tx) => w('chunk')); }\n" +
          "export function write(k, target: ConfigWriteTarget = DEFAULT) {}",
      },
      { path: "b.ts", text: "lend2((tx) => tx.query('anything')); fixed(1); sink(log);" },
    ]);
    expect(scan.lenders).toEqual({ lend: "a.ts", lend2: "a.ts" });
    expect(scan.lenderCallers).toEqual({ "b.ts": ["lend2"] });
    expect(scan.defaultedTargets).toEqual(["a.ts: write(target)"]);
  });

  it("traces object-literal lenders and callbacks forwarded through properties and objects (self-test, round 1 A5)", () => {
    const scan = scanOwnerLenders([
      {
        path: "a.ts",
        text:
          "export const store = { run: (fn) => withOwnerTx('x', fn), fixed: (id) => withOwnerTx('x', (tx) => tx.query('q', [id])) };\n" +
          "export const svc = { exec(opts) { return withOwnerTx('x', opts.work); } };\n" +
          "export function viaObject(cb) { return run({ work: cb }); }\n" +
          "export function viaProp({ work }) { return withOwnerTx('x', (tx) => work(tx)); }\n" +
          "export function viaCallObj(opts) { return withOwnerTx('x', (tx) => opts.work({ tx })); }\n" +
          "export function viaArray(cb) { return run([cb]); }\n" +
          "export function sink(w) { return withOwnerTx('x', async (tx) => w.write('chunk')); }",
      },
      {
        path: "b.ts",
        text: "store.run((tx) => tx.query('q')); svc.exec({ work: (tx) => tx }); store.fixed(1); sink(log);",
      },
    ]);
    expect(scan.lenders).toEqual({
      run: "a.ts",
      exec: "a.ts",
      viaObject: "a.ts",
      viaProp: "a.ts",
      viaCallObj: "a.ts",
      viaArray: "a.ts",
    });
    expect(scan.lenderCallers).toEqual({ "b.ts": ["exec", "run"] });
  });

  it("[self-test] recognises SQL built from values", () => {
    const re = SQL_FROM_VALUES;
    expect(re.test("tx.query(`select ${x}`)")).toBe(true);
    expect(re.test('tx.query("select " + x)')).toBe(true);
    expect(re.test("tx.query(base + where)")).toBe(true);
    expect(re.test('tx.query("select $1", [x])')).toBe(false);
    expect(re.test("tx.query<Row>(`select a\n from b where c = $1`, [x])")).toBe(false);
  });
});
