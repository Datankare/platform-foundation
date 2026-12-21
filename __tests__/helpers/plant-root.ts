/**
 * __tests__/helpers/plant-root.ts — a throwaway repository for a guard's self-test (TASK-241
 * round 3)
 *
 * The secret guards are judged on a tree they did not come from: a temporary directory holding the
 * files a test plants (path → text), removed after the test. Each guard must find what is planted
 * in every scanned place, and refuse a tree with nothing to scan.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Run `fn` on a temporary root holding `files`; the root is removed afterwards. */
export function withPlantedRoot<T>(
  files: Readonly<Record<string, string>>,
  fn: (root: string) => T
): T {
  const root = mkdtempSync(join(tmpdir(), "secret-plant-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
