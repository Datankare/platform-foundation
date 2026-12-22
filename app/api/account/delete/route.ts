/**
 * app/api/account/delete/route.ts — The signed-in user erases their own account (GDPR
 * Article 17; audit X-15), after typing its address and proving they are present (TASK-232)
 *
 * POST { confirm, password?, currentCode? }. Requires `can_delete_account`. Checked in order, the
 * first that fails answering and nothing changed by any refusal: the global rate limit (per
 * address), a signed-in user, the deletion's own limit (DEFAULT_RULES.ACCOUNT_DELETE by the
 * identity's subject, ten an hour: address typos and requests are counted here, never in the
 * credential bucket — review R2-B L-7), the account stored, the permission, the body (any other
 * key refused), then the typed confirmation — `confirm` is the account's own address as the
 * session shows it (compared as stored: surrounding spaces and ASCII case ignored, nothing else),
 * or exactly the word ACCOUNT_DELETION_WORD (`DELETE`) for an account that has no address
 * (`account.delete_confirm_mismatch` otherwise; the word is refused for an account that has one).
 * The typed address guards against a slip and a wrong account; it is no proof — whoever holds
 * the session can read the address. The proof is the step-up below. Then the two-approver floor
 * (platform/admin/erasure-approvers.ts; the owner's decision of 2026-11-21): an account whose going
 * would leave its tenant fewer than two people who can approve an erasure is refused before any
 * proof (`account.delete_last_approver`, 409, with how many would remain) — a single sign-on
 * request is recorded all the same, marked for a hand-over (202 `handover: true`). The erasure
 * decides again under the floor's lock where it closes the account.
 * Then the path is chosen by how the session signed in, never by the body:
 *
 *   with a password   the credential bucket every step-up shares (DEFAULT_RULES.AUTH_LOGIN by the
 *                     identity's subject, as the MFA routes and the agent consent: ten tries in 15
 *                     minutes — reviews A-3, A-4), counted only here, just before the provider is
 *                     asked; then a fresh step-up (platform/auth/mfa-routes.ts confirmStepUp): the
 *                     password, and the current code when a second factor is enrolled — the
 *                     identity provider checks both in a fresh sign-in challenge, and refuses a
 *                     missing code when one is enrolled (so no session claim decides it). A missing
 *                     proof is auth.step_up_required; a wrong one the provider's code, recorded as
 *                     a failed sign-in (`purpose: account_delete`). Then the account is erased at
 *                     once: recorded first, the profile anonymised and the account closed (it can
 *                     no longer sign in or be re-created from the same identity; a banned address
 *                     keeps its ban, A-11), every app module's soft delete run, and — in the same
 *                     call (eraseAccount, TASK-231: one stage, no retention period) — every
 *                     platform table that holds the user's data purged (platform/auth/user-data.ts)
 *                     and its mentions in other tenants erased; a step that cannot finish now is
 *                     resumed by the job at its next tick. The
 *                     sign-in identity is deleted by the erasure itself, with the provider's
 *                     administrative credentials (TASK-193), and the session cookies cleared. Every
 *                     session that did not sign in through a provider takes this path — one moved
 *                     from before server-side sessions (`migrated`) too: a single sign-on account
 *                     there has no password, so it is refused (no password: auth.step_up_required;
 *                     any password: the provider's auth.step_up_unavailable) and nothing changes —
 *                     the dialog tells it to sign in again through its provider, which gives it a
 *                     single sign-on session.
 *   single sign-on    no proof of presence can be checked here (the provider's own session may
 *                     answer for the person; review CC2-1), so nothing is deleted: the request is
 *                     recorded (audit action `account_deletion_requested`, migration 077), and
 *                     the answer is 202 `{ requested: true }`. Every request is recorded; the
 *                     first in 24 hours is also alerted (`account.deletion_requested`) — one
 *                     transaction, serialised per account (platform/auth/deletion-request.ts,
 *                     reviews A-8, R2-B L-1, R2-A N-5). Staff confirm it with the person at the
 *                     address of record and erase the account through the admin erasure, which a
 *                     second administrator approves (docs/runbooks/accounts.md). A request whose
 *                     record cannot be written is not made: 503 (service "audit"), logged.
 *
 * An erasure that did not complete answers 503 and says so; one whose identity is not deleted yet
 * answers 200 with `identityDeleted: false` (the account is closed either way, the identity can
 * no longer reach it, and the job retries its deletion until done).
 */

