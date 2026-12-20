/**
 * __tests__/helpers/canary-pass.ts — whether this jest pass builds the canary (platform TASK-235
 * R7/R7B, review R6-B M2)
 *
 * The canary build (scripts/canary-build-check.mjs, run by __tests__/canary-build.outcome.test.ts)
 * runs once per pipeline, in its own step: `npm run test:canary`, which sets CANARY_BUILD=1 and
 * overrides the ignore pattern below — CI's "Layer 2 — The canary build" after the build, on every
 * push, and the macOS job's own step (the owner's Mac job runs it once its runner has a unit for
 * it). Every other pass (npm test, coverage, core, time zone) leaves the file out by package.json's
 * testPathIgnorePatterns, and helpers/db-global-setup.ts says so on stderr; a pass that loads the
 * file without CANARY_BUILD=1 fails, naming its step (never a skip: TASK-209). Never silently.
 */

/** The build's own test file, from the repository's root. */
export const CANARY_OUTCOME_TEST = "__tests__/canary-build.outcome.test.ts";

export interface CanaryPass {
  readonly runs: boolean;
  readonly why: string;
}

export function canaryPass(
  env: Readonly<Record<string, string | undefined>> = process.env
): CanaryPass {
  if (env.CANARY_BUILD !== "1")
    return {
      runs: false,
      why: "not the canary's own step (CANARY_BUILD=1, set by npm run test:canary) — it runs once per pipeline, there",
    };
  return { runs: true, why: "the canary's own step (npm run test:canary)" };
}

/** Whether a pass's ignore patterns (jest's, `<rootDir>` resolved) leave the build's file out. */
export function canaryLeftOut(patterns: readonly string[], rootDir: string): boolean {
  const file = `${rootDir}/${CANARY_OUTCOME_TEST}`;
  return patterns.some((p) => new RegExp(p.replace("<rootDir>", rootDir)).test(file));
}

/** The line a pass that leaves the build out prints, once (helpers/db-global-setup.ts). */
export const CANARY_LEFT_OUT_LINE = `jest: ${CANARY_OUTCOME_TEST} (the canary build) is left out of this pass — it runs once per pipeline, in its own step: npm run test:canary\n`;
