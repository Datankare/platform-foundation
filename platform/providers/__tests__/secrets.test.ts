/**
 * platform/providers/__tests__/secrets.test.ts — the one reader of the secrets, and the emptied
 * environment (TASK-241, ADR-063 C2/C3; DESIGN 56g v2 §3.3)
 *
 *   - after initProviders, no `secret: true` name (nor alias) is left in process.env, and the
 *     readiness probe says so — and names one set again;
 *   - a read that bypasses the store after the seal finds nothing (fails closed): process.env, a
 *     copy of it, a child process's environment;
 *   - every getter answers from the store as a Secret; an explicit EnvSource is read as given (the
 *     test and operator seam); publicSetting refuses a secret's name;
 *   - the store is the process's, so every module copy reads the same one (ADR-032, ADR-062);
 *   - round 3: `deploymentSettings()` is the environment without its secrets, before the seal as
 *     after it, read-only and one per process; getAppSecret refuses a name the app did not declare
 *     secret; each getter reads its own setting (M2, M3).
 *
 * @jest-environment node
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { spawnSync } from "node:child_process";
import { isSecret } from "@/platform/kernel/secret";
import { initProviders, resetProviders } from "@/platform/providers/registry";
import * as secrets from "@/platform/providers/secrets";
import {
  DEPLOYMENT_SETTINGS_KEY,
  SECRET_SCRUB_PROBE,
  SECRET_STORE_KEY,
  createSecretScrubProbe,
  deploymentSettings,
  getAcrCloudCredentials,
  getTenantDirectoryStore,
  hasOpenAiApiKey,
  ownerConnectionViolations,
  getAnthropicApiKey,
  getCognitoAdminCredentials,
  getCronSecret,
  getGoogleApiKey,
  getGoogleApiKeySetting,
  getSentryDsn,
  getUpstashRest,
  publicSetting,
  resetSecretStore,
  sealSecrets,
  secretDeclarations,
  secretEnvironmentNames,
  secretSettingNames,
  secretsLeftInEnvironment,
  secretsSealed,
} from "@/platform/providers/secrets";
import {
  ENVIRONMENT_CONTRACT,
  databaseConnectionViolations,
} from "@/platform/providers/environment-contract";
import { APP_ENVIRONMENT_CONTRACT } from "@/platform/providers/app-environment-contract";
import { revealSecret } from "@/platform/kernel/secret-reveal";
import { revealMaybe } from "@/__tests__/helpers/reveal";

/** A value per secret setting, distinct and well shaped (64 hex characters, or an address). */
function valueFor(name: string, i: number): string {
  const hex = (i + 1).toString(16).padStart(2, "0").repeat(32);
  if (name === "DATABASE_URL")
    return `postgresql://app_tenant:${hex}@pooler.example.test:6543/app`;
  if (name === "DATABASE_OWNER_URL")
    return `postgresql://owner:${hex}@db.example.test:5432/app`;
  if (name === "VALKEY_URL") return `rediss://:${hex}@cache.example.test:6380`;
  if (name === "UPSTASH_REDIS_REST_URL") return `https://${hex}.upstash.example.test`;
  if (name === "SENTRY_DSN") return `https://${hex}@o0.ingest.example.test/0`;
  if (name === "SUPABASE_SECRET_KEY") return `sb_secret_${hex}`;
  return hex;
}

const ALL: Record<string, string> = Object.fromEntries(
  secretSettingNames().map((n, i) => [n, valueFor(n, i)])
);

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  resetProviders();
});
afterEach(() => {
  process.env = saved;
  resetProviders();
});