import { NextRequest, NextResponse } from "next/server";
import { requireActor, requirePermission } from "@/platform/auth/middleware";
import { storeOwnAccount } from "@/platform/auth/own-account";
import { eraseAccount, type SoftDeleteResult } from "@/platform/auth/gdpr-deletion";
import { confirmStepUp } from "@/platform/auth/mfa-routes";
import { storedEmail } from "@/platform/auth/user-provisioning";
import { recordDeletionRequest } from "@/platform/auth/deletion-request";
import { ACCOUNT_DELETION_WORD } from "@/platform/auth/account-deletion-word";
import { floorParams, previewApproverFloor } from "@/platform/admin/erasure-approvers";
import { raiseAlert } from "@/platform/observability/alert";
import { hasDatabase, withTenantTx } from "@/platform/data";
import { clearSessionCookies } from "@/platform/auth/auth-response";
import { apiError, readJsonBody, type InputSchemaNode } from "@/platform/errors";
import { DEFAULT_RULES, enforceRateLimit } from "@/platform/rate-limit";
import { tenantRoute } from "@/platform/tenancy/route";
import { logger } from "@/lib/logger";
import type { ResponseSchema } from "@/platform/errors/response-schema";

/** The body this route reads (TASK-203, N-31): read against its schema — any other key refused. */
const DELETE_BODY_SCHEMA: InputSchemaNode = {
  type: "object",
  properties: {
    confirm: { type: "string" },
    password: { type: "string" },
    currentCode: { type: "string" },
  },
};

/**
 * Whether `typed` confirms the deletion of the account whose address is `address` (TASK-232,
 * C7): the address compared as it is stored (storedEmail on both sides — the same address the
 * session shows), or ACCOUNT_DELETION_WORD for an account with no address. Never the word for an
 * account that has one.
 */
function confirmsAccount(typed: unknown, address: string | undefined): boolean {
  if (typeof typed !== "string") return false;
  const own = storedEmail(address ?? "");
  return own === "" ? typed === ACCOUNT_DELETION_WORD : storedEmail(typed) === own;
}

