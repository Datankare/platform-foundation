/**
 * platform/errors/registry.ts — The API error registry (ADR-051 D3, TASK-109)
 *
 * Every error the platform's API returns is one of these codes. Each code declares, once:
 *   - its HTTP status;
 *   - its parameters (returned in the body so any client can re-render the message in its own
 *     locale): `id` — an identifier returned verbatim, never translated (field, role, permission,
 *     provider, request id); `number`; `list` — a list of identifiers, formatted with the locale's
 *     list style when interpolated;
 *   - what the caller should do.
 * Its user-facing text is the catalog entry `errors.<code>` in messages/<locale>.json (ICU).
 *
 * A consuming app declares its own codes, `app.<area>.<name>`, in app-codes.ts (consumer-owned);
 * they are merged below, so every check and helper treats them like the platform's.
 *
 * A code, once shipped, is never repurposed — a changed meaning gets a new code. docs/API_ERRORS.md
 * is generated from this registry and the English catalog (see ./doc.ts); CI checks both agree.
 *
 * @module platform/errors
 */

import type { ErrorCodeSpec } from "@/platform/errors/spec";
import { APP_ERROR_CODES } from "@/platform/errors/app-codes";

export type {
  ErrorCodeSpec,
  ErrorParamKind,
  ErrorParamSpec,
} from "@/platform/errors/spec";

