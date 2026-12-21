/**
 * @jest-environment node
 */
/**
 * platform/data/__tests__/secret-columns.test.ts — a secret column is a Secret from the moment it
 * is read, and a Secret is never a query value (TASK-241, ADR-063 C6)
 *
 * On a scripted pool: auth_sessions.csrf_token and sealed_tokens come back wrapped, whatever the
 * query; every other column is as the driver gave it; a Secret passed as a value is refused before
 * anything reaches the connection (pg would have written "[redacted]" in its place).
 */

import {
  closeDataPools,
  setDataPoolFactory,
  withOwnerTx,
  withTenantTx,
} from "@/platform/data";
import {
  SECRET_COLUMNS,
  refuseSecretValues,
  withSecretColumns,
} from "@/platform/data/secret-columns";
import { REDACTED, Secret, isSecret } from "@/platform/kernel/secret";
import { runWithTenant } from "@/platform/tenancy/context";
import type { Pool } from "pg";
import { revealSecret } from "@/platform/kernel/secret-reveal";

const A = "aaaaaaaa-0000-4000-8000-0000000000aa";
const CSRF = "csrf-5b9e0c1d2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c";
const SEALED = "v1.0a1b2c3d.AAAAAAAAAAAAAAAA.c2VhbGVk";

let sent: { text: string; values?: unknown[] }[] = [];
let rows: Record<string, unknown>[] = [];

function fakePool(): Pool {
  return {
    connect: async () => ({
      query: async (text: string, values?: unknown[]) => {
        sent.push({ text, values });
        return { rows: /^select/i.test(text) ? rows : [], rowCount: rows.length };
      },
      release: () => undefined,
      on: () => undefined,
      off: () => undefined,
    }),
    end: async () => undefined,
  } as unknown as Pool;
}

const saved = { ...process.env };
beforeEach(async () => {
  process.env = {
    ...saved,
    DATABASE_URL: "postgresql://app_tenant:x@localhost/none",
    DATABASE_OWNER_URL: "postgresql://postgres:x@localhost/none",
    DATABASE_SSL: "disable",
  };
  sent = [];
  rows = [];
  await setDataPoolFactory(() => fakePool());
});
afterAll(async () => {
  await closeDataPools();
  process.env = saved;
});

describe("secret columns are read as Secrets (platform/data)", () => {
  it("names the two columns of auth_sessions, each with what it holds", () => {
    expect(Object.keys(SECRET_COLUMNS).sort()).toEqual(["csrf_token", "sealed_tokens"]);
    for (const why of Object.values(SECRET_COLUMNS)) {
      expect(why.split(/\s+/).length).toBeGreaterThanOrEqual(4);
    }
  });

  it("wraps csrf_token and sealed_tokens in every row a transaction returns, and nothing else", async () => {
    rows = [
      { id_hash: "h1", csrf_token: CSRF, sealed_tokens: SEALED, subject: "u" },
      { id_hash: "h2", csrf_token: null, sealed_tokens: SEALED },
    ];
    const got = await runWithTenant({ tenantId: A, mode: "shared" }, () =>
      withTenantTx(async (tx) => (await tx.query("select * from auth_sessions")).rows)
    );
    const [one, two] = got as Record<string, unknown>[];
    expect(isSecret(one.csrf_token)).toBe(true);
    expect(isSecret(one.sealed_tokens)).toBe(true);
    expect(revealSecret(one.csrf_token as Secret, "session.csrf.compare")).toBe(CSRF);
    expect(revealSecret(one.sealed_tokens as Secret, "session-vault.sealed.open")).toBe(
      SEALED
    );
    expect(one.id_hash).toBe("h1");
    expect(one.subject).toBe("u");
    expect(two.csrf_token).toBeNull();
    // What a route would answer with such a row: no value.
    expect(JSON.stringify(got)).not.toContain(CSRF);
    expect(JSON.stringify(got)).not.toContain(SEALED);
    expect(JSON.stringify(got)).toContain(REDACTED);
  });

  it("the owner's transactions too: the mapping is in the one query path", async () => {
    rows = [{ csrf_token: CSRF }];
    const got = await withOwnerTx(
      "operator",
      async (tx) => (await tx.query("select csrf_token from x")).rows
    );
    expect(isSecret((got[0] as Record<string, unknown>).csrf_token)).toBe(true);
  });

  it("[hostile] a Secret passed as a query value is refused, and nothing reaches the connection", async () => {
    const before = sent.length;
    await expect(
      runWithTenant({ tenantId: A, mode: "shared" }, () =>
        withTenantTx((tx) =>
          tx.query("update auth_sessions set csrf_token = $1", [Secret.of(CSRF)])
        )
      )
    ).rejects.toThrow(/reveal it by name/);
    expect(sent.slice(before).some((q) => /auth_sessions/.test(q.text))).toBe(false);
    expect(JSON.stringify(sent)).not.toContain(CSRF);
  });

  it("[hostile] malformed rows pass through untouched; an empty value stays as it is", () => {
    const odd = [null, 3, "text", { csrf_token: "" }, { csrf_token: 7 }] as unknown[];
    expect(withSecretColumns(odd)).toEqual(odd);
    expect(() => refuseSecretValues(undefined)).not.toThrow();
    expect(() => refuseSecretValues(["a", 1, null])).not.toThrow();
    expect(() => refuseSecretValues(["a", Secret.of("b")])).toThrow(TypeError);
  });

  it("[hostile] a multi-statement query (pg answers an array of results, no rows) passes through", async () => {
    expect(withSecretColumns(undefined as unknown as unknown[])).toBeUndefined();
    await setDataPoolFactory(
      () =>
        ({
          connect: async () => ({
            query: async () => [{ rows: [] }, { rows: [] }],
            release: () => undefined,
            on: () => undefined,
            off: () => undefined,
          }),
          end: async () => undefined,
        }) as unknown as Pool
    );
    const r = await withOwnerTx("operator", (tx) => tx.query("select 1; select 2"));
    expect(r.rows).toBeUndefined();
  });
});
