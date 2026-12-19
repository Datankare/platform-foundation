"use client";

/**
 * components/account/DeleteAccount.tsx — deleting your own account, from the account page's
 * "Your data" (TASK-225, E-126; TASK-232 and its review round 2)
 *
 * Asked first, in red: it cannot be undone; what happens — closed at once, every device signed out,
 * the data erased after the retention period. The person types the email address they sign in with
 * (the field starts empty and the dialog does not show the address to copy from; the word
 * ACCOUNT_DELETION_WORD for an account with no address, put into the translated label as a value —
 * review R2-B N-5) and proves they are present: their password, and the code from their
 * authenticator app when two-step verification is on or not known — the server checks both with the
 * identity provider (POST /api/account/delete).
 *
 * What the dialog asks for is fixed when it opens (review B-11), from how the account signs in
 * (`signIn`, the account page's one read of GET /api/account/security, kept current when two-step
 * verification is turned on or off — reviews A-1, B-2):
 *
 *   password      address, password, and the code unless two-step verification is known off.
 *                 A server that still asks for a code shows the code field (the page's state was
 *                 old).
 *   single sign-on address only: it cannot prove itself here (review CC2-1), so "Request deletion"
 *                 records a request staff answer by email first (an account with no address is
 *                 told before it sends that it must contact support — review R2-B L-3);
 *                 afterwards the section says it was asked, not the button again (review A-8).
 *   not known     the read failed: password and code, and a line saying that a person who signs
 *                 in through a provider leaves the password empty (the server then records a
 *                 request). While the read is under way the button waits, saying so.
 *
 * A refusal keeps the dialog open and is said inside it (review A-15, B-1), next to the field at
 * fault where there is one (B-12): a mismatch at the address; a missing proof at the password —
 * with the way on for a provider-only account that has no password (R2-B L-4) — or at the code
 * field when that field was hidden and the server asked for it (R2-A N-8, R2-B N-3); a
 * provider-only account told to sign in again through its provider (A-10, B-3). Focus goes there,
 * and the message is read once, with the control or the line focused (R2-B N-4). A refusal that
 * ends the session (sign in again, the account gone) closes the dialog and is said by the shared
 * refusal. The fields are a form: Enter in a field sends (B-13), and so does a password manager's
 * fill-and-submit (R2-A N-10). Nothing is kept in the browser's storage.
 *
 * @module components/account
 */

import React, { useEffect, useId, useRef, useState } from "react";
import { renderMessage, type MessageValues } from "@/platform/errors/messages";
import { adminCall } from "@/components/admin/ui/admin-call";
import { ConfirmDialog } from "@/components/admin/ui/ConfirmDialog";
import { Field, TextInput } from "@/components/admin/ui/Field";
import {
  outcome,
  refusedOutcome,
  type OutcomeEntry,
} from "@/components/admin/ui/Outcome";
import type { Refusal } from "@/platform/errors/refusal";
import { ACCOUNT_DELETION_WORD } from "@/platform/auth/account-deletion-word";
import { BUTTON, TEXT } from "@/components/admin/ui/tokens";

const t = (key: string, values?: MessageValues) =>
  renderMessage(`screens.account.data.${key}`, values);

/** How the account page learns the account is gone: whether its sign-in identity is too. */
export interface Deleted {
  readonly identityDeleted: boolean;
}

/** How the account signs in, as the account page read it (GET /api/account/security). */
export interface DeletionSignIn {
  readonly signInMethod: "password" | "sso";
  /** null: the provider did not say — the code field is shown. */
  readonly mfaEnabled: boolean | null;
}

/** The page's read: still under way, not readable (null), or what it said. */
export type DeletionSignInRead = DeletionSignIn | "loading" | null;

/** Refusals said inside the dialog in the refusal's own words; any other kind ends the try. */
const SAID_IN_DIALOG = new Set(["message", "retry-after", "service-unavailable"]);

const TOTP_DIGITS = /\D/g;

/** Whether the account has an address to type (the server's test: storedEmail of it is empty). */
export const hasAddress = (email: string) => email.trim() !== "";

type Mode = "password" | "sso" | "unknown";
type Problem = {
  readonly at: "address" | "password" | "code" | "dialog";
  readonly text: string;
};

