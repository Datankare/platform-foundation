/**
 * platform/auth/deletion-request.ts — a single sign-on account's request that it be deleted,
 * recorded (TASK-232; reviews A-8, B-5, R2-A N-5, R2-B L-1)
 *
 * A person who signs in through a provider cannot prove here that they are present, so their
 * "Delete my account" is a request staff answer (app/api/account/delete/route.ts,
 * docs/runbooks/accounts.md). The rule, and why:
 *
 *   Every request is recorded. The record (audit action `account_deletion_requested`, migration
 *   077) is the request: the audit log is the list staff work from and review every day, so no
 *   request is ever dropped — not a repeat after staff closed the case ("said no", "not
 *   confirmed"), and not one whose first alert was lost. How many there can be is bounded by the
 *   route's own limit (DEFAULT_RULES.ACCOUNT_DELETE: 10 an hour per account).
 *
 *   The alert is raised for the first request in DELETION_REQUEST_ALERT_HOURS only. The alert is
 *   a prompt to look, not the case: ten clicks raise one alert, not ten (review A-8's alert
 *   fatigue), and a repeat inside the window is still in the audit log the operator reads.
 *
 *   A request from an account that approves erasures, whose erasure must wait until another person
 *   has its permission (the two-approver floor, platform/admin/erasure-approvers.ts), is recorded
 *   all the same — a data subject's request is never refused for staffing — with `handover: true`,
 *   and always alerted: staff give the permission to a second person, then erase it (review R3-B
 *   L-3; docs/runbooks/accounts.md).
 *
 *   Check and record are one transaction, serialised per account by a transaction-scoped
 *   advisory lock: of two requests sent at once (two tabs, two devices, a script), exactly one is
 *   the first and alerts. Nothing to read or write, nothing recorded: the request is not made
 *   (the route answers 503 and logs it) — never a request taken without its record.
 *
 * @module platform/auth
 */

import { hasDatabase, withTenantTx } from "@/platform/data";
import { recordAudit } from "@/platform/auth/audit";

/** How long after a recorded request another one raises no alert of its own. */
export const DELETION_REQUEST_ALERT_HOURS = 24;

/**
 * The requests of account $1 recorded in the last $2 hours. Read by the route's record (below)
 * and by the database test against the replayed schema (__tests__/db/account-deletion-request).
 */
export const PRIOR_DELETION_REQUESTS_SQL = `select count(*)::int as n from audit_log
   where target_id = $1::uuid and action = 'account_deletion_requested'
     and created_at > now() - make_interval(hours => $2::int)`;

/** The advisory lock's key for one account's requests (two requests of one account wait). */
export const deletionRequestLockKey = (accountId: string) =>
  `account_deletion_request:${accountId.toLowerCase()}`;

/** What recording a request did: `alert` when it is the first in the alert window. */
export interface RecordedDeletionRequest {
  readonly alert: boolean;
}

/**
 * Record `accountId`'s request that it be deleted. Throws when it cannot be recorded (the lock,
 * the read or the audit write failed): no record, no request.
 */
export async function recordDeletionRequest(
  accountId: string,
  options: { readonly handover?: boolean } = {}
): Promise<RecordedDeletionRequest> {
  const entry = {
    action: "account_deletion_requested" as const,
    actorId: accountId,
    targetId: accountId,
    details: {
      via: "single_sign_on",
      ...(options.handover ? { handover: true } : {}),
    },
  };
  if (!hasDatabase()) {
    await recordAudit(entry);
    return { alert: true };
  }
  return withTenantTx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
      deletionRequestLockKey(accountId),
    ]);
    const prior = await tx.query<{ n: number }>(PRIOR_DELETION_REQUESTS_SQL, [
      accountId,
      DELETION_REQUEST_ALERT_HOURS,
    ]);
    // recordAudit joins this transaction: the record and the read commit together.
    await recordAudit(entry);
    return { alert: options.handover === true || Number(prior.rows[0]?.n ?? 0) === 0 };
  });
}
