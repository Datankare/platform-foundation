/**
 * platform/kernel/app-secret-sites.ts — the consuming app's own secret use sites (TASK-241, ADR-063
 * C5)
 *
 * CONSUMER-OWNED. platform-foundation ships this list empty; an app adds a name for each place its
 * own code sends a secret (`<area>.<what>`, e.g. a signing call of its own) and lists this path,
 * with docs/APP_SECRET_USES.md (one row per name: its file and what it sends where), in its sync
 * exclude list. `revealSecret` takes the platform's sites and these; __tests__/secret-uses.test.ts
 * holds the names, the two documents and the code's reveal calls equal.
 *
 * @module platform/kernel
 */

export const APP_SECRET_USE_SITES = [] as const satisfies readonly string[];
