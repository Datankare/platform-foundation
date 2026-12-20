/**
 * __tests__/tenant-directory-across-copies.test.ts — an operator's tenancy change clears the
 * directory cache installed at boot, whichever module copy makes the change (TASK-240 R2, REVIEW-A
 * M1)
 *
 * The process's tenant directory is installed at boot (platform/providers/registry.ts, ADR-032's
 * registry), so it is the boot copy's CachedTenantDirectory; the operator's routes run
 * platform/tenancy/admin.ts from their own copy. `directoryChanged()` clears the cache only when
 * `getTenantDirectory() instanceof CachedTenantDirectory` — before TASK-240 that check named the
 * route copy's class and was false in a production build, so a removed address, a suspension, a
 * deletion or a restore was served from the old cache for up to 30 s on every instance. Copy A
 * stands for the boot copy, copy B for the operator route's.
 *
 * hostile:role n/a: the operator's permission is the route's (its own tests); this is the cache
 * hostile:self n/a: no account is acted on, a tenant's address
 * hostile:id-spelling n/a: the host's spelling is operator-echo-bound.test.ts's
 *
 * @not-guard: behaviour of the directory cache across module copies; it refuses nothing
 *
 * @jest-environment node
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/platform/data", () => require("./helpers/fake-data").fakeDataModule());

import { fakeData } from "./helpers/fake-data";

type Directory = {
  tenantForHost(host: string): Promise<string | null>;
  removeDomain(tenantId: string, host: string): Promise<boolean>;
  addDomain(tenantId: string, host: string): Promise<unknown>;
  createTenant(input: { id: string; slug: string; name: string }): Promise<unknown>;
};
type DirectoryModule = {
  CachedTenantDirectory: new (inner: Directory) => Directory;
  InMemoryTenantDirectory: new () => Directory;
  setTenantDirectory(d: Directory): void;
  getTenantDirectory(): Directory;
};
type AdminModule = {
  removeTenantDomain(
    operator: { userId: string },
    tenantId: string,
    host: string
  ): Promise<{ ok: boolean }>;
};

function copy(): { directory: DirectoryModule; admin: AdminModule } {
  let out = {} as { directory: DirectoryModule; admin: AdminModule };
  jest.isolateModules(() => {
    out = {
      directory: require("@/platform/tenancy/directory") as DirectoryModule,
      admin: require("@/platform/tenancy/admin") as AdminModule,
    };
  });
  return out;
}

const OPERATOR = { userId: "00000000-0000-4000-9000-0000000000e1" };
const TENANT = "00000000-0000-4000-8000-0000000000bb";
const HOST = "removed.example.test";

describe("an operator's change clears the boot copy's directory cache (REVIEW-A M1)", () => {
  beforeEach(() => fakeData().reset());

  it("a removed address is not served from the cache after copy B's operator removes it", async () => {
    const boot = copy();
    const route = copy();
    expect(route.directory.CachedTenantDirectory).not.toBe(
      boot.directory.CachedTenantDirectory
    );
    // Boot: copy A installs its cached directory over an in-memory store holding the address.
    const inner = new boot.directory.InMemoryTenantDirectory();
    await inner.createTenant({ id: TENANT, slug: "removed", name: "Removed" });
    await inner.addDomain(TENANT, HOST);
    boot.directory.setTenantDirectory(new boot.directory.CachedTenantDirectory(inner));
    const installed = route.directory.getTenantDirectory();
    expect(await installed.tenantForHost(HOST)).toBe(TENANT); // primes the cache
    // The route's SQL removes the address (the fake answers it mapped, with another left); the
    // store under the cache no longer has it.
    fakeData().answer = (sql) =>
      /count\(\*\)::int as n/.test(sql) ? [{ n: 2, mapped: true }] : [];
    await inner.removeDomain(TENANT, HOST);
    const r = await route.admin.removeTenantDomain(OPERATOR, TENANT, HOST);
    expect(r.ok).toBe(true);
    // BECAUSE: without the mark, copy B's `instanceof CachedTenantDirectory` is false for copy A's
    // directory, nothing is cleared, and the removed address still answers the tenant.
    expect(await installed.tenantForHost(HOST)).toBeNull();
  });

  it("[hostile] a directory that is not a CachedTenantDirectory is not cleared, and nothing throws", async () => {
    const route = copy();
    const plain = new route.directory.InMemoryTenantDirectory();
    const lookAlike = Object.assign(Object.create(plain) as Directory, {
      clear: jest.fn(),
    });
    route.directory.setTenantDirectory(lookAlike);
    fakeData().answer = (sql) =>
      /count\(\*\)::int as n/.test(sql) ? [{ n: 2, mapped: true }] : [];
    const r = await route.admin.removeTenantDomain(OPERATOR, TENANT, HOST);
    expect(r.ok).toBe(true);
    expect((lookAlike as unknown as { clear: jest.Mock }).clear).not.toHaveBeenCalled();
  });
});
