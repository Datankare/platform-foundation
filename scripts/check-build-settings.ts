/**
 * scripts/check-build-settings.ts — a build that would refuse to start stops here instead
 * (TASK-235; DESIGN-56f2 §4.5)
 *
 * Run by npm before `build` (package.json `prebuild`), so on a host that builds from the repository
 * (Vercel's default Build Command is `npm run build`) a deployment whose settings the boot would
 * refuse never replaces the one serving: the build is marked failed with each problem named, and
 * the previous deployment keeps serving. The same functions the boot runs
 * (platform/voice/audio-converter-settings.ts, platform/voice/stt-settings.ts): settings are named,
 * never their values. Plain Node through scripts/run-ts.mjs; nothing here may need Next.
 */

import { checkAudioConverterSettings } from "../platform/voice/audio-converter-settings";
import { checkSpeechSettings } from "../platform/voice/stt-settings";

/** Every problem with the build's settings (the process environment by default). */
export function checkBuildSettings(
  env: Readonly<Record<string, string | undefined>> = process.env
): string[] {
  return [...checkAudioConverterSettings(env), ...checkSpeechSettings(env)];
}

const problems = checkBuildSettings();
if (problems.length > 0) {
  console.error(
    [
      "check-build-settings: this deployment would refuse to start, so the build stops here.",
      ...problems.map((p) => `  - ${p}`),
      "Fix: Vercel → this project → Settings → Environment Variables, for this environment; then Redeploy.",
      "The current deployment keeps serving.",
    ].join("\n")
  );
  process.exit(1);
}
console.log("check-build-settings: the audio and speech settings are usable.");