export default function DeleteAccount({
  email,
  signIn,
  say,
  onDeleted,
}: {
  readonly email: string;
  readonly signIn: DeletionSignInRead;
  readonly say: (entry: OutcomeEntry) => void;
  readonly onDeleted: (deleted: Deleted) => void;
}) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [askCode, setAskCode] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // The dialog's one polite live region: the field at fault's aria-errormessage (round 10b).
  const liveId = useId();
  const [deleting, setDeleting] = useState(false);
  const [requested, setRequested] = useState(false);
  const requestedLine = useRef<HTMLParagraphElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const alertLine = useRef<HTMLParagraphElement>(null);
  // One send at a time, also when two arrive before the page re-renders (Enter, then a click).
  const sending = useRef(false);

  const withAddress = hasAddress(email);
  const showsCode = mode !== null && mode !== "sso" && askCode;

  const open = () => {
    if (signIn === "loading") return;
    const next: Mode = signIn === null ? "unknown" : signIn.signInMethod;
    setMode(next);
    // The code unless two-step verification is known to be off (review C4).
    setAskCode(next !== "sso" && (signIn === null || signIn.mfaEnabled !== false));
  };

  const close = () => {
    setMode(null);
    setTyped("");
    setPassword("");
    setCode("");
    setProblem(null);
  };

  /** A refusal, said inside the dialog, focus taken to where it is said. */
  const refuse = (refusal: Refusal) => {
    let next: Problem;
    if (refusal.code === "account.delete_confirm_mismatch") {
      next = { at: "address", text: refusal.message };
    } else if (refusal.code === "auth.step_up_required" && mode !== "sso") {
      // Its catalogue words are about two-step verification; here it is the deletion's proof.
      // The server asked for a code the page did not show: the page's state was old (A-1, B-2) —
      // with a password given, the code is what is missing, so it is said at the code field
      // just shown (R2-A N-8, R2-B N-3).
      const codeNewlyShown = !askCode;
      setAskCode(true);
      next =
        codeNewlyShown && password !== ""
          ? { at: "code", text: t("delete_code_required") }
          : { at: "password", text: t("delete_step_up_required") };
    } else if (refusal.code === "auth.step_up_unavailable") {
      next = { at: "dialog", text: t("delete_sign_in_with_provider") };
    } else if (SAID_IN_DIALOG.has(refusal.kind)) {
      next = { at: "dialog", text: refusal.message };
    } else {
      // The session or the account is gone: said by the shared refusal, with its way on.
      close();
      say(refusedOutcome(refusal, { action: t("delete") }));
      return;
    }
    setProblem(next);
  };

  // Focus goes to where a refusal is said — after the render that shows it, when the fields are
  // enabled again (a disabled field cannot take focus; the button that was pressed lost it while
  // the request was under way).
  useEffect(() => {
    if (!problem || deleting) return;
    const target =
      problem.at === "address"
        ? addressInput.current
        : problem.at === "password"
          ? (passwordInput.current ?? alertLine.current)
          : problem.at === "code"
            ? (codeInput.current ?? alertLine.current)
            : alertLine.current;
    target?.focus();
  }, [problem, deleting]);

  // After a request the dialog and its opener are gone: focus goes to the line that says it was
  // asked, never to the page's start (review R3-B N-7).
  useEffect(() => {
    if (requested) requestedLine.current?.focus();
  }, [requested]);

  const send = async () => {
    if (sending.current || mode === null) return;
    sending.current = true;
    // The last refusal leaves the live region, so the next one — the same words too — is a new
    // node, announced once (review R3-B L-4).
    setProblem(null);
    setDeleting(true);
    const answer = await adminCall("/api/account/delete", {
      method: "POST",
      json:
        mode === "sso"
          ? { confirm: typed }
          : {
              confirm: typed,
              ...(password ? { password } : {}),
              ...(code ? { currentCode: code } : {}),
            },
    });
    setDeleting(false);
    sending.current = false;
    if (!answer.ok) {
      refuse(answer.refusal);
      return;
    }
    if (answer.body.requested === true) {
      close();
      setRequested(true);
      say(
        outcome(
          "applied",
          answer.body.handover === true
            ? t("delete_requested_handover")
            : withAddress
              ? t("delete_requested", { email })
              : t("delete_requested_no_address")
        )
      );
      return;
    }
    onDeleted({ identityDeleted: answer.body.identityDeleted !== false });
  };

  /** A password manager's fill-and-submit, or any submit of the fields (review R2-A N-10). */
  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void send();
  };

  /** Enter in a field sends, as a form would (review B-13). */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
      e.preventDefault();
      void send();
    }
  };

  const errorAt = (at: Problem["at"]) => (problem?.at === at ? problem.text : null);

  if (requested) {
    return (
      <p ref={requestedLine} tabIndex={-1} className={`text-sm ${TEXT.quiet}`}>
        {t("delete_requested_already")}
      </p>
    );
  }

  if (mode === null) {
    return (
      <div className="space-y-2">
        <button
          ref={opener}
          type="button"
          onClick={open}
          disabled={signIn === "loading"}
          className={BUTTON.danger}
        >
          {t("delete")}
        </button>
        {signIn === "loading" && (
          <p role="status" className={`text-sm ${TEXT.faint}`}>
            {t("delete_checking")}
          </p>
        )}
      </div>
    );
  }

  const sso = mode === "sso";
  return (
    <ConfirmDialog
      id={sso ? "account.delete_request" : "account.delete"}
      risk={sso ? "consequential" : "irreversible"}
      title={sso ? t("delete_request_title") : t("delete_confirm_title")}
      consequence={
        sso
          ? withAddress
            ? t("delete_operator_explained")
            : t("delete_operator_explained_no_address")
          : t("delete_consequence")
      }
      confirmLabel={sso ? t("delete_request") : t("delete_confirm")}
      busy={deleting}
      returnFocus={opener}
      onConfirm={() => void send()}
      onCancel={close}
      fields={
        <form className="space-y-3" onKeyDown={onKeyDown} onSubmit={onSubmit} noValidate>
          {mode === "unknown" && (
            <p className={`text-sm ${TEXT.quiet}`}>{t("delete_method_unknown")}</p>
          )}
          <Field
            label={
              withAddress
                ? t("delete_type_address")
                : t("delete_type_word", { word: ACCOUNT_DELETION_WORD })
            }
            error={errorAt("address")}
            announce={false}
            errorMessage={liveId}
          >
            {(control) => (
              <TextInput
                {...control}
                ref={addressInput}
                {...(withAddress ? { inputMode: "email" as const } : {})}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={typed}
                disabled={deleting}
                onChange={(e) => {
                  setTyped(e.target.value);
                  setProblem(null);
                }}
              />
            )}
          </Field>
          {!sso && (
            <Field
              label={t("delete_password")}
              error={errorAt("password")}
              announce={false}
              errorMessage={liveId}
            >
              {(control) => (
                <TextInput
                  {...control}
                  ref={passwordInput}
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  disabled={deleting}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setProblem(null);
                  }}
                />
              )}
            </Field>
          )}
          {showsCode && (
            <Field
              label={t("delete_code")}
              help={t("delete_code_help")}
              error={errorAt("code")}
              announce={false}
              errorMessage={liveId}
            >
              {(control) => (
                <TextInput
                  {...control}
                  ref={codeInput}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  disabled={deleting}
                  onChange={(e) => {
                    setCode(e.target.value.replace(TOTP_DIGITS, "").slice(0, 6));
                    setProblem(null);
                  }}
                />
              )}
            </Field>
          )}
          {problem?.at === "dialog" ? (
            // Focused when it appears (the effect above), so read once: no role="alert" (R2-B N-4).
            <p
              ref={alertLine}
              tabIndex={-1}
              data-delete-problem="true"
              className="text-xs text-red-300"
            >
              {problem.text}
            </p>
          ) : null}
          {/* A refusal at a field, said once whatever the reader's hints (review R3-B L-4); this region
              is the field's aria-errormessage (not its description), so the message a reader is
              pointed to is the one it was told (axe's aria-valid-attr-value; round 10b). */}
          <div id={liveId} aria-live="polite" className="sr-only" data-delete-live="true">
            {problem && problem.at !== "dialog" ? <span>{problem.text}</span> : null}
          </div>
          {/* The form's own submit, for a password manager's fill-and-submit; the dialog's button sends. */}
          <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
        </form>
      }
    />
  );
}
