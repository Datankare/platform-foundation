/**
 * __tests__/audio-one-path-guard.test.ts — audio reaches a provider by one path only (TASK-235,
 * ADR-061 Part 2; DESIGN-56f2 §4.4 with CONFIRM-56f2 E6, E8–E14; S6)
 *
 * @guard a route or module that checks, converts or mints audio itself, reaches a speech or song
 * provider outside the declared audio routes, branches on which converter runs, or names the
 * retired converter
 *
 * The one path: a declared audio route → getAudioConverter().convert(...) (the registry's wrapped
 * implementation) → a genuine CanonicalWav → the provider, which refuses anything else
 * (requireCanonicalWav). The rules (match form in brackets; the scan is every tracked source file
 * outside tests and docs/ unless a rule says otherwise):
 *   G1  an implementation file (each descriptor's `module`) is imported only by the registry and
 *       the app seam; each descriptor's module is one of those imports and is not a route, a
 *       "use server" file, the middleware, or a declared audio/binary route (E6) [imports]
 *   G2  a cast to CanonicalWav only in canonical-wav.ts [AST casts]
 *   G3  the WAV tags "RIFF", "WAVE", "fmt ", 0x46464952, 0x45564157 only in canonical-wav.ts and
 *       browser-audio.ts's container sniff [AST string and numeric literals]
 *   G5  AUDIO_CONVERTER read only by the settings, the slot and the registry; an implementation id
 *       as code only in the registry; a descriptor's `.id` read only by the registry, the slot and
 *       the settings — no caller branches on which implementation runs [AST]
 *   G6  a file that reads an audio-capable body (a route, a server action, the middleware: any
 *       .formData()/.arrayBuffer()/.blob()/.bytes(), a request's .body, a base64 decode; elsewhere
 *       those on a Request parameter) is a declared audio route that imports getAudioConverter and
 *       respondToConversionError, or a declared binary-body route that reaches no provider; both
 *       lists exact [AST]
 *   G6b getSTTProvider and getSongIdProvider imported only by the declared audio routes and
 *       platform/voice; a speech or song provider constructed only by its slot [imports, AST new]
 *   G7  the retired converter's names nowhere but the history files below, each of which must
 *       still hold one [TEXT, every tracked text file — code, tests and docs]
 *   G8  checkCanonicalWav imported only by registered implementation modules (never
 *       audio-request.ts); encodeCanonicalPcm only by browser-audio.ts [imports]
 *   G9  canonicalSilence imported only by the two readiness probes [imports]
 *   G10 the Speech-to-Text host only in google-stt.ts (and the CI model check, E8); ACRCLOUD_HOST
 *       read and the identify path only in acrcloud-identify.ts [AST literals, property reads]
 *   E6  no module re-exports checkCanonicalWav, encodeCanonicalPcm, canonicalSilence or
 *       toCanonicalWav [imports]
 *   G11 code is loaded only by a literal static import or a literal `import()` / `require()`
 *       (R3, review R2-A NF-3; R4, R3-A M-2): a computed specifier, `require` as a value,
 *       `module.require`, `createRequire`, `require.context`, `import.meta.webpackContext`,
 *       `eval`, `Function` are invisible to every rule above; the registered exceptions say why
 *       each loads nothing of the repository's audio path [AST]
 *   G12 the app's own code spells each import one way (R4, R3-A M-3): no extension, explicit
 *       /index, trailing or doubled slash, absolute path or . / .. segment — the compiler and a
 *       bundler may each accept spellings the other does not, so only the canonical one is
 *       written [AST]
 * Every rule has an exact expected count for this repository (a rule that matches nothing is not a
 * pass), a planted violation that must fail and a clean snippet that must pass. The browser audio
 * API rule (56f-1 R3, extended) and who may import the browser modules (R5) are in
 * __tests__/browser-audio-imports.test.ts.
 */

import { execFileSync } from "child_process";
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { AUDIO_CONVERTERS } from "@/platform/voice/audio-converters";
import { isTest } from "./helpers/reachability";
import {
  g10AcrHostReads,
  g10IdentifyPath,
  g10SpeechHost,
  g2Casts,
  g3Tags,
  g5IdLiterals,
  g5IdReads,
  g5SettingReads,
  g6BodyReads,
  g6bConstructions,
  g7Retired,
  importFacts,
  isG12File,
  g11DynamicSpecifiers,
  g11Program,
  g12NonCanonicalSpecifiers,
  importsName,
  importsOfModule,
  isMiddleware,
  isRouteFile,
  isUseServer,
  mintReExports,
  outsideSpecifiers,
} from "./helpers/audio-path-scan";

const ROOT = join(__dirname, "..");
const PKG = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string }
).name;
const APP = JSON.parse(
  readFileSync(join(ROOT, "platform/modules/app-manifest.json"), "utf8")
) as {
  audioRoutes?: string[];
  binaryBodyRoutes?: Record<string, string>;
};
const AUDIO_ROUTES = APP.audioRoutes ?? [];
const BINARY_ROUTES = APP.binaryBodyRoutes ?? {};

const REGISTRY = "platform/voice/audio-converters.ts";
const SEAM = "platform/modules/app-audio-converters.ts";
const ENTRY = "platform/voice/audio-convert.ts";
const CANONICAL = "platform/voice/canonical-wav.ts";
const STT = "platform/voice/stt.ts";
const SONG_ID_PROVIDER = "platform/voice/song-id-provider.ts";
const SONG_ID_ENTRY = "platform/voice/song-id.ts";
const REQUEST = "platform/voice/audio-request.ts";

const tracked = () =>
  execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 64 << 20 })
    .toString("utf8")
    .split("\0")
    .filter(
      (f) => f !== "" && existsSync(join(ROOT, f)) && statSync(join(ROOT, f)).isFile()
    );
const SOURCES = tracked().filter(
  (f) => /\.[cm]?[jt]sx?$/.test(f) && !isTest(f) && !f.startsWith("docs/")
);
const TEXT = new Map<string, string>();
const read = (f: string) => {
  let t = TEXT.get(f);
  if (t === undefined) {
    t = readFileSync(join(ROOT, f), "utf8");
    TEXT.set(f, t);
  }
  return t;
};

/** Per file, how often a rule matched (files with none left out). */
function countBy(files: readonly string[], rule: (f: string, t: string) => number) {
  const out: Record<string, number> = {};
  for (const f of files) {
    const n = rule(f, read(f));
    if (n > 0) out[f] = n;
  }
  return out;
}

/** The files among `files` that import `target` (any form). */
const importersOf = (files: readonly string[], target: string) =>
  files.filter((f) => f !== target && importsOfModule(f, read(f), target).length > 0);

/** The files among `files` that import `name` from any of `homes`. */
const importersOfName = (
  files: readonly string[],
  homes: readonly string[],
  name: string
) => files.filter((f) => homes.some((h) => f !== h && importsName(f, read(f), h, name)));

const DESCRIPTOR_MODULES = AUDIO_CONVERTERS.map((d) => d.module);
const IDS = AUDIO_CONVERTERS.map((d) => d.id);

// ── G8, G9 (as functions, so their planted violations prove them — R2, reviews A-L4 / B-M4) ──

const SILENCE_PROBES = [
  "platform/voice/health-probe.ts",
  "platform/voice/song-id-health.ts",
];

/**
 * G8: who checks canonical audio (registered implementations only; never audio-request.ts) and who
 * encodes it (browser-audio.ts only).
 */