/** The answer to a deletion request: 202, never cached. */
function requested(handover = false): NextResponse {
  const response = NextResponse.json(
    handover ? { requested: true, handover: true } : { requested: true },
    { status: 202 }
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/**
 * A single sign-on account's deletion, asked for (TASK-232, review CC2-2): recorded, and alerted
 * when it is the first in the alert window; nothing else changed. No record, no request: 503. An
 * approver whose erasure must wait for a hand-over (`handover`): recorded and always alerted all
 * the same, and told so (review R3-B L-3).
 */
async function requestDeletion(
  request: NextRequest,
  accountId: string,
  handover: boolean
): Promise<NextResponse> {
  let alert: boolean;
  try {
    ({ alert } = await recordDeletionRequest(accountId, { handover }));
  } catch (err) {
    logger.error(
      "Deletion request not recorded: its record could not be read or written",
      {
        userId: accountId,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        route: "app/api/account/delete",
      }
    );
    return apiError("service.unavailable", { params: { service: "audit" }, request });
  }
  if (!alert) return requested(handover);
  raiseAlert({
    name: "account.deletion_requested",
    message: handover
      ? "A person who approves erasures, signing in through single sign-on, asked for their account to be deleted. Give the permission to approve erasures, by a role or an entitlement with no end date, to enough others first (two when no one else holds it; one that expires is not counted), then confirm it with them at the address of record and erase the account through the admin erasure (docs/runbooks/accounts.md)."
      : "A person who signs in through single sign-on asked for their account to be deleted. Confirm it with them at the address of record, then erase the account through the admin erasure (docs/runbooks/accounts.md).",
    tags: { accountId, ...(handover ? { handover: "true" } : {}) },
  });
  return requested(handover);
}

const POST_RESPONSE: ResponseSchema = {
  type: "object",
  properties: {
    identityDeleted: {
      type: "boolean",
    },
    requested: {
      type: "boolean",
    },
    handover: {
      type: "boolean",
    },
    success: {
      type: "boolean",
    },
  },
};

export const POST = tenantRoute(async function POST(request: NextRequest) {
  const limited = await enforceRateLimit(request, DEFAULT_RULES.API_GLOBAL);
  if (limited) return limited;
  const guard = await requireActor(request, { allowGuests: false, privileged: true });
  if (guard.error) return guard.error;
  if (guard.actor.kind !== "user") return apiError("auth.sign_in_required", { request });
  const { actor, session } = guard;
  // The deletion's own limit, by the identity's subject, before the body is read: typos and
  // requests are counted here, never in the credential bucket (review R2-B L-7).
  const perAccount = await enforceRateLimit(request, DEFAULT_RULES.ACCOUNT_DELETE, {
    actorId: actor.user.sub,
  });
  if (perAccount) return perAccount;
  // An account reaches its own data before any guarded request has stored it (TASK-225: the
  // account page can be the first page after sign-up): its row is made here, as a guarded
  // request makes it (TASK-117), so its permission is its role's — never "no permission" for an
  // account not yet stored. An erased identity stays erased; a store that cannot answer refuses.
  const own = await storeOwnAccount(actor.user);
  if (own === "erased") return apiError("account.not_found", { request });
  if (own === "unavailable") return apiError("account.not_provisioned", { request });
  const permitted = await requirePermission(actor.user.sub, "can_delete_account");
  if (permitted.error) return permitted.error;

  const read = await readJsonBody(request, DELETE_BODY_SCHEMA);
  if (!read.ok) return read.response;
  if (!confirmsAccount(read.body.confirm, actor.user.email)) {
    return apiError("account.delete_confirm_mismatch", { request });
  }
  // The two-approver floor (platform/admin/erasure-approvers.ts): read here, before any proof is
  // asked — a password session is told at once; a single sign-on request is recorded all the same
  // and waits for a hand-over (review R3-B L-3). The decision itself is the erasure's, under the
  // floor's lock, where the account is closed (eraseAccount).
  let floor: ReturnType<typeof floorParams> | null = null;
  if (hasDatabase()) {
    try {
      const refused = await withTenantTx((tx) =>
        previewApproverFloor(tx, [actor.id, actor.user.sub])
      );
      floor = refused ? floorParams(refused) : null;
    } catch (err) {
      logger.error(
        "Account deletion refused: who could approve an erasure could not be read",
        {
          userId: actor.id,
          error: err instanceof Error ? err.name : "error",
          route: "app/api/account/delete",
        }
      );
      return apiError("service.unavailable", {
        params: { service: "accounts" },
        request,
      });
    }
  }
  // The path is the session's, never the body's (review C1).
  if (session.method === "sso") return requestDeletion(request, actor.id, floor !== null);
  if (floor) return apiError("account.delete_last_approver", { params: floor, request });
  // The credential bucket every step-up shares, by the identity's subject (reviews A-3, A-4):
  // guesses here and at the MFA routes are counted together, and only a request that goes on to
  // the provider spends it — never an export, a typo or a request (review R2-B L-7).
  const credential = await enforceRateLimit(request, DEFAULT_RULES.AUTH_LOGIN, {
    actorId: actor.user.sub,
  });
  if (credential) return credential;
  // The person is present now: their password, and the current code when a second factor is
  // enrolled — the provider refuses a missing one (review C4), so no session claim decides it.
  const steppedUp = await confirmStepUp({
    request,
    caller: { sub: actor.user.sub },
    purpose: "account_delete",
    password: read.body.password,
    currentCode: read.body.currentCode,
    allowPasswordOnly: true,
  });
  if (!steppedUp.ok) return steppedUp.response;

  // One call: closed, purged and its mentions erased (TASK-231); what it cannot finish now, the job
  // resumes. The answer is the close's: the account is gone for the person once it is closed.
  const erasure = await eraseAccount(actor.id, actor.id);
  const erased: SoftDeleteResult = erasure.closed ?? {
    success: erasure.recorded,
    errors: [],
  };
  // Refused at the floor in the erasure itself (another approver went first): an expected answer,
  // not an error — nothing was erased or recorded (review R3-A Nit-2).
  if (erased.floor) {
    logger.info("Account deletion refused at the two-approver floor", {
      userId: actor.id,
      left: erased.floor.left,
      route: "app/api/account/delete",
    });
    return apiError("account.delete_last_approver", { params: erased.floor, request });
  }
  if (!erased.success) {
    logger.error("Account erasure did not complete", {
      userId: actor.id,
      errors: erased.errors,
      route: "app/api/account/delete",
    });
    if (erased.errors.some((e) => e.startsWith("users: no such user"))) {
      return apiError("account.not_found", { request });
    }
    return apiError("service.unavailable", {
      params: {
        service: erased.errors.includes("audit unavailable") ? "audit" : "accounts",
      },
      request,
    });
  }

  // The sign-in identity was deleted by the erasure itself, with the provider's administrative
  // credentials (TASK-193, audit B-8/D-9) — the same step an admin or retention erasure runs; one
  // not deleted yet is recorded on the erasure and retried by the gdpr.retention-purge job until
  // it is (before, this route tried once with the user's token and only logged a failure).
  const identityDeleted = !(erased.externalPending ?? []).includes("identity-provider");
  if (!identityDeleted) {
    logger.error(
      "Account erased; its sign-in identity is not deleted yet (retried by the job)",
      {
        userId: actor.id,
        route: "app/api/account/delete",
      }
    );
  }

  const response = NextResponse.json({ success: true, identityDeleted });
  clearSessionCookies(response);
  response.headers.set("Cache-Control", "no-store");
  return response;
}, POST_RESPONSE);
