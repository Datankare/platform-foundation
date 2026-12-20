/**
 * __tests__/alert-extra.test.ts — an alert's longer detail goes in the error report's context, not
 * in a tag (platform TASK-235 R4, review R3-B L4)
 *
 * A tag value is cut at 200 characters by Sentry; `raiseAlert`'s `extra` reaches the report as its
 * context (`ErrorContext.extra`), beside the tags.
 *
 * @not-guard: a behaviour test of raiseAlert; it reads no source
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { raiseAlert } from "@/platform/observability/alert";
import { OBSERVABILITY_STATE_KEY } from "@/platform/observability/state-key";
import { resetSingleton, setSingleton } from "@/platform/kernel/singleton";

afterEach(() => resetSingleton(OBSERVABILITY_STATE_KEY));

describe("raiseAlert (R4, R3-B L4)", () => {
  it("passes extra to the error report's context, beside the tags; none when absent", () => {
    const captureMessage = jest.fn();
    setSingleton(OBSERVABILITY_STATE_KEY, {
      metrics: { record: jest.fn() },
      errors: { captureMessage },
    });
    raiseAlert({
      name: "audio.misconfigured",
      message: "m",
      tags: { cause: "converter" },
      extra: { tenants: ["a", "b"] },
    });
    expect(captureMessage).toHaveBeenLastCalledWith("[audio.misconfigured] m", "error", {
      tags: { cause: "converter" },
      extra: { tenants: ["a", "b"] },
    });
    raiseAlert({ name: "x", message: "y", tags: { k: "v" } });
    expect(captureMessage).toHaveBeenLastCalledWith("[x] y", "error", {
      tags: { k: "v" },
    });
  });
});