export function g8Problems(
  files: readonly string[],
  text: (f: string) => string,
  implementations: readonly string[] = DESCRIPTOR_MODULES
): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f === CANONICAL) continue;
    const t = text(f);
    if (importsName(f, t, CANONICAL, "checkCanonicalWav") && !implementations.includes(f))
      out.push(`G8: ${f} checks canonical audio but is not a registered implementation`);
    if (
      importsName(f, t, CANONICAL, "encodeCanonicalPcm") &&
      f !== "platform/voice/browser-audio.ts"
    )
      out.push(`G8: ${f} encodes canonical audio but is not browser-audio.ts`);
  }
  return out;
}

/** G9: who makes canonical silence (the two readiness probes only). */
export function g9Problems(
  files: readonly string[],
  text: (f: string) => string
): string[] {
  return files
    .filter(
      (f) =>
        f !== CANONICAL &&
        importsName(f, text(f), CANONICAL, "canonicalSilence") &&
        !SILENCE_PROBES.includes(f)
    )
    .map((f) => `G9: ${f} makes canonical silence but is not a readiness probe`);
}

// ── G1 ──────────────────────────────────────────────────────────────────────────────────────

/** G1 and E6 problems for a set of descriptor modules over `files`. */
export function g1Problems(
  modules: readonly string[],
  files: readonly string[],
  text: (f: string) => string
): string[] {
  const problems: string[] = [];
  for (const m of modules) {
    const importers = files.filter(
      (f) => f !== m && importsOfModule(f, text(f), m).length > 0
    );
    for (const f of importers) {
      if (f !== REGISTRY && f !== SEAM)
        problems.push(
          `G1: ${f} imports the implementation ${m} — only the registry and the app seam may`
        );
    }
    if (!importers.some((f) => f === REGISTRY || f === SEAM))
      problems.push(`E6: ${m} is not imported by the registry or the app seam`);
    if (
      isRouteFile(m) ||
      isMiddleware(m) ||
      AUDIO_ROUTES.includes(m) ||
      m in BINARY_ROUTES ||
      isUseServer(m, text(m) || (existsSync(join(ROOT, m)) ? read(m) : ""))
    )
      problems.push(
        `E6: descriptor module ${m} is a route, a server action or the middleware`
      );
  }
  return problems;
}

// ── G6 ──────────────────────────────────────────────────────────────────────────────────────

export function g6Problems(
  files: readonly string[],
  text: (f: string) => string,
  audioRoutes: readonly string[],
  binaryRoutes: Readonly<Record<string, string>>
): { problems: string[]; readers: string[] } {
  const problems: string[] = [];
  // The platform's bounded body reader (R2, A-M1 / B-L1) reads for its importers: the module itself
  // is not a reader, and every file that imports it is one.
  const viaHelper = (f: string, t: string) =>
    [REQUEST, ENTRY].some((m) =>
      importsOfModule(f, t, m).some(
        (i) =>
          !i.typeOnly &&
          (i.names.includes("readBoundedBody") ||
            i.names.includes("parseMultipart") ||
            // A namespace or dynamic import that names a reader in the file's text.
            (i.names.includes("*") && /\b(?:readBoundedBody|parseMultipart)\b/.test(t)))
      )
    );
  const readers = files.filter(
    (f) => f !== REQUEST && (g6BodyReads(f, text(f)) > 0 || viaHelper(f, text(f)))
  );
  for (const f of readers) {
    const t = text(f);
    if (audioRoutes.includes(f)) {
      const converts =
        importsName(f, t, REGISTRY, "getAudioConverter") ||
        importsName(f, t, ENTRY, "getAudioConverter");
      const maps =
        importsName(f, t, REQUEST, "respondToConversionError") ||
        importsName(f, t, ENTRY, "respondToConversionError");
      if (!converts || !maps)
        problems.push(
          `G6: ${f} is an audio route but does not import getAudioConverter and respondToConversionError`
        );
    } else if (f in binaryRoutes) {
      if (
        [
          STT,
          SONG_ID_PROVIDER,
          SONG_ID_ENTRY,
          "platform/voice/google-stt.ts",
          "platform/voice/acrcloud-identify.ts",
        ].some((p) => importsOfModule(f, t, p).length > 0)
      )
        problems.push(
          `G6: ${f} reads a binary body and reaches a speech or song provider`
        );
    } else {
      problems.push(
        `G6: ${f} reads an audio-capable body but is neither a declared audio route nor a declared binary-body route (platform/modules/app-manifest.json)`
      );
    }
  }
  for (const r of [...audioRoutes, ...Object.keys(binaryRoutes)]) {
    if (!readers.includes(r))
      problems.push(`G6: the declared route ${r} reads no body (stale entry)`);
  }
  for (const [r, why] of Object.entries(binaryRoutes)) {
    if (why.trim().split(/\s+/).length < 4) problems.push(`G6: ${r} needs its reason`);
  }
  return { problems, readers };
}

// ── G7 ──────────────────────────────────────────────────────────────────────────────────────

/**
 * The files that may still name the retired converter, each with why (each must still hold one).
 */
export const HISTORY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "platform-foundation": {
    "__tests__/helpers/audio-path-scan.ts":
      "the guard's helper: the retired names are the pattern it searches for",
    "__tests__/audio-one-path-guard.test.ts":
      "this guard: the retired names are its pattern and its planted violations",
    "__tests__/build-settings-check.test.ts":
      "the build check is shown refusing the retired values AUDIO_CONVERTER=mock and ffmpeg-service",
    "__tests__/modules/audio-convert.module.test.ts":
      "the slot and the settings check are shown refusing the retired values at boot",
    "__tests__/modules/song-id.module.test.ts":
      "music identification is shown not offered with a retired converter value",
    "__tests__/modules/voice.module.test.ts":
      "audio upload is shown not offered with a retired converter value",
    "__tests__/audio-offer.test.ts":
      "the page, the features and the gate are shown agreeing on a retired converter value",
    "platform/modules/__tests__/app-modules.test.ts":
      "playform-dev before its O-1 step, with its old AUDIO_CONVERTER value, offers no upload",
    "docs/TASKS.md":
      "the task history: TASK-025, TASK-125 and TASK-235 name the retired service",
    "docs/RELEASE_NOTES.md": "the release history: what this release removed, by name",
    "docs/MIGRATION_v5_to_v6.md":
      "the upgrade guide: the settings to delete, by name and value",
    "docs/adr/ADR-020-song-identification.md":
      "a decision record of its time, superseded in part by ADR-061",
    "docs/adr/ADR-044-multimodal-provider-interface.md":
      "a decision record of its time, superseded in part by ADR-061",
    "docs/adr/ADR-054-foundation-module-split.md":
      "a decision record of its time, superseded in part by ADR-061",
    "docs/PHASE5_PLAN.md": "a plan of its time (history)",
    "docs/RAMPS_PHASE3_ASSESSMENT.md": "an assessment of its time (history)",
  },
  playform: {
    "platform/modules/__tests__/app-modules.test.ts":
      "playform-dev before its O-1 step, with its old AUDIO_CONVERTER value, offers no upload",
    "__tests__/helpers/audio-path-scan.ts":
      "the guard's helper: the retired names are the pattern it searches for",
    "__tests__/audio-one-path-guard.test.ts":
      "this guard: the retired names are its pattern and its planted violations",
    "__tests__/build-settings-check.test.ts":
      "the build check is shown refusing the retired values AUDIO_CONVERTER=mock and ffmpeg-service",
    "__tests__/modules/audio-convert.module.test.ts":
      "the slot and the settings check are shown refusing the retired values at boot",
    "__tests__/modules/song-id.module.test.ts":
      "music identification is shown not offered with a retired converter value",
    "__tests__/modules/voice.module.test.ts":
      "audio upload is shown not offered with a retired converter value",
    "__tests__/audio-offer.test.ts":
      "the page, the features and the gate are shown agreeing on a retired converter value",
    "docs/TASKS.md":
      "the task history: TASK-025, TASK-125 and TASK-235 name the retired service",
    "docs/PLAYFORM_TASKS.md": "Playform's task history: TASK-5037 names what it retired",
    "docs/RELEASE_NOTES.md": "the release history: what this release removed, by name",
    "docs/PLAYFORM_RELEASE_NOTES.md":
      "Playform's release history: what this release removed, by name",
    "docs/MIGRATION_v5_to_v6.md":
      "the upgrade guide: the settings to delete, by name and value",
    "docs/PLAYFORM_SYNC.md":
      "the sync guide: the platform files this release deleted, which the sync does not delete",
    "docs/adr/ADR-020-song-identification.md":
      "a decision record of its time, superseded in part by ADR-061",
    "docs/adr/ADR-044-multimodal-provider-interface.md":
      "a decision record of its time, superseded in part by ADR-061",
    "docs/adr/ADR-054-foundation-module-split.md":
      "a decision record of its time, superseded in part by ADR-061",
    "docs/PHASE5_PLAN.md": "a plan of its time (history)",
    "docs/RAMPS_PHASE3_ASSESSMENT.md": "an assessment of its time (history)",
  },
};

