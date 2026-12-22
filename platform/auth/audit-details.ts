/**
 * platform/auth/audit-details.ts — what an audit record's details may hold (TASK-193, audit A-2,
 * A-3, A-4)
 *
 * An audit record outlives the account it is about (Article 17(3)(e)): its erasure keeps the
 * record and replaces the account's id. So what the details hold is decided here, not by each
 * caller. The audit found three ways personal data got into details and stayed after erasure: a
 * typed address (the operator's "make tenant admin" stored it in the operator's tenant, A-3; a
 * role change's failure text quoted it, A-2), and staff free text about a person (a restriction's
 * reason, a reviewer's notes — "user posted her home address", A-4).
 *
 * The rules, applied by recordAudit to every record before it is written (sanitizeAuditDetails):
 *
 *   - an allowlist per action (for admin_action, per its `type`): AUDIT_DETAILS_SCHEMA names the
 *     keys each may carry beside COMMON_DETAIL_KEYS. Any other key is dropped (named in
 *     `droppedKeys`, and logged); __tests__/audit-details-schema.test.ts reads every call site, so
 *     a new key is registered with its kind before it ships;
 *   - each key has a kind (AUDIT_DETAIL_KINDS): an id, a code, a number, a flag, a time, a list,
 *     a value (a setting's or policy's), or text. No kind may hold a raw address: an
 *     address-shaped string anywhere — a key too, a setting's value too — is replaced by
 *     "[address]" (storedFreeText, platform/auth/stored-free-text.ts: the one rule of every
 *     stored free text, TASK-231);
 *   - text (free text a person wrote) is bounded, and erased with the account it is about: the
 *     erasure removes every text key from every record that targets or mentions the account, in
 *     every tenant (platform/auth/user-data.ts auditText, CROSS_TENANT_ERASURE).
 *
 * @module platform/auth
 */

import type { AuditAction } from "@/platform/auth/audit-actions";
import { storedFreeJson, storedFreeText } from "@/platform/auth/stored-free-text";
import {
  APP_AUDIT_DETAIL_KINDS,
  APP_AUDIT_DETAILS_SCHEMA,
} from "@/platform/auth/app-audit-details";

export type DetailKind =
  /** An id: a users.id, a record's id, an operation's. */
  | "id"
  /** A fixed value: a name from a catalog, a status, a kind, a key. */
  | "code"
  | "number"
  | "boolean"
  /** An ISO time. */
  | "time"
  /** A list of ids or codes. */
  | "list"
  /** A setting's or a policy's value (structured): kept as it was, bounded (never redacted). */
  | "value"
  /** Free text a person wrote: bounded, and erased with the account it is about. */
  | "text";

/** Per action, the keys its details may carry. */
export type DetailsSchema = Readonly<Record<string, readonly string[]>>;

/** The kinds an app's own key may have (platform/auth/app-audit-details.ts): never free text. */
export type AppDetailKind = Exclude<DetailKind, "text">;

