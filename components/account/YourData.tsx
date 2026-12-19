"use client";

/**
 * components/account/YourData.tsx — a copy of your data, and deleting your account, from the
 * account page (TASK-225, E-126; GDPR Articles 15 and 17)
 *
 * The routes existed (GET /api/account/export, POST /api/account/delete — audit X-15) but no
 * screen called either: a person could not get their data or erase their account by using the
 * product. Here, through those routes and nothing else — the erasure is the platform's one
 * governed path (platform/auth/gdpr-deletion.ts: recorded first, the account closed, every
 * module's data, the sign-in identity, then the purge after the retention period); no shortcut is
 * added and no check skipped:
 *
 *   Download a copy   the export, fetched through the call path (the cookie session) and saved
 *                     by the browser only when it arrived whole (components/admin/ui/download.ts)
 *                     — a refusal (too large, the limit of ten an hour, a store that could not
 *                     be read) is said in its own words, and nothing is saved. The route answers
 *                     all or nothing: a part is never offered as the whole.
 *   Delete account    asked first, in red, with the address typed and a fresh proof — or, for
 *                     an account that signs in through a provider, a request staff answer
 *                     (components/account/DeleteAccount.tsx, TASK-232).
 *
 * Nothing is kept in the browser's storage; the file is handed to the browser to save and the
 * page keeps nothing of it.
 *
 * @module components/account
 */

import React, { useCallback, useState } from "react";
import { renderMessage, type MessageValues } from "@/platform/errors/messages";
import { adminDownload } from "@/components/admin/ui/download";
import {
  OutcomeList,
  outcome,
  refusedOutcome,
  type OutcomeEntry,
} from "@/components/admin/ui/Outcome";
import { BUTTON, TEXT } from "@/components/admin/ui/tokens";
import DeleteAccount, {
  type Deleted,
  type DeletionSignIn,
  type DeletionSignInRead,
} from "@/components/account/DeleteAccount";

export type { Deleted, DeletionSignIn, DeletionSignInRead };

const t = (key: string, values?: MessageValues) =>
  renderMessage(`screens.account.data.${key}`, values);

/** Whether an export arrived whole: the JSON document's last character is its closing brace. */
export function wholeExport(tail: string): boolean {
  return tail.trimEnd().endsWith("}");
}

export default function YourData({
  email,
  signIn = null,
  onDeleted,
}: {
  readonly email: string;
  /** How the account signs in (the account page's one read); null: not known. */
  readonly signIn?: DeletionSignInRead;
  readonly onDeleted: (deleted: Deleted) => void;
}) {
  const [outcomes, setOutcomes] = useState<OutcomeEntry[]>([]);
  const [exporting, setExporting] = useState(false);
  const say = useCallback(
    (entry: OutcomeEntry) => setOutcomes((list) => [...list, entry]),
    []
  );

  const download = async () => {
    setExporting(true);
    const result = await adminDownload("/api/account/export", "my-data.json", {
      whole: wholeExport,
    });
    setExporting(false);
    if (!result.ok) {
      say(refusedOutcome(result.refusal, { action: t("export") }));
      return;
    }
    say(outcome("applied", t("export_done", { file: result.filename })));
  };

  return (
    <div className="space-y-4">
      <OutcomeList
        outcomes={outcomes}
        label={t("results_label")}
        onDismiss={(id) => setOutcomes((list) => list.filter((o) => o.id !== id))}
      />
      <div className="space-y-3">
        <h3 className="text-base font-semibold text-white">{t("export_title")}</h3>
        <p className={`text-sm ${TEXT.quiet}`}>{t("export_explainer")}</p>
        <button
          type="button"
          onClick={() => void download()}
          disabled={exporting}
          className={BUTTON.quiet}
        >
          {exporting ? t("exporting") : t("export")}
        </button>
        {exporting && (
          <p role="status" className={`text-sm ${TEXT.faint}`}>
            {t("exporting_status")}
          </p>
        )}
      </div>
      <div className="space-y-3 border-t border-gray-800 pt-4">
        <h3 className="text-base font-semibold text-white">{t("delete_title")}</h3>
        <p className={`text-sm ${TEXT.quiet}`}>{t("delete_explainer")}</p>
        <DeleteAccount email={email} signIn={signIn} say={say} onDeleted={onDeleted} />
      </div>
    </div>
  );
}
