/**
 * platform/auth/erasure-schema.ts — readiness says whenever the JSON bound or migration 076's step
 * rows are not in force (platform TASK-229, ADR-058; TASK-230, ADR-059)
 *
 * **Readiness** — `public.json_bound_missing()` (074): every way the bound on stored JSON is not in
 * force (a trigger missing, off or edited, rows not read since, a later trigger or a rule, a column
 * the bound cannot hold, a refusing function changed, 074/075 not recorded, a function anon or
 * authenticated may run), and 076's `public.trajectory_steps_missing()`. Probe `json-bound`,
 * degraded only: health is degraded and the deploy smoke fails; it never refuses an erasure.
 *
 * **The gate is retired** (platform TASK-231, ADR-060; foreseen by ADR-058 §3): 074's interim gate
 * — `public.erasure_functions_missing()`, asked before the soft delete, the purge and the
 * cross-tenant pass wrote, refusing every erasure while one of the two rewrite functions was not as
 * 074 made it — guarded the address rewrite, which no longer exists (no address is stored in free
 * text: storedFreeText; a held action's operands are rewritten in JavaScript: rewriteHeldAddress).
 * Migration 078 makes `erasure_functions_missing()` answer no row — kept so a build before 078
 * still runs — and with it readiness line 8 is gone.
 *
 * **The functions this build calls** (review L-4): `jsonb_erase_id_text` (074: the purge, the
 * mentions, the settling pass), `stored_free_text` and `stored_free_json` (078: the SQL writers).
 * 078's `public.erasure_functions_changed()` names each that is missing or not as 078 found it, and
 * readiness `json-bound` adds its lines (without 078: one line naming it). An erasure that fails on
 * one is not lost: a close that fails is recorded pending (user_deletions.close_pending), a purge
 * or a mention pass that fails is recorded on its row; each is retried every tick, counted by the
 * deadline (gdpr.erasure_overdue) and alerted (gdpr.erasure_close_failed, gdpr.erasure_stuck).
 *
 * Read from the catalogue every time (never a remembered answer: a trigger or a grant can change
 * after it was seen); names are printed, never content.
 *
 * @module platform/auth
 */

import type { Tx } from "@/platform/data";
import { withPlatformTx, hasDatabase } from "@/platform/data";
import type { HealthCheckResult, HealthProbe } from "@/platform/observability/types";

/** The migrations that put the bound in place, in order. */
export const JSON_BOUND_MIGRATIONS = [
  "074_json_bound.sql",
  "075_json_bound_existing_rows.sql",
] as const;

/**
 * The migration that makes a trajectory's steps rows (TASK-230, ADR-059); its readiness
 * (public.trajectory_steps_missing()) is part of the probe's.
 */
export const STEPS_MIGRATION = "076_trajectory_steps_as_rows.sql";

/**
 * Whether 076's readiness function exists, in one statement any role may send: without 076 it is
 * missing (the one row naming it).
 */
export const TRAJECTORY_STEPS_GATE_SQL = `select case when to_regprocedure('public.trajectory_steps_missing()') is null
              then array['${STEPS_MIGRATION}: not applied (public.trajectory_steps_missing() is missing)']
              else null end as missing`;
/** 076's readiness, every line (the probe's). */
export const TRAJECTORY_STEPS_MISSING_SQL = `select coalesce(array_agg(m order by m), '{}') as missing from public.trajectory_steps_missing() m`;

/** Readiness's question, in one statement (without 074: the one row naming it). */
export const JSON_BOUND_MISSING_SQL = `select case when to_regprocedure('public.json_bound_missing()') is null
              then array['${JSON_BOUND_MIGRATIONS[0]}: not applied (public.json_bound_missing() is missing)']
              else (select coalesce(array_agg(m order by m), '{}') from public.json_bound_missing() m) end as missing`;

/** The migration that fingerprints the functions this build calls (review L-4). */
export const ERASURE_FUNCTIONS_MIGRATION = "078_account_erasure_one_stage.sql";

/** Whether 078's readiness function exists (any role may send it): without 078, the one line. */
export const ERASURE_FUNCTIONS_GATE_SQL = `select case when to_regprocedure('public.erasure_functions_changed()') is null
              then array['${ERASURE_FUNCTIONS_MIGRATION}: not applied (public.erasure_functions_changed() is missing)']
              else null end as missing`;
/**
 * 078's readiness, every line (sent only when the function exists: a statement naming a missing one
 * fails).
 */
export const ERASURE_FUNCTIONS_CHANGED_SQL = `select coalesce(array_agg(m order by m), '{}') as missing from public.erasure_functions_changed() m`;

/** The functions this build calls that are not as 078 found them, by name (review L-4). */
export async function changedErasureFunctions(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query<{ missing: string[] | null }>(
    ERASURE_FUNCTIONS_GATE_SQL
  );
  if (rows[0]?.missing) return rows[0].missing;
  const { rows: lines } = await tx.query<{ missing: string[] }>(
    ERASURE_FUNCTIONS_CHANGED_SQL
  );
  return lines[0]?.missing ?? [];
}

/** 076's readiness lines on `tx`'s database, by name; without 076, the one line naming it. */
async function missingTrajectorySteps(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query<{ missing: string[] | null }>(
    TRAJECTORY_STEPS_GATE_SQL
  );
  if (rows[0]?.missing) return rows[0].missing;
  const { rows: lines } = await tx.query<{ missing: string[] }>(
    TRAJECTORY_STEPS_MISSING_SQL
  );
  return lines[0]?.missing ?? [];
}

/**
 * Every way the JSON bound, or 076's step rows, are not in force on `tx`'s database, and every
 * function this build's erasure calls that is not as 078 found it (review L-4), by name; empty when
 * in force.
 */
export async function missingJsonBound(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query<{ missing: string[] }>(JSON_BOUND_MISSING_SQL);
  return [
    ...(rows[0]?.missing ?? []),
    ...(await missingTrajectorySteps(tx)),
    ...(await changedErasureFunctions(tx)),
  ];
}

/**
 * Readiness `json-bound` (degraded only: the instance still serves everything): healthy when
 * public.json_bound_missing() is empty; degraded, naming every line, otherwise — or when it cannot
 * be read (the error's name only). The deploy smoke requires it healthy (SMOKE_HEALTHY_PROBES), and
 * so does the health watch from promotion (WATCH_CHECKS).
 */
export function createJsonBoundProbe(): HealthProbe {
  const name = "json-bound";
  return {
    name,
    async check(): Promise<HealthCheckResult> {
      const started = Date.now();
      const result = (
        status: "healthy" | "degraded",
        detail: string
      ): HealthCheckResult => ({
        name,
        status,
        latencyMs: Date.now() - started,
        detail,
        checkedAt: new Date().toISOString(),
      });
      if (!hasDatabase()) return result("healthy", "no database: nothing is stored");
      try {
        const missing = await withPlatformTx((tx) => missingJsonBound(tx));
        return missing.length === 0
          ? result(
              "healthy",
              `${JSON_BOUND_MIGRATIONS.join(" and ")} in force: every stored JSON value bounded (128 levels, numbers 0 or 1e-18 <= |n| < 1e21, 8388608 bytes as text); a trajectory's steps rows as ${STEPS_MIGRATION} makes them`
            )
          : result(
              "degraded",
              `the JSON bound is not in force (docs/runbooks/jobs.md, "json-bound degraded"): ${missing.join("; ")}`
            );
      } catch (err) {
        return result(
          "degraded",
          `whether the JSON bound is in force could not be read: ${err instanceof Error ? err.name : "error"}`
        );
      }
    },
  };
}
