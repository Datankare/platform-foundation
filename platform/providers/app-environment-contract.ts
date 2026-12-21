/**
 * platform/providers/app-environment-contract.ts — the consuming app's own settings in the
 * environment contract (TASK-241, ADR-063 C1)
 *
 * CONSUMER-OWNED. platform-foundation ships this list empty; an app adds the settings only it reads
 * — above all its own secrets, marked `secret: true` (Playform: its delegation signing key) — and
 * lists this path in its sync exclude list so the sync never overwrites it. Each declaration is
 * checked at boot like the platform's (ADR-050 D2); a `secret: true` one is read only through
 * `getAppSecret(name)` (platform/providers/secrets.ts), is emptied from the process environment at
 * boot, and needs a credential-register row marked `"appSecret": true`. A declared name is written
 * here once, as an exported constant the app's code imports: the one-reader check
 * (__tests__/secret-one-reader.test.ts) allows a secret's name in this file, the contract and
 * secrets.ts only.
 *
 * @module platform/providers
 */

import type { SettingDeclaration } from "./environment-contract";

export const APP_ENVIRONMENT_CONTRACT: readonly SettingDeclaration[] = [];