const TEXT_FILE =
  /\.(?:[cm]?[jt]sx?|json|md|ya?ml|sql|sh|py|txt|toml|css|html|example)$|(?:^|\/)(?:Dockerfile|\.env\.example|\.gitignore|\.dockerignore)$/;

// ── G3 / G5 / G10 allowances, per repository (exact counts) ─────────────────────────────────

const G3_ALLOWED: Readonly<Record<string, number>> = {
  [CANONICAL]: 3,
  // 56f-1 R3 (after this design was written): the upload's container is named from its first bytes
  // ("RIFF" … "WAVE") for the browser's probe — no WAV header is parsed there.
  "platform/voice/browser-audio.ts": 2,
};
const G5_SETTING_ALLOWED: Readonly<Record<string, number>> = {
  [REGISTRY]: 1,
  "platform/voice/audio-convert-module.ts": 1,
};
const G5_ID_LITERALS_ALLOWED: Readonly<Record<string, number>> = { [REGISTRY]: 2 };
const G5_ID_READS_ALLOWED = [
  REGISTRY,
  "platform/voice/audio-convert-module.ts",
  "platform/voice/audio-converter-settings.ts",
];
const G6B_BUILDERS: Readonly<Record<string, number>> = {
  "platform/voice/song-id-module.ts": 3,
  "platform/voice/song-id-provider.ts": 2,
  [STT]: 2,
};
/** G11's exceptions (exact counts), each a load the audio path can never be reached through. */
const G11_DYNAMIC_ALLOWED: Readonly<Record<string, number>> = {
  // An optional peer package (@sentry/nextjs) loaded by its package name, split so the bundler does
  // not require it at build time: never a repository path.
  "platform/observability/error-reporting.ts": 1,
  // An operator command line outside the app (never bundled, never served): it loads its one
  // command module through the repository's path hook; R6 also counts its two
  // `new URL(…, import.meta.url)` (the repository root, and the hook file it registers).
  "scripts/relink-identity.mjs": 3,
  // R4 (G11 widened, review R3-A M-2): the lint configuration loads its own two CommonJS files
  // (scripts/module-manifest.cjs, eslint-rules/every-needs-nonempty.cjs) by literal path through
  // createRequire — lint-time only, never bundled or served.
  "eslint.config.mjs": 2,
  // R7: the canary check (an outcome check run by a test, never bundled or served) loads the
  // repository's own typescript package by its name, and the session cookie module it transpiled
  // into its scratch directory — both through createRequire. R7B: and four reads by a variable key
  // of its own tables of settings and of the oracle's answer (plain JavaScript, so counted).
  "scripts/canary-build-check.mjs": 6,
  // R7B (G11 typed): a read by a key the checker cannot prove names no loading member, on a value
  // that may be a function. In these TypeScript files each value read is narrowed by `typeof … ===
  // "object"` first (never a function at run time) or is only stored, compared or serialized, never
  // called.
  "platform/action-pipeline/canonical-json.ts": 1,
  "platform/errors/messages.ts": 1,
  "platform/errors/request-body.ts": 1,
  "platform/moderation/store.ts": 1,
  // TASK-241 round 4 (R3-L1): globalSlot, the one holder of the process-wide slots, takes the
  // global object as a value and reads and writes it by a `symbol` key the caller passes (checked
  // `typeof key === "symbol"` first, so never a name such as "constructor"): the object alias and
  // its two keyed accesses. The value is returned to the caller, never called here.
  // browser-audio.ts no longer hands the global object whole to its check: it reads the four
  // globals by name.
  "platform/kernel/identity.ts": 3,
  // TASK-241: a row's secret column read by its name from SECRET_COLUMNS (a constant of its own),
  // the value narrowed by `typeof … === "string"` before it is wrapped as a Secret: never called.
  "platform/data/secret-columns.ts": 1,
  // R7B (G11 typed): plain JavaScript the checker cannot type, so every read by a variable key
  // counts — operator and CI scripts and the lint rules (never bundled, never served), and the
  // vendored deepmerge (whose reads are guarded by its own propertyIsUnsafe, and never called).
  // TASK-240: the identity scan reads its register's sections by name, and the global object by a
  // class name only for `typeof` (whether `instanceof X` names a runtime global), never a call; R4:
  // and a parameter by its position, and its own notes by the kind of reference ("changed",
  // "imported", "escapes") — arrays of its own records, never called.
  "eslint-rules/every-needs-nonempty.cjs": 2,
  "scripts/catalog-definitions-check.mjs": 4,
  "scripts/check-model-ids.mjs": 3,
  "scripts/coverage-ratchet.mjs": 4,
  "scripts/deploy-smoke.mjs": 4,
  "scripts/identity-scan.cjs": 17,
  "scripts/module-manifest.cjs": 22,
  "scripts/override-audit.mjs": 2,
  "scripts/process-check.mjs": 26,
  "scripts/review-eval.mjs": 2,
  "vendor/deepmerge/index.js": 5,
};
/**
 * R7B: G11's exceptions in an app's own file — excluded from the sync, so present in the app and
 * absent from the platform. Each is expected only where its file is: in the app (which holds
 * `.github/sync-config.json`) it must exist and be excluded there; in the platform it must not
 * exist. Playform's Cognito helpers read a provider answer's field by its name, as the shared reads
 * above (narrowed to an object first, never called).
 */