/** Every key the platform's audit records may carry, and its kind. */
export const PLATFORM_AUDIT_DETAIL_KINDS: Readonly<Record<string, DetailKind>> = {
  // The writer's own (COMMON_DETAIL_KEYS).
  type: "code",
  outcome: "code",
  reason: "text",
  agent: "code",
  attemptId: "id",
  holdId: "id",
  operationId: "id",
  prompt_action: "boolean",
  droppedKeys: "list",
  textErased: "boolean",
  // Accounts and sign-in.
  role: "code",
  via: "code",
  // A deletion request that waits for an approver's hand-over (TASK-232, review R3-B L-3).
  handover: "boolean",
  banCarriedOver: "boolean",
  phase: "code",
  moduleCount: "number",
  trigger: "code",
  by: "code",
  method: "code",
  code: "code",
  factor: "code",
  // A step-up (TASK-194, audit C-3): what it was for, how it was proved, a factor replaced.
  purpose: "code",
  stepUp: "code",
  replaced: "boolean",
  // An erasure's listed reason (PURGE_REASONS: a code, kept — rebase P-2; `reason` is free text,
  // erased with the account, and an erasure's records are about the account erased).
  purgeReason: "code",
  field: "code",
  fields: "list",
  from: "value",
  to: "value",
  until: "time",
  source: "code",
  verifiedBy: "code",
  change: "code",
  contentRatingLevel: "number",
  requiresParentalConsent: "boolean",
  consentType: "code",
  consentVersion: "code",
  consentStatus: "code",
  deviceId: "id",
  deviceName: "text",
  entitlementGroupId: "id",
  expiresAt: "time",
  oldRole: "code",
  newRole: "code",
  oldRoleId: "id",
  newRoleId: "id",
  // Administration.
  key: "code",
  keys: "list",
  agents: "list",
  scope: "code",
  label: "code",
  decision: "code",
  requester: "id",
  requiredPermission: "code",
  authority: "code",
  approvedBy: "id",
  approvedAt: "time",
  requestedAt: "time",
  foundBy: "id",
  cause: "text",
  holdIds: "list",
  count: "number",
  // logout (ADR-057 D6): whether every session was ended, and how many were.
  everywhere: "boolean",
  sessions: "number",
  status: "code",
  tool: "code",
  approvalKept: "boolean",
  role_name: "code",
  added: "list",
  removed: "list",
  user_id: "id",
  feature: "code",
  previousValue: "value",
  newValue: "value",
  changeComment: "text",
  // The platform's own note on a change: a catalog key and values (TASK-209), never a person's.
  changeShown: "value",
  changeSource: "code",
  name: "code",
  permissions: "list",
  source_role: "code",
  new_name: "code",
  groupId: "id",
  isActive: "boolean",
  previous: "value",
  policy: "value",
  rules: "value",
  default_approver: "code",
  changes: "value",
  // Jobs and the operator console.
  kind: "code",
  jobId: "id",
  // An operator's decision on an external call of unknown outcome (TASK-215, audit B-12).
  effectId: "id",
  effectKey: "code",
  tenantId: "id",
  enqueued: "number",
  claimed: "number",
  succeeded: "number",
  retried: "number",
  dead: "number",
  // A manual run's report (TASK-206, N-104): claimed and handed back unrun, still running past
  // their time, and why the run stopped (idle, budget, draining).
  released: "number",
  hung: "number",
  stoppedBy: "code",
  slug: "code",
  hosts: "list",
  host: "code",
  requestId: "id",
  note: "text",
  userId: "id",
  found: "number",
  // Erasure attestation (TASK-193 round 1): which store, and the fixed reason given.
  store: "code",
  attestation: "code",
  // Moderation.
  reviewItemId: "id",
  slaHours: "number",
  originalAction: "code",
  modifiedAction: "code",
  trajectoryId: "id",
  trajectoryFrom: "code",
  trajectoryStatus: "code",
  reapedAt: "time",
  reviewerNotes: "text",
  category: "code",
  severity: "code",
  consequence: "code",
  previousStatus: "code",
  newStatus: "code",
  totalActiveStrikes: "number",
  guardianDecisionId: "id",
};

/** Keys every record may carry (the writer's own, and a failure's reason). */
export const COMMON_DETAIL_KEYS: readonly string[] = [
  "type",
  "outcome",
  "reason",
  "agent",
  "attemptId",
  "holdId",
  "operationId",
  "prompt_action",
  "droppedKeys",
];

/**
 * Per action — for admin_action and the other actions that carry a `type`, per
 * `<action>:<type>` — the keys its details may carry beside COMMON_DETAIL_KEYS.
 */
