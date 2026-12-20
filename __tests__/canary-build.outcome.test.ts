/**
 * @jest-environment node
 */
/**
 * __tests__/canary-build.outcome.test.ts — no secret reaches the browser through what the canary
 * covers, proved by outcome (platform TASK-235 R6/R7/R7B; the static guards are further layers)
 *
 * Runs scripts/canary-build-check.mjs (what it covers, and what it does not, is in its header):
 * `next build` (Turbopack, as shipped) of a scratch copy with a canary in every secret-bearing
 * setting, a scan of `.next/static` and the prerendered output, and a render through the standalone
 * server in both tenancy modes, whose HTML, RSC payload and log are scanned too. Planted leaks must
 * be found, every run. The same build answers the module-resolution oracle: what Turbopack loaded
 * for three spellings is held equal to `turbopackResolve`'s model.
 *
 * Where it runs (R7B, review R6-B M2): once per pipeline, in its own step — `npm run test:canary`
 * (CANARY_BUILD=1): CI's "Layer 2 — The canary build" after the build, on every push, and the macOS
 * job's own step (the owner's Mac job runs it once its runner has a unit for it). Every other jest
 * pass leaves this file out by testPathIgnorePatterns and says so on stderr
 * (helpers/db-global-setup.ts). Loaded without CANARY_BUILD=1, the file fails, naming its step: it
 * never skips (TASK-209) and never builds outside its step.
 *
 * hostile:role n/a: no route is called as a caller; the pages are rendered as a first visit is
 * hostile:self n/a: no account is read
 * hostile:store-down n/a: the server runs on its in-memory stores (the harness), no store is
 * reached
 * hostile:id-spelling n/a: no id is read
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canaryPass } from "./helpers/canary-pass";
import { leakLines, runGroup } from "./helpers/canary-run";
import { turbopackResolve } from "./helpers/module-identity";
import { compilerResolve } from "./helpers/specifier";

const ROOT = join(__dirname, "..");
const SCRIPT = "scripts/canary-build-check.mjs";

/** Whether this pass builds the canary (its own step, once per pipeline), and why not. */
const PASS = canaryPass();

// Only in its own step: loaded anywhere else, the file fails and names that step (never a skip,
// TASK-209).
if (!PASS.runs)
  throw new Error(`canary-build.outcome.test.ts runs only in its own step: ${PASS.why}`);

describe("the canary build (R6/R7, outcome proof of what it covers)", () => {
  it(
    "no canary reaches .next/static, the prerendered output, the HTML, the RSC payload or the server's output, in either tenancy mode; the planted leaks are found; Turbopack resolves as the model says",
    async () => {
      const r = await runGroup(process.execPath, [SCRIPT], 25 * 60_000);
      // What leaked, by setting and place — the check's own finding.
      expect(["canary leaks", leakLines(r.output)]).toEqual(["canary leaks", []]);
      expect([
        r.timedOut ? "timed out" : r.code,
        r.output.includes("canary: PASS") ? "PASS" : r.output.slice(-3000),
      ]).toEqual([0, "PASS"]);
      // Rendered by the server production runs (R7, review R6-A L-2), in each mode.
      expect([
        "the render's server",
        [...r.output.matchAll(/canary: (?:single|shared): rendered by (\S+)/g)].map(
          (m) => m[1]
        ),
      ]).toEqual([
        "the render's server",
        [".next/standalone/server.js", ".next/standalone/server.js"],
      ]);
      // The module-resolution oracle (R7, review R6-A M-1): what Turbopack loaded, from the build.
      const chose = JSON.parse(
        /canary: oracle (\{.*\})/.exec(r.output)?.[1] ?? "{}"
      ) as Record<string, string>;
      const plant = JSON.parse(
        spawnSync(process.execPath, [SCRIPT, "--print-plant"], {
          cwd: ROOT,
          encoding: "utf8",
        }).stdout
      ) as { files: Record<string, string>; spellings: Record<string, string> };
      const fixture = mkdtempSync(join(tmpdir(), "canary-oracle-"));
      try {
        writeFileSync(
          join(fixture, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              module: "esnext",
              moduleResolution: "bundler",
              jsx: "react-jsx",
              allowJs: true,
              paths: { "@/*": ["./*"] },
            },
          })
        );
        for (const [rel, body] of Object.entries(plant.files)) {
          mkdirSync(dirname(join(fixture, rel)), { recursive: true });
          writeFileSync(join(fixture, rel), body);
        }
        for (const spelling of Object.values(plant.spellings)) {
          const model = turbopackResolve("app/page.tsx", spelling, fixture);
          const compiler = compilerResolve("app/page.tsx", spelling, fixture);
          expect([spelling, "Turbopack loaded", chose[spelling]]).toEqual([
            spelling,
            "Turbopack loaded",
            model,
          ]);
          // Each case is one where the compiler reads another file (what the guards refuse).
          expect([spelling, "the compiler agrees", compiler === chose[spelling]]).toEqual(
            [spelling, "the compiler agrees", false]
          );
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
    30 * 60_000
  );
});
