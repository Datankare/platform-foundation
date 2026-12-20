/**
 * @jest-environment node
 */
/**
 * A directory conflict is recognised across module copies (TASK-206, TASK-240).
 *
 * The admin console walk found an address already mapped answering 500 instead of
 * tenant.conflict: in a production build the directory boot installs (instrumentation's bundle)
 * and the route that catches its error load platform/tenancy/directory.ts separately, so
 * `instanceof TenantDirectoryConflictError` was false. TASK-206 read the error by name and code;
 * TASK-240 marks the class (ADR-062), so `instanceof` itself holds and a look-alike is refused. A
 * second module instance stands for the other bundle here.
 */
import {
  InMemoryTenantDirectory,
  TenantDirectoryConflictError,
  isTenantDirectoryConflict,
} from "@/platform/tenancy/directory";

function otherBundle(): typeof import("@/platform/tenancy/directory") {
  let mod: typeof import("@/platform/tenancy/directory") | undefined;
  jest.isolateModules(() => {
    mod = jest.requireActual<typeof import("@/platform/tenancy/directory")>(
      "@/platform/tenancy/directory"
    );
  });
  return mod!;
}

describe("a directory conflict from another copy of the module (TASK-206)", () => {
  it("is a conflict, and an instance of this copy's class (TASK-240)", async () => {
    const other = otherBundle();
    expect(other.TenantDirectoryConflictError).not.toBe(TenantDirectoryConflictError);
    const directory = new other.InMemoryTenantDirectory();
    const err = await directory
      .addDomain("00000000-0000-4000-8000-000000000001", "localhost")
      .catch((e: unknown) => e);
    // BECAUSE: the native check (what instanceof was before the mark) is false across the copies.
    expect(
      Function.prototype[Symbol.hasInstance].call(TenantDirectoryConflictError, err)
    ).toBe(false);
    expect(err).toBeInstanceOf(TenantDirectoryConflictError);
    expect(isTenantDirectoryConflict(err)).toBe(true);
    expect((err as { code: string }).code).toBe("tenant.domain_taken");
  });

  it("[self-test] anything else is not one: a plain error, a look-alike, null", async () => {
    const mine = await new InMemoryTenantDirectory()
      .addDomain("00000000-0000-4000-8000-000000000001", "localhost")
      .catch((e: unknown) => e);
    expect(isTenantDirectoryConflict(mine)).toBe(true);
    expect(isTenantDirectoryConflict(new Error("Host is mapped"))).toBe(false);
    expect(
      isTenantDirectoryConflict(
        Object.assign(new Error("x"), {
          name: "TenantDirectoryConflictError",
          code: "other",
        })
      )
    ).toBe(false);
    // TASK-240: the name and a conflict code no longer pass — only an instance does.
    expect(
      isTenantDirectoryConflict(
        Object.assign(new Error("x"), {
          name: "TenantDirectoryConflictError",
          code: "tenant.domain_taken",
        })
      )
    ).toBe(false);
    expect(isTenantDirectoryConflict(null)).toBe(false);
  });
});
