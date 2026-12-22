/**
 * platform/auth/app-free-text-columns.ts — a consuming app's own text-like columns (platform
 * TASK-231, ADR-060 E4)
 *
 * The platform's register (platform/auth/free-text-columns.ts) sorts every text-like column of the
 * platform's schema into free text, which is stored only through `storedFreeText` /
 * `storedFreeJson`, and the rest, each with its reason. An app that adds tables lists their
 * text-like columns here, in the same shape; `__tests__/db/free-text-columns.db.test.ts` (@guard)
 * compares both lists with the database's catalogue, so an unlisted column fails CI, and
 * `__tests__/free-text-writers.test.ts` (@guard) refuses a write to a listed free-text column that
 * passes through no funnel.
 *
 * The app's own file: excluded from the sync (docs/templates/sync-config.json). The platform has
 * none.
 */

import type { FreeTextColumn } from "./free-text-columns";

export const APP_FREE_TEXT_COLUMNS: Readonly<Record<string, FreeTextColumn>> = {};

export const APP_NOT_FREE_TEXT_COLUMNS: Readonly<Record<string, string>> = {};
