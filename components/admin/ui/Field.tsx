"use client";

/**
 * components/admin/ui/Field.tsx — one form field, with its label, help and error wired
 * (TASK-216, SCREEN-FINDINGS P14)
 *
 * Fields were built per screen: some had only a placeholder for a label, most did not tie an
 * error or a help line to the control, and none marked an invalid value. A Field gives its
 * control an id, a visible label, `aria-describedby` for the help and the error together, and
 * `aria-invalid` while there is an error — which is announced when it appears (role="alert") and
 * read first in the control's description, before the help (TASK-232, review R3-B N-8). Where the
 * form says its errors itself, once, in a polite live region, and moves focus to the control at
 * fault (`announce={false}`), the error is the control's `aria-errormessage` instead — not an
 * alert and not in its description, so it is spoken once even with hints off (reviews R2-B N-4,
 * R3-B L-4). That message is the form's live region itself (`errorMessage`, its id), the node that
 * says the error: an `aria-errormessage` that named the silent line below would point at words no
 * reader is told of (axe's aria-valid-attr-value, critical; found by the e2e walk in round 10b).
 * Once focus has left the control after that, the error joins its description too, so a screen
 * reader that does not expose `aria-errormessage` gives the reason on the way back (review R4-A
 * Nit-7) — never at the moment it is announced.
 * The controls are here too, so every one has the console's shape and a visible focus ring.
 *
 * @module components/admin/ui
 */

import React, { useId, useState } from "react";
import { CONTROL, FOCUS_RING, TEXT } from "./tokens";

/** What a Field hands its control. */
export interface ControlProps {
  readonly id: string;
  readonly "aria-describedby"?: string;
  readonly "aria-invalid"?: true;
  readonly "aria-errormessage"?: string;
}

/**
 * Who says the error: the field (an alert, and its description), or the form — whose live region,
 * named by its id, is then the control's `aria-errormessage`.
 */
type Announcing =
  | { readonly announce?: true; readonly errorMessage?: undefined }
  | {
      /**
       * False where the form announces its errors itself (one polite live region) and moves focus
       * to the control: the error is then its `aria-errormessage`, said once.
       */
      readonly announce: false;
      /** The id of the form's polite live region that says this field's error. */
      readonly errorMessage: string;
    };

export function Field({
  label,
  help,
  error,
  hideLabel = false,
  announce = true,
  errorMessage,
  className = "",
  children,
}: Announcing & {
  readonly label: string;
  /** What the field takes, said before a mistake is made (a minimum length, an example). */
  readonly help?: React.ReactNode;
  /** Why the value is not accepted; empty for none. */
  readonly error?: string | null;
  /** The label is for assistive technology only (a search box beside its own button). */
  readonly hideLabel?: boolean;
  readonly className?: string;
  readonly children: (control: ControlProps) => React.ReactNode;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  // The error a person has moved away from once (announced already): described from then on.
  const [leftWith, setLeftWith] = useState<string | null>(null);
  // A refusal cleared (the form sends again) forgets it: the same words coming back are a new
  // refusal, said once by the form's live region — never described at once as well (review R6-B
  // L-1).
  const [errorSeen, setErrorSeen] = useState(error);
  if (errorSeen !== error) {
    setErrorSeen(error);
    if (!error && leftWith !== null) setLeftWith(null);
  }
  const describeError = Boolean(error) && (announce || leftWith === error);
  // The error before the help (review R3-B N-8); not described while the form announces it.
  const described = [describeError ? errorId : null, help ? helpId : null].filter(
    Boolean
  );
  return (
    <div
      className={`flex min-w-0 flex-col gap-1 ${className}`}
      onBlur={() => {
        if (error && !announce) setLeftWith(error);
      }}
    >
      <label
        htmlFor={id}
        className={hideLabel ? "sr-only" : `text-xs font-medium ${TEXT.quiet}`}
      >
        {label}
      </label>
      {children({
        id,
        ...(described.length ? { "aria-describedby": described.join(" ") } : {}),
        ...(error ? { "aria-invalid": true as const } : {}),
        ...(error && !announce ? { "aria-errormessage": errorMessage } : {}),
      })}
      {help ? (
        <p id={helpId} className={`text-xs ${TEXT.faint}`}>
          {help}
        </p>
      ) : null}
      {error ? (
        <p
          id={errorId}
          {...(announce ? { role: "alert" } : {})}
          className="text-xs text-red-300"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TextInput({ className = "", ...props }: React.ComponentProps<"input">) {
  return <input type="text" {...props} className={`${CONTROL} ${className}`} />;
}

export function Select({ className = "", ...props }: React.ComponentProps<"select">) {
  return <select {...props} className={`${CONTROL} ${className}`} />;
}

export function TextArea({ className = "", ...props }: React.ComponentProps<"textarea">) {
  return <textarea rows={3} {...props} className={`${CONTROL} ${className}`} />;
}

/** A checkbox with its label beside it (the label is the click target). */
export function Checkbox({
  label,
  className = "",
  ...props
}: Omit<React.ComponentProps<"input">, "type"> & {
  readonly label: React.ReactNode;
}) {
  return (
    <label className={`flex min-w-0 cursor-pointer items-start gap-3 ${className}`}>
      <input
        type="checkbox"
        {...props}
        className={`mt-0.5 h-4 w-4 shrink-0 rounded border-gray-500 ${FOCUS_RING}`}
      />
      <span className="min-w-0 flex-1">{label}</span>
    </label>
  );
}

/**
 * Why a form cannot be sent when no one field is at fault (nothing changed; a choice among
 * checkboxes): announced as it appears, beside the form's buttons (TASK-220).
 */
export function FormProblem({ problem }: { readonly problem?: string | null }) {
  return problem ? (
    <p role="alert" data-form-problem="true" className="text-xs text-red-300">
      {problem}
    </p>
  ) : null;
}