export const PLATFORM_AUDIT_DETAILS_SCHEMA: DetailsSchema = {
  account_created: ["role", "via", "banCarriedOver"],
  account_deleted: ["phase", "moduleCount", "trigger", "by"],
  account_deletion_requested: ["via", "handover"],
  gdpr_purge_executed: ["phase", "trigger", "purgeReason"],
  gdpr_purge_dry_run: ["purgeReason"],
  login_success: ["method"],
  login_failed: ["method", "code", "purpose"],
  logout: ["everywhere", "sessions"],
  mfa_enabled: ["factor", "replaced"],
  mfa_disabled: ["factor", "stepUp"],
  data_exported: ["moduleCount"],
  device_registered: ["deviceId", "deviceName"],
  device_removed: ["deviceId"],
  entitlement_granted: ["entitlementGroupId", "expiresAt"],
  entitlement_revoked: ["entitlementGroupId"],
  consent_granted: ["consentType", "consentVersion"],
  consent_revoked: ["consentType"],
  "consent_granted:parental_consent": ["consentStatus"],
  "consent_denied:parental_consent": ["consentStatus"],
  profile_updated: [
    "field",
    "fields",
    "contentRatingLevel",
    "requiresParentalConsent",
    "from",
    "to",
    "source",
    "verifiedBy",
    "change",
    "banCarriedOver",
  ],
  role_changed: ["oldRole", "newRole", "oldRoleId", "newRoleId"],
  // admin_action, by type.
  "admin_action:account_status_lapsed": ["from", "to", "until"],
  "admin_action:agents_emergency_suspended": ["key", "agents"],
  "admin_action:approval_withdrawn": [
    "source",
    "label",
    "approvedBy",
    "approvedAt",
    "requestedAt",
    "decision",
    "foundBy",
    "key",
    "cause",
    "holdIds",
    "scope",
    "count",
  ],
  "admin_action:approval_decision": [
    "source",
    "decision",
    "requester",
    "requiredPermission",
    "authority",
    "label",
    // Round 6, P-2: the decider's note (text, erased with the account it is about) and who had
    // approved the hold before this decision (an id) — for a withdrawal, a re-approval or a
    // run marked executed, whose approver is otherwise only on the hold.
    "note",
    "approvedBy",
  ],
  "admin_action:approval_run_recovered": [
    "label",
    "status",
    "trajectoryId",
    "trajectoryFrom",
    "trajectoryStatus",
  ],
  "admin_action:approval_apply_recovered": ["source", "key", "status"],
  "admin_action:approved_run_failed": ["tool", "approvalKept"],
  // Round 17: a run whose write lost its commit — it may stand; its claim is kept.
  "admin_action:approved_run_indeterminate": ["tool"],
  "admin_action:approval_run_conflict": ["tool"],
  "admin_action:action_applied_not_recorded": ["tool"],
  "admin_action:assign_permissions": ["role_name", "added", "removed"],
  "admin_action:block_user_feature": ["user_id", "feature"],
  "admin_action:unblock_user_feature": ["user_id", "feature"],
  "admin_action:config_override_cleared": [
    "key",
    "previousValue",
    "changeComment",
    "changeShown",
  ],
  "admin_action:config_updated_with_history": [
    "key",
    "scope",
    "previousValue",
    "newValue",
    "changeComment",
    "changeShown",
    "changeSource",
  ],
  "admin_action:create_entitlement_group": ["code", "permissions"],
  "admin_action:create_role": ["name", "permissions"],
  "admin_action:delete_role": ["role_name", "permissions"],
  "admin_action:duplicate_role": ["source_role", "new_name"],
  "admin_action:entitlement_toggle": ["groupId", "code", "isActive"],
  "admin_action:escalation_sla_block": [
    "reviewItemId",
    "slaHours",
    "originalAction",
    "trajectoryId",
    "reapedAt",
  ],
  "admin_action:escalation_sla_escalate_higher": [
    "reviewItemId",
    "slaHours",
    "trajectoryId",
    "reapedAt",
  ],
  "admin_action:password_policy_updated": ["previous", "policy"],
  "admin_action:update_password_policy": ["previous", "policy"],
  // N-37: a reviewer taking or releasing a case.
  "admin_action:review_claimed": ["reviewItemId", "source"],
  "admin_action:review_unclaimed": ["reviewItemId", "source"],
  "admin_action:review_resolution": [
    "reviewItemId",
    "source",
    "decision",
    "reviewerNotes",
    "modifiedAction",
    "originalAction",
    "trajectoryId",
  ],
  "admin_action:sentinel_decision": [
    "category",
    "severity",
    "consequence",
    "previousStatus",
    "newStatus",
    "totalActiveStrikes",
    "trajectoryId",
    "guardianDecisionId",
  ],
  "admin_action:sentinel_status_change": [
    "category",
    "severity",
    "consequence",
    "previousStatus",
    "newStatus",
    "totalActiveStrikes",
    "trajectoryId",
    "guardianDecisionId",
  ],
  "admin_action:set_approval_policy": ["rules", "default_approver"],
  // An erasure asked for and held (TASK-194, audit C-6): a refusal's code, the listed reason.
  "admin_action:gdpr_purge_requested": ["code", "purgeReason"],
  // A review-queue submission, recorded naming its moderator (TASK-194, audit C-9).
  "admin_action:review_submitted": ["source", "requestId"],
  "admin_action:power_reduction_applied": ["key", "changes"],
  "admin_action:job_run_now": [
    "kind",
    // Why it was run now, as the operator wrote it (TASK-221).
    "reason",
    "enqueued",
    "claimed",
    "succeeded",
    "retried",
    "dead",
    "released",
    "hung",
    "stoppedBy",
  ],
  "admin_action:job_replayed": ["jobId", "kind", "tenantId", "reason"],
  "admin_action:job_discarded": ["jobId", "kind", "tenantId", "reason"],
  // An operator's decision on an external call whose outcome was unknown (TASK-215, audit B-12).
  "admin_action:effect_resolved": [
    "effectId",
    "tenantId",
    "operationId",
    "effectKey",
    "decision",
  ],
  // The operator console (platform/tenancy/admin.ts recorded()).
  "admin_action:tenant_provisioned": ["tenantId", "slug", "hosts"],
  "admin_action:tenant_domain_added": ["tenantId", "host"],
  "admin_action:tenant_domain_removed": ["tenantId", "host"],
  "admin_action:tenant_renamed": ["tenantId", "name"],
  "admin_action:tenant_suspended": ["tenantId"],
  "admin_action:tenant_resumed": ["tenantId"],
  "admin_action:tenant_deletion_requested": ["tenantId"],
  "admin_action:tenant_deletion_approved": ["requestId", "note"],
  "admin_action:tenant_deletion_rejected": ["requestId", "note"],
  "admin_action:tenant_restored": ["tenantId"],
  "admin_action:tenant_purged": ["tenantId"],
  "admin_action:tenant_exported": ["tenantId"],
  "admin_action:tenant_admin_granted": ["tenantId", "userId", "found"],
  "admin_action:external_erasure_attestation_requested": [
    "tenantId",
    "userId",
    "store",
    "attestation",
    "note",
  ],
  "admin_action:external_erasure_attestation_approved": [
    "tenantId",
    "userId",
    "store",
    "attestation",
    "note",
  ],
  "admin_action:external_erasure_attestation_rejected": [
    "tenantId",
    "userId",
    "store",
    "note",
  ],
};

