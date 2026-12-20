/**
 * platform/observability/alert.ts — An operational alert: something a person must look at
 *
 * One call does the three things an alert needs: a structured error log line (what log-based
 * alerting rules match on: `alert` set), a metric event (`alert.<name>`, counted on dashboards),
 * and an error report (paged, when error reporting is configured). Best effort: an alert never
 * fails the work that raised it.
 *
 * Raised for: an approved run whose outcome is unknown (indeterminate, review 11 H-1), a run's
 * completion that conflicted with its claim (H-1), an agent's power reduced without a second
 * admin, the emergency suspension of every agent (M-2), a person's request that their account be
 * deleted, which staff answer (`account.deletion_requested`, TASK-232), a change the two-approver
 * floor kept from happening on its own (`moderation.approver_floor`: the moderation agent, a ban
 * carried to a new address, a child's account past its consent period — once a day per account —
 * TASK-232), and migration 077's functions not as it makes them, which every staff read asks
 * first, in every mode — while they are not, every change the floor guards is refused
 * (`approvals.floor_readings_missing`, reviews R7-A L-2, R8-B M-1, R9-B L-1).
 *
 * @module platform/observability
 */

import { logger } from "@/lib/logger";
import { getSingleton, hasSingleton } from "@/platform/kernel/singleton";
import type { ErrorReporter, MetricsSink } from "./types";
import { OBSERVABILITY_STATE_KEY } from "./state-key";

export interface Alert {
  /** A stable dotted name, e.g. "approvals.indeterminate". */
  readonly name: string;
  /** What happened and what to do, for a person. */
  readonly message: string;
  /** Short identifying values (ids, labels); never a secret or a personal address. */
  readonly tags?: Record<string, string>;
  /** How many (default 1). */
  readonly count?: number;
  /**
   * Longer structured detail for the error report's context (not a tag: a tag value is cut at 200
   * characters by Sentry). Same rule as tags: no secret, no personal address.
   */
  readonly extra?: Record<string, unknown>;
}

/** Raise `alert`: log it, count it, report it. Never throws. */
export function raiseAlert(alert: Alert): void {
  const tags = alert.tags ?? {};
  try {
    logger.error(alert.message, { alert: alert.name, ...tags, count: alert.count ?? 1 });
  } catch {
    // A logger failure is not the caller's.
  }
  // The observability state is read from its singleton, not through the layer's barrel: the
  // modules that raise alerts (the action pipeline's adapters, the approval jobs) are loaded early
  // and widely, and must not pull in the whole observability layer with them.
  try {
    if (!hasSingleton(OBSERVABILITY_STATE_KEY)) return;
    const obs = getSingleton<{ metrics: MetricsSink; errors: ErrorReporter }>(
      OBSERVABILITY_STATE_KEY,
      () => {
        throw new Error("unreachable");
      }
    );
    obs.metrics.record({
      name: `alert.${alert.name}`,
      timestamp: new Date().toISOString(),
      values: { count: alert.count ?? 1 },
      tags,
    });
    obs.errors.captureMessage(`[${alert.name}] ${alert.message}`, "error", {
      tags,
      ...(alert.extra ? { extra: alert.extra } : {}),
    });
  } catch {
    // Best effort.
  }
}