describe("the secret set (C1)", () => {
  it("holds every secret the app reads: the 20 declared before, and the 8 DESIGN §1 adds", () => {
    expect(secretSettingNames()).toEqual(
      expect.arrayContaining([
        "ANTHROPIC_API_KEY",
        "GOOGLE_API_KEY",
        "OPENAI_API_KEY",
        "UPSTASH_REDIS_REST_TOKEN",
        "UPSTASH_REDIS_REST_URL",
        "ACRCLOUD_ACCESS_KEY",
        "ACRCLOUD_ACCESS_SECRET",
        "SENTRY_DSN",
        "COGNITO_CLIENT_SECRET",
        "DATABASE_URL",
        "VALKEY_URL",
        "SESSION_ENCRYPTION_KEY_PREVIOUS",
      ])
    );
    // The platform's 28; an app's own (app-environment-contract.ts, a consumer seam) come on top.
    const appOwn = new Set(APP_ENVIRONMENT_CONTRACT.map((d) => d.name));
    expect(secretSettingNames().filter((n) => !appOwn.has(n))).toHaveLength(28);
    // Every declaration marked secret has a shape: a value pasted into the wrong one is refused.
    for (const d of secretDeclarations()) expect(d.shape).toBeInstanceOf(RegExp);
  });

  it("each new shape admits the real forms and the canary's (no live deployment stopped)", () => {
    const shape = (n: string) => ENVIRONMENT_CONTRACT.find((d) => d.name === n)!.shape!;
    const t = "a".repeat(64);
    for (const [name, ok] of [
      ["ANTHROPIC_API_KEY", `sk-ant-api03-${"x".repeat(95)}`],
      ["GOOGLE_API_KEY", `AIza${"x".repeat(35)}`],
      ["OPENAI_API_KEY", `sk-proj-${"x".repeat(100)}`],
      ["UPSTASH_REDIS_REST_TOKEN", `AX${"x".repeat(60)}`],
      ["UPSTASH_REDIS_REST_URL", "https://eu1-fine-cat-12345.upstash.io"],
      ["UPSTASH_REDIS_REST_URL", `https://${t}.canary.invalid`],
      ["SENTRY_DSN", "https://0123abcd@o123456.ingest.us.sentry.io/4508000000000000"],
      ["SENTRY_DSN", `https://${t}@o0.ingest.canary.invalid/0`],
      ["ACRCLOUD_ACCESS_KEY", "k".repeat(32)],
      ["ACRCLOUD_ACCESS_SECRET", "s".repeat(40)],
      ["ANTHROPIC_API_KEY", ` ${t} `],
    ] as const) {
      expect([name, shape(name).test(ok)]).toEqual([name, true]);
    }
    for (const [name, bad] of [
      ["ANTHROPIC_API_KEY", "short"],
      ["GOOGLE_API_KEY", "two words here"],
      ["UPSTASH_REDIS_REST_URL", "not-an-address"],
      ["SENTRY_DSN", "ftp://x@y/0"],
    ] as const) {
      expect([name, shape(name).test(bad)]).toEqual([name, false]);
    }
  });
});

