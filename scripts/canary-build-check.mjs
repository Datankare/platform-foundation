#!/usr/bin/env node
/**
 * scripts/canary-build-check.mjs — no secret reaches the browser through what this check covers,
 * proved by outcome (platform TASK-235 R6/R7; the static guards are further layers)
 *
 *   node scripts/canary-build-check.mjs                  build, render, scan; exit 1 on any leak
 *   node scripts/canary-build-check.mjs --coverage-only  the setting coverage check alone (JSON)
 *   node scripts/canary-build-check.mjs --print-plant    the planted files, as JSON (for the test)
 *
 * WHAT IT COVERS (R7, exactly):
 *   1. Coverage: every setting the app's code reads (process.env.X, env.X, the settings helpers,
 *      the contract's and the modules' declared names) carries a canary, or is listed below as not
 *      secret, with its reason; every dynamic read (`process.env[name]`) is a listed site.
 *   2. `next build` (Turbopack, as shipped) of a scratch copy of the tree with a distinct random
 *      canary in every canaried setting.
 *   3. Everything the build writes for a browser: `.next/static`, and the prerendered output under
 *      `.next/server/app` and `.next/server/pages` (`.html`, `.rsc`, segment `.rsc`, `.body`,
 *      `.meta`) — what Next serves verbatim for a static page or route; and `public/`, served as
 *      it is (TASK-241).
 *   4. The standalone server production runs (`.next/standalone/server.js`, as the container
 *      image does), in each tenancy mode, with a canary in every setting the harness boots with:
 *      the HTML and the RSC (flight) payload of `/`, of every page with a registered server read,
 *      and of the planted page — each with the session cookie (the page itself) and anonymously.
 *   5. What the standalone server prints (its log): a canary there is a leak too (R7B).
 *   6. Planted leaks, every run: a force-static route that returns a build-time setting, a page
 *      that renders a runtime-only one, and the same page logging another. The check fails if it
 *      does not find all three — a blind check cannot pass. The same build carries the
 *      module-resolution oracle's cases (a directory with a package.json, a .json beside a
 *      directory index, a .tsx beside a .ts) and prints what Turbopack chose, for
 *      __tests__/canary-build.outcome.test.ts to compare.
 * WHAT IT DOES NOT COVER (the repository-wide leak check, a separate batch): other pages and route
 * handlers, metadata routes, response headers and cookies, and encoded forms of a secret (it
 * matches each canary's exact text).
 *
 * The scratch copy is a directory under the system's temporary directory: the tree's files are
 * copied, node_modules is mirrored file by file as hard links (a copy where a link cannot be made),
 * never as a symbolic link (Turbopack refuses one that leaves its root: "Filesystem root used for
 * resolution"). Plain Node, no platform tool: the same on Linux and macOS. One build at a time (a
 * lock file in the temporary directory). SIGTERM/SIGINT/SIGHUP stop the build and the server (their
 * own process groups), remove the scratch directory and the lock.
 */