const G11_APP_OWN_ALLOWED: Readonly<Record<string, number>> = {
  "platform/auth/cognito-helpers.ts": 1,
};
const SYNC_CONFIG = join(ROOT, ".github/sync-config.json");
/** A sync exclude ('/a/b-*', '/a/**') as a whole-path match. */
function excludedBySync(path: string, excludes: readonly string[]): boolean {
  return excludes.some((pattern) => {
    const body = pattern
      .replace(/^\//, "")
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*")
      )
      .join(".*");
    return new RegExp(`^${body}$`).test(path);
  });
}
const G10_SPEECH: Readonly<Record<string, number>> = {
  "platform/voice/google-stt.ts": 1,
  // E8: a CI check that a model name exists — synthetic silence, never user audio, not reachable
  // from a request.
  "scripts/check-model-ids.mjs": 1,
};

describe("audio has one path (S6)", () => {
  it(`G1/E6: each implementation is imported only by the registry or the app seam (${PKG})`, () => {
    expect(g1Problems(DESCRIPTOR_MODULES, SOURCES, read)).toEqual([]);
    const importers = DESCRIPTOR_MODULES.flatMap((m) => importersOf(SOURCES, m));
    expect(importers).toHaveLength(AUDIO_CONVERTERS.length);
  });

  it("G2: a cast to CanonicalWav only in canonical-wav.ts — exactly its one", () => {
    expect(countBy(SOURCES, g2Casts)).toEqual({ [CANONICAL]: 1 });
  });

  it("G3: the WAV tags only in canonical-wav.ts and browser-audio.ts's container sniff", () => {
    expect(countBy(SOURCES, g3Tags)).toEqual(G3_ALLOWED);
  });

  it("G5: AUDIO_CONVERTER, the ids and a descriptor's .id are read only by the registry, the slot and the settings", () => {
    expect(countBy(SOURCES, g5SettingReads)).toEqual(G5_SETTING_ALLOWED);
    expect(countBy(SOURCES, (f, t) => g5IdLiterals(f, t, IDS))).toEqual(
      G5_ID_LITERALS_ALLOWED
    );
    const reads = countBy(SOURCES, g5IdReads);
    expect(Object.keys(reads).filter((f) => !G5_ID_READS_ALLOWED.includes(f))).toEqual(
      []
    );
    expect(Object.keys(reads).sort()).toEqual(
      G5_ID_READS_ALLOWED.filter((f) => f !== REGISTRY).sort()
    );
  });

  it(`G6: every audio-capable body read is a declared route; both lists exact (${PKG}: ${AUDIO_ROUTES.length} audio routes)`, () => {
    const { problems, readers } = g6Problems(SOURCES, read, AUDIO_ROUTES, BINARY_ROUTES);
    expect(problems).toEqual([]);
    expect(readers.sort()).toEqual(
      [...AUDIO_ROUTES, ...Object.keys(BINARY_ROUTES)].sort()
    );
    expect(AUDIO_ROUTES).toHaveLength(PKG === "playform" ? 3 : 0);
  });

  it("G6b: the speech and song providers are reached only by the audio routes and platform/voice, built only by their slots", () => {
    const allowed = (f: string) =>
      AUDIO_ROUTES.includes(f) || f.startsWith("platform/voice/");
    const stt = importersOfName(SOURCES, [STT], "getSTTProvider");
    const song = importersOfName(
      SOURCES,
      [SONG_ID_PROVIDER, SONG_ID_ENTRY],
      "getSongIdProvider"
    );
    expect([...stt, ...song].filter((f) => !allowed(f))).toEqual([]);
    expect(countBy(SOURCES, g6bConstructions)).toEqual(G6B_BUILDERS);
    for (const r of AUDIO_ROUTES) {
      expect([r, stt.includes(r) || song.includes(r)]).toEqual([r, true]);
    }
  });

  it("G7: the retired converter's names only in the history files, each still holding one", () => {
    const history = HISTORY[PKG] ?? {};
    const found: Record<string, number> = {};
    for (const f of tracked().filter(
      (x) => TEXT_FILE.test(x) && !x.startsWith("__tests__/fixtures/audio/")
    )) {
      const n = g7Retired(read(f));
      if (n > 0) found[f] = n;
    }
    expect(
      Object.keys(found)
        .filter((f) => !(f in history))
        .sort()
    ).toEqual([]);
    expect(
      Object.keys(history)
        .filter((f) => !(f in found))
        .sort()
    ).toEqual([]);
    for (const why of Object.values(history))
      expect(why.split(/\s+/).length).toBeGreaterThanOrEqual(6);
  });

  it("G8: checkCanonicalWav only in registered implementations (never audio-request.ts); encodeCanonicalPcm only in browser-audio.ts", () => {
    expect(g8Problems(SOURCES, read)).toEqual([]);
    const checkers = importersOfName(SOURCES, [CANONICAL], "checkCanonicalWav");
    expect(checkers.filter((f) => !DESCRIPTOR_MODULES.includes(f))).toEqual([]);
    expect(checkers).not.toContain(REQUEST);
    expect(checkers.sort()).toEqual(
      DESCRIPTOR_MODULES.filter((m) =>
        importsName(m, read(m), CANONICAL, "checkCanonicalWav")
      ).sort()
    );
    expect(checkers.length).toBeGreaterThan(0);
    expect(importersOfName(SOURCES, [CANONICAL], "encodeCanonicalPcm")).toEqual([
      "platform/voice/browser-audio.ts",
    ]);
  });

  it("G9: canonicalSilence only in the two readiness probes", () => {
    expect(g9Problems(SOURCES, read)).toEqual([]);
    expect(importersOfName(SOURCES, [CANONICAL], "canonicalSilence").sort()).toEqual(
      SILENCE_PROBES
    );
  });

  it("G10: each provider's endpoint only in its provider (and the CI model check, E8)", () => {
    expect(countBy(SOURCES, g10SpeechHost)).toEqual(G10_SPEECH);
    expect(countBy(SOURCES, g10AcrHostReads)).toEqual({
      "platform/voice/acrcloud-identify.ts": 1,
    });
    expect(countBy(SOURCES, g10IdentifyPath)).toEqual({
      "platform/voice/acrcloud-identify.ts": 2,
    });
  });

  it("E6: no module re-exports a function that mints or checks canonical audio", () => {
    expect(
      SOURCES.flatMap((f) => mintReExports(f, read(f)).map((n) => `${f}: ${n}`))
    ).toEqual([]);
  });

  it("[self-test] (R7B) an app's own G11 exception is matched to the sync's excludes as whole paths", () => {
    const excludes = ["/platform/auth/cognito-*", "/.github/**", "/README.md"];
    const cases: Array<[string, boolean]> = [
      ["platform/auth/cognito-helpers.ts", true],
      ["platform/auth/cognito/helpers.ts", false],
      ["platform/auth/xcognito-helpers.ts", false],
      ["x/platform/auth/cognito-helpers.ts", false],
      [".github/workflows/ci.yml", true],
      ["docs/README.md", false],
      ["READMEXmd", false],
    ];
    expect(cases.map(([path]) => [path, excludedBySync(path, excludes)])).toEqual(cases);
  });

  it("G11 (R3, R4): code is loaded only by a literal import or a literal import()/require() (registered exceptions only)", () => {
    // R7B: one program over the sources gives the type rules their checker; each counted place is
    // listed, so a new one names itself.
    const program = g11Program(ROOT, SOURCES);
    const sites: string[] = [];
    const counted = countBy(SOURCES, (f, t) =>
      g11DynamicSpecifiers(f, t, program, sites)
    );
    const app = existsSync(SYNC_CONFIG);
    const excludes: string[] = app
      ? (JSON.parse(readFileSync(SYNC_CONFIG, "utf8")) as { exclude: string[] }).exclude
      : [];
    const ownMisplaced = Object.keys(G11_APP_OWN_ALLOWED).filter((f) =>
      app
        ? !existsSync(join(ROOT, f)) || !excludedBySync(f, excludes)
        : existsSync(join(ROOT, f))
    );
    const expected = { ...G11_DYNAMIC_ALLOWED, ...(app ? G11_APP_OWN_ALLOWED : {}) };
    const unregistered = sites.filter((at) => !(at.split(":")[0] in expected));
    expect([counted, unregistered, ownMisplaced]).toEqual([expected, [], []]);
  });

  it("G12 (R4): the app's own code spells each import one way (no extension, /index, trailing or doubled slash, absolute path, . or .. segment)", () => {
    expect(
      SOURCES.filter(isG12File).flatMap((f) =>
        g12NonCanonicalSpecifiers(f, read(f)).map((x) => `${f}: ${x}`)
      )
    ).toEqual([]);
  });

  it("G12 (R6, R5-A M-4): no tracked source imports a spelling with a query or a fragment", () => {
    expect(
      SOURCES.flatMap((f) =>
        importFacts(f, read(f))
          .map((i) => i.specifier)
          .filter((spec) => /[?#]/.test(spec))
          .map((spec) => `${f}: ${spec}`)
      )
    ).toEqual([]);
  });

  it("E6 (R2, B-H2): no import specifier leaves the repository once normalised", () => {
    expect(
      SOURCES.flatMap((f) => outsideSpecifiers(f, read(f)).map((s) => `${f}: ${s}`))
    ).toEqual([]);
  });
});

describe("[self-test] each rule fails its planted violation and passes its clean snippet", () => {
  const route = "app/api/x/route.ts";
  const lib = "lib/x.ts";
  const fake = (files: Record<string, string>) => (f: string) => files[f] ?? "";

  it("[self-test] G1: a route importing passthrough-converter; a descriptor naming a route (E6)", () => {
    const files = {
      [REGISTRY]: 'import { PassthroughConverter } from "./passthrough-converter";',
      [route]:
        'import { PassthroughConverter } from "@/platform/voice/passthrough-converter.ts";',
    };
    expect(
      g1Problems(
        ["platform/voice/passthrough-converter.ts"],
        Object.keys(files),
        fake(files)
      )
    ).toEqual([
      `G1: ${route} imports the implementation platform/voice/passthrough-converter.ts — only the registry and the app seam may`,
    ]);
    expect(
      g1Problems(["platform/voice/passthrough-converter.ts"], [REGISTRY], fake(files))
    ).toEqual([]);
    const seam = { [SEAM]: 'import { X } from "@/app/api/identify/route";' };
    expect(g1Problems(["app/api/identify/route.ts"], [SEAM], fake(seam))).toEqual([
      "E6: descriptor module app/api/identify/route.ts is a route, a server action or the middleware",
    ]);
    // (R2, A-L3) Each kind on its own: an undeclared route, the middleware, a server action.
    for (const [m, body] of [
      ["app/api/zz/route.ts", "export async function POST() {}"],
      ["proxy.ts", "export function proxy() {}"],
      ["lib/actions.ts", '"use server";\nexport async function act() {}'],
    ] as const) {
      const planted = {
        [SEAM]: `import { x } from "@/${m.replace(/\.ts$/, "")}";`,
        [m]: body,
      };
      expect(g1Problems([m], [SEAM, m], fake(planted))).toEqual([
        `E6: descriptor module ${m} is a route, a server action or the middleware`,
      ]);
    }
  });

  it("[self-test] G2: a cast in a route", () => {
    expect(g2Casts(route, "const w = bytes as unknown as CanonicalWav;")).toBe(1);
    expect(g2Casts(route, "const w = <CanonicalWav>(bytes as never);")).toBe(1);
    expect(
      g2Casts(route, "const w: CanonicalWav = requireCanonicalWav(x); // as CanonicalWav")
    ).toBe(0);
  });

  it("[self-test] G3: a WAV parser in lib/", () => {
    expect(g3Tags(lib, 'if (tag === "RIFF" && v.getUint32(8) === 0x45564157) {}')).toBe(
      2
    );
    expect(g3Tags(lib, 'const s = "fmt "; // "WAVE" in a comment')).toBe(1);
    expect(g3Tags(lib, 'const data = "data"; const r = "RIFFS";')).toBe(0);
  });

  it("[self-test] G5: a route branching on which implementation runs", () => {
    const planted = [
      'import { selectedAudioConverter, DEFAULT_AUDIO_CONVERTER } from "@/platform/voice/audio-converters";',
      "if (selectedAudioConverter(env).id === DEFAULT_AUDIO_CONVERTER) {}",
      'if (process.env.AUDIO_CONVERTER === "passthrough") {}',
    ].join("\n");
    expect(g5IdReads(route, planted)).toBe(1);
    expect(g5SettingReads(route, planted)).toBe(1);
    expect(g5IdLiterals(route, planted, ["passthrough"])).toBe(1);
    const clean =
      'import { getAudioConverter } from "@/platform/voice/audio-converters";\nconst c = getAudioConverter(); const u = user.id;';
    expect(g5IdReads(route, clean)).toBe(0);
  });

  it("[self-test] G6: a route reading request.blob(); a server action taking FormData; a base64 decode", () => {
    const files = {
      "app/x/route.ts":
        "export async function POST(request: Request) { const b = await request.blob(); }",
      "app/actions.ts":
        '"use server";\nexport async function upload(form: FormData, req: Request) { await req.formData(); }',
      "app/api/y/route.ts":
        'export async function POST(r: Request) { const a = Buffer.from(s, "base64"); atob(s); }',
      "lib/ok.ts": "export async function f(blob: Blob) { return blob.arrayBuffer(); }",
    };
    const { problems } = g6Problems(Object.keys(files), fake(files), [], {});
    expect(problems).toEqual([
      "G6: app/x/route.ts reads an audio-capable body but is neither a declared audio route nor a declared binary-body route (platform/modules/app-manifest.json)",
      "G6: app/actions.ts reads an audio-capable body but is neither a declared audio route nor a declared binary-body route (platform/modules/app-manifest.json)",
      "G6: app/api/y/route.ts reads an audio-capable body but is neither a declared audio route nor a declared binary-body route (platform/modules/app-manifest.json)",
    ]);
    expect(g6BodyReads("app/api/y/route.ts", files["app/api/y/route.ts"])).toBe(2);
    const declared = {
      "app/x/route.ts":
        'import { getAudioConverter } from "@/platform/voice/audio-converters";\nimport { respondToConversionError } from "@/platform/voice/audio-request";\nexport async function POST(request: Request) { await request.formData(); }',
    };
    expect(
      g6Problems(Object.keys(declared), fake(declared), ["app/x/route.ts"], {}).problems
    ).toEqual([]);
    expect(g6Problems([], fake({}), ["app/gone/route.ts"], {}).problems).toEqual([
      "G6: the declared route app/gone/route.ts reads no body (stale entry)",
    ]);
  });

  it("[self-test] G6b: a lib file calling getSTTProvider; a provider built outside its slot", () => {
    const t =
      'import { getSTTProvider } from "@/platform/voice/stt";\nawait getSTTProvider().transcribe(x);';
    expect(importsName(lib, t, STT, "getSTTProvider")).toBe(true);
    expect(
      g6bConstructions(
        lib,
        "const p = new GoogleSTTProvider(); const q = new ACRCloudIdentifier();"
      )
    ).toBe(2);
    expect(g6bConstructions(lib, "const p = new GoogleTTSProvider();")).toBe(0);
  });

  it("[self-test] G7: the retired names in object, assignment, YAML and identifier forms", () => {
    expect(g7Retired('const env = { AUDIO_CONVERTER: "mock" };')).toBe(1);
    expect(g7Retired("AUDIO_CONVERTER=ffmpeg-service")).toBe(1);
    expect(g7Retired("  AUDIO_CONVERTER: mock")).toBe(1);
    expect(
      g7Retired('import { MockAudioConverter } from "./mock-audio-converter";')
    ).toBe(2);
    expect(
      g7Retired(
        'fetch("https://ffmpeg.datankare.com/convert", { headers: { "X-Conversion-Ms": "1" } })'
      )
    ).toBe(2);
    expect(g7Retired('const env = { AUDIO_CONVERTER: "passthrough" }; // mocked')).toBe(
      0
    );
  });

  it("[self-test] G8/G9/E6: a route calling checkCanonicalWav; silence sent by a route; a barrel re-export", () => {
    expect(
      importsName(
        route,
        'import { checkCanonicalWav } from "@/platform/voice/canonical-wav";',
        CANONICAL,
        "checkCanonicalWav"
      )
    ).toBe(true);
    expect(
      importsName(
        route,
        'import * as W from "../../../platform/voice/canonical-wav.ts";',
        CANONICAL,
        "canonicalSilence"
      )
    ).toBe(true);
    expect(
      importsName(
        route,
        'const w = require("@/platform/voice/canonical-wav/index");',
        CANONICAL,
        "checkCanonicalWav"
      )
    ).toBe(true);
    expect(
      importsName(
        route,
        'import type { CanonicalWav } from "@/platform/voice/canonical-wav";',
        CANONICAL,
        "checkCanonicalWav"
      )
    ).toBe(false);
    expect(
      mintReExports(
        lib,
        'export { checkCanonicalWav } from "@/platform/voice/canonical-wav";'
      )
    ).toEqual(["checkCanonicalWav"]);
    expect(mintReExports(lib, 'export * from "@/platform/voice/browser-audio";')).toEqual(
      ["toCanonicalWav"]
    );
    expect(
      mintReExports(lib, 'export { CANONICAL } from "@/platform/voice/canonical-wav";')
    ).toEqual([]);
  });

  it("[self-test] G10: a fetch to Speech-to-Text in lib/ (and texttospeech is another host)", () => {
    expect(
      g10SpeechHost(lib, 'fetch("https://speech.googleapis.com/v1/speech:recognize")')
    ).toBe(1);
    expect(
      g10SpeechHost(
        lib,
        'fetch("https://texttospeech.googleapis.com/v1/text:synthesize")'
      )
    ).toBe(0);
    expect(
      g10AcrHostReads(
        lib,
        'const h = process.env.ACRCLOUD_HOST; const g = env["ACRCLOUD_HOST"];'
      )
    ).toBe(2);
    expect(g10IdentifyPath(lib, "fetch(`https://${h}/v1/identify`)")).toBe(1);
  });
});

describe("[self-test] (R2) the widened rules fail their planted violations", () => {
  const route = "app/api/x/route.ts";
  const lib = "lib/x.ts";
  const fake = (files: Record<string, string>) => (f: string) => files[f] ?? "";

  it("[self-test] (R2, B-H2) every spelling of a module is that module: `..`, `./`, doubled slashes, extensions, index", () => {
    const spellings = [
      // R3 (reviews R2-A NF-2 / R2-B H1): slashes right after the alias.
      "@//platform/voice/canonical-wav",
      "@///platform/voice/canonical-wav.js",
      "@/./platform/voice/canonical-wav",
      "@/platform/voice/../voice/canonical-wav",
      "@/platform//voice/canonical-wav",
      "@/platform/voice/./canonical-wav.js",
      "@/platform/voice/canonical-wav/index.ts",
      "@/platform/auth/../voice/canonical-wav.ts",
      "../../../platform/voice/../voice/canonical-wav",
      ".././../../platform//voice/canonical-wav.mjs",
    ];
    for (const spec of spellings) {
      // G8 / G9: a route importing the checker or the silence through any spelling is found.
      const text = `import { checkCanonicalWav, canonicalSilence } from "${spec}";`;
      expect(importsName(route, text, CANONICAL, "checkCanonicalWav")).toBe(true);
      expect(importsName(route, text, CANONICAL, "canonicalSilence")).toBe(true);
      // E6: passed on through any spelling.
      expect(
        mintReExports(route, `export { checkCanonicalWav } from "${spec}";`)
      ).toEqual(["checkCanonicalWav"]);
    }
    // G6b: the speech provider reached through a `..` spelling.
    expect(
      importsName(
        lib,
        'import { getSTTProvider } from "@/platform/voice/../voice/stt";',
        STT,
        "getSTTProvider"
      )
    ).toBe(true);
    // G1: an implementation imported through a doubled slash.
    expect(
      g1Problems(
        ["platform/voice/passthrough-converter.ts"],
        [route],
        fake({
          [route]:
            'import { PassthroughConverter } from "@/platform//voice/passthrough-converter.js";',
        })
      )
    ).toContain(
      `G1: ${route} imports the implementation platform/voice/passthrough-converter.ts — only the registry and the app seam may`
    );
    // A specifier that leaves the repository is refused.
    expect(
      outsideSpecifiers(lib, 'import { x } from "@/../outside/canonical-wav";')
    ).toEqual(["@/../outside/canonical-wav"]);
    expect(
      outsideSpecifiers(lib, 'import { x } from "@/platform/voice/canonical-wav";')
    ).toEqual([]);
    expect(outsideSpecifiers(lib, 'import { x } from "@//../outside/x";')).toEqual([
      "@//../outside/x",
    ]);
  });

  it("[self-test] (R3, R2-A NF-3) G11 counts a computed specifier, never a literal one", () => {
    const computed = [
      "const m = await import(`@/platform/voice/${name}`);",
      'const m = await import("@/platform/voice/" + name);',
      "const m = await import(name);",
      "const m = require(`./${name}`);",
      'const m = require("./" + name);',
      "const m = await import();",
      // R4 (review R3-A M-2): every other way to load code.
      "const m = module.require(name);",
      'import { createRequire } from "node:module";\nconst m = createRequire(import.meta.url)("./x");',
      "const r = require;",
      "const m = (0, require)(name);",
      'const m = require.call(null, "./x");',
      'const m = require.apply(null, ["./x"]);',
      "const m = globalThis.require(name);",
      "const m = global.require(name);",
      "const m = window.require(name);",
      'const m = require.resolve("./x");',
      'const ctx = require.context("./voice", true, /\\.ts$/);',
      'const ctx = import.meta.webpackContext("./voice", { recursive: true });',
      'const mods = import.meta.glob("./voice/*.ts");',
      'const m = eval("require")(name);',
      'const m = globalThis.eval("require")(name);',
      'const f = new Function("n", "return import(n)");',
      'const f = Function("n", "return require(n)");',
      'const m = process.getBuiltinModule("module");',
      "const m = __non_webpack_require__(name);",
      // R6 (review R5-A M-2): the forms R5-A found, each counted once.
      'const w = new Worker("/x.js");',
      'const w = new SharedWorker("/x.js");',
      'navigator.serviceWorker.register("/sw.js");',
      'const u = new URL("../platform/voice/passthrough-converter.ts", import.meta.url);',
      "const F = Function; F(src);",
      "Reflect.construct(Function, [src]);",
      "const C = (() => undefined).constructor; C(src);",
      "const load = module.constructor;",
      'const m = globalThis["require"](n);',
      'const v = (0, globalThis["eval"])(src);',
      "const v = window[name];",
      'import vm from "node:vm";',
      'import * as vm2 from "vm";',
      "process.binding(name);",
      "process.dlopen(m, path);",
      "const m = __webpack_require__(id);",
      'importScripts("/x.js");',
      'setTimeout("doIt()", 10);',
      'setInterval("doIt()", 10);',
    ];
    for (const text of computed)
      expect([text, g11DynamicSpecifiers(route, text)]).toEqual([text, 1]);
    const literal = [
      'const m = await import("@/platform/voice/canonical-wav");',
      "const m = await import(`@/platform/voice/canonical-wav`);",
      'const m = require("./x");',
      'const t: typeof import("./x") = null as never;',
      "if (require.main === module) main();",
      "const o = { eval: 1, require: 2 }; const f = (x: { eval: number }) => x;",
      // R6: a class name read, a timer given a function, a URL beside nothing, a Function type.
      'const n = e.constructor?.name || "Error";',
      "setTimeout(() => undefined, 10);",
      'const u = new URL("https://example.com/x");',
      "type F = Function; const g = (f: Function) => f;",
    ];
    for (const text of literal)
      expect([text, g11DynamicSpecifiers(route, text)]).toEqual([text, 0]);
  });

  it("[self-test] (R6, R5-A M-1) G12 holds the app's code everywhere it lives: shared/, games/ and the root too", () => {
    expect(
      [
        "games/x.ts",
        "shared/x.ts",
        "instrumentation.ts",
        "app/x.tsx",
        "scripts/x.mjs",
        "e2e/x.ts",
      ].map((f) => [f, isG12File(f)])
    ).toEqual([
      ["games/x.ts", true],
      ["shared/x.ts", true],
      ["instrumentation.ts", true],
      ["app/x.tsx", true],
      ["scripts/x.mjs", false],
      ["e2e/x.ts", false],
    ]);
  });

  it("[self-test] (R4, R3-A M-3) G12 refuses every other spelling of a module, never the canonical one", () => {
    const bad: Array<[string, string]> = [
      ["@/platform/voice/canonical-wav.jsx", "an extension"],
      ["@/platform/voice/canonical-wav.ts", "an extension"],
      ["@/platform/voice/canonical-wav.js", "an extension"],
      ["@/platform/features/index", "an explicit /index"],
      ["@/platform/features/index.tsx", "an explicit /index, an extension"],
      ["@/platform/features/", "a trailing slash"],
      ["@//platform/voice/canonical-wav", "a doubled slash"],
      ["/abs/repo/platform/voice/canonical-wav", "absolute"],
      ["@/platform/../platform/voice/canonical-wav", "a . or .. segment"],
      ["@/./platform/voice/canonical-wav", "a . or .. segment"],
      ["./voice/../voice/canonical-wav", "a . or .. segment"],
      // R6 (review R5-A M-4): a query or a fragment, in any specifier.
      ["@/platform/voice/audio-offer?x", "a query or fragment"],
      ["@/platform/voice/audio-offer#x", "a query or fragment"],
      ["./sibling?raw", "a query or fragment"],
      ["some-package?x", "a query or fragment"],
    ];
    for (const [spec, why] of bad)
      expect(g12NonCanonicalSpecifiers(route, `import { x } from "${spec}";`)).toEqual([
        `${spec} (${why})`,
      ]);
    for (const spec of [
      "@/platform/voice/canonical-wav",
      "../../../platform/voice/canonical-wav",
      "./index",
      "./sibling",
      "next/server",
    ])
      expect(g12NonCanonicalSpecifiers(route, `import { x } from "${spec}";`)).toEqual(
        []
      );
    // Every form of load is read: export … from, import(), require().
    expect(
      g12NonCanonicalSpecifiers(
        route,
        'export { x } from "@/a.ts"; const m = import("@/b/"); const n = require("@//c");'
      )
    ).toEqual([
      "@/a.ts (an extension)",
      "@/b/ (a trailing slash)",
      "@//c (a doubled slash)",
    ]);
  });

  it("[self-test] (R2, A-M2) a mint passed on through a local binding is a re-export", () => {
    const imp = 'import { toCanonicalWav } from "@/platform/voice/browser-audio";\n';
    expect(mintReExports(lib, `${imp}export { toCanonicalWav };`)).toEqual([
      "toCanonicalWav",
    ]);
    expect(mintReExports(lib, `${imp}export { toCanonicalWav as c };`)).toEqual([
      "toCanonicalWav",
    ]);
    expect(mintReExports(lib, `${imp}export default toCanonicalWav;`)).toEqual([
      "toCanonicalWav",
    ]);
    expect(mintReExports(lib, `${imp}export const convert = toCanonicalWav;`)).toEqual([
      "toCanonicalWav",
    ]);
    expect(
      mintReExports(lib, `${imp}export const api = { convert: toCanonicalWav };`)
    ).toEqual(["toCanonicalWav"]);
    expect(mintReExports(lib, `${imp}export const list = [toCanonicalWav];`)).toEqual([
      "toCanonicalWav",
    ]);
    const ns = 'import * as B from "@/platform/voice/browser-audio";\n';
    expect(mintReExports(lib, `${ns}export const c = B.toCanonicalWav;`)).toEqual([
      "toCanonicalWav",
    ]);
    // Calling it inside an exported function passes nothing on; a type import is no binding.
    expect(
      mintReExports(
        lib,
        `${imp}export function use(f: File) { return toCanonicalWav(f); }`
      )
    ).toEqual([]);
    expect(
      mintReExports(
        lib,
        'import type { toCanonicalWav } from "@/platform/voice/browser-audio";\nexport { toCanonicalWav };'
      )
    ).toEqual([]);
  });
  it("[self-test] (R2, A-L19 / B-L3) G6 finds every way a body is read", () => {
    const reads: Array<[string, string]> = [
      [
        route,
        "export async function POST(request: Request) { const { body } = request; }",
      ],
      [
        route,
        'export async function POST(request: Request) { await request["formData"](); }',
      ],
      [route, 'export async function POST(r: Request) { Buffer.from(s, "base64url"); }'],
      [route, "export async function POST(r: Request) { Uint8Array.fromBase64(s); }"],
      [lib, "export const f = (r: Request) => r.clone().arrayBuffer();"],
      [lib, "export const g = (r: { formData(): Promise<FormData> }) => r.formData();"],
      [lib, "export const h = (x: Holder) => x.form.formData();"],
      [
        "platform/x.ts",
        "export const k = async (req: Request) => req.clone().clone().blob();",
      ],
    ];
    for (const [file, text] of reads)
      expect([file, text, g6BodyReads(file, text)]).toEqual([file, text, 1]);
    // Not a body read: a Blob's own bytes in a helper, a JSON body in a lib helper.
    expect(
      g6BodyReads(
        lib,
        "export async function f(blob: Blob) { return blob.arrayBuffer(); }"
      )
    ).toBe(0);
    expect(
      g6BodyReads(lib, "export const j = (x: { json(): unknown }) => x.json();")
    ).toBe(0);
  });
  it("[self-test] (R2, A-M1) a file reading through the bounded body reader is a reader; the reader itself is not", () => {
    const files = {
      [REQUEST]:
        "export async function readBoundedBody(r: Request) { return r.formData(); }",
      "lib/sneaky.ts":
        'import { readBoundedBody } from "@/platform/voice/audio-request";\nexport const f = (r: Request) => readBoundedBody(r, 1, s);',
    };
    expect(g6Problems(Object.keys(files), fake(files), [], {}).problems).toEqual([
      "G6: lib/sneaky.ts reads an audio-capable body but is neither a declared audio route nor a declared binary-body route (platform/modules/app-manifest.json)",
    ]);
  });
  it("[self-test] (R2) G8 and G9 as rules: a route checking or encoding canonical audio, a lib file making silence — through any spelling", () => {
    const files = {
      [route]:
        'import { checkCanonicalWav, encodeCanonicalPcm } from "@/platform/voice/../voice/canonical-wav";',
      [lib]: 'import { canonicalSilence } from "@/platform//voice/canonical-wav.js";',
      "platform/voice/health-probe.ts":
        'import { canonicalSilence } from "./canonical-wav";',
    };
    expect(
      g8Problems(Object.keys(files), fake(files), [
        "platform/voice/passthrough-converter.ts",
      ])
    ).toEqual([
      `G8: ${route} checks canonical audio but is not a registered implementation`,
      `G8: ${route} encodes canonical audio but is not browser-audio.ts`,
    ]);
    expect(g9Problems(Object.keys(files), fake(files))).toEqual([
      `G9: ${lib} makes canonical silence but is not a readiness probe`,
    ]);
  });
});

describe("[self-test] (R7) G11 by shape", () => {
  it("[self-test] (R7, R6-A M-2) G11 counts the forms by shape: the reviewer's fourteen respellings, each", () => {
    const route = "app/api/zz/route.ts";
    const respellings = [
      '(() => {})["constructor"]("return 1")();',
      'const k = "constructor"; const f = () => 1; f[k]("return 1");',
      // R7B: the same constant on a value the type rule would not count (a record).
      'const k2 = "constructor"; const r: Record<string, number> = {}; void r[k2];',
      'const e = (globalThis)["eval"];',
      'const g = globalThis; const e = g["eval"];',
      'const e = Reflect.get(globalThis, "eval");',
      'const e = Object.getOwnPropertyDescriptor(globalThis, "eval")?.value;',
      'const m = module["require"]("./x");',
      'const b = process["binding"]("fs");',
      'window.setTimeout("doIt()", 10);',
      'globalThis.setTimeout("doIt()", 10);',
      'const w = new window.Worker("/x.js");',
      'navigator["serviceWorker"].register("/sw.js");',
      'const s = document.createElement("script");',
      'const u = new URL("./x", import.meta["url"]);',
      // and the rest of the shapes the brief names
      'setImmediate("doIt()");',
      "const n = 1; const w2 = self; void w2;",
      "const x = { eval: 1 }; x.eval;",
      "const fn = globalThis.Function;",
      "Reflect.apply(eval, undefined, [src]);",
    ];
    for (const text of respellings)
      expect([text, g11DynamicSpecifiers(route, text) > 0]).toEqual([text, true]);
    // Not loads: a string constant used as data, a timer given a function, a script's type.
    for (const text of [
      'const k = "name"; const o = { name: 1 }; o[k];',
      "window.setTimeout(() => undefined, 10);",
      'const d = document.createElement("div");',
      'const t = process.env["NODE_ENV"];',
      // A per-process slot under a symbol key names no loader (platform/kernel/singleton.ts).
      'const KEY = Symbol.for("k"); const g = globalThis as unknown as Record<symbol, number>; g[KEY] = 1;',
      'const KEY2 = Symbol.for("k2"); (globalThis as unknown as Record<symbol, number>)[KEY2] = 1;',
    ])
      expect([text, g11DynamicSpecifiers(route, text)]).toEqual([text, 0]);
  });

  it("[self-test] (R7B) G11 counts a key it cannot prove safe: a string parameter, a folded constant, a template, a destructured constructor, and their class", () => {
    const route = "app/api/zz/route.ts";
    // The R7 audit's four respellings, then the rest of their class.
    const unproven = [
      'export function z(k: string) { const f = () => 1; return (f as any)[k]("return 1"); }',
      'const k = "con" + "structor"; const f = () => 1; (f as any)[k]("return 1");',
      'const k = `con${"structor"}`; const f = () => 1; (f as any)[k]("return 1");',
      'const { constructor: C } = () => 1; C("return 1");',
      'const o: Record<string, number> = {}; const k = "con" + "structor"; o[k];',
      'const o: Record<string, number> = {}; const k = `con${"structor"}`; o[k];',
      "export function z(a: string, b: string, o: Record<string, Record<string, number>>) { return o[a][b]; }",
      "export function z(a: string, b: string, o: Record<string, Record<string, number>>) { const v = o[a]; return v[b]; }",
      "const { constructor } = () => 1;",
      "export function z(k: string, f: () => void) { return f[k as keyof typeof f]; }",
      "export function z(k: any, o: unknown) { return (o as any)[k]; }",
      "export function z<K extends string>(k: K, f: Function) { return (f as any)[k]; }",
      "export function z(a: string, b: string, o: Record<string, number>) { return (o[a] as any)[b]; }",
      "export function z(a: string, o: Record<string, number>, b: string) { const v = o[a]; return (v as any)[b]; }",
      "let C; ({ constructor: C } = () => 1);",
      "export function z(k: string) { const { [k]: C } = () => 1; return C; }",
      "export function z(o: unknown) { const { require: r } = o as { require: unknown }; return r; }",
      "const o = { a: globalThis };",
      "f(window);",
      "export function z() { return self; }",
      'const w = window.self; w["setTimeout"];',
      "const v = document.defaultView!; v[name as string];",
    ];
    for (const text of unproven)
      expect([text, g11DynamicSpecifiers(route, text) > 0]).toEqual([text, true]);
    // Proven safe: a number, a literal union with no loading member, a non-function's string read,
    // a write, the global object's typeof, `in` and a comparison, and a local named like a global.
    for (const text of [
      "export function z(i: number, a: string[]) { return a[i]; }",
      'export function z<K extends "a" | "b">(k: K, o: { a: 1; b: 2 }) { return o[k]; }',
      "export function z(k: string, o: Record<string, number>) { return o[k]; }",
      "export function z(k: string, o: Record<string, number>) { o[k] = 1; delete o[k]; }",
      "export function z(k: string, o: any) { o[k] = 1; delete o[k]; }",
      "export function z(globalThis: { a: number }) { return [globalThis]; }",
      'if (typeof window === "undefined") { void 0; }',
      'const has = "fetch" in globalThis;',
      "const same = globalThis === undefined;",
      "export function z(self: { a: number }) { return [self]; }",
      'const t = ["a", "b"] as const; const i = 1; void t[i];',
    ])
      expect([text, g11DynamicSpecifiers(route, text)]).toEqual([text, 0]);
  });
});
