/**
 * __tests__/build-settings-check.test.ts — a deployment the boot would refuse stops at its build
 * (TASK-235; DESIGN-56f2 §4.5, S2; CONFIRM-56f2 CF2-2)
 *
 * The check runs as npm's `prebuild` in plain Node (as a host's build does) through
 * scripts/run-ts.mjs, so each case runs it in a child process with only the case's settings: unset
 * → exit 0; a retired or unknown AUDIO_CONVERTER, a stray AUDIO_CONVERTER_URL/KEY, or the mock
 * speech-to-text outside the harness → exit 1, each named and no value printed. Running it also
 * proves its whole import graph loads outside Next (a `server-only` import fails here).
 *
 * @not-guard: runs the build check in a child process; it reads only package.json's prebuild line
 */

import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { allowsHarnessSwitches } from "@/platform/providers/environment-contract";
import { harnessAllowed } from "@/platform/voice/stt-settings";

const ROOT = join(__dirname, "..");
const SECRET = "sk-a-value-that-must-never-be-printed";

function runCheck(settings: Record<string, string>): { status: number; out: string } {
  const r = spawnSync(
    process.execPath,
    ["--import", "./scripts/run-ts.mjs", "scripts/check-build-settings.ts"],
    {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ...settings,
      } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 60_000,
    }
  );
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe("the build-time settings check (S2)", () => {
  it("package.json runs it before every build", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.prebuild).toBe(
      "node --import ./scripts/run-ts.mjs scripts/check-build-settings.ts"
    );
    expect(pkg.scripts.build).toMatch(/^next build/);
  });

  it("nothing set: passes (exit 0)", () => {
    const r = runCheck({});
    expect(r).toMatchObject({ status: 0 });
    expect(r.out).toContain(
      "check-build-settings: the audio and speech settings are usable."
    );
  }, 60_000);

  it.each(["mock", "ffmpeg-service", "foo"])(
    "AUDIO_CONVERTER=%s stops the build, the accepted ids named, the value never shown",
    (value) => {
      const r = runCheck({ AUDIO_CONVERTER: value });
      expect(r.status).toBe(1);
      expect(r.out).toContain(
        "check-build-settings: this deployment would refuse to start, so the build stops here."
      );
      expect(r.out).toContain(
        "AUDIO_CONVERTER is set to a value that is not one of: passthrough (the value is not shown)"
      );
      expect(r.out).not.toContain(`"${value}"`);
      expect(r.out).toContain("The current deployment keeps serving.");
    },
    60_000
  );

  it.each([
    ["a key pasted into the wrong variable", `sk-${"x".repeat(40)}`],
    [
      "an id-shaped key (32 lower-case hex characters)",
      "0123456789abcdef0123456789abcdef",
    ],
    ["a value that would forge a log line", "mock\n::error::forged"],
    ["upper case", "FOO"],
  ])(
    "(R2, A-L7; R3, NF-7) AUDIO_CONVERTER as %s stops the build: set, refused, never shown",
    (_name, value) => {
      const r = runCheck({ AUDIO_CONVERTER: value });
      expect(r.status).toBe(1);
      expect(r.out).toContain(
        "AUDIO_CONVERTER is set to a value that is not one of: passthrough (the value is not shown)"
      );
      expect(r.out).not.toContain(value);
      expect(r.out).not.toContain(`${value.length} characters`);
    },
    60_000
  );

  it.each([`key-${"Z".repeat(30)}`, "0123456789abcdef0123456789abcdef"])(
    "(R2, A-L7; R3, NF-7) STT_PROVIDER with an unrecognised value (%s) is shown only by its length",
    (value) => {
      const r = runCheck({ STT_PROVIDER: value });
      expect(r.status).toBe(1);
      expect(r.out).toContain(
        `STT_PROVIDER is an unrecognised value (${value.length} characters)`
      );
      expect(r.out).not.toContain(value);
    },
    60_000
  );

  it.each(["AUDIO_CONVERTER_URL", "AUDIO_CONVERTER_KEY"])(
    "a stray %s stops the build: named, its value never printed",
    (name) => {
      const r = runCheck({ [name]: SECRET });
      expect(r.status).toBe(1);
      expect(r.out).toContain(
        `${name} is set, but the selected audio converter (passthrough) does not use it — remove it`
      );
      expect(r.out).not.toContain(SECRET);
    },
    60_000
  );

  it("STT_PROVIDER=mock with DEPLOYMENT_HOST unset stops the build; under the harness it passes", () => {
    const r = runCheck({ STT_PROVIDER: "mock" });
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'STT_PROVIDER is "mock" but DEPLOYMENT_HOST is not "local" or "ci"'
    );
    expect(runCheck({ STT_PROVIDER: "mock", DEPLOYMENT_HOST: "ci" }).status).toBe(0);
  }, 60_000);

  it("the build check's harness rule is the contract's (allowsHarnessSwitches) for every host value", () => {
    for (const host of [undefined, "", "ci", "local", " ci", "CI", "vercel", "local "]) {
      const env = host === undefined ? {} : { DEPLOYMENT_HOST: host };
      expect([host, harnessAllowed(env)]).toEqual([host, allowsHarnessSwitches(env)]);
    }
  });
});