import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as httpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const ROOT = process.cwd();
const ARGS = new Set(process.argv.slice(2));
const log = (...a) => console.log("canary:", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A random canary token: 64 hex characters. A setting with a shape carries it inside that shape.
 */
const token = () => randomBytes(32).toString("hex");

// ── Cleanup on any exit: process groups, the scratch directory, the lock ─────────────────────
const live = { groups: new Set(), scratch: null, lock: null };
function cleanup() {
  for (const pid of live.groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  live.groups.clear();
  if (live.scratch && !process.env.CANARY_KEEP)
    rmSync(live.scratch, { recursive: true, force: true });
  live.scratch = null;
  if (live.lock) rmSync(live.lock, { force: true });
  live.lock = null;
}
for (const [sig, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
]) {
  process.on(sig, () => {
    console.error(
      `canary: ${sig} — stopping the build and the server, removing the scratch copy`
    );
    cleanup();
    process.exit(code);
  });
}

// Its own group keeps a terminal's Ctrl-C from reaching it, so it also watches whoever started it:
// when that process is gone (a test runner stopped, an orphaned check), it stops as on SIGTERM.
const PARENT = process.ppid;
setInterval(() => {
  if (process.ppid !== PARENT) {
    console.error("canary: the process that started this check is gone — stopping");
    cleanup();
    process.exit(143);
  }
}, 1000).unref();

/** The pid a lock file names, or null when the file is gone. */
function holderOf(path) {
  try {
    return Number(readFileSync(path, "utf8").trim());
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * The right to remove a dead holder's lock, held by one waiter at a time (R7B): a second lock file
 * beside the first. One left by a waiter that died while holding it is taken back after 30 s.
 */
function takeReap(reap) {
  try {
    writeFileSync(reap, String(process.pid), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      if (Date.now() - statSync(reap).mtimeMs > 30_000) rmSync(reap, { force: true });
    } catch {
      /* gone meanwhile */
    }
    return false;
  }
}

/**
 * One canary build at a time on this machine: a lock file, waited for. A dead holder's lock is
 * removed by one waiter only, which reads the holder again under the reap lock first — two waiters
 * that both saw the same dead holder can never both remove a lock and both hold it (R7B).
 */
async function acquireLock(name) {
  const path = join(tmpdir(), name);
  const reap = `${path}.reap`;
  const until = Date.now() + 45 * 60_000;
  // A self-test's pause between reading a dead holder and removing its lock (the race's window).
  const pause = Number(process.env.CANARY_LOCK_REAP_PAUSE_MS ?? 0);
  let said = false;
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      live.lock = path;
      return path;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const holder = holderOf(path);
    if (holder === null) continue;
    if (!isAlive(holder)) {
      if (takeReap(reap)) {
        try {
          if (holderOf(path) === holder) {
            if (pause > 0) await sleep(pause);
            rmSync(path, { force: true });
          }
        } finally {
          rmSync(reap, { force: true });
        }
      } else await sleep(100);
      continue;
    }
    if (Date.now() > until)
      throw new Error(`another canary build (pid ${holder}) still holds ${path}`);
    if (!said) log(`waiting for the canary build of pid ${holder} (${path})`);
    said = true;
    await sleep(2000);
  }
}

/** A child in its own process group (killed as a group), its output collected. */
function start(cmd, args, options) {
  const child = spawn(cmd, args, {
    ...options,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.groups.add(child.pid);
  const chunks = [];
  child.stdout.on("data", (d) => chunks.push(String(d)));
  child.stderr.on("data", (d) => chunks.push(String(d)));
  const done = new Promise((resolve) =>
    child.on("close", (code) => {
      live.groups.delete(child.pid);
      resolve({ code, output: chunks.join("") });
    })
  );
  const stop = async () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      return done;
    }
    const t = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }, 5000);
    const r = await done;
    clearTimeout(t);
    return r;
  };
  return { child, done, stop, output: () => chunks.join(""), program: args[0] ?? cmd };
}

// ── The settings ─────────────────────────────────────────────────────────────────────────────
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
/** A JSON file the check needs: missing or unparsable is a failure, never an empty list. */
function readJson(rel) {
  let text;
  try {
    text = read(rel);
  } catch {
    throw new Error(`${rel} is missing: the check cannot know what to cover`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(
      `${rel} does not parse (${e.message}): the check cannot know what to cover`
    );
  }
}

// Tracked files, and new ones not yet committed (not ignored ones): the tree as it is on disk.
const tracked = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT, maxBuffer: 64 << 20 }
)
  .toString("utf8")
  .split("\0")
  .filter(Boolean);

/** The app's own code: what `next build` can bundle (not tests, e2e, docs or CI/ops scripts). */
const APP_CODE = tracked.filter(
  (f) =>
    /\.[cm]?[jt]sx?$/.test(f) &&
    !f.endsWith(".d.ts") &&
    !/(?:^|\/)(?:__tests__|__mocks__)\//.test(f) &&
    !/\.test\.[cm]?[jt]sx?$/.test(f) &&
    !/^(?:e2e|e2e-live|docs|scripts|k6|infra|eslint-rules|supabase|\.github)\//.test(f) &&
    !/^(?:jest|playwright|stryker|postcss|eslint)\.[^/]*$/.test(f)
);

const NAME = "[A-Z][A-Z0-9_]*[A-Z0-9]";
/** How the app's code names a setting it reads. */
const READ_FORMS = [
  new RegExp(`process\\.env\\.(${NAME})\\b`, "g"),
  new RegExp(`process\\.env\\[\\s*["'\`](${NAME})["'\`]\\s*\\]`, "g"),
  new RegExp(`\\benv\\.(${NAME})\\b`, "g"),
  new RegExp(`\\benv\\[\\s*["'\`](${NAME})["'\`]\\s*\\]`, "g"),
  new RegExp(
    `\\b(?:resolveSetting|requireDurableStoreInProduction|requireDatabase|getEnv|publicSetting|wellShapedSeconds)\\(\\s*(?:[A-Za-z_.]+,\\s*)?["'](${NAME})["']`,
    "g"
  ),
  new RegExp(`\\benvVar:\\s*["'](${NAME})["']`, "g"),
];
/**
 * Reads by a computed name, and why each is covered. A new one fails the check until listed: the
 * names it can reach must be among those found above.
 */
const DYNAMIC_READS = {
  "lib/delegation-keys.ts":
    "reads DELEGATION_JWT_PRIVATE_KEY / DELEGATION_JWT_PUBLIC_KEY through named constants (both canaried)",
  "platform/providers/environment-contract.ts":
    "reads the settings it declares (`name:` entries, canaried by name)",
  "platform/providers/secrets.ts":
    "the one reader of the secret settings (TASK-241): reads each `secret: true` declaration of the contract by name (canaried by name), and publicSetting(name) for the rest",
  "platform/providers/registry.ts":
    "reads each provider slot's envVar (canaried by name)",
  "platform/voice/audio-converter-settings.ts":
    "lists AUDIO_CONVERTER_* names to refuse strays; reads no value",
  "platform/voice/audio-converters.ts":
    "hands process.env to the selected converter's create(env), which reads each setting as env.NAME",
  "platform/voice/stt.ts":
    "hands process.env to createSTTProvider(env), which reads each setting as env.NAME",
};
/**
 * A read by a computed name: a key that is not one plain literal (`process.env[name]`,
 * `process.env["A" + b]`, `` env[`X_${y}`] ``), or the whole of process.env handed on to anything
 * but a parameter or a const named `env` (whose reads READ_FORMS finds): destructured, spread,
 * passed to a call, or held under another name (R7B).
 */
