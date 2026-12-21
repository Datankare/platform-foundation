/**
 * stryker.secrets.config.mjs — mutation testing of the secret guards and modules (TASK-241 round 3,
 * M2; docs/AI_ENGINEERING.md §3a, "Mutation testing on gate code"). Run by `npm run
 * test:mutation` after the process check's own run (stryker.config.mjs); the score must be 90% or
 * more (`break`).
 *
 * Mutated: the one-reader, column and root scans (__tests__/helpers/secret-scan.ts), the use-site
 * scan (__tests__/helpers/secret-uses.ts), the Secret class, its site list and its one reveal
 * (platform/kernel/secret.ts, secret-sites.ts, secret-reveal.ts), the one reader
 * (platform/providers/secrets.ts) and the deployment-settings view, the part of the environment
 * contract that reaches the environment whole for the app (found by its markers below, so the range
 * follows the file). Judged by the five suites that test them, through jest, which Stryker's
 * command runner starts once per mutant with the mutant switched on through the environment.
 *
 * An equivalent mutant is marked in its file with `// Stryker disable next-line <mutator>: <why>`.
 */
import { readFileSync } from "node:fs";

/** The lines of the contract from `from` to the end of the function after it (1-based). */
function contractRange(from) {
  const lines = readFileSync("platform/providers/environment-contract.ts", "utf8").split(
    "\n"
  );
  const start = lines.findIndex((l) => l.startsWith(from));
  if (start < 0) throw new Error(`stryker.secrets.config.mjs: no line starting ${from}`);
  let end = lines.findIndex(
    (l, i) => i > start && l.startsWith("export function deploymentSettings")
  );
  while (end >= 0 && lines[end] !== "}") end++;
  if (end < 0)
    throw new Error("stryker.secrets.config.mjs: deploymentSettings not found");
  return `platform/providers/environment-contract.ts:${start + 1}-${end + 1}`;
}

const SUITES = [
  "__tests__/secret-one-reader.test.ts",
  "__tests__/secret-uses.test.ts",
  "__tests__/secret-columns-sql.test.ts",
  "platform/kernel/__tests__/secret.test.ts",
  "platform/providers/__tests__/secrets.test.ts",
];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const config = {
  mutate: [
    "__tests__/helpers/secret-scan.ts",
    "__tests__/helpers/secret-uses.ts",
    "platform/kernel/secret.ts",
    "platform/kernel/secret-sites.ts",
    "platform/kernel/secret-reveal.ts",
    "platform/providers/secrets.ts",
    contractRange("export const DEPLOYMENT_SETTINGS_KEY"),
  ],
  testRunner: "command",
  commandRunner: { command: `npx jest --ci --silent --bail ${SUITES.join(" ")}` },
  thresholds: { high: 95, low: 90, break: 90 },
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/secrets.json" },
  ignorePatterns: [
    ".next",
    "coverage",
    "reports",
    "test-results",
    "playwright-report",
    ".git",
  ],
  tempDirName: ".stryker-tmp",
  cleanTempDir: "always",
  timeoutMS: 60000,
  concurrency: 4,
};
export default config;