/**
 * Every key an audit record's details may carry, and its kind: the platform's, and the app's own
 * (platform/auth/app-audit-details.ts — never redefining one of the platform's).
 */
export const AUDIT_DETAIL_KINDS: Readonly<Record<string, DetailKind>> = {
  ...PLATFORM_AUDIT_DETAIL_KINDS,
  ...APP_AUDIT_DETAIL_KINDS,
};

/** The keys each action (admin_action: each type) may carry: the platform's and the app's. */
export const AUDIT_DETAILS_SCHEMA: DetailsSchema = {
  ...PLATFORM_AUDIT_DETAILS_SCHEMA,
  ...APP_AUDIT_DETAILS_SCHEMA,
};

/** The keys of free text a person wrote: erased with the account the record is about. */
export const AUDIT_TEXT_KEYS: readonly string[] = Object.entries(AUDIT_DETAIL_KINDS)
  .filter(([, kind]) => kind === "text")
  .map(([key]) => key);

/**
 * `text` with every address-shaped part replaced: the one rule of every stored free text,
 * platform/auth/stored-free-text.ts (TASK-231, ADR-060 E4; it was this file's own until then).
 */
export function redactAddresses(text: string): string {
  return storedFreeText(text);
}

/** The most characters a text or code value keeps. */
const MAX_TEXT = 1000;
const MAX_CODE = 200;