const DYNAMIC_FORM = new RegExp(
  [
    `process\\.env\\[(?!\\s*(["'\`])${NAME}\\1\\s*\\])`,
    `\\benv\\[(?!\\s*(["'\`])${NAME}\\2\\s*\\])`,
    "process\\.env\\b(?!\\s*(?:\\.|\\[|\\?\\.))",
  ].join("|")
);
/**
 * The one way process.env is handed on that READ_FORMS reads through: to a parameter or a const
 * named `env` (`env: EnvSource = process.env`, `const env = options.env ?? process.env`).
 */
const ENV_DEFAULT =
  /\benv\s*(?::[^=;\n]*)?=\s*(?:[\w.]+\s*\?\?\s*)?process\.env\b(?!\s*(?:\.|\[))/g;

/**
 * Settings that carry no canary, each with its reason: not secret, and harness or build switches
 * the check itself must set.
 */
const NOT_SECRET = {
  NODE_ENV: "the build mode; set by Next",
  NEXT_RUNTIME: "set by Next per runtime",
  NEXT_MANUAL_SIG_HANDLE: "a process switch (true/false)",
  CI: "a CI switch",
  GITHUB_STEP_SUMMARY: "a CI file path",
  PF_TEST_MODULES: "a test switch (the module list jest registers)",
  REQUIRE_EVAL_LIVE: "a test switch",
  E2E_IN_MEMORY_STORES: "a harness switch (the check sets it)",
  E2E_TEST_DOUBLE_AUTH: "a harness switch (the check sets it)",
  ADMIN_DEV_BYPASS: "a development switch, refused in production (environment contract)",
  LOG_LEVEL: "a log level name",
  CACHE_DEFAULT_TTL: "a number of seconds",
  CACHE_NAMESPACE: "a cache key prefix",
  ACRCLOUD_CREDIT_ALERT_AT: "a number of credits",
  GIT_COMMIT_SHA: "the commit's public id",
  NEXT_PUBLIC_COGNITO_USER_POOL_ID:
    "public by design: Next inlines NEXT_PUBLIC_ settings into the browser's code",
  NEXT_PUBLIC_COGNITO_CLIENT_ID:
    "public by design: Next inlines NEXT_PUBLIC_ settings into the browser's code",
  NEXT_PUBLIC_COGNITO_REGION:
    "public by design: Next inlines NEXT_PUBLIC_ settings into the browser's code",
  NEXT_PUBLIC_COGNITO_HOSTED_UI_DOMAIN:
    "public by design: Next inlines NEXT_PUBLIC_ settings into the browser's code",
  SSO_PROVIDERS: "a list of identity provider names (google, apple, microsoft)",
  AUTH_TRUSTED_EMAIL_IDPS: "a list of identity provider names",
  DATABASE_POOL_MAX: "a number of connections, 1–50",
  DATABASE_STATEMENT_TIMEOUT_MS: "a number of milliseconds",
  DATABASE_SSL: "a mode (verify-full or disable)",
  SHUTDOWN_DRAIN_SECONDS: "a number of seconds",
  SHUTDOWN_TIMEOUT_SECONDS: "a number of seconds",
  TRUSTED_PROXY_HOPS: "a number of proxies, 1–5",
  VERCEL_GIT_COMMIT_SHA: "the commit's public id",
};

/** Selectors: boot refuses any value but their names (the environment contract, M-3). */
function selectorNames() {
  const out = new Set();
  const contract = read("platform/providers/environment-contract.ts");
  const at = contract.indexOf("CORE_SELECTOR_VALUES");
  if (at < 0) throw new Error("environment-contract.ts declares no CORE_SELECTOR_VALUES");
  const sel = contract.slice(at);
  for (const m of sel.slice(0, sel.indexOf("};")).matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm))
    out.add(m[1]);
  for (const f of APP_CODE.filter((p) => /^(?:platform|modules)\//.test(p)))
    for (const m of read(f).matchAll(/\benvVar: "([A-Z][A-Z0-9_]+)"/g)) out.add(m[1]);
  return out;
}

/** Settings the render cannot carry a canary in, each with its reason. */
function renderFixed() {
  const fixed = {};
  for (const n of selectorNames())
    fixed[n] =
      "a selector: boot refuses any value but its names (the harness sets or leaves it)";
  Object.assign(fixed, {
    DEPLOYMENT_HOST: "the harness sets it (ci)",
    TENANCY_MODE: "the harness sets it (each mode in turn)",
    TENANT_ID: "the harness sets it (single tenancy)",
    TENANT_HOST_HEADER: "the harness sets it (shared tenancy)",
    TENANT_DIRECTORY_STORE:
      "a selector (postgres or memory): boot refuses any other value",
  });
  return fixed;
}

/** Every setting the app's code reads, by name, with one place it is read. */
function settingsRead() {
  const names = new Map();
  const dynamic = [];
  for (const f of APP_CODE) {
    if (f === "scripts/canary-build-check.mjs") continue;
    const text = read(f);
    for (const form of READ_FORMS)
      for (const m of text.matchAll(form)) if (!names.has(m[1])) names.set(m[1], f);
    if (DYNAMIC_FORM.test(text.replace(ENV_DEFAULT, "env = PROCESS_ENV")))
      dynamic.push(f);
  }
  return { names, dynamic };
}

/** Every setting declared for a deployment: the credential register, the contract, the modules. */
function settingsDeclared() {
  const names = new Set();
  const register = readJson("docs/credential-register.json");
  if (!Array.isArray(register.credentials))
    throw new Error("docs/credential-register.json lists no credentials");
  for (const c of register.credentials) names.add(String(c.name).split(/[ (]/)[0]);
  const contract = read("platform/providers/environment-contract.ts");
  for (const m of contract.matchAll(/\bname: "([A-Z][A-Z0-9_]+)"/g)) names.add(m[1]);
  for (const n of selectorNames()) names.add(n);
  return [...names].filter((n) => /^[A-Z][A-Z0-9_]+$/.test(n));
}

/** Planted settings (the check's own self-test; never read by the app). */
const PLANT_BUILD = "CANARY_PLANT_BUILD_SETTING";
const PLANT_RUNTIME = "CANARY_PLANT_RUNTIME_SETTING";
const PLANT_LOG = "CANARY_PLANT_LOG_SETTING";
/** The plants only the running server is given (never the build). */
const RUNTIME_ONLY = new Set([PLANT_RUNTIME, PLANT_LOG]);

function coverage() {
  const { names, dynamic } = settingsRead();
  const canaried = new Set(
    [...settingsDeclared(), ...names.keys()].filter((n) => !(n in NOT_SECRET))
  );
  const uncovered = [...names]
    .filter(([n]) => !canaried.has(n) && !(n in NOT_SECRET))
    .map(([n, f]) => `${n} (read in ${f})`);
  const credentials = new Set(
    readJson("docs/credential-register.json").credentials.map(
      (c) => String(c.name).split(/[ (]/)[0]
    )
  );
  const misfiled = Object.keys(NOT_SECRET)
    .filter((n) => credentials.has(n))
    .map((n) => `${n} is a registered credential but listed as not secret`);
  const unlisted = dynamic
    .filter((f) => !(f in DYNAMIC_READS))
    .map(
      (f) => `${f} reads a setting by a computed name and is not a listed dynamic read`
    );
  return {
    canaried: [...canaried].sort(),
    read: [...names.keys()].sort(),
    notSecret: NOT_SECRET,
    renderFixed: renderFixed(),
    problems: [
      ...uncovered.map((u) => `${u} is neither canaried nor listed as not secret`),
      ...misfiled,
      ...unlisted,
    ],
  };
}

const DELEGATION_PAIR = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

/**
 * A canary inside the shape its setting needs to boot: [the value, the text searched for]. Each
 * searched text is at least 80 random bits.
 */
function shaped(name, t) {
  const pem = `-----BEGIN CERTIFICATE-----\n${t}\n-----END CERTIFICATE-----\n`;
  const shapes = {
    DATABASE_URL: [`postgresql://app_tenant:${t}@canary.invalid:5432/canary`, t],
    DATABASE_OWNER_URL: [`postgresql://owner:${t}@canary.invalid:5432/canary`, t],
    E2E_DATABASE_URL: [`postgresql://app_tenant:${t}@canary.invalid:5432/canary`, t],
    E2E_DATABASE_OWNER_URL: [`postgresql://owner:${t}@canary.invalid:5432/canary`, t],
    DATABASE_SSL_CA: [pem, t],
    VALKEY_CA_CERT: [pem, t],
    VALKEY_URL: [`rediss://default:${t}@canary.invalid:6379`, t],
    SENTRY_DSN: [`https://${t}@o0.ingest.canary.invalid/0`, t],
    SUPABASE_URL: [`https://${t.slice(0, 24)}.supabase.co`, t.slice(0, 24)],
    SUPABASE_SECRET_KEY: [`sb_secret_${t}`, t],
    COGNITO_ADMIN_ACCESS_KEY_ID: [`ASIA${t.toUpperCase()}`, t.toUpperCase()],
    COGNITO_ADMIN_SECRET_ACCESS_KEY: [t.slice(0, 40), t.slice(0, 40)],
    ACRCLOUD_HOST: [`${t}.canary.invalid`, t],
  };
  if (shapes[name]) return shapes[name];
  if (name === "DELEGATION_JWT_PRIVATE_KEY" || name === "DELEGATION_JWT_PUBLIC_KEY") {
    // Boot checks the pair (an RSA key pair, PKCS#8 and SPKI): a fresh pair, searched for by a run
    // of its base64 that no other key shares.
    const pem =
      DELEGATION_PAIR[name === "DELEGATION_JWT_PRIVATE_KEY" ? "privateKey" : "publicKey"];
    const body = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
    return [pem, body.slice(-96, -32)];
  }
  if (/_URL$/.test(name)) return [`https://${t}.canary.invalid`, t];
  return [t, t];
}

// ── The planted files (a self-test of the check, and the resolution oracle's cases) ──────────
const PLANT = {
  // A force-static route: prerendered at build into .next/server/app/canary-plant/static.body.
  "app/canary-plant/static/route.ts": `export const dynamic = "force-static";

export function GET(): Response {
  return new Response("static:" + (process.env.${PLANT_BUILD} ?? ""));
}
`,
  // A dynamic page: renders a setting only the running server has, and logs another (R7B).
  "app/canary-plant/runtime/page.tsx": `import { connection } from "next/server";

export default async function CanaryPlantRuntime() {
  await connection();
  console.error("canary-plant-log:" + (process.env.${PLANT_LOG} ?? ""));
  return (
    <main>
      <p>runtime:{process.env.${PLANT_RUNTIME} ?? ""}</p>
    </main>
  );
}
`,
  // The resolution oracle: what Turbopack loads for three spellings the compiler reads otherwise.
  "app/canary-plant/oracle/route.ts": `import json from "@/lib/canary-oracle/zjson";
import { marker as pkg } from "@/lib/canary-oracle/zpkg";
import { marker as ext } from "@/lib/canary-oracle/which";

export const dynamic = "force-static";

export function GET(): Response {
  return Response.json({ pkg, json: json.marker, ext });
}
`,
  "lib/canary-oracle/zpkg/package.json": `${JSON.stringify(
    { types: "./typed.ts", main: "./shipped.js", browser: "./shipped.js" },
    null,
    2
  )}\n`,
  "lib/canary-oracle/zpkg/typed.ts": `export const marker: string = "lib/canary-oracle/zpkg/typed.ts";\n`,
  "lib/canary-oracle/zpkg/shipped.js": `export const marker = "lib/canary-oracle/zpkg/shipped.js";\n`,
  "lib/canary-oracle/zjson.json": `{ "marker": "lib/canary-oracle/zjson.json" }\n`,
  "lib/canary-oracle/zjson/index.ts": `const value = { marker: "lib/canary-oracle/zjson/index.ts" };\nexport default value;\n`,
  "lib/canary-oracle/which.ts": `export const marker = "lib/canary-oracle/which.ts";\n`,
  "lib/canary-oracle/which.tsx": `export const marker = "lib/canary-oracle/which.tsx";\n`,
};
const ORACLE_SPELLINGS = {
  pkg: "@/lib/canary-oracle/zpkg",
  json: "@/lib/canary-oracle/zjson",
  ext: "@/lib/canary-oracle/which",
};
const PLANT_PAGES = ["/canary-plant/runtime"];

// ── The scratch copy ─────────────────────────────────────────────────────────────────────────
/** node_modules mirrored file by file: hard links (a copy across volumes), links kept as links. */
function mirror(from, to) {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const a = join(from, e.name);
    const b = join(to, e.name);
    if (e.isSymbolicLink()) symlinkSync(readlinkSync(a), b);
    else if (e.isDirectory()) mirror(a, b);
    else if (e.isFile()) {
      try {
        linkSync(a, b);
      } catch {
        copyFileSync(a, b);
      }
    }
  }
}

function scratchCopy() {
  const dir = mkdtempSync(join(tmpdir(), "canary-build-"));
  live.scratch = dir;
  for (const rel of tracked) {
    const from = join(ROOT, rel);
    if (!existsSync(from) || !lstatSync(from).isFile()) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(from, join(dir, rel));
  }
  for (const [rel, text] of Object.entries(PLANT)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  mirror(realpathSync(join(ROOT, "node_modules")), join(dir, "node_modules"));
  return dir;
}

const BASE_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_OPTIONS: process.env.CANARY_NODE_OPTIONS ?? "--max-old-space-size=3072",
  NEXT_TELEMETRY_DISABLED: "1",
  ...Object.fromEntries(
    ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]
      .concat(["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "TMPDIR"])
      .filter((n) => process.env[n] !== undefined)
      .map((n) => [n, process.env[n]])
  ),
};

function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]
  );
}

/** Each canary token found in `text`, by setting name. */
const found = (text, tokens) =>
  Object.entries(tokens)
    .filter(([, v]) => text.includes(v))
    .map(([k]) => k);

/** The prerendered output Next serves verbatim to a browser. */
const PRERENDERED = /\.(?:html|rsc|body|meta)$/;

// ── Rendering ────────────────────────────────────────────────────────────────────────────────
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      const r = await fetch(url, { redirect: "manual" });
      await r.arrayBuffer();
      return;
    } catch {
      if (Date.now() > until) throw new Error(`the server did not answer ${url}`);
      await sleep(500);
    }
  }
}

