/**
 * @jest-environment node
 */
/**
 * __tests__/canary-build.test.ts — the canary check's own rules, without its build (platform
 * TASK-235 R6/R7/R7B)
 *
 * scripts/canary-build-check.mjs proves by outcome that no secret reaches the browser through what
 * it covers (its header says what that is, and what it is not). Its build and render run in
 * __tests__/canary-build.outcome.test.ts, once per pipeline (R7B, review R6-B M2): its own step,
 * `npm run test:canary` — CI's "Layer 2 — The canary build" after the build, and macOS's job (the
 * owner's Mac job once its runner has a unit for it). Every other jest pass leaves that file out by
 * testPathIgnorePatterns (package.json's jest configuration, so the core and coverage passes too)
 * and says so on stderr (helpers/db-global-setup.ts) — never silently. Two builds never run at once
 * (the script's lock).
 *
 * This file runs in every pass (it builds nothing): the setting coverage check, the registers, the
 * session cookie, where the build runs, CI's canary step, and the cleanup and lock self-tests.
 *
 * @guard a canary CI step replayed by another jest command, or one that keeps the job's database
 *
 * hostile:role n/a: no route is called as a caller; the pages are rendered as a first visit is
 * hostile:self n/a: no account is read
 * hostile:store-down n/a: the server runs on its in-memory stores (the harness), no store is
 * reached
 * hostile:id-spelling n/a: no id is read
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANARY_LEFT_OUT_LINE,
  CANARY_OUTCOME_TEST,
  canaryLeftOut,
  canaryPass,
} from "./helpers/canary-pass";
import { parse } from "yaml";
import { alive, leakLines, runGroup } from "./helpers/canary-run";

const ROOT = join(__dirname, "..");
const SCRIPT = "scripts/canary-build-check.mjs";

/** What CI's canary steps hold, as a list the test compares (each fact named beside it). */
const CANARY_STEP_HOLDS: unknown[] = [
  "the replay is npm run test:canary",
  true,
  "no other jest command",
  false,
  "the database settings emptied",
  "",
  "",
];

/** CI's canary seed step and test:canary step, read from a workflow, as CANARY_STEP_HOLDS. */
function canaryStepFacts(workflow: string): unknown[] {
  const ci = parse(workflow) as {
    jobs: Record<
      string,
      { steps?: { name?: string; run?: string; env?: Record<string, string> }[] }
    >;
  };
  const steps = Object.values(ci.jobs).flatMap((j) => j.steps ?? []);
  const seed = steps.filter(
    (s) => s.name === "Layer 2 — The property tests' seed for the canary build"
  );
  const step = steps.filter((s) => (s.run ?? "").startsWith("npm run test:canary"));
  if (seed.length !== 1 || step.length !== 1)
    return [`one seed step and one canary step, not ${seed.length} and ${step.length}`];
  return [
    "the replay is npm run test:canary",
    /replay a property failure with FC_SEED=\$seed npm run test:canary"/.test(
      seed[0]!.run ?? ""
    ),
    "no other jest command",
    /npx jest|jest </.test(seed[0]!.run ?? ""),
    "the database settings emptied",
    step[0]!.env?.TEST_DATABASE_URL,
    step[0]!.env?.TEST_DATABASE_OWNER_URL,
  ];
}

