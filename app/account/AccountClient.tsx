/**
 * app/account/AccountClient.tsx — the signed-in person's one account page (TASK-210, TASK-225)
 *
 * Everything about the account, in sections, in the app's frame (components/app/ui/AppShell.tsx):
 *
 *   the app's own        a consumer's sections (platform/modules/app-account.tsx — Playform's
 *                        profile, SF-app-073: it had a page of its own, with its own header and
 *                        no way between the two)
 *   Sign-in and security change the password; two-step verification on or off (E-126)
 *   Your data            a copy of it; deleting the account (E-126) — the dialog asks for what
 *                        the account can prove itself with (TASK-232): how it signs in and
 *                        whether two-step verification is on. The page reads it once from
 *                        GET /api/account/security and hands the same read to "Sign-in and
 *                        security" and to the deletion, read again when two-step verification
 *                        changes (review A-1, A-2, B-2, B-10; tested in
 *                        __tests__/account-security-reread.test.tsx, review R2 M-2/N-1) — only
 *                        the latest read is shown (R2-A N-11); not readable, the dialog asks for
 *                        a password and a code, and the server decides.
 *   Decisions            the decisions about the person's content, and their appeals (TASK-210)
 *   Signed-in devices    sign out everywhere (ADR-057 D6)
 *
 * "On this page" links to each. A guest has no account: told so, with sign-in. Signed out: to
 * sign-in and back here (the shell, E-113). A deleted account: the page says what was done, and
 * nothing of the account is shown again.
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/platform/auth/context";
import { renderMessage, type MessageValues } from "@/platform/errors/messages";
import { signInPath } from "@/platform/auth/return-path";
import { AppShell } from "@/components/app/ui/AppShell";
import { BUTTON, SURFACE, TEXT } from "@/components/admin/ui/tokens";
import AppAccountSections, { APP_ACCOUNT_SECTIONS } from "@/platform/modules/app-account";
import ModerationDecisions from "@/components/account/ModerationDecisions";
import SignOutEverywhere from "@/components/account/SignOutEverywhere";
import SignInSecurity, {
  readSecurity,
  type Read,
} from "@/components/account/SignInSecurity";
import YourData, {
  type Deleted,
  type DeletionSignInRead,
} from "@/components/account/YourData";

/** This screen's text, from the message catalog (ADR-051 D4). */
const t = (key: string, values?: MessageValues) =>
  renderMessage(`screens.account.${key}`, values);

/** The platform's sections, in order: their anchors and their catalogue titles. */
export const ACCOUNT_SECTIONS: readonly { readonly id: string; readonly key: string }[] =
  [
    { id: "security", key: "security.title" },
    { id: "data", key: "data.title" },
    { id: "decisions", key: "decisions.title" },
    { id: "sessions", key: "sessions.title" },
  ];

const SECTION = `${SURFACE.panel} scroll-mt-4 p-4 sm:p-6`;

function Section({
  id,
  title,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`account-${id}`} className={SECTION}>
      <h2 id={`account-${id}`} className="mb-3 text-lg font-semibold text-white">
        {title}
      </h2>
      {children}
    </section>
  );
}

function AccountDeleted({ deleted }: { readonly deleted: Deleted }) {
  return (
    <section aria-labelledby="account-deleted" className={`${SECTION} space-y-3`}>
      <h2 id="account-deleted" className="text-lg font-semibold text-white">
        {t("data.deleted_title")}
      </h2>
      <p role="status" className={`text-sm ${TEXT.quiet}`}>
        {t("data.deleted_body")}
      </p>
      {!deleted.identityDeleted && (
        <p className={`text-sm ${TEXT.quiet}`}>{t("data.deleted_identity_pending")}</p>
      )}
      {/* A full navigation: the session's cookies were cleared by the server. */}
      <a href="/auth" className={BUTTON.primary}>
        {t("data.deleted_leave")}
      </a>
    </section>
  );
}

export default function AccountClient() {
  const { user, isGuest } = useAuth();
  const [deleted, setDeleted] = useState<Deleted | null>(null);
  const [security, setSecurity] = useState<Read>({ kind: "loading" });

  // How the account signs in: read once for a signed-in account (a guest has none; signed out,
  // the shell sends the person to sign-in), shared by both sections, read again on a change.
  const hasAccount = Boolean(user) && !isGuest;
  // Each read is numbered; an answer is shown only while its read is the latest, so two reads that
  // answer out of order (a quick second change, a change during the first read) never leave the
  // older answer on screen (review R2-A N-11, R2-B N-6). The first read is also dropped once the
  // page stops showing an account; a reload's answer that comes after the page is gone sets state
  // nothing shows (React ignores it) — no guard claims more (review R3-A Nit-7).
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    setSecurity({ kind: "loading" });
    const read = await readSecurity();
    if (mine === latest.current) setSecurity(read);
  }, []);
  useEffect(() => {
    if (!hasAccount) return;
    let current = true;
    const mine = ++latest.current;
    void readSecurity().then((read) => {
      if (current && mine === latest.current) setSecurity(read);
    });
    return () => {
      current = false;
    };
  }, [hasAccount]);
  const signIn: DeletionSignInRead =
    security.kind === "ready"
      ? security.state
      : security.kind === "loading"
        ? "loading"
        : null;

  const links = [
    ...APP_ACCOUNT_SECTIONS.map((s) => ({ id: s.id, title: s.title })),
    ...ACCOUNT_SECTIONS.map((s) => ({ id: s.id, title: t(s.key) })),
  ];

  return (
    <AppShell>
      <h1 className="mb-6 text-2xl font-bold text-white">{t("title")}</h1>
      {deleted ? (
        <AccountDeleted deleted={deleted} />
      ) : isGuest ? (
        <section className={SECTION}>
          <p className="text-sm text-gray-300">{t("guest")}</p>
          <a href={signInPath("/account")} className={`${BUTTON.link} mt-3 inline-block`}>
            {t("sign_in")}
          </a>
        </section>
      ) : (
        <div className="space-y-6">
          <nav aria-label={t("on_this_page")}>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {links.map((l) => (
                <li key={l.id}>
                  <a href={`#${l.id}`} className={BUTTON.link}>
                    {l.title}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <AppAccountSections />
          <Section id="security" title={t("security.title")}>
            <SignInSecurity read={security} onReload={() => void reload()} />
          </Section>
          <Section id="data" title={t("data.title")}>
            <YourData email={user?.email ?? ""} signIn={signIn} onDeleted={setDeleted} />
          </Section>
          <Section id="decisions" title={t("decisions.title")}>
            <ModerationDecisions />
          </Section>
          <Section id="sessions" title={t("sessions.title")}>
            <SignOutEverywhere />
          </Section>
        </div>
      )}
    </AppShell>
  );
}
