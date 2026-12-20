/**
 * __tests__/helpers/canary-run.ts — running the canary check from a test: its process group, its
 * leak block (platform TASK-235 R7; R7B: shared by the light tests and the build's own file)
 */

import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

export interface Run {
  readonly code: number | null;
  readonly output: string;
  readonly timedOut: boolean;
}

/**
 * Runs a command in its own process group; on `timeoutMs` the whole group is stopped (SIGTERM, then
 * SIGKILL after 10 s), so a build or a server the command started never outlives the test (R7,
 * review R6-B L3).
 */
export function runGroup(cmd: string, args: string[], timeoutMs: number): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];
    child.stdout.on("data", (d: Buffer) => chunks.push(String(d)));
    child.stderr.on("data", (d: Buffer) => chunks.push(String(d)));
    let timedOut = false;
    const kill = (sig: NodeJS.Signals) => {
      try {
        process.kill(-(child.pid ?? 0), sig);
      } catch {
        // The group is gone, or the child leads none: the child itself, so the run still ends (and
        // a test can see what outlived it).
        child.kill(sig);
      }
    };
    let hard: NodeJS.Timeout | undefined;
    const soft = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      hard = setTimeout(() => kill("SIGKILL"), 10_000);
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(soft);
      if (hard) clearTimeout(hard);
      kill("SIGKILL"); // anything the command left in its group
      resolve({ code, output: chunks.join(""), timedOut });
    });
  });
}

/** Whether a process is running (a zombie, killed but not yet reaped, is not). */
export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout;
  return stat.trim() !== "" && !stat.trim().startsWith("Z");
};

/** The script's own leak block, and nothing else (R7, review R6-B N2). */
export function leakLines(output: string): string[] {
  const at = output.indexOf("canary: LEAK");
  if (at < 0) return [];
  const end = output.indexOf("canary: END LEAK", at);
  return output
    .slice(at, end < 0 ? undefined : end)
    .split("\n")
    .filter((l) => l.startsWith("  - "))
    .map((l) => l.slice(4));
}