/** `value` through the stored-text rule (storedFreeJson: keys too, none merged), each text cut. */
function scrub(value: unknown, max: number): unknown {
  return cut(storedFreeJson(value), max);
}

function cut(value: unknown, max: number): unknown {
  if (typeof value === "string") return value.slice(0, max);
  if (Array.isArray(value)) return value.map((v) => cut(v, max));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, cut(v, max)])
    );
  }
  return value;
}

/**
 * Whether a kind's value can carry a person's address, and so has address-shaped parts removed:
 * every kind that can hold a text — free text, codes, ids, lists, times, and a setting's or
 * policy's value too (TASK-231, ADR-060 E4: review round 1, item 9 had kept a value as it was, so a
 * value an administrator typed an address into was stored with it). Numbers and booleans hold none.
 */
export function kindCarriesAddresses(kind: DetailKind): boolean {
  return kind !== "number" && kind !== "boolean";
}

/** The schema key of a record: `<action>:<type>` when that is registered, else the action. */
export function schemaKeyOf(action: AuditAction | string, type: unknown): string {
  if (typeof type === "string" && AUDIT_DETAILS_SCHEMA[`${action}:${type}`]) {
    return `${action}:${type}`;
  }
  return action;
}

/** The keys `action` (of `type`) may carry, or undefined when it has no schema. */
export function allowedDetailKeys(
  action: AuditAction | string,
  type: unknown
): ReadonlySet<string> | undefined {
  const own = AUDIT_DETAILS_SCHEMA[schemaKeyOf(action, type)];
  return own ? new Set([...COMMON_DETAIL_KEYS, ...own]) : undefined;
}

/**
 * The details as they may be stored: only the keys the action may carry — COMMON_DETAIL_KEYS alone
 * for an action with no schema — each kept by its kind, with no address-shaped string in any kind
 * that can carry a person's (kindCarriesAddresses; a setting's value too, TASK-231). Any other key
 * is dropped and named in `droppedKeys`; the caller logs it.
 */
export function sanitizeAuditDetails(
  action: AuditAction | string,
  details: Record<string, unknown>
): { readonly details: Record<string, unknown>; readonly dropped: readonly string[] } {
  const allowed = allowedDetailKeys(action, details.type) ?? new Set(COMMON_DETAIL_KEYS);
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(details)) {
    const kind = AUDIT_DETAIL_KINDS[key];
    if (!kind || !allowed.has(key)) {
      if (key !== "droppedKeys") dropped.push(key);
      continue;
    }
    if (value === undefined) continue;
    out[key] =
      kind === "text"
        ? scrub(value, MAX_TEXT)
        : kind === "number" || kind === "boolean"
          ? value
          : scrub(value, kind === "value" ? MAX_TEXT : MAX_CODE);
  }
  if (dropped.length > 0) {
    out.droppedKeys = dropped.map((k) => redactAddresses(k).slice(0, 100));
  }
  return { details: out, dropped };
}
