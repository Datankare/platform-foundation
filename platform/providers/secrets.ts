/**
 * platform/providers/secrets.ts — the one reader of the deployment's secrets (TASK-241, ADR-063)
 *
 * Every setting the environment contract marks `secret: true` is read here and nowhere else in the
 * app's code, and is handed out only as a `Secret` (platform/kernel/secret.ts): opaque everywhere
 * but a named `reveal(site)`. `import "server-only"` makes a browser bundle that reaches this file
 * fail the build.
 *
 * ## The environment is emptied at boot (ADR-063 D3)
 *
 * `initProviders()` calls `sealSecrets()` right after the environment contract has checked the
 * settings: each secret setting (its name and its aliases) is read into a process-wide store, then
 * deleted from `process.env`. From then on a getter answers from the store, and any read that
 * bypasses this file finds `undefined`, so the feature fails loudly in CI and the live journeys
 * instead of carrying the value anywhere. The store is held in ADR-032's singleton registry: the
 * boot copy of this module fills it and every route's copy reads the same one (ADR-062). Readiness
 * reports a secret name that is back in `process.env` (the "secret-settings" probe).
 *
 * Before the seal — a test, a script under plain Node (relink-identity.mjs), a build-time check — a
 * getter reads the live `process.env`, which still holds the values.
 *
 * ## The test and tool seam
 *
 * Every getter takes an optional `env` (`EnvSource`). A source other than `process.env` itself is
 * read directly: that is how a test, an operator command or the contract hands the store a set of
 * settings. `process.env`, or no source, means the store.
 *
 * ## The one-reader check
 *
 * `__tests__/secret-one-reader.test.ts` refuses a secret setting's name as a literal (`"X"`, `.X`,
 * `["X"]`) anywhere in the app's code but the contract and this file, and any computed read
 * (`env[x]`, `process.env[x]`) outside them. A computed read of a setting that is not secret goes
 * through `publicSetting`, which refuses a secret name.
 *
 * @module platform/providers
 */

import "server-only";
import { Secret } from "@/platform/kernel/secret";
import { getSingleton, resetSingleton } from "@/platform/kernel/singleton";
import type { HealthCheckResult, HealthProbe } from "@/platform/observability/types";
import { APP_ENVIRONMENT_CONTRACT } from "./app-environment-contract";
import {
  ENVIRONMENT_CONTRACT,
  databaseConnectionViolations,
  deploymentSettings,
  getTenantDirectoryStoreSetting,
  type EnvSource,
  type SettingDeclaration,
} from "./environment-contract";

export { DEPLOYMENT_SETTINGS_KEY, deploymentSettings } from "./environment-contract";

/** The store's key in ADR-032's process-wide registry. */
export const SECRET_STORE_KEY = "platform.providers.secrets";

interface SecretStore {
  /** True once `sealSecrets` has read the environment and emptied it of every secret name. */
  sealed: boolean;
  readonly values: Map<string, Secret>;
}

function store(): SecretStore {
  return getSingleton<SecretStore>(SECRET_STORE_KEY, () => ({
    sealed: false,
    values: new Map<string, Secret>(),
  }));
}

/** Every declaration the contract marks secret, in the contract's order. */
export function secretDeclarations(): readonly SettingDeclaration[] {
  return ENVIRONMENT_CONTRACT.filter((d) => d.secret === true);
}

/** Every secret setting's canonical name. */
export function secretSettingNames(): readonly string[] {
  return secretDeclarations().map((d) => d.name);
}

/** Every name a secret can be set under: each canonical name and each of its aliases. */
export function secretEnvironmentNames(): readonly string[] {
  return secretDeclarations().flatMap((d) => [d.name, ...d.aliases]);
}

function secretDeclaration(name: string): SettingDeclaration {
  const d = secretDeclarations().find((s) => s.name === name);
  // Stryker disable ConditionalExpression,StringLiteral: every getter names a declared secret
  /* istanbul ignore next -- programming error: every getter below names a declared secret */
  if (!d)
    throw new TypeError(`${name} is not a secret setting of the environment contract`);
  // Stryker restore ConditionalExpression,StringLiteral
  return d;
}