/** The platform's codes. A consuming app adds its own in app-codes.ts (ADR-051 D1). */
export const PLATFORM_ERROR_CODES = {
  "account.age_already_recorded": {
    status: 409,
    params: [],
    action:
      "The account's date of birth is already recorded and cannot be changed here; contact support to correct it.",
  },
  "account.age_unverified": {
    status: 403,
    params: [{ name: "feature", kind: "id" }],
    action:
      "Ask for the user's date of birth and send it once to POST /api/account/age, then retry.",
  },
  "account.consent_required": {
    status: 403,
    params: [{ name: "feature", kind: "id" }],
    action:
      "Explain that a parent or guardian must give consent before this feature can be used; do not retry.",
  },
  // TASK-232: the typed confirmation of an account's deletion is not the account's own address
  // (or `DELETE`, for an account with none). Nothing was deleted or recorded.
  "account.delete_confirm_mismatch": {
    status: 400,
    params: [],
    action:
      "Nothing was deleted: ask the person to type the address they sign in with (the word DELETE for an account with no address), then send it again.",
  },
  // TASK-232 (reviews R2-B L-8, R3): the account approves erasures, and its deletion would leave
  // its tenant fewer than two people who can (the two-approver floor, platform/admin/
  // erasure-approvers.ts). `left`: how many would remain; `counted`: tenant, or with_operators when
  // other tenants' operators are counted. Nothing was deleted.
  "account.delete_last_approver": {
    status: 409,
    params: [
      { name: "left", kind: "number" },
      { name: "counted", kind: "id" },
      { name: "workspace", kind: "id" },
    ],
    action:
      "Nothing was deleted: an erasure needs two different approvers. Ask the person to give the permission to approve erasures (admin_purge_user_data with the admin area), by a role or an entitlement with no end date — one that expires is not counted — to as many others as `left` falls short of two (two when it is 0), then delete the account. `workspace` says whether the workspace that would fall short is the person's own or another (an operator).",
  },
  "account.export_too_large": {
    status: 413,
    params: [{ name: "limit", kind: "number" }],
    action:
      "Explain that the account holds more data than one export can carry and that nothing was cut off; contact support for the full copy.",
  },
  // Review 15 L4: a verified identity whose account id (its subject) is held by an account bound
  // to another identity — typically the old subject of an account re-linked to a new identity
  // pool (TASK-174). Not retryable: waiting changes nothing (account.not_provisioned is retryable).
  "account.identity_conflict": {
    status: 403,
    params: [],
    action:
      "Do not retry: sign the user out and show sign-in; if it persists after signing in again, contact support.",
  },
  "account.not_found": {
    status: 403,
    params: [],
    action: "Show sign-in / contact support.",
  },
  "account.not_provisioned": {
    status: 503,
    params: [],
    action:
      "Retry shortly; the account's platform record could not be created. If it persists, contact support.",
  },
  "account.restricted": {
    status: 403,
    params: [
      { name: "feature", kind: "id" },
      { name: "status", kind: "id" },
    ],
    action: "Show the restriction; offer appeal.",
  },
  // TASK-181: until parental consent is built (Batch 4), an under-13 date of birth is refused
  // before any account or record exists (platform/auth/age.ts UNDER_13_ACCOUNTS_AVAILABLE).
  "account.child_accounts_unavailable": {
    status: 403,
    params: [],
    action:
      "Explain that accounts for children under 13 are not available yet; nothing was created or recorded. Do not retry.",
  },
  // Round 14, item 2: why, structured — the message words each reason (an ICU select).
  "admin.config_invalid_value": {
    status: 422,
    params: [
      { name: "key", kind: "id" },
      { name: "reason", kind: "id" },
      { name: "min", kind: "number", optional: true },
      { name: "max", kind: "number", optional: true },
      { name: "expected", kind: "id", optional: true },
      { name: "allowed", kind: "list", optional: true },
    ],
    action: "Show the setting's allowed type and range, and ask for a valid value.",
  },
  "admin.config_scope_refused": {
    status: 403,
    params: [{ name: "key", kind: "id" }],
    action:
      "Explain that this setting governs the platform and only an operator can change it; do not retry.",
  },
  // Review 11 M-2: the agent kill switch could not suspend the tenant's agents — the registry was
  // unreadable or not well-formed, changed while it was written, or could not be written.
  "admin.kill_switch_failed": {
    status: 409,
    params: [],
    action:
      "Retry; if it fails again, suspend each agent from the config page (agent.trusted_agents) — a suspension applies at once.",
  },
  "admin.operator_only": {
    status: 403,
    params: [],
    action:
      "Explain that this changes what every tenant shares, so only a platform operator can do it; do not retry.",
  },
  "admin.action_failed": {
    status: 500,
    params: [],
    action:
      "A command-bar action did not complete and nothing more can be said safely (TASK-199): its cause is in the server log; check the change's own screen before trying again.",
  },
  "admin.already_exists": {
    status: 409,
    params: [],
    action:
      "Something with that name or key already exists (TASK-199): choose another one, or change the one there.",
  },
  "admin.erasure_pending": {
    status: 409,
    params: [],
    action:
      "A new erasure request for an account that already has one open (TASK-194 round 1, A6) is refused, not held: decide the open one in Approvals (approve or reject it), then request again if it is still needed.",
  },
  "admin.purge_incomplete": {
    status: 500,
    params: [{ name: "status", kind: "id" }],
    action:
      "An erasure ran and did not complete (TASK-199): its steps are in the audit log; run it again — every step is safe to repeat. status `indeterminate` (N-27): it ran past its time limit and may still be finishing — check the account before running it again.",
  },
  "admin.role_in_use": {
    status: 409,
    params: [{ name: "count", kind: "number" }],
    action:
      "The role still has accounts (TASK-199): move them to another role on the Users screen, then delete it.",
  },
  "admin.self_target": {
    status: 403,
    params: [],
    action: "Another administrator must take this action on your account.",
  },
  "admin.target_not_found": {
    status: 404,
    params: [{ name: "target", kind: "id" }],
    action: "Refresh the list and pick an existing item.",
  },
  "admin.write_indeterminate": {
    status: 503,
    params: [],
    action:
      "The connection was lost while the change was saved (review 14 L-2; TASK-199): it may or may not have taken effect — check before you retry.",
  },

  // TASK-235 (ADR-061 Part 2): what an audio route answers when its audio is refused — the one
  // mapping of every conversion failure (platform/voice/audio-request.ts respondToConversionError).
  "audio.converter_unavailable": {
    status: 503,
    params: [],
    action:
      "Audio can't be processed on this deployment right now; retry after the Retry-After seconds when given, otherwise in a minute. The operator has been alerted when it is a configuration fault.",
  },
  "audio.invalid": {
    status: 422,
    params: [],
    action:
      "The audio is not 16 kHz mono 16-bit PCM WAV with the canonical 44-byte header (or is damaged); convert it and send it again.",
  },
  "audio.too_large": {
    status: 413,
    params: [{ name: "maxMb", kind: "number" }],
    action: "Send a shorter clip: the audio is larger than maxMb MB.",
  },
  "audio.too_long": {
    status: 422,
    params: [{ name: "maxSeconds", kind: "number" }],
    action: "Send at most maxSeconds seconds of audio.",
  },
  // R3 (review R2-B M2 / NF-6): the route's one deadline passed — the body arrived too slowly or
  // the provider did not answer in time. A paid call that was already made has spent its quota;
  // R5: a unit counted for a call that was then never sent is given back.
  "audio.timeout": {
    status: 504,
    params: [],
    action:
      "The audio was not received and processed in time — a slow upload, or a provider that did not answer within the route's deadline or its own timeout; retry, ideally on a stronger connection. A unit of the daily paid quota is spent only for a provider call handed to the network: a deadline that passed before the call — even while the quota was being counted — spends none, unless the quota store then fails to give the unit back or does not answer within a second (that is logged, and the unit stays counted); a call that was handed to the network spends its unit even if it timed out.",
  },
  "audio.too_short": {
    status: 422,
    params: [{ name: "minSeconds", kind: "number" }],
    action: "Send at least minSeconds seconds of audio.",
  },
  "audio.unsupported_format": {
    status: 415,
    params: [],
    action:
      "This deployment takes canonical WAV only (GET /api/features: server_audio_conversion is false); convert the audio before sending it.",
  },
  // The model declined the request (stop_reason "refusal", AIRefusalError): not an outage, so not
  // service.unavailable — the same request is declined again (TASK-186).
  "ai.request_declined": {
    status: 422,
    params: [],
    action:
      "Explain that the AI model declined this request; ask the user to rephrase it. Do not retry the same request.",
  },
  "approvals.approver_not_allowed": {
    status: 403,
    params: [],
    action:
      "Ask the approver it needs: a person for a restricted action — every held action today, whatever the approval policy says (ADR-030, restricted ⇒ person); below restricted, the one the policy names.",
  },
  // TASK-194 round 13, I-C: a config change filed for two-person approval while another change to
  // the same key waits — refused, nothing filed.
  "approvals.already_pending": {
    status: 409,
    params: [{ name: "key", kind: "id" }],
    action:
      "Decide the change already waiting for this setting in Approvals, then request again.",
  },
  "approvals.settling": {
    status: 409,
    params: [
      { name: "key", kind: "id" },
      { name: "minutes", kind: "number" },
    ],
    action:
      "An approved change to this setting is not yet known to be applied: the approval-expiry job (required) settles it — marks it applied, or reopens it. Request again after the minutes given (TASK-194 rounds 17–18).",
  },

  "approvals.run_in_progress": {
    status: 409,
    params: [{ name: "minutes", kind: "number" }],
    action:
      "An approved step's run has not ended and its outcome is not yet known (it is not yet listed as undecided): nothing can be decided yet. Check again after the minutes given, when it is listed for a decision (TASK-194 round 18).",
  },
  "approvals.requester_lacks_permission": {
    status: 409,
    params: [
      { name: "permission", kind: "id" },
      { name: "reason", kind: "id" },
    ],
    action:
      "The account that requested the held action no longer may (reason lacks: it no longer holds the permission; removed: it is no longer an administrator here). The approval stands: it runs once they may again — or reject it. Never the approver's own permission (TASK-194 round 17).",
  },
  "approvals.decision_conflict": {
    status: 409,
    params: [],
    action: "Refresh.",
  },
  "approvals.expired": {
    status: 409,
    params: [],
    action: "Tell the requester to submit the change again.",
  },
  // Review 11 H-1: an approved run did not end within its lease and its outcome is unknown; it is
  // not runnable, and only a decision on its outcome clears it.
  "approvals.indeterminate": {
    status: 409,
    params: [],
    action:
      "Verify whether the change took effect: if it did, mark it executed (decision mark_executed); if it did not, withdraw it (decision withdraw), or approve it again to run it (decision reapprove) — an erasure only while no other erasure of the account is open.",
  },
  // TASK-194 round 8, item 1: approving an undecided run again that duplicates an older open hold
  // (a second erasure of one account) — refused, nothing changed.
  "approvals.duplicate_undecided": {
    status: 409,
    params: [],
    action:
      "Another hold of the same action on the same subject is open, so this undecided one is not run again. Verify it: if it took effect, mark it executed (decision mark_executed); if it did not, withdraw it (decision withdraw).",
  },
  "approvals.hold_not_found": {
    status: 404,
    params: [],
    action: "Refresh the list.",
  },
  // N-24 / N-85: a dual-controlled request that no account but the requester (and the account it
  // acts on) could approve — refused up front, nothing held (platform/admin/eligible-approvers.ts).
  // TASK-232 (the two-approver floor, the owner's decision of 2026-11-21): a role change, a
  // permission or entitlement removed, a suspension, restriction or ban, an erasure or a tenant's
  // deletion that would leave a tenant fewer than two people who can approve an erasure. Nothing
  // was changed. `left`, `counted`, `workspace` as account.delete_last_approver's.
  "approvals.approver_floor": {
    status: 409,
    params: [
      { name: "left", kind: "number" },
      { name: "counted", kind: "id" },
      { name: "workspace", kind: "id" },
    ],
    action:
      "Nothing was changed: it would leave fewer than two people counted who can approve an erasure. Give admin_purge_user_data with the admin area, by a role or an entitlement with no end date (one that expires is not counted), to as many people as `left` falls short of two (two when it is 0) first (docs/runbooks/accounts.md), then make the change.",
  },
  "approvals.no_eligible_approver": {
    status: 409,
    params: [
      { name: "action", kind: "id" },
      { name: "permissions", kind: "list" },
    ],
    action:
      "Nothing was held: no other active account holds every permission the approval needs. Give a second person those permissions (a second super_admin or safety approver: docs/TENANCY_OPERATIONS.md), then request again. Operator readiness names every action without an approver.",
  },
  "approvals.permission_required": {
    status: 403,
    params: [{ name: "permission", kind: "id" }],
    action: "Route to a holder of it.",
  },
  // Review 10 H2: the approved run failed before taking effect; the approval was kept (its claim
  // released), so approving again retries it — "try again" is true.
  "approvals.run_failed": {
    status: 503,
    params: [],
    action: "Approve it again to retry, or reject it.",
  },
  "approvals.self_approval": {
    status: 409,
    params: [],
    action: "Route to another approver.",
  },
  // Review 12 H2: the setting a held change would replace was changed since it was requested (a
  // kill switch, a power reduction, another approved change); nothing was applied and the hold is
  // withdrawn.
  "approvals.stale": {
    status: 409,
    params: [],
    action:
      "What the held change would replace changed since it was requested (a setting, a role): nothing was changed. The request is withdrawn when its withdrawal is recorded (the answer says `withdrawn: true`); left settling (`settling: true`), it is listed again within `settlesWithinMinutes` — reject it then; otherwise reject it now. Tell the requester to submit the change again against the current value.",
  },
  "auth.account_exists": {
    status: 409,
    params: [],
    action: "Offer sign-in or password reset.",
  },
  "auth.challenge_failed": {
    status: 401,
    params: [],
    action: "Restart the challenge.",
  },
  "auth.csrf_failed": {
    status: 403,
    params: [],
    action:
      "Read the session again (GET /api/auth/session) for its current token, send it in x-csrf-token from this origin, and retry once; else ask the user to reload.",
  },
  "auth.code_expired": {
    status: 400,
    params: [],
    action: "Offer resend.",
  },
  "auth.code_invalid": {
    status: 400,
    params: [],
    action: "Let the user retry.",
  },
  "auth.email_not_verified": {
    status: 403,
    params: [],
    action: "Show the verification step.",
  },
  "auth.default_role_limited": {
    status: 403,
    params: [
      { name: "role", kind: "id" },
      { name: "permission", kind: "id" },
    ],
    action:
      "Explain that the role every new account gets cannot carry staff permissions; grant them through another role.",
  },
  "auth.grant_exceeds_own": {
    status: 403,
    params: [{ name: "permission", kind: "id" }],
    action: "Ask an administrator who holds the permission.",
  },
  "auth.guest_refused": {
    status: 403,
    params: [],
    action:
      "Explain that this account's restriction also applies to guest use; offer the appeal route, not a guest session.",
  },
  "auth.guest_invalid": {
    status: 401,
    params: [],
    action: "Start a new guest session or show sign-in.",
  },
  "auth.invalid_credentials": {
    status: 401,
    params: [],
    action: "Let the user retry.",
  },
  "auth.mfa_required": {
    status: 403,
    params: [],
    action:
      "Ask the user to set up MFA (POST /api/auth/mfa/setup, then /verify) and sign in again with it; administrative access needs a second factor.",
  },
  "auth.step_up_required": {
    status: 403,
    params: [],
    action:
      "Changing or removing a second factor needs proof of the current one (TASK-194): send the account's password and a current code from the enrolled authenticator as { password, currentCode }.",
  },
  "auth.step_up_unavailable": {
    status: 403,
    params: [],
    action:
      'The account signs in through a federated provider (SSO) and its proof of the current factor could not be made with a pool password (TASK-194): tell the user to check the password if they set one, or else to ask an operator for the recorded, operator-assisted two-step verification reset (docs/TENANCY_OPERATIONS.md, "Resetting two-step verification"). The factor is unchanged.',
  },
  "auth.mfa_sso_managed": {
    status: 403,
    params: [],
    action:
      "The session was started by single sign-on (ADR-057 D7): the identity provider applies no second factor of its own to a federated sign-in, and the session's token cannot enrol one. Tell the user two-step verification is set with their sign-in provider; nothing was changed. An account that also has a password here can sign in with it and enrol.",
  },
  "auth.password_policy": {
    status: 400,
    params: [{ name: "rules", kind: "list", optional: true }],
    action:
      "Show the password rules; `rules` lists the ids that failed when known (min_length, uppercase, lowercase, number, special, breached, repeated, sequential).",
  },
  "auth.permission_denied": {
    status: 403,
    params: [{ name: "permission", kind: "id" }],
    action: "Hide or disable the action.",
  },
  "auth.required": {
    status: 401,
    params: [],
    action: "Show sign-in.",
  },
  "auth.role_database_only": {
    status: 403,
    params: [{ name: "role", kind: "id" }],
    action: "Explain; no API path.",
  },
  "auth.role_protected": {
    status: 403,
    params: [{ name: "role", kind: "id" }],
    action: "Explain; no API path.",
  },
  "auth.role_self_change": {
    status: 403,
    params: [],
    action: "Ask another administrator.",
  },
  "auth.sign_in_required": {
    status: 401,
    params: [],
    action: "Show sign-in (guest on a users-only route).",
  },
  "auth.signups_closed": {
    status: 403,
    params: [],
    action: "Explain that new accounts are not being accepted here; do not retry.",
  },
  "auth.sso_failed": {
    status: 401,
    params: [{ name: "provider", kind: "id", optional: true }],
    action: "Offer another sign-in method.",
  },
  "auth.token_invalid": {
    status: 401,
    params: [],
    action: "Show sign-in: the session has ended (signed out, expired or revoked).",
  },
  "auth.too_many_attempts": {
    status: 429,
    params: [{ name: "retryAfterSeconds", kind: "number", optional: true }],
    action: "Back off.",
  },
  "content.rejected": {
    status: 422,
    params: [{ name: "category", kind: "id", optional: true }],
    action:
      "Ask for different input. The screening blocked it and recorded the decision against the account: link to the account page, where it can be appealed.",
  },
  "content.held_for_review": {
    status: 422,
    params: [],
    action:
      "Say it is waiting for a moderator. Offer no appeal: nothing was decided against the account.",
  },
  "content.withheld": {
    status: 422,
    params: [],
    action:
      "Say the result was withheld; the user may try again or ask differently. Offer no appeal: the user's own content was not blocked.",
  },
  "feature.not_configured": {
    status: 501,
    params: [{ name: "feature", kind: "id" }],
    action:
      "Hide the feature; it is not configured on this deployment (see GET /api/features). Retrying cannot succeed.",
  },
  "guest.allowance_exhausted": {
    status: 403,
    params: [{ name: "limit", kind: "number" }],
    action:
      "Show sign-in; the guest has used every free translation (the governed allowance).",
  },
  "internal.error": {
    status: 500,
    params: [{ name: "requestId", kind: "id" }],
    action: "Retry; report with the reference.",
  },
  "jobs.not_dead": {
    status: 409,
    params: [],
    action:
      "Refresh the Jobs page: only a dead-lettered job can be replayed or discarded, and this one is queued, running or finished (another operator may have acted).",
  },
  "jobs.schedule_required": {
    status: 409,
    params: [],
    action:
      "This recurring job cannot be turned off, or given one tenant's own setting: nothing else does its duty (config.expire-approvals settles approvals and lists undecided runs). Change its interval instead.",
  },
  "effects.not_found": {
    status: 404,
    params: [],
    action:
      "Refresh the Jobs page; the external call named does not exist (it may have been resolved and then deleted by retention).",
  },
  "effects.not_indeterminate": {
    status: 409,
    params: [],
    action:
      "Refresh the Jobs page: only an external call whose outcome is unknown can be marked, and this one is pending or already resolved (another operator may have marked it).",
  },
  "jobs.not_found": {
    status: 404,
    params: [],
    action:
      "Refresh the Jobs page; the job or recurring job named does not exist, or was discarded.",
  },
  "moderation.appeal_not_found": {
    status: 404,
    params: [],
    action: "—",
  },
  "moderation.appeal_not_allowed": {
    status: 400,
    params: [],
    action: "Hide the appeal action for this decision.",
  },
  "moderation.appeal_pending": {
    status: 409,
    params: [],
    action: "Show the pending appeal.",
  },
  "moderation.appeal_reason_too_short": {
    status: 400,
    params: [{ name: "min", kind: "number" }],
    action: "Ask for a longer reason.",
  },
  "moderation.appeal_window_expired": {
    status: 400,
    params: [{ name: "hours", kind: "number" }],
    action: "Explain the window has closed; no retry.",
  },
  "moderation.decision_not_found": {
    status: 404,
    params: [],
    action: "—",
  },
  "moderation.item_state_conflict": {
    status: 409,
    params: [{ name: "status", kind: "id" }],
    action: "Refresh the queue.",
  },
  "moderation.modified_action_required": {
    status: 400,
    params: [],
    action: "Prompt for it.",
  },
  "moderation.not_claimer": {
    status: 409,
    params: [{ name: "action", kind: "id" }],
    action: "Refresh the queue.",
  },
  "moderation.not_own_decision": {
    status: 403,
    params: [],
    action: "—",
  },
  "moderation.review_item_not_found": {
    status: 404,
    params: [],
    action: "—",
  },
  "moderation.self_review": {
    status: 403,
    params: [],
    action: "Route the item to another moderator.",
  },
  "rate.limited": {
    status: 429,
    params: [{ name: "retryAfterSeconds", kind: "number", optional: true }],
    action: "Back off.",
  },
  "request.invalid_body": {
    status: 400,
    params: [],
    action: "Fix the client request.",
  },
  "request.json_too_deep": {
    status: 400,
    params: [{ name: "max", kind: "number" }],
    action: "Send the data with less nesting; nothing was stored.",
  },
  "request.json_too_large": {
    status: 413,
    params: [{ name: "max", kind: "number" }],
    action: "Send less data in one record; nothing was stored.",
  },
  // TASK-229 (ADR-058): a stored number is 0 or 1e-18 <= |n| < 1e21 — outside that range the
  // database prints it in full (hundreds of characters from a few bytes), so it is refused, as
  // the database's bound refuses it (migration 074).
  "request.json_number_out_of_range": {
    status: 422,
    // The bounds as written ("1e-18", "1e21"): a number format would print 1e-18 as 0.
    params: [
      { name: "min", kind: "id" },
      { name: "max", kind: "id" },
    ],
    // Code review B-6: the common cause is not an exotic value but the residue of ordinary
    // arithmetic on small amounts — (a + b) - a - b is often non-zero and under 1e-18.
    action:
      "Send numbers that are 0 or between 1e-18 and 1e21 in size — round a computed amount first: arithmetic on small amounts leaves residues under 1e-18; nothing was stored.",
  },
  // TASK-229 (code review B-12, B-30): a text holding U+0000 or half of a surrogate pair is
  // written by JSON.stringify and refused by jsonb; a BigInt cannot be written as JSON at all.
  "request.json_value_not_storable": {
    status: 422,
    params: [],
    action:
      "Remove the null character or the broken character from the text, and send whole numbers JSON can write; nothing was stored.",
  },
  // Review 10 L10: one trajectory records at most so many steps and bytes; refused before the
  // action runs, so nothing was done.
  "request.trajectory_full": {
    status: 409,
    params: [{ name: "max", kind: "number" }],
    action: "Start a new run; nothing was done.",
  },
  // Review 12 M2: a session's or run's trajectory chain holds at most
  // agents.trajectory_max_segments segments (governed); refused before the action runs.
  "request.trajectory_chain_full": {
    status: 409,
    params: [{ name: "max", kind: "number" }],
    action: "Start a new session or run; nothing was done.",
  },
  "request.invalid_json": {
    status: 400,
    params: [],
    action: "Fix the client request.",
  },
  "request.field_not_accepted": {
    status: 400,
    params: [{ name: "field", kind: "id" }],
    action: "Stop sending the field; the server sets it.",
  },
  "request.invalid_value": {
    status: 400,
    params: [
      { name: "field", kind: "id" },
      { name: "allowed", kind: "list" },
      // TASK-206 (N-102): what a described value must be, worded by the catalog (allowed then
      // holds the same id): user_id, account_id, entitlement_group_id, positive_seconds,
      // features_or_remove, text_or_query, one_value, text_max, role_max, category,
      // past_birth_date, six_digit_code.
      { name: "expected", kind: "id", optional: true },
      { name: "max", kind: "number", optional: true },
    ],
    action: "Send one of the allowed values.",
  },
  "request.unknown_input": {
    status: 400,
    params: [
      { name: "field", kind: "id" },
      { name: "allowed", kind: "list" },
    ],
    action: "Send only the action's own inputs.",
  },
  "request.unknown_input_none": {
    status: 400,
    params: [{ name: "field", kind: "id" }],
    action: "Send only the action's own inputs; nothing may be set there.",
  },
  "request.missing_fields": {
    status: 400,
    params: [{ name: "fields", kind: "list" }],
    action: "Send the listed fields.",
  },
  "request.text_empty": {
    status: 400,
    params: [],
    action: "Prompt for text.",
  },
  "request.text_too_long": {
    status: 400,
    params: [{ name: "max", kind: "number" }],
    action: "Shorten the text.",
  },
  "service.unavailable": {
    status: 503,
    params: [{ name: "service", kind: "id" }],
    action: "Retry later.",
  },
  "tenant.conflict": {
    status: 409,
    // `reason` is a token the catalog words (TASK-206): exists, slug_taken, domain_taken,
    // created_domain_taken (host), state (status, expected), already_deleted, deletion_pending,
    // request_state (status), request_expired, not_active, purged, email_shared,
    // email_unverified, account_changed, role_changed, and the erasure attestation's.
    params: [
      { name: "reason", kind: "id" },
      { name: "host", kind: "id", optional: true },
      { name: "status", kind: "id", optional: true },
      { name: "expected", kind: "id", optional: true },
    ],
    action:
      "Show the reason (the slug or address is taken, or the tenant is not in the state this needs); refresh and choose again.",
  },
  "tenant.not_shared": {
    status: 409,
    params: [],
    action:
      "Explain that this deployment serves one tenant, whose settings are on the Platform Config page; do not retry.",
  },
  "tenant.not_active": {
    status: 409,
    params: [],
    action: "Explain that the tenant is deleted and awaiting purge; restore it first.",
  },
  "tenant.invalid": {
    status: 400,
    // `reason` is a token the catalog words (TASK-206): slug, name, host (host), reason_text,
    // email, operator_unverified, store (store), note_length, note_text, attestation_reason
    // (allowed).
    params: [
      { name: "reason", kind: "id" },
      { name: "host", kind: "id", optional: true },
      { name: "store", kind: "id", optional: true },
      { name: "allowed", kind: "id", optional: true },
    ],
    action: "Show the reason (what the form or request needs) and ask again.",
  },
  "tenant.not_found": {
    status: 404,
    params: [],
    action: "Refresh the tenant list; the tenant, request or user named does not exist.",
  },
  "tenant.own_tenant": {
    status: 403,
    params: [],
    action:
      "Explain that an operator cannot suspend or delete the tenant they operate from; do not retry.",
  },
  "tenant.self_approval": {
    status: 403,
    params: [],
    action: "Another operator must approve this deletion; do not retry as the requester.",
  },
  "tenant.mismatch": {
    status: 403,
    params: [],
    action:
      "The credentials belong to another tenant than this address serves. Sign in on your own organisation's address; do not retry here.",
  },
  "tenant.missing": {
    status: 403,
    params: [],
    action:
      "The account is not assigned to a tenant. An operator must assign it; retrying cannot succeed.",
  },
  "tenant.suspended": {
    status: 403,
    params: [],
    action:
      "The tenant is suspended. Show the message; contact the operator. Retrying cannot succeed.",
  },
  "tenant.unknown_host": {
    status: 404,
    params: [],
    action:
      "The address is not set up for any tenant. Check the address; retrying cannot succeed.",
  },
} as const satisfies Record<string, ErrorCodeSpec>;