describe("the canary's setting coverage (R7, reviews R6-A H-1 / L-3, R6-B L2)", () => {
  it("every setting the app's code reads carries a canary or is listed as not secret, with its reason", () => {
    const r = spawnSync(process.execPath, [SCRIPT, "--coverage-only"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const cov = JSON.parse(r.stdout) as {
      canaried: string[];
      read: string[];
      notSecret: Record<string, string>;
      renderFixed: Record<string, string>;
      problems: string[];
    };
    expect(cov.problems).toEqual([]);
    // The settings the reviews named carry a canary, at build and at render.
    for (const n of [
      "SENTRY_DSN",
      "UPSTASH_REDIS_REST_URL",
      "ACRCLOUD_HOST",
      "DATABASE_URL",
    ]) {
      expect([n, cov.canaried.includes(n), n in cov.renderFixed]).toEqual([
        n,
        true,
        false,
      ]);
    }
    for (const n of cov.read)
      expect([n, cov.canaried.includes(n) || n in cov.notSecret]).toEqual([n, true]);
    for (const [n, why] of [
      ...Object.entries(cov.notSecret),
      ...Object.entries(cov.renderFixed),
    ])
      expect([n, why.length > 10]).toEqual([n, true]);
  });

  it("[self-test] the leak block is the script's own, not a build's bullet list", () => {
    const failedBuild =
      "canary: FAILED — next build failed:\nPossible causes:\n  - node_modules is being reorganized\n";
    expect(leakLines(failedBuild)).toEqual([]);
    expect(
      leakLines(
        "x\ncanary: LEAK — 1 found:\n  - A canary in /\ncanary: END LEAK\n  - not a leak\n"
      )
    ).toEqual(["A canary in /"]);
  });
});

describe("the canary's inputs and where it runs (R7, reviews R6-A N-2, R6-B M2 / N3)", () => {
  it("the session cookie's name is the module's own answer in a production build, not a pattern over its text", () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cookie-test-"));
    try {
      // Declared in the other order from the real file: a pattern takes the first declaration.
      const source = join(dir, "session-cookie.ts");
      writeFileSync(
        source,
        [
          'export const LOCAL_SESSION_COOKIE = "local_session";',
          'export const SESSION_COOKIE = "__Host-prod_session";',
          'export const secureCookies = (): boolean => process.env.NODE_ENV === "production";',
          "export const sessionCookieName = (): string => (secureCookies() ? SESSION_COOKIE : LOCAL_SESSION_COOKIE);",
        ].join("\n")
      );
      const r = spawnSync(process.execPath, [SCRIPT, "--session-cookie", source], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(["the cookie the render sends", r.stdout.trim()]).toEqual([
        "the cookie the render sends",
        "__Host-prod_session",
      ]);
      const real = spawnSync(
        process.execPath,
        [SCRIPT, "--session-cookie", join(ROOT, "platform/auth/session-cookie.ts")],
        { cwd: ROOT, encoding: "utf8" }
      );
      expect(real.stdout.trim()).toBe("__Host-pf_session");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a missing or unparsable register fails the check; it never reads as an empty list; an unlisted computed read fails the coverage", () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-registers-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      mkdirSync(join(dir, "docs"));
      mkdirSync(join(dir, "platform/providers"), { recursive: true });
      writeFileSync(
        join(dir, "docs/credential-register.json"),
        JSON.stringify({ credentials: [{ name: "A_KEY" }] })
      );
      writeFileSync(
        join(dir, "platform/providers/environment-contract.ts"),
        'export const CORE_SELECTOR_VALUES = {\n  X_STORE: ["memory"],\n};\n'
      );
      const run = () =>
        spawnSync(process.execPath, [join(ROOT, SCRIPT), "--registers-only"], {
          cwd: dir,
          encoding: "utf8",
        });
      const missing = run();
      writeFileSync(join(dir, "client-credential-register.json"), "{ not json");
      const broken = run();
      writeFileSync(
        join(dir, "client-credential-register.json"),
        JSON.stringify({ serverReads: [] })
      );
      const fine = run();
      expect([
        "a missing register passes",
        missing.status === 0,
        "an unparsable register passes",
        broken.status === 0,
      ]).toEqual([
        "a missing register passes",
        false,
        "an unparsable register passes",
        false,
      ]);
      expect(`${missing.stderr}${broken.stderr}`).toMatch(
        /client-credential-register\.json is missing/
      );
      expect(`${broken.stderr}`).toMatch(
        /client-credential-register\.json does not parse/
      );
      expect([fine.status, JSON.parse(fine.stdout)]).toEqual([
        0,
        { serverReads: 0, settings: 2 },
      ]);
      // A read by a computed name that no one listed fails the coverage (R7, review R6-A L-3).
      mkdirSync(join(dir, "lib"));
      writeFileSync(
        join(dir, "lib/zread.ts"),
        "export const read = (name: string) => process.env[name];\n"
      );
      // R7B: the same class by other spellings — a key built from parts, the whole of process.env
      // destructured, spread or handed to a call; and the one form read through (process.env handed
      // to a parameter named env) is not one.
      const forms: Record<string, string> = {
        "lib/zconcat.ts": 'export const a = (b: string) => process.env["A_" + b];\n',
        "lib/ztemplate.ts": "export const a = (b: string) => process.env[`A_${b}`];\n",
        "lib/zdestructure.ts": "const { A_KEY: k } = process.env;\nexport const a = k;\n",
        "lib/zspread.ts": "export const all = { ...process.env };\n",
        "lib/zcall.ts":
          "export const a = (f: (e: object) => string) => f(process.env);\n",
        "lib/zenvparam.ts":
          "export const a = (env: { A_KEY?: string } = process.env) => env.A_KEY;\n",
      };
      for (const [rel, text] of Object.entries(forms))
        writeFileSync(join(dir, rel), text);
      const cov = spawnSync(process.execPath, [join(ROOT, SCRIPT), "--coverage-only"], {
        cwd: dir,
        encoding: "utf8",
      });
      expect((JSON.parse(cov.stdout) as { problems: string[] }).problems.sort()).toEqual(
        [
          "lib/zcall.ts",
          "lib/zconcat.ts",
          "lib/zdestructure.ts",
          "lib/zread.ts",
          "lib/zspread.ts",
          "lib/ztemplate.ts",
        ].map(
          (f) =>
            `${f} reads a setting by a computed name and is not a listed dynamic read`
        )
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the build runs in its own step only: every other pass leaves its file out by its ignore patterns and says so; loaded elsewhere, it fails naming its step", () => {
    // Its own step (R7B, review R6-B M2): CANARY_BUILD=1, set by npm run test:canary only.
    expect(canaryPass({ CANARY_BUILD: "1" }).runs).toBe(true);
    for (const env of [{}, { REQUIRE_DB_TESTS: "1" }, { CANARY_BUILD: "true" }]) {
      const pass = canaryPass(env);
      expect([JSON.stringify(env), "builds", pass.runs]).toEqual([
        JSON.stringify(env),
        "builds",
        false,
      ]);
      expect(pass.why).toMatch(/npm run test:canary/);
    }
    const pkg = require("../package.json") as {
      scripts: Record<string, string>;
      jest: { testPathIgnorePatterns?: string[] };
    };
    const core = require("../jest.core.config.cjs") as {
      testPathIgnorePatterns: string[];
    };
    // The base configuration (npm test, coverage, time zone) and the core pass leave it out.
    expect([
      "npm test leaves it out",
      canaryLeftOut(pkg.jest.testPathIgnorePatterns ?? [], ROOT),
      "the core pass leaves it out",
      canaryLeftOut(core.testPathIgnorePatterns, ROOT),
      "the light tests stay in",
      (pkg.jest.testPathIgnorePatterns ?? []).some((p) =>
        new RegExp(p.replace("<rootDir>", ROOT)).test(
          `${ROOT}/__tests__/canary-build.test.ts`
        )
      ),
    ]).toEqual([
      "npm test leaves it out",
      true,
      "the core pass leaves it out",
      true,
      "the light tests stay in",
      false,
    ]);
    // Its own step puts it back, alone, with the switch set.
    const step = pkg.scripts["test:canary"] ?? "";
    expect([
      "sets CANARY_BUILD=1",
      /^CANARY_BUILD=1 jest /.test(step),
      "overrides the ignore pattern",
      step.includes("--testPathIgnorePatterns=/node_modules/ "),
      "runs the build's file alone",
      step.endsWith(` --testPathPatterns=${CANARY_OUTCOME_TEST}`),
      "one build at a time in its pass",
      step.includes("--runInBand"),
    ]).toEqual([
      "sets CANARY_BUILD=1",
      true,
      "overrides the ignore pattern",
      true,
      "runs the build's file alone",
      true,
      "one build at a time in its pass",
      true,
    ]);
  });

  it("a pass that leaves the build out says so on stderr; its own step does not", () => {
    // Two real jest runs that run no test (globalSetup runs all the same), with no database.
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^TEST_DATABASE/.test(k)) delete env[k];
    const jest = (extra: string[]) =>
      spawnSync(
        process.execPath,
        [
          "node_modules/jest/bin/jest.js",
          "--runInBand",
          "--testNamePattern=^no test has this name$",
          ...extra,
          "--",
          "__tests__/canary-build.test.ts",
        ],
        { cwd: ROOT, encoding: "utf8", env, timeout: 120_000 }
      ).stderr;
    expect([
      "an ordinary pass says it",
      jest([]).includes(CANARY_LEFT_OUT_LINE.trim()),
      "the canary's own step says it",
      jest(["--testPathIgnorePatterns=/node_modules/"]).includes(
        CANARY_LEFT_OUT_LINE.trim()
      ),
    ]).toEqual([
      "an ordinary pass says it",
      true,
      "the canary's own step says it",
      false,
    ]);
  }, 180_000);

  it("loaded without CANARY_BUILD=1, the build's file fails and names its step: it never skips (TASK-209)", () => {
    // A real jest run of the file, its ignore pattern overridden but the switch not set.
    const env = { ...process.env };
    for (const k of Object.keys(env))
      if (/^TEST_DATABASE|^CANARY_BUILD$/.test(k)) delete env[k];
    const r = spawnSync(
      process.execPath,
      [
        "node_modules/jest/bin/jest.js",
        "--runInBand",
        "--testPathIgnorePatterns=/node_modules/",
        "--",
        CANARY_OUTCOME_TEST,
      ],
      { cwd: ROOT, encoding: "utf8", env, timeout: 120_000 }
    );
    expect([
      "fails",
      r.status !== 0,
      "names its step",
      r.stderr.includes(
        `canary-build.outcome.test.ts runs only in its own step: ${canaryPass({}).why}`
      ),
      "skips nothing",
      /\b[1-9]\d* skipped\b/.test(r.stderr),
    ]).toEqual(["fails", true, "names its step", true, "skips nothing", false]);
  }, 180_000);

  it("CI's canary step: replayed by its own command, and no copy of the job's database", () => {
    // R7B step 5: the seed step's replay hint is npm run test:canary (every other pass leaves the
    // file out, and a plain jest pass named after the leftover check is one TASK-223 refuses); the
    // step empties the database settings, so globalSetup copies nothing (it reaches no database).
    expect(
      canaryStepFacts(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"))
    ).toEqual(CANARY_STEP_HOLDS);
  });

  it("[self-test] a seed step replayed by npx jest, or a step that keeps the database, is reported", () => {
    const ci = (replay: string, env: string) =>
      [
        "jobs:",
        "  ci:",
        "    steps:",
        "      - name: Layer 2 — The property tests' seed for the canary build",
        `        run: echo "replay a property failure with FC_SEED=$seed ${replay}"`,
        "      - name: Layer 2 — The canary build",
        "        run: npm run test:canary",
        ...(env ? ["        env:", env] : []),
      ].join("\n");
    const held = '          TEST_DATABASE_URL: ""\n          TEST_DATABASE_OWNER_URL: ""';
    expect(canaryStepFacts(ci("npm run test:canary", held))).toEqual(CANARY_STEP_HOLDS);
    expect(canaryStepFacts(ci("npx jest __tests__/x.test.ts", held))).toEqual([
      "the replay is npm run test:canary",
      false,
      "no other jest command",
      true,
      ...CANARY_STEP_HOLDS.slice(4),
    ]);
    expect(canaryStepFacts(ci("npm run test:canary", ""))).toEqual([
      ...CANARY_STEP_HOLDS.slice(0, 5),
      undefined,
      undefined,
    ]);
    expect(canaryStepFacts("jobs:\n  ci:\n    steps: []\n")).toEqual([
      "one seed step and one canary step, not 0 and 0",
    ]);
  });
});

describe("the canary's cleanup (R7, review R6-B L3)", () => {
  it("SIGTERM stops the script's process groups and removes its scratch directory and lock", async () => {
    const child = spawn(process.execPath, [SCRIPT, "--signal-self-test"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += String(d)));
    child.stderr.on("data", (d: Buffer) => (out += String(d)));
    const exited = new Promise<number | null>((resolve) =>
      child.on("close", (c) => resolve(c))
    );
    const ready = await new Promise<{ scratch: string; child: number; lock: string }>(
      (resolve, reject) => {
        const t = setTimeout(() => {
          clearInterval(poll);
          reject(new Error(`not ready: ${out}`));
        }, 20_000);
        const poll = setInterval(() => {
          const m = /self-test ready (\{.*\})/.exec(out);
          if (!m) return;
          clearTimeout(t);
          clearInterval(poll);
          resolve(JSON.parse(m[1]) as { scratch: string; child: number; lock: string });
        }, 50);
      }
    );
    expect([
      existsSync(ready.scratch),
      alive(ready.child),
      existsSync(ready.lock),
    ]).toEqual([true, true, true]);
    child.kill("SIGTERM");
    const code = await exited;
    await new Promise((r) => setTimeout(r, 200));
    const outlived = alive(ready.child);
    const scratchLeft = existsSync(ready.scratch);
    const lockLeft = existsSync(ready.lock);
    if (outlived) process.kill(ready.child, "SIGKILL");
    if (scratchLeft) rmSync(ready.scratch, { recursive: true, force: true });
    if (lockLeft) rmSync(ready.lock, { force: true });
    expect([
      "the build's process group outlived the check",
      outlived,
      "scratch left",
      scratchLeft,
      "lock left",
      lockLeft,
      "exit",
      code,
    ]).toEqual([
      "the build's process group outlived the check",
      false,
      "scratch left",
      false,
      "lock left",
      false,
      "exit",
      143,
    ]);
  }, 30_000);

  it("two canary builds never run at once: the second waits for the first's lock", async () => {
    // Each child's output, and a wait for a line in it: answered by the output itself, or false
    // when `ms` pass first (a timer, never a loop on the clock).
    const outOf = (c: ReturnType<typeof spawn>) => {
      const box = { text: "", waiters: [] as Array<() => void> };
      const add = (d: Buffer) => {
        box.text += String(d);
        for (const w of box.waiters.splice(0)) w();
      };
      c.stdout?.on("data", add);
      c.stderr?.on("data", add);
      return box;
    };
    const until = (box: ReturnType<typeof outOf>, re: RegExp, ms: number) =>
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(re.test(box.text)), ms);
        const check = () => {
          if (re.test(box.text)) {
            clearTimeout(t);
            resolve(true);
          } else box.waiters.push(check);
        };
        check();
      });
    const first = spawn(process.execPath, [SCRIPT, "--signal-self-test"], { cwd: ROOT });
    const a = outOf(first);
    expect(await until(a, /self-test ready/, 20_000)).toBe(true);
    const second = spawn(process.execPath, [SCRIPT, "--signal-self-test"], { cwd: ROOT });
    const b = outOf(second);
    const waited = await until(b, /waiting for the canary build of pid/, 10_000);
    const readyTooSoon = /self-test ready/.test(b.text);
    first.kill("SIGTERM");
    const thenReady = await until(b, /self-test ready/, 20_000);
    second.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    expect(["two builds at once", readyTooSoon]).toEqual(["two builds at once", false]);
    expect(["the second waited", waited, thenReady]).toEqual([
      "the second waited",
      true,
      true,
    ]);
  }, 60_000);

  it("two waiters that find the same dead holder never both take the lock (R7B)", async () => {
    // A lock left by a process that is gone, and two checks that find it at once: each pauses
    // between reading the dead holder and removing its lock, the window in which both would.
    const lock = join(tmpdir(), "canary-build-check.self-test.lock");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, String(dead));
    const env = { ...process.env, CANARY_LOCK_REAP_PAUSE_MS: "1500" };
    const outs = ["", ""];
    const kids = [0, 1].map((i) => {
      const c = spawn(process.execPath, [SCRIPT, "--signal-self-test"], {
        cwd: ROOT,
        env,
      });
      c.stdout.on("data", (d: Buffer) => (outs[i] += String(d)));
      c.stderr.on("data", (d: Buffer) => (outs[i] += String(d)));
      return c;
    });
    await new Promise((r) => setTimeout(r, 6_000));
    const ready = outs.filter((o) => /self-test ready/.test(o)).length;
    for (const c of kids) c.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    if (existsSync(lock)) rmSync(lock, { force: true });
    expect(["checks holding the lock at once", ready]).toEqual([
      "checks holding the lock at once",
      1,
    ]);
  }, 30_000);

  it("a check whose starter is gone (a test runner stopped by Ctrl-C) stops and cleans up", async () => {
    // A starter that launches the check in its own group, prints its pid, and is then killed.
    const starter = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(SCRIPT)}, "--signal-self-test"], { cwd: ${JSON.stringify(ROOT)}, detached: true, stdio: ["ignore", "pipe", "ignore"] }); c.stdout.on("data", (d) => process.stdout.write(d)); setInterval(() => {}, 1 << 30);`,
      ],
      { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }
    );
    let out = "";
    const ready = await new Promise<{
      scratch: string;
      child: number;
      lock: string;
    } | null>((resolve) => {
      const t = setTimeout(() => resolve(null), 20_000);
      starter.stdout.on("data", (d: Buffer) => {
        out += String(d);
        const m = /self-test ready (\{.*\})/.exec(out);
        if (m) {
          clearTimeout(t);
          resolve(JSON.parse(m[1]) as { scratch: string; child: number; lock: string });
        }
      });
    });
    starter.kill("SIGKILL");
    expect(ready).not.toBeNull();
    if (!ready) return;
    await new Promise((r) => setTimeout(r, 3_000));
    const outlived = alive(ready.child);
    const scratchLeft = existsSync(ready.scratch);
    if (outlived) process.kill(ready.child, "SIGKILL");
    if (scratchLeft) rmSync(ready.scratch, { recursive: true, force: true });
    if (existsSync(ready.lock)) rmSync(ready.lock, { force: true });
    expect([
      "the check outlived its starter",
      outlived,
      "scratch left",
      scratchLeft,
    ]).toEqual(["the check outlived its starter", false, "scratch left", false]);
  }, 30_000);

  it("the test's own runner stops the whole group on its timeout", async () => {
    const r = await runGroup(
      process.execPath,
      [
        "-e",
        "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' }); console.log('grandchild', c.pid); setInterval(() => {}, 1 << 30);",
      ],
      1500
    );
    const pid = Number(/grandchild (\d+)/.exec(r.output)?.[1]);
    await new Promise((res) => setTimeout(res, 200));
    const outlived = alive(pid);
    if (outlived) process.kill(pid, "SIGKILL");
    expect([
      r.timedOut,
      Number.isInteger(pid),
      "grandchild outlived the timeout",
      outlived,
    ]).toEqual([true, true, "grandchild outlived the timeout", false]);
  }, 30_000);
});