/** A setting's value in `env`: the canonical name, else the first alias set; blank is unset. */
function valueIn(env: EnvSource, d: SettingDeclaration): string | undefined {
  for (const n of [d.name, ...d.aliases]) {
    const v = env[n];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

/**
 * A secret setting, wrapped. `env` other than the deployment's (process.env or its settings view):
 * read from it (the seam). Otherwise the store once sealed, the live process.env before.
 */
function read(name: string, env: EnvSource | undefined): Secret | undefined {
  const d = secretDeclaration(name);
  if (env !== undefined && env !== process.env && env !== deploymentSettings()) {
    return Secret.maybe(valueIn(env, d));
  }
  const s = store();
  if (s.sealed) return s.values.get(d.name);
  return Secret.maybe(valueIn(process.env, d));
}

/**
 * Read every secret setting into the store, then delete each name and alias from `env` (the process
 * environment). Called by initProviders, after the environment contract. Idempotent: a second call
 * keeps the store and deletes any name set again since. Returns the names held.
 */
export function sealSecrets(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const s = store();
  if (!s.sealed) {
    for (const d of secretDeclarations()) {
      const v = valueIn(env, d);
      if (v !== undefined) s.values.set(d.name, Secret.of(v));
    }
    s.sealed = true;
  }
  for (const n of secretEnvironmentNames()) delete env[n];
  return [...s.values.keys()];
}

/** Whether the store has been filled and the environment emptied (initProviders ran). */
export function secretsSealed(): boolean {
  return store().sealed;
}

/**
 * The secret names set in `env` (names only, never values): after the seal, every one is a problem
 * — a read that bypasses the store would find it. The readiness probe reports them.
 */
export function secretsLeftInEnvironment(
  env: EnvSource = process.env
): readonly string[] {
  return secretEnvironmentNames().filter((n) => env[n] !== undefined);
}

/** The readiness probe's name (degraded only: the instance still serves; the report names it). */
export const SECRET_SCRUB_PROBE = "secret-settings";

/**
 * Readiness (ADR-063 D3, DESIGN §3.3): healthy once the store is sealed and no secret name is in
 * `process.env`; degraded, naming the names (never a value), when the seal did not run or a name
 * was set again after it — a read that bypassed this file would then find a value.
 */
export function createSecretScrubProbe(env: EnvSource = process.env): HealthProbe {
  return {
    name: SECRET_SCRUB_PROBE,
    async check(): Promise<HealthCheckResult> {
      const left = secretsLeftInEnvironment(env);
      const sealed = secretsSealed();
      const healthy = sealed && left.length === 0;
      return {
        name: SECRET_SCRUB_PROBE,
        status: healthy ? "healthy" : "degraded",
        latencyMs: 0,
        detail: !sealed
          ? "the secret settings were not moved into the secret store (initProviders did not run)"
          : left.length > 0
            ? `secret settings back in the process environment: ${left.join(", ")}`
            : "every secret setting is held by the secret store; none is in the process environment",
        checkedAt: new Date().toISOString(),
      };
    },
  };
}

/** Forget the store (tests only; resetProviders calls it). The emptied environment stays empty. */
export function resetSecretStore(): void {
  resetSingleton(SECRET_STORE_KEY);
}

/**
 * A setting that is NOT secret, read by a computed name (the cache's settings, a CA bundle, a
 * provider slot's selector). A secret name throws TypeError: a secret is read by its own getter.
 */
export function publicSetting(
  name: string,
  env: EnvSource = process.env
): string | undefined {
  if (secretEnvironmentNames().includes(name)) {
    throw new TypeError(`${name} is a secret: read it through its getter in secrets.ts`);
  }
  return env[name];
}

// --------------------------------------------------------------------------- The getters: one per
// secret, each returning a Secret (or undefined when
// unset) ---------------------------------------------------------------------------

/** The Anthropic API key (AI_PROVIDER=anthropic). */
export function getAnthropicApiKey(env?: EnvSource): Secret | undefined {
  return read("ANTHROPIC_API_KEY", env);
}

/** The name the AI readiness probe reports a missing key under. */
export const ANTHROPIC_KEY_LABEL = "ANTHROPIC_API_KEY";

/**
 * The Google Cloud API key (translation, text-to-speech, speech-to-text). Throws when unset, as the
 * call it is for cannot be made. NEXT_PUBLIC_GOOGLE_API_KEY is never read (audit G-13).
 */
export function getGoogleApiKey(env?: EnvSource): Secret {
  const key = read("GOOGLE_API_KEY", env);
  if (!key) throw new Error("GOOGLE_API_KEY is not configured");
  return key;
}

/** The Google Cloud API key as the provider slots check it at boot: undefined when unset. */
export function getGoogleApiKeySetting(env?: EnvSource): Secret | undefined {
  return read("GOOGLE_API_KEY", env);
}

/** Whether the OpenAI key is set (EMBEDDING_PROVIDER=openai; no OpenAI call exists yet). */
export function hasOpenAiApiKey(env?: EnvSource): boolean {
  return read("OPENAI_API_KEY", env) !== undefined;
}

/** The Upstash REST endpoint and token (CACHE_PROVIDER=upstash, RATE_LIMIT_STORE=upstash). */
export function getUpstashRest(
  env?: EnvSource
): { readonly url: Secret; readonly token: Secret } | undefined {
  const url = read("UPSTASH_REDIS_REST_URL", env);
  const token = read("UPSTASH_REDIS_REST_TOKEN", env);
  return url && token ? { url, token } : undefined;
}

/** The Valkey (or Redis) URL, credentials inside (CACHE_PROVIDER=valkey). */
export function getValkeyUrl(env?: EnvSource): Secret | undefined {
  return read("VALKEY_URL", env);
}

/** The Sentry DSN (ERROR_REPORTER=sentry): treated as secret (ADR-063 §7). */
export function getSentryDsn(env?: EnvSource): Secret | undefined {
  return read("SENTRY_DSN", env);
}

/** The ACRCloud access key and secret (SONG_ID_PROVIDER=acrcloud). */
export function getAcrCloudCredentials(env?: EnvSource): {
  readonly accessKey: Secret | undefined;
  readonly accessSecret: Secret | undefined;
} {
  return {
    accessKey: read("ACRCLOUD_ACCESS_KEY", env),
    accessSecret: read("ACRCLOUD_ACCESS_SECRET", env),
  };
}

/** The Cognito app client's secret (a confidential client, audit A-7). */
export function getCognitoClientSecret(env?: EnvSource): Secret | undefined {
  return read("COGNITO_CLIENT_SECRET", env);
}

export interface CognitoAdminCredentials {
  readonly accessKeyId: Secret;
  readonly secretAccessKey: Secret;
  readonly sessionToken?: Secret;
}

/**
 * The Cognito administrative key (COGNITO_ADMIN_ACTIONS on the pool): erasure deletes identities
 * with it in every tenancy mode, and a shared deployment also sets each user's tenant with it.
 * Undefined when not configured — then no identity is ever erased, and readiness says so.
 */
export function getCognitoAdminCredentials(
  env?: EnvSource
): CognitoAdminCredentials | undefined {
  const accessKeyId = read("COGNITO_ADMIN_ACCESS_KEY_ID", env);
  const secretAccessKey = read("COGNITO_ADMIN_SECRET_ACCESS_KEY", env);
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = read("COGNITO_ADMIN_SESSION_TOKEN", env);
  return sessionToken
    ? { accessKeyId, secretAccessKey, sessionToken }
    : { accessKeyId, secretAccessKey };
}

/** The request connection (ADR-053 D4): app_tenant through the pooler. */
export function getDatabaseUrl(env?: EnvSource): Secret | undefined {
  return read("DATABASE_URL", env);
}

/** The owner connection (ADR-053 D4): operator paths only. */
export function getDatabaseOwnerUrl(env?: EnvSource): Secret | undefined {
  return read("DATABASE_OWNER_URL", env);
}

/**
 * Where the tenant directory is kept (TASK-206, N-103): as set; unset, Postgres whenever the
 * deployment has a database, memory only when it has none. The contract refuses `memory` beside a
 * DATABASE_URL.
 */
export function getTenantDirectoryStore(env?: EnvSource): "postgres" | "memory" {
  const set = getTenantDirectoryStoreSetting(env ?? process.env);
  if (set === "postgres" || set === "memory") return set;
  return getDatabaseUrl(env) !== undefined ? "postgres" : "memory";
}

/**
 * The contract's checks of the owner connection for an operator command run from a workstation
 * (scripts/relink-identity.mjs, review 15 L2): read from `env`, the command's own settings.
 */
export function ownerConnectionViolations(env: EnvSource): string[] {
  if (getDatabaseOwnerUrl(env) === undefined) return ["DATABASE_OWNER_URL"];
  return databaseConnectionViolations(env, "owner", { requireCa: true });
}

/**
 * One of the app's own secrets (declared `secret: true` in app-environment-contract.ts, a consumer
 * seam): the app's code reads its own secrets here, by the name the seam exports. A name the app
 * did not declare as a secret is a programming error (TypeError).
 */
export function getAppSecret(name: string, env?: EnvSource): Secret | undefined {
  if (!APP_ENVIRONMENT_CONTRACT.some((d) => d.name === name && d.secret === true)) {
    throw new TypeError(
      `${name} is not a secret the app declares (app-environment-contract.ts)`
    );
  }
  return read(name, env);
}

/** ADR-050 D4: the guest-token signing secret. */
export function getGuestTokenSecret(env?: EnvSource): Secret | undefined {
  return read("GUEST_TOKEN_SECRET", env);
}

/** ADR-056 D2: the secret the job tick is called with. Unset: the tick refuses. */
export function getCronSecret(env?: EnvSource): Secret | undefined {
  return read("CRON_SECRET", env);
}

/** TASK-215 (audit A-6): the key of the HMAC a record keeps instead of a value. */
export function getRecordHashKey(env?: EnvSource): Secret | undefined {
  return read("RECORD_HASH_KEY", env);
}

/** The record-hash key before the current one (rotation, TASK-215). */
export function getPreviousRecordHashKey(env?: EnvSource): Secret | undefined {
  return read("RECORD_HASH_KEY_PREVIOUS", env);
}

/** The key of the address hash kept for an account erased while banned (review 7 L4). */
export function getErasureHashKey(env?: EnvSource): Secret | undefined {
  return read("ERASURE_HASH_KEY", env);
}

/** The erasure-hash key before the current one (rotation, review 8 L6). */
export function getPreviousErasureHashKey(env?: EnvSource): Secret | undefined {
  return read("ERASURE_HASH_KEY_PREVIOUS", env);
}

/** Review 17 M1: the key of the legacy refresh cookie's HMAC (verifies, never signs). */
export function getRefreshCookieKey(env?: EnvSource): Secret | undefined {
  return read("REFRESH_COOKIE_KEY", env);
}

/** The refresh-cookie key before the current one (rotation): verifies, never signs. */
export function getPreviousRefreshCookieKey(env?: EnvSource): Secret | undefined {
  return read("REFRESH_COOKIE_KEY_PREVIOUS", env);
}

/** ADR-057 D2: the key a session's provider tokens are sealed with. */
export function getSessionEncryptionKey(env?: EnvSource): Secret | undefined {
  return read("SESSION_ENCRYPTION_KEY", env);
}

/** The session-encryption key before the current one (rotation): opens, never seals. */
export function getPreviousSessionEncryptionKey(env?: EnvSource): Secret | undefined {
  return read("SESSION_ENCRYPTION_KEY_PREVIOUS", env);
}

/** The key that signs provenance credentials (audit X-18). */
export function getProvenanceSigningKey(env?: EnvSource): Secret | undefined {
  return read("PROVENANCE_SIGNING_KEY", env);
}

/** The provenance key before the current one: verifies, never signs (review 7 L6). */
export function getPreviousProvenanceSigningKey(env?: EnvSource): Secret | undefined {
  return read("PROVENANCE_SIGNING_KEY_PREVIOUS", env);
}