describe("§3.3 the environment is emptied at boot (C3)", () => {
  it("after initProviders no secret name or alias is left in process.env; readiness is healthy", async () => {
    Object.assign(process.env, ALL);
    // An alias would be moved too (no secret declares one today).
    for (const d of secretDeclarations()) {
      for (const alias of d.aliases) process.env[alias] = ALL[d.name];
    }
    initProviders();
    expect(secretsSealed()).toBe(true);
    expect(secretsLeftInEnvironment()).toEqual([]);
    for (const n of secretEnvironmentNames()) expect(process.env[n]).toBeUndefined();
    const probe = createSecretScrubProbe();
    expect(probe.name).toBe(SECRET_SCRUB_PROBE);
    const r = await probe.check();
    expect(r.status).toBe("healthy");
    expect(r.detail).not.toMatch(/[0-9a-f]{64}/);
  });

  it("every getter answers from the store, as a Secret with the value that was set", () => {
    Object.assign(process.env, ALL);
    initProviders();
    expect(revealMaybe(getAnthropicApiKey(), "anthropic.messages.x-api-key")).toBe(
      ALL.ANTHROPIC_API_KEY
    );
    expect(revealSecret(getGoogleApiKey(), "google.tts.x-goog-api-key")).toBe(
      ALL.GOOGLE_API_KEY
    );
    expect(isSecret(getSentryDsn())).toBe(true);
    expect(revealMaybe(getCronSecret(), "cron.bearer.compare")).toBe(ALL.CRON_SECRET);
    const upstash = getUpstashRest();
    expect(revealMaybe(upstash?.url, "upstash.cache.rest-url")).toBe(
      ALL.UPSTASH_REDIS_REST_URL
    );
    expect(
      revealMaybe(getCognitoAdminCredentials()?.sessionToken, "aws.sigv4.session-token")
    ).toBe(ALL.COGNITO_ADMIN_SESSION_TOKEN);
    // process.env itself, passed as the source, is the store (a module slot's settings check).
    expect(
      revealMaybe(getGoogleApiKeySetting(process.env), "google.stt.x-goog-api-key")
    ).toBe(ALL.GOOGLE_API_KEY);
  });

  it("[hostile] a read that bypasses the store after the seal fails closed: nothing to read", () => {
    Object.assign(process.env, ALL);
    initProviders();
    const values = Object.values(ALL);
    // The direct read, a copy, the JSON of the environment, a child process's environment.
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(process.env["DATABASE_URL"]).toBeUndefined();
    const copy = JSON.stringify({ ...process.env });
    for (const v of values) expect(copy).not.toContain(v);
    const child = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      { encoding: "utf8" }
    );
    expect(child.status).toBe(0);
    for (const v of values) expect(child.stdout).not.toContain(v);
  });

  it("[hostile] a secret set again after the seal is not taken, and readiness names it (never its value)", async () => {
    Object.assign(process.env, ALL);
    initProviders();
    process.env.ANTHROPIC_API_KEY = "b".repeat(64);
    expect(revealMaybe(getAnthropicApiKey(), "anthropic.messages.x-api-key")).toBe(
      ALL.ANTHROPIC_API_KEY
    );
    const r = await createSecretScrubProbe().check();
    expect(r.status).toBe("degraded");
    expect(r.detail).toContain("ANTHROPIC_API_KEY");
    expect(r.detail).not.toContain("b".repeat(64));
    // A second seal (initProviders again) empties it again and keeps the store.
    expect(sealSecrets()).toContain("ANTHROPIC_API_KEY");
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(revealMaybe(getAnthropicApiKey(), "anthropic.messages.x-api-key")).toBe(
      ALL.ANTHROPIC_API_KEY
    );
  });

  it("[hostile:store-down] readiness degrades when the seal never ran (initProviders did not)", async () => {
    resetSecretStore();
    const r = await createSecretScrubProbe({}).check();
    expect(r.status).toBe("degraded");
    expect(r.detail).toMatch(/initProviders did not run/);
  });

  it("blank values are unset: nothing is stored, nothing is left", () => {
    process.env.ANTHROPIC_API_KEY = "   ";
    initProviders();
    expect(getAnthropicApiKey()).toBeUndefined();
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe("the seam: an explicit source is read as given", () => {
  it("reads a source other than process.env directly, sealed or not", () => {
    initProviders();
    const env = { ANTHROPIC_API_KEY: "d".repeat(64) };
    expect(revealMaybe(getAnthropicApiKey(env), "anthropic.readiness.x-api-key")).toBe(
      "d".repeat(64)
    );
    expect(getAnthropicApiKey({})).toBeUndefined();
    expect(() => getGoogleApiKey({})).toThrow(/GOOGLE_API_KEY/);
  });

  it("before the seal a getter reads the live environment (a script under plain Node)", () => {
    resetSecretStore();
    process.env.CRON_SECRET = "e".repeat(64);
    expect(secretsSealed()).toBe(false);
    expect(revealMaybe(getCronSecret(), "cron.bearer.compare")).toBe("e".repeat(64));
  });

  it("[hostile] publicSetting refuses a secret's name and every alias; reads any other", () => {
    for (const n of secretEnvironmentNames()) {
      expect(() => publicSetting(n, { [n]: "x" })).toThrow(
        new TypeError(`${n} is a secret: read it through its getter in secrets.ts`)
      );
    }
    expect(publicSetting("CACHE_NAMESPACE", { CACHE_NAMESPACE: "ns:" })).toBe("ns:");
    expect(publicSetting("VALKEY_CA_CERT", {})).toBeUndefined();
  });
});

describe("across module copies (ADR-032, ADR-062)", () => {
  it("a route's copy of secrets.ts reads the store the boot copy sealed", () => {
    Object.assign(process.env, ALL);
    initProviders();
    let routeCopy = {} as typeof import("@/platform/providers/secrets");
    jest.isolateModules(() => {
      routeCopy = require("@/platform/providers/secrets");
    });
    expect(routeCopy.secretsSealed()).toBe(true);
    expect(revealMaybe(routeCopy.getCronSecret(), "cron.bearer.compare")).toBe(
      ALL.CRON_SECRET
    );
    expect(routeCopy.secretsLeftInEnvironment()).toEqual([]);
  });
});

describe("every getter reads its own setting (round 3, M2)", () => {
  /** Each getter, the setting it reads, and a site to reveal it at. */
  const getters: [string, (env: Record<string, string>) => unknown][] = [
    ["ANTHROPIC_API_KEY", (e) => secrets.getAnthropicApiKey(e)],
    ["GOOGLE_API_KEY", (e) => secrets.getGoogleApiKey(e)],
    ["GOOGLE_API_KEY", (e) => secrets.getGoogleApiKeySetting(e)],
    ["UPSTASH_REDIS_REST_URL", (e) => secrets.getUpstashRest(e)?.url],
    ["UPSTASH_REDIS_REST_TOKEN", (e) => secrets.getUpstashRest(e)?.token],
    ["VALKEY_URL", (e) => secrets.getValkeyUrl(e)],
    ["SENTRY_DSN", (e) => secrets.getSentryDsn(e)],
    ["ACRCLOUD_ACCESS_KEY", (e) => getAcrCloudCredentials(e).accessKey],
    ["ACRCLOUD_ACCESS_SECRET", (e) => getAcrCloudCredentials(e).accessSecret],
    ["COGNITO_CLIENT_SECRET", (e) => secrets.getCognitoClientSecret(e)],
    ["COGNITO_ADMIN_ACCESS_KEY_ID", (e) => getCognitoAdminCredentials(e)?.accessKeyId],
    [
      "COGNITO_ADMIN_SECRET_ACCESS_KEY",
      (e) => getCognitoAdminCredentials(e)?.secretAccessKey,
    ],
    ["COGNITO_ADMIN_SESSION_TOKEN", (e) => getCognitoAdminCredentials(e)?.sessionToken],
    ["DATABASE_URL", (e) => secrets.getDatabaseUrl(e)],
    ["DATABASE_OWNER_URL", (e) => secrets.getDatabaseOwnerUrl(e)],
    ["GUEST_TOKEN_SECRET", (e) => secrets.getGuestTokenSecret(e)],
    ["CRON_SECRET", (e) => getCronSecret(e)],
    ["RECORD_HASH_KEY", (e) => secrets.getRecordHashKey(e)],
    ["RECORD_HASH_KEY_PREVIOUS", (e) => secrets.getPreviousRecordHashKey(e)],
    ["ERASURE_HASH_KEY", (e) => secrets.getErasureHashKey(e)],
    ["ERASURE_HASH_KEY_PREVIOUS", (e) => secrets.getPreviousErasureHashKey(e)],
    ["REFRESH_COOKIE_KEY", (e) => secrets.getRefreshCookieKey(e)],
    ["REFRESH_COOKIE_KEY_PREVIOUS", (e) => secrets.getPreviousRefreshCookieKey(e)],
    ["SESSION_ENCRYPTION_KEY", (e) => secrets.getSessionEncryptionKey(e)],
    [
      "SESSION_ENCRYPTION_KEY_PREVIOUS",
      (e) => secrets.getPreviousSessionEncryptionKey(e),
    ],
    ["PROVENANCE_SIGNING_KEY", (e) => secrets.getProvenanceSigningKey(e)],
    [
      "PROVENANCE_SIGNING_KEY_PREVIOUS",
      (e) => secrets.getPreviousProvenanceSigningKey(e),
    ],
  ];

  it.each(getters)("%s", (name, get) => {
    const got = get(ALL);
    expect(isSecret(got)).toBe(true);
    expect(revealSecret(got as never, "anthropic.messages.x-api-key")).toBe(ALL[name]);
  });

  it("an unset setting is undefined (or refused, for the Google key); the admin key needs both parts", () => {
    expect(
      getUpstashRest({ UPSTASH_REDIS_REST_URL: ALL.UPSTASH_REDIS_REST_URL })
    ).toBeUndefined();
    expect(
      getUpstashRest({ UPSTASH_REDIS_REST_TOKEN: ALL.UPSTASH_REDIS_REST_TOKEN })
    ).toBeUndefined();
    const keyOnly = { COGNITO_ADMIN_ACCESS_KEY_ID: ALL.COGNITO_ADMIN_ACCESS_KEY_ID };
    expect(getCognitoAdminCredentials(keyOnly)).toBeUndefined();
    expect(
      getCognitoAdminCredentials({ COGNITO_ADMIN_SECRET_ACCESS_KEY: "x".repeat(40) })
    ).toBeUndefined();
    const noToken = getCognitoAdminCredentials({
      ...keyOnly,
      COGNITO_ADMIN_SECRET_ACCESS_KEY: "x".repeat(40),
    });
    expect(Object.keys(noToken ?? {}).sort()).toStrictEqual([
      "accessKeyId",
      "secretAccessKey",
    ]);
    expect(getAcrCloudCredentials({})).toStrictEqual({
      accessKey: undefined,
      accessSecret: undefined,
    });
    expect(() => getGoogleApiKey({})).toThrow("GOOGLE_API_KEY is not configured");
    expect(hasOpenAiApiKey({ OPENAI_API_KEY: ALL.OPENAI_API_KEY })).toBe(true);
    expect(hasOpenAiApiKey({})).toBe(false);
  });

  it("the tenant directory store: as set; unset, Postgres with a database, memory without", () => {
    expect(getTenantDirectoryStore({ TENANT_DIRECTORY_STORE: "memory" })).toBe("memory");
    expect(
      getTenantDirectoryStore({
        TENANT_DIRECTORY_STORE: "memory",
        DATABASE_URL: ALL.DATABASE_URL,
      })
    ).toBe("memory");
    expect(
      getTenantDirectoryStore({ TENANT_DIRECTORY_STORE: "postgres", DATABASE_URL: "" })
    ).toBe("postgres");
    expect(getTenantDirectoryStore({ DATABASE_URL: ALL.DATABASE_URL })).toBe("postgres");
    expect(getTenantDirectoryStore({})).toBe("memory");
    expect(getTenantDirectoryStore({ TENANT_DIRECTORY_STORE: "other" })).toBe("memory");
  });

  it("the owner connection's checks for an operator command: missing, then the contract's", () => {
    expect(ownerConnectionViolations({})).toStrictEqual(["DATABASE_OWNER_URL"]);
    const owner = { DATABASE_OWNER_URL: ALL.DATABASE_OWNER_URL, DATABASE_SSL: "require" };
    expect(ownerConnectionViolations(owner)).toStrictEqual(
      databaseConnectionViolations(owner, "owner", { requireCa: true })
    );
    // The owner connection is the one checked, with a CA required: without one, refused.
    expect(ownerConnectionViolations(owner).join("\n")).toMatch(/DATABASE_SSL_CA/);
    expect(ownerConnectionViolations(owner)).not.toStrictEqual(
      databaseConnectionViolations(owner, "owner", {})
    );
    expect(ownerConnectionViolations(owner).join("\n")).not.toMatch(/\bDATABASE_URL\b/);
  });

  it("a blank value is unset; the canonical name is read before an alias", () => {
    expect(getCronSecret({ CRON_SECRET: " \t " })).toBeUndefined();
    expect(getCronSecret({ CRON_SECRET: "" })).toBeUndefined();
    expect(
      revealMaybe(getCronSecret({ CRON_SECRET: " x " }), "cron.bearer.compare")
    ).toBe(" x ");
  });

  it("the store's key, and the names it lists, are the contract's", () => {
    expect(SECRET_STORE_KEY).toBe("platform.providers.secrets");
    expect(SECRET_SCRUB_PROBE).toBe("secret-settings");
    expect(secrets.ANTHROPIC_KEY_LABEL).toBe("ANTHROPIC_API_KEY");
    expect(DEPLOYMENT_SETTINGS_KEY).toBe(
      "platform.providers.secrets.deployment-settings"
    );
    expect(secretEnvironmentNames()).toStrictEqual(
      ENVIRONMENT_CONTRACT.filter((d) => d.secret === true).flatMap((d) => [
        d.name,
        ...d.aliases,
      ])
    );
    expect(secretSettingNames()).toStrictEqual(secretDeclarations().map((d) => d.name));
  });

  it("readiness's detail, healthy, says the store holds every one (and names nothing)", async () => {
    Object.assign(process.env, ALL);
    initProviders();
    const r = await createSecretScrubProbe().check();
    expect(r).toStrictEqual({
      name: SECRET_SCRUB_PROBE,
      status: "healthy",
      latencyMs: 0,
      detail:
        "every secret setting is held by the secret store; none is in the process environment",
      checkedAt: expect.any(String),
    });
    const left = await createSecretScrubProbe({ CRON_SECRET: "x" }).check();
    expect(left.detail).toBe(
      "secret settings back in the process environment: CRON_SECRET"
    );
    const two = await createSecretScrubProbe({
      CRON_SECRET: "x",
      ANTHROPIC_API_KEY: "y",
    }).check();
    expect(two.detail).toMatch(
      /^secret settings back in the process environment: [A-Z_]+, [A-Z_]+$/
    );
    expect(secretsLeftInEnvironment({ CRON_SECRET: "", OTHER: "x" })).toStrictEqual([
      "CRON_SECRET",
    ]);
  });

  it("sealSecrets returns the names it holds, and empties the source it is given", () => {
    const env = { CRON_SECRET: ALL.CRON_SECRET, NODE_ENV: "test" } as NodeJS.ProcessEnv;
    expect(sealSecrets(env)).toStrictEqual(["CRON_SECRET"]);
    expect(env).toStrictEqual({ NODE_ENV: "test" });
    expect(secretsSealed()).toBe(true);
    expect(
      sealSecrets({ ANTHROPIC_API_KEY: "z".repeat(64) } as unknown as NodeJS.ProcessEnv)
    ).toStrictEqual(["CRON_SECRET"]);
  });
});

describe("round 3, M3: deploymentSettings() is the environment without its secrets", () => {
  it("before the seal it hides every secret name, and shows every other setting live", () => {
    resetSecretStore();
    process.env.CRON_SECRET = ALL.CRON_SECRET;
    process.env.ZZ_PUBLIC = "one";
    const view = deploymentSettings();
    expect(view.CRON_SECRET).toBeUndefined();
    expect(view["DATABASE_URL"]).toBeUndefined();
    expect("CRON_SECRET" in view).toBe(false);
    expect(view.ZZ_PUBLIC).toBe("one");
    expect("ZZ_PUBLIC" in view).toBe(true);
    process.env.ZZ_PUBLIC = "two";
    expect(view.ZZ_PUBLIC).toBe("two");
    expect(Object.keys(view)).toContain("ZZ_PUBLIC");
    expect(Object.keys(view)).not.toContain("CRON_SECRET");
    expect(JSON.stringify({ ...view })).not.toContain(ALL.CRON_SECRET);
    expect(Object.entries(view)).toContainEqual(["ZZ_PUBLIC", "two"]);
    expect(Object.getOwnPropertyDescriptor(view, "CRON_SECRET")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(view, "ZZ_NOT_SET")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(view, "ZZ_PUBLIC")).toStrictEqual({
      value: "two",
      enumerable: true,
      configurable: true,
      writable: false,
    });
    expect(view[Symbol.iterator as unknown as string]).toBeUndefined();
    expect(Symbol.iterator in view).toBe(false);
    // Not even a secret's name is listed; a declared setting that is not secret is shown.
    expect(Reflect.ownKeys(view)).not.toContain("CRON_SECRET");
    expect(Reflect.ownKeys(view)).toContain("ZZ_PUBLIC");
    process.env.AUTH_PROVIDER = "mock";
    expect(view.AUTH_PROVIDER).toBe("mock");
    expect("AUTH_PROVIDER" in view).toBe(true);
    delete process.env.AUTH_PROVIDER;
  });

  it("[hostile] it refuses every write, and the process environment is left as it was", () => {
    const view = deploymentSettings() as Record<string, string | undefined>;
    expect(() => {
      view.ZZ_WRITTEN = "x";
    }).toThrow(TypeError);
    expect(() => Object.defineProperty(view, "ZZ_WRITTEN", { value: "x" })).toThrow(
      TypeError
    );
    process.env.ZZ_KEPT = "k";
    expect(() => {
      delete view.ZZ_KEPT;
    }).toThrow(TypeError);
    expect(process.env.ZZ_WRITTEN).toBeUndefined();
    expect(process.env.ZZ_KEPT).toBe("k");
  });

  it("one view per process, whichever module copy asks; a getter handed it reads the store", () => {
    Object.assign(process.env, ALL);
    initProviders();
    let routeCopy = {} as typeof import("@/platform/providers/secrets");
    jest.isolateModules(() => {
      routeCopy = require("@/platform/providers/secrets");
    });
    expect(routeCopy.deploymentSettings()).toBe(deploymentSettings());
    expect(
      revealMaybe(routeCopy.getCronSecret(deploymentSettings()), "cron.bearer.compare")
    ).toBe(ALL.CRON_SECRET);
    // Before the seal, too: the view is the deployment, so the live value is read.
    resetSecretStore();
    process.env.CRON_SECRET = "f".repeat(64);
    expect(revealMaybe(getCronSecret(deploymentSettings()), "cron.bearer.compare")).toBe(
      "f".repeat(64)
    );
    expect(deploymentSettings().CRON_SECRET).toBeUndefined();
  });
});

describe("getAppSecret: only a secret the app declares (round 3, M2)", () => {
  type Secrets = typeof import("@/platform/providers/secrets");
  /**
   * secrets.ts with an app contract declaring one secret (with an alias) and one public setting.
   */
  const withAppContract = (): Secrets => {
    let mod = {} as Secrets;
    jest.isolateModules(() => {
      jest.doMock("@/platform/providers/app-environment-contract", () => ({
        APP_ENVIRONMENT_CONTRACT: [
          {
            name: "ZZ_APP_SIGNING_KEY",
            aliases: ["ZZ_APP_SIGNING_KEY_OLD"],
            shape: /^.+$/,
            shapeHint: "any text",
            secret: true,
          },
          { name: "ZZ_APP_PUBLIC", aliases: [], shape: /^.+$/, shapeHint: "any text" },
        ],
      }));
      mod = require("@/platform/providers/secrets");
    });
    jest.dontMock("@/platform/providers/app-environment-contract");
    return mod;
  };

  it("a declared secret is read as a Secret, by its name or else its alias", () => {
    const m = withAppContract();
    expect(
      revealMaybe(
        m.getAppSecret("ZZ_APP_SIGNING_KEY", { ZZ_APP_SIGNING_KEY: "k1" }),
        "cron.bearer.compare"
      )
    ).toBe("k1");
    expect(
      revealMaybe(
        m.getAppSecret("ZZ_APP_SIGNING_KEY", {
          ZZ_APP_SIGNING_KEY: " ",
          ZZ_APP_SIGNING_KEY_OLD: "k0",
        }),
        "cron.bearer.compare"
      )
    ).toBe("k0");
    expect(
      revealMaybe(
        m.getAppSecret("ZZ_APP_SIGNING_KEY", {
          ZZ_APP_SIGNING_KEY: "k1",
          ZZ_APP_SIGNING_KEY_OLD: "k0",
        }),
        "cron.bearer.compare"
      )
    ).toBe("k1");
    expect(m.getAppSecret("ZZ_APP_SIGNING_KEY", {})).toBeUndefined();
    expect(m.secretEnvironmentNames()).toEqual(
      expect.arrayContaining(["ZZ_APP_SIGNING_KEY", "ZZ_APP_SIGNING_KEY_OLD"])
    );
  });

  it("[hostile] an undeclared name, a declared public setting, and a platform secret are refused", () => {
    const m = withAppContract();
    for (const name of ["ZZ_APP_UNDECLARED", "ZZ_APP_PUBLIC", "CRON_SECRET", ""]) {
      expect(() => m.getAppSecret(name, { [name]: "v" })).toThrow(
        `${name} is not a secret the app declares (app-environment-contract.ts)`
      );
    }
    expect(() => secrets.getAppSecret("ZZ_APP_SIGNING_KEY", {})).toThrow(TypeError);
  });

  it("[hostile] the seal moves the app's secret and its alias out of the environment too", () => {
    const m = withAppContract();
    m.resetSecretStore();
    const env = {
      ZZ_APP_SIGNING_KEY_OLD: "k0",
      ZZ_APP_PUBLIC: "p",
    } as unknown as NodeJS.ProcessEnv;
    expect(m.sealSecrets(env)).toStrictEqual(["ZZ_APP_SIGNING_KEY"]);
    expect(env).toStrictEqual({ ZZ_APP_PUBLIC: "p" });
    expect(revealMaybe(m.getAppSecret("ZZ_APP_SIGNING_KEY"), "cron.bearer.compare")).toBe(
      "k0"
    );
    m.resetSecretStore();
  });
});