/** Every code the API can return: the platform's, then the consuming app's (`app.*`). */
export const ERROR_CODES = { ...PLATFORM_ERROR_CODES, ...APP_ERROR_CODES } as const;

export type ErrorCode = keyof typeof ERROR_CODES;

type ParamSpecOf<C extends ErrorCode> = (typeof ERROR_CODES)[C]["params"][number];
type ParamValueOf<K> = K extends "number"
  ? number
  : K extends "list"
    ? readonly string[]
    : string;

/**
 * A code's params as the registry declares them, typed per kind (TASK-194 rebase, round 3): every
 * non-optional param required, a number a number, a list a list.
 */
export type ParamsOf<C extends ErrorCode> = {
  [P in ParamSpecOf<C> as P extends { optional: true } ? never : P["name"]]: ParamValueOf<
    P["kind"]
  >;
} & {
  [
    P in ParamSpecOf<C> as P extends { optional: true } ? P["name"] : never
  ]?: ParamValueOf<P["kind"]>;
};

/** The platform's own codes (an app's `app.*` codes excluded). */
export type PlatformErrorCode = keyof typeof PLATFORM_ERROR_CODES;

/** Codes the consuming app declared (app-codes.ts). */
export function isAppErrorCode(code: string): boolean {
  return code.startsWith("app.");
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return (
    typeof value === "string" && Object.prototype.hasOwnProperty.call(ERROR_CODES, value)
  );
}

/** The catalog key of a code's message. */
export function messageKey(code: ErrorCode): string {
  return `errors.${code}`;
}