const pagePath = (file) =>
  `/${file.replace(/^app\//, "").replace(/(?:^|\/)page\.[cm]?[jt]sx?$/, "")}`
    .replace(/\/\([^)]*\)/g, "")
    .replace(/\/+$/, "") || "/";

/** The registered server reads (client-credential-register.json): missing or unparsable throws. */
function serverReads() {
  const reads = readJson("client-credential-register.json").serverReads;
  if (!Array.isArray(reads))
    throw new Error("client-credential-register.json has no serverReads list");
  return reads;
}

/** The keys a page's registered read hands its client (top level), by path: proof it rendered. */
function readKeysByPath() {
  const out = new Map();
  for (const r of serverReads()) {
    const path = pagePath(r.file);
    out.set(path, [...(out.get(path) ?? []), ...r.keys.filter((k) => !k.includes("."))]);
  }
  return out;
}

/**
 * The session cookie's name in a production build, asked of platform/auth/session-cookie.ts itself
 * (R7, review R6-A N-2: its own sessionCookieName(), not a pattern over its text — the file
 * declares two names).
 */
function sessionCookieName(dir, source = join(ROOT, "platform/auth/session-cookie.ts")) {
  const ts = createRequire(join(ROOT, "package.json"))("typescript");
  const out = join(dir, ".canary-session-cookie.cjs");
  writeFileSync(
    out,
    ts.transpileModule(readFileSync(source, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
  );
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const name = createRequire(out)(out).sessionCookieName();
    if (typeof name !== "string" || name === "")
      throw new Error("session-cookie.ts's sessionCookieName() names no cookie");
    return name;
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
}

/** The standalone server, as the container image lays it out (Dockerfile: runtime stage). */
function standaloneServer(dir) {
  const standalone = join(dir, ".next", "standalone");
  const server = join(standalone, "server.js");
  if (!existsSync(server))
    throw new Error("next build wrote no .next/standalone/server.js");
  cpSync(join(dir, ".next", "static"), join(standalone, ".next", "static"), {
    recursive: true,
  });
  if (existsSync(join(dir, "public")))
    cpSync(join(dir, "public"), join(standalone, "public"), { recursive: true });
  return { standalone, server };
}

async function render(dir, mode, tokens, values, cookieName) {
  const port = await freePort();
  const fixed = renderFixed();
  const env = {
    ...BASE_ENV,
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    DEPLOYMENT_HOST: "ci",
    E2E_IN_MEMORY_STORES: "true",
    E2E_TEST_DOUBLE_AUTH: "true",
    CACHE_PROVIDER: "memory",
    STT_PROVIDER: "google",
    SONG_ID_PROVIDER: "mock",
    ...(mode === "single"
      ? { TENANCY_MODE: "single", TENANT_ID: "00000000-0000-4000-8000-000000000001" }
      : { TENANCY_MODE: "shared", TENANT_HOST_HEADER: "host" }),
    // A canary in every setting the harness boots with (R7): all but the fixed ones.
    ...Object.fromEntries(
      Object.keys(values)
        .filter((n) => !(n in fixed))
        .map((n) => [n, values[n]])
    ),
  };
  const { standalone, server: serverJs } = standaloneServer(dir);
  const server = start(process.execPath, [serverJs], { cwd: standalone, env });
  const leaks = [];
  try {
    await Promise.race([
      waitFor(`http://127.0.0.1:${port}/api/health/live`, 90_000),
      server.done.then(() => {
        throw new Error("the server stopped");
      }),
    ]);
    // Which server answers: production's (R7, review R6-A L-2), named from what was started.
    log(`${mode}: rendered by ${relative(dir, server.program)}`);
    const paths = [
      ...new Set(["/", ...serverReads().map((r) => pagePath(r.file)), ...PLANT_PAGES]),
    ];
    for (const path of paths) {
      for (const [what, headers, itself] of [
        ["HTML", { cookie: `${cookieName}=canary-visit` }, true],
        ["RSC payload", { cookie: `${cookieName}=canary-visit`, RSC: "1" }, true],
        ["HTML", {}, false],
        ["RSC payload", { RSC: "1" }, false],
      ]) {
        // Follow the page's own redirects on this server (a locale or a sign-in hop), to what
        // renders.
        let url = `http://127.0.0.1:${port}${path}`;
        let r;
        const hops = [];
        let left = false; // whether a hop left the page's own path (an RSC hop adds only `_rsc`)
        for (let hop = 0; ; hop++) {
          r = await fetch(url, {
            headers: { host: "localhost", ...headers },
            redirect: "manual",
          });
          const to = r.headers.get("location");
          if (r.status < 300 || r.status >= 400 || !to || hop >= 5) break;
          await r.arrayBuffer();
          const next = new URL(to, url);
          hops.push(`${r.status} → ${next.pathname}${next.search}`);
          if (next.pathname !== path) left = true;
          url = `http://127.0.0.1:${port}${next.pathname}${next.search}`;
        }
        const body = await r.text();
        for (const name of found(body, tokens))
          leaks.push(`${name} canary in the ${what} of ${path} (${mode} tenancy)`);
        for (const name of found(hops.join(" "), tokens))
          leaks.push(`${name} canary in a redirect of ${path} (${mode} tenancy)`);
        // Only a page that rendered proves anything: a 200 with a body (HTML: a document). A page
        // with a registered read must show it was read: its keys are in the RSC payload.
        const missing =
          itself && what === "RSC payload"
            ? (readKeysByPath().get(path) ?? []).filter((k) => !body.includes(`"${k}"`))
            : [];
        if (missing.length > 0)
          throw new Error(
            `${mode}: ${path} rendered without its read (no ${missing.join(", ")} in the RSC payload)`
          );
        if (
          r.status !== 200 ||
          body.length < 200 ||
          (what === "HTML" && !/<html/i.test(body)) ||
          (itself && left)
        )
          throw new Error(
            `${mode}: ${path} (${what}) did not render — ${r.status}, ${body.length} bytes${hops.length ? ` after ${hops.join(", ")}` : ""}: ${body.slice(0, 300)}`
          );
        log(
          `${mode} ${path} ${what} (${itself ? "the page itself" : "anonymous"}): ${r.status}, ${body.length} bytes${hops.length ? ` (after ${hops.join(", ")})` : ""}`
        );
      }
    }
  } catch (e) {
    throw new Error(
      `${e.message}\n--- server output ---\n${server.output().slice(-4000)}`
    );
  } finally {
    await server.stop();
  }
  // What the server printed — its log, which an operator reads and a log service keeps: a secret
  // there is a leak too (R7B; before, this check skipped every name the server was given, which is
  // every canaried one, so it could never fire). The planted page logs one, which must be found.
  for (const name of found(server.output(), tokens))
    leaks.push(`${name} canary in the server's output (${mode} tenancy)`);
  return leaks;
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────────
async function build(dir, values) {
  // next/font asks Google Fonts for the font's CSS at build time. The font is not what this check
  // is about, and the network may not reach it, so its answer is stood in for through Next's own
  // test hook (NEXT_FONT_GOOGLE_MOCKED_RESPONSES, read by Turbopack too): a plain object, keyed by
  // the exact request URL. The app's one font (app/layout.tsx: Inter, latin) is listed; another
  // font fails the build here, loudly, until its URL is added. The font file is served by a
  // stand-in on the loopback for the build's duration. Everything else is the shipped build.
  const fonts = join(dir, ".canary-fonts.cjs");
  const fontServer = httpServer((_req, res) => {
    res.writeHead(200, { "content-type": "font/woff2" });
    res.end(Buffer.from("wOF2canary"));
  });
  await new Promise((resolve) => fontServer.listen(0, "127.0.0.1", resolve));
  const fontUrl = `http://127.0.0.1:${fontServer.address().port}/canary.woff2`;
  const fontCss = (family) =>
    `@font-face { font-family: '${family}'; font-style: normal; font-weight: 100 900; font-display: swap; src: url(${fontUrl}) format('woff2'); unicode-range: U+0000-00FF; }`;
  writeFileSync(
    fonts,
    `module.exports = ${JSON.stringify({
      "https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap":
        fontCss("Inter"),
    })};\n`
  );
  try {
    // The runtime-only plants are not given to the build: only the running server has them.
    const atBuild = Object.fromEntries(
      Object.entries(values).filter(([n]) => !RUNTIME_ONLY.has(n))
    );
    const built = await start(
      process.execPath,
      [join(dir, "node_modules/next/dist/bin/next"), "build"],
      {
        cwd: dir,
        env: { ...BASE_ENV, ...atBuild, NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fonts },
      }
    ).done;
    if (built.code !== 0)
      throw new Error(`next build failed:\n${built.output.slice(-6000)}`);
  } finally {
    fontServer.close();
  }
}

/** What the build's prerendered oracle route says Turbopack loaded for each spelling. */
function oracle(dir) {
  const body = join(dir, ".next", "server", "app", "canary-plant", "oracle.body");
  if (!existsSync(body)) throw new Error("the oracle route was not prerendered");
  const chose = JSON.parse(readFileSync(body, "utf8"));
  return Object.fromEntries(
    Object.entries(ORACLE_SPELLINGS).map(([k, spelling]) => [spelling, chose[k]])
  );
}

async function main() {
  const cov = coverage();
  if (cov.problems.length > 0)
    throw new Error(
      `setting coverage:\n${cov.problems.map((p) => `  * ${p}`).join("\n")}`
    );
  const names = [...cov.canaried, PLANT_BUILD, PLANT_RUNTIME, PLANT_LOG];
  const pairs = Object.fromEntries(names.map((n) => [n, shaped(n, token())]));
  const values = Object.fromEntries(names.map((n) => [n, pairs[n][0]]));
  const tokens = Object.fromEntries(names.map((n) => [n, pairs[n][1]]));
  log(
    `${cov.canaried.length} settings carry a canary (${cov.read.length} read by the app's code, ${Object.keys(NOT_SECRET).length} listed as not secret)`
  );
  await acquireLock("canary-build-check.lock");
  const t0 = Date.now();
  const dir = scratchCopy();
  const leaks = [];
  try {
    log(`next build in ${dir}`);
    await build(dir, values);
    log(`built in ${Math.round((Date.now() - t0) / 1000)} s`);
    log(`oracle ${JSON.stringify(oracle(dir))}`);
    const statics = files(join(dir, ".next", "static"));
    if (statics.length === 0) throw new Error("next build wrote no .next/static");
    const prerendered = ["app", "pages"].flatMap((d) =>
      files(join(dir, ".next", "server", d)).filter((f) => PRERENDERED.test(f))
    );
    // TASK-241 (ADR-063, DESIGN 56g v2 §2): and public/, which the server serves as it is.
    const served = files(join(dir, "public"));
    for (const f of [...statics, ...prerendered, ...served]) {
      const text = readFileSync(f, "latin1");
      for (const name of found(text, tokens))
        leaks.push(`${name} canary in ${f.slice(dir.length + 1)}`);
    }
    log(
      `${statics.length} files under .next/static, ${prerendered.length} prerendered files and ${served.length} under public/ scanned`
    );
    const cookieName = sessionCookieName(dir);
    for (const mode of ["single", "shared"])
      leaks.push(...(await render(dir, mode, tokens, values, cookieName)));
  } finally {
    if (process.env.CANARY_KEEP)
      writeFileSync(join(dir, "CANARIES.json"), JSON.stringify(values, null, 1));
    cleanup();
  }
  // The planted leaks must be found: a check that misses them is blind, and cannot pass.
  const planted = leaks.filter((l) => l.startsWith("CANARY_PLANT_"));
  const real = leaks.filter((l) => !l.startsWith("CANARY_PLANT_"));
  const want = [
    [
      PLANT_BUILD,
      "the force-static route's prerendered body",
      (l) => /\.next\/server\/app\/canary-plant\/static\.body$/.test(l),
    ],
    ...["single", "shared"].map((m) => [
      PLANT_RUNTIME,
      `the planted page's HTML (${m} tenancy)`,
      (l) => l.includes("HTML of /canary-plant/runtime") && l.includes(`(${m} tenancy)`),
    ]),
    ...["single", "shared"].map((m) => [
      PLANT_LOG,
      `the server's output (${m} tenancy)`,
      (l) => l.includes(`in the server's output (${m} tenancy)`),
    ]),
  ];
  for (const [name, where] of want.filter(
    ([name, , ok]) => !planted.some((l) => l.startsWith(`${name} `) && ok(l))
  ))
    throw new Error(`the check is blind: the planted ${name} was not found in ${where}`);
  log(`planted leaks found, as they must be: ${planted.length}`);
  log(`done in ${Math.round((Date.now() - t0) / 1000)} s`);
  if (real.length > 0) {
    console.error(
      `canary: LEAK — ${real.length} found:\n${real.map((l) => `  - ${l}`).join("\n")}\ncanary: END LEAK`
    );
    process.exit(1);
  }
  log(
    "PASS — no canary in .next/static, the prerendered output, the HTML, the RSC payload or the server's output, in either tenancy mode"
  );
}

async function signalSelfTest() {
  // The cleanup path, alone (__tests__/canary-build.test.ts): a held lock, a scratch directory and
  // a child in its own process group, then a wait for the signal.
  await acquireLock("canary-build-check.self-test.lock");
  live.scratch = mkdtempSync(join(tmpdir(), "canary-build-"));
  const child = start(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {});
  log(
    `self-test ready ${JSON.stringify({ scratch: live.scratch, child: child.child.pid, lock: live.lock })}`
  );
  await new Promise(() => {});
}

if (ARGS.has("--registers-only")) {
  // The two registers the check reads, loaded as the check loads them (a test's entry point).
  process.stdout.write(
    `${JSON.stringify({ serverReads: serverReads().length, settings: settingsDeclared().length })}\n`
  );
} else if (ARGS.has("--session-cookie")) {
  // The cookie name the render uses, from the file named after the flag (a test's entry point).
  const dir = mkdtempSync(join(tmpdir(), "canary-cookie-"));
  try {
    const file = process.argv[process.argv.indexOf("--session-cookie") + 1];
    process.stdout.write(`${sessionCookieName(dir, file)}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else if (ARGS.has("--coverage-only")) {
  process.stdout.write(`${JSON.stringify(coverage(), null, 1)}\n`);
} else if (ARGS.has("--print-plant")) {
  process.stdout.write(
    `${JSON.stringify({ files: PLANT, spellings: ORACLE_SPELLINGS })}\n`
  );
} else if (ARGS.has("--signal-self-test")) {
  signalSelfTest();
} else {
  main().catch((e) => {
    cleanup();
    console.error(`canary: FAILED — ${e.message}`);
    process.exit(2);
  });
}
