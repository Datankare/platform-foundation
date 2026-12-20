/**
 * platform/moderation/screen-modality.ts — the multimodal screening seam (ADR-046).
 *
 * The image/audio analogue of ADR-043's screenContent. One seam, both directions (input via
 * ADR-044, generated-output via ADR-045), fail-closed. It evaluates independent, separately-
 * tunable safety axes (NSFW, real-person likeness, baseline harmful) and, above every tunable
 * knob, non-configurable hard-refuse invariants (CSAM, real-person sexual imagery) that no
 * setting can switch off. Classifiers are provider-agnostic and plug in behind the seam.
 *
 * @module platform/moderation
 */

import { shown, type ShownText } from "@/platform/errors/shown-text";
import type { ModerationAction, ScreeningDirection } from "./types";
import { logCaught } from "@/platform/observability/caught-error";
import { logger } from "@/lib/logger";
import { getSingleton } from "@/platform/kernel/singleton";

/** Light content descriptor the seam screens — modality + declared MIME + base64 bytes. */
export interface ModalityContent {
  readonly modality: "image" | "audio";
  readonly mediaType: string;
  readonly data: string;
}

/** The independent, separately-tunable safety axes (ADR-046 D2). */
export type ScreenAxis = "nsfw" | "real-person" | "baseline";

/**
 * One axis's verdict: its code and its action. A provider's own words are not taken (TASK-215,
 * audit A-5: they can describe what the person sent, and the result is stored with the review
 * item); the result carries each axis's code and action only, whatever a classifier returns.
 */
export interface AxisVerdict {
  readonly axis: ScreenAxis;
  readonly action: ModerationAction;
}

export interface ModalityScreenResult {
  /** Most-restrictive action across axes (or a hard refuse). */
  readonly action: ModerationAction;
  readonly axes: readonly AxisVerdict[];
  /** True when a non-configurable hard-refuse invariant fired (ADR-046 D4). */
  readonly hardRefused: boolean;
  /** Why: a catalog key and values (screens.moderation.modality.*, TASK-209). */
  readonly reasoning: ShownText;
}

export interface ModalityScreeningOptions {
  readonly direction: ScreeningDirection;
  readonly requestId: string;
}

/** A single-axis classifier — provider-agnostic (ADR-046 D5). */
export type AxisClassifier = (content: ModalityContent) => Promise<AxisVerdict>;

/**
 * The pluggable classifier set. `hardRefuse` runs first and above the axes; it is the
 * invariant layer (CSAM, real-person sexual imagery) and returns true to refuse outright.
 */
export interface ModalityClassifiers {
  readonly hardRefuse: (content: ModalityContent) => Promise<boolean>;
  readonly nsfw: AxisClassifier;
  readonly realPerson: AxisClassifier;
  readonly baseline: AxisClassifier;
}

const SEVERITY: Record<ModerationAction, number> = {
  allow: 0,
  warn: 1,
  escalate: 2,
  block: 3,
};

/** The most restrictive of a set of actions (block > escalate > warn > allow). */
export function mostRestrictive(actions: readonly ModerationAction[]): ModerationAction {
  return actions.reduce<ModerationAction>(
    (worst, a) => (SEVERITY[a] > SEVERITY[worst] ? a : worst),
    "allow"
  );
}

/** allow / warn proceed; escalate / block withhold (ADR-046 D1). */
export function screenPermits(result: ModalityScreenResult): boolean {
  return result.action === "allow" || result.action === "warn";
}

/**
 * Default classifiers: none is configured, so nothing is cleared (audit X-18). Before: allow-all
 * stubs, so every image and audio item — including the CSAM hard refusal's — passed on a
 * placeholder. Now every axis escalates (withholds) until an app sets real classifiers with
 * setModalityClassifiers; the seam's guarantees (hard-refuse first, independent axes, fail
 * closed) do not depend on them.
 */
const unconfiguredAxis =
  (axis: ScreenAxis): AxisClassifier =>
  async () => ({ axis, action: "escalate" });

const DEFAULT_CLASSIFIERS: ModalityClassifiers = {
  hardRefuse: async () => false,
  nsfw: unconfiguredAxis("nsfw"),
  realPerson: unconfiguredAxis("real-person"),
  baseline: unconfiguredAxis("baseline"),
};

/**
 * The process's classifiers (ADR-032's registry, TASK-240 R2): an app sets them at boot, in
 * instrumentation's module copy, and the routes screen with theirs — a module-level variable held
 * them for the boot copy only, and every route withheld every item. Whether they are configured is
 * a flag, not a comparison with this copy's default object (another copy's default is another
 * object).
 */
const classifierSeam = (): { current: ModalityClassifiers; configured: boolean } =>
  getSingleton("platform.moderation.screen-modality.classifiers", () => ({
    current: DEFAULT_CLASSIFIERS,
    configured: false,
  }));

/** Whether real classifiers have been set (false: every item is withheld). */
export function modalityClassifiersConfigured(): boolean {
  return classifierSeam().configured;
}

export function setModalityClassifiers(c: ModalityClassifiers): void {
  const seam = classifierSeam();
  seam.current = c;
  seam.configured = c !== DEFAULT_CLASSIFIERS;
}
export function resetModalityClassifiers(): void {
  const seam = classifierSeam();
  seam.current = DEFAULT_CLASSIFIERS;
  seam.configured = false;
}

/**
 * Screen one image/audio content item. Hard-refuse invariants are checked first and cannot
 * be configured away; then the independent axes run and the most-restrictive action wins.
 * Fail-closed: any classifier error becomes `escalate` (withhold), per ADR-039.
 */
export async function screenModality(
  content: ModalityContent,
  _options: ModalityScreeningOptions
): Promise<ModalityScreenResult> {
  try {
    const classifiers = classifierSeam().current;
    // ADR-046 D4: hard-refuse invariants, above the tier system, non-configurable.
    if (await classifiers.hardRefuse(content)) {
      return {
        action: "block",
        axes: [],
        hardRefused: true,
        reasoning: shown("screens.moderation.modality.hard_refuse"),
      };
    }
    // ADR-046 D2: independent axes, evaluated separately.
    const axes = await Promise.all([
      classifiers.nsfw(content),
      classifiers.realPerson(content),
      classifiers.baseline(content),
    ]);
    const known: readonly ModerationAction[] = ["allow", "warn", "escalate", "block"];
    // A classifier that answers something other than an action has not cleared the item.
    const action = mostRestrictive(
      axes.map((a) => (known.includes(a?.action) ? a.action : "escalate"))
    );
    return {
      action,
      axes: axes.map((a) => ({ axis: a?.axis, action: a?.action })),
      hardRefused: false,
      reasoning: modalityClassifiersConfigured()
        ? shown("screens.moderation.modality.axes", {
            // Codes: each axis and its action.
            axes: axes.map((a) => `${a?.axis}=${a?.action}`).join(", "),
          })
        : shown("screens.moderation.modality.unconfigured"),
    };
  } catch (error) {
    // The reasoning is stored with the review item and read by moderators: the classifier's own
    // text goes to the log (R-77).
    logCaught(
      logger,
      "Modality screen failed: escalated",
      error,
      {
        route: "platform/moderation/screen-modality",
      },
      "warn"
    );
    return {
      action: "escalate",
      axes: [],
      hardRefused: false,
      reasoning: shown("screens.moderation.modality.failed"),
    };
  }
}
