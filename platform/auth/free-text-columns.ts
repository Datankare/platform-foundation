/**
 * platform/auth/free-text-columns.ts — the closed register of stored free text (platform TASK-231,
 * ADR-060 E4).
 *
 * Every text-like column of the schema (text, varchar, their arrays, json and jsonb) is in exactly
 * one of two lists, held to the live schema by __tests__/db/free-text-columns.db.test.ts:
 *
 * - FREE_TEXT_COLUMNS: a column a person's own words can reach (a comment, a note, a name, a
 *   step's input, a session's state). Every write to one passes through `storedFreeText` or
 *   `storedFreeJson` (platform/auth/stored-free-text.ts), or their SQL twins
 *   `public.stored_free_text` / `public.stored_free_json` (migration 078), so no address is ever
 *   stored in one: each address-shaped substring becomes `[address]`.
 *   __tests__/free-text-writers.test.ts refuses each statement that writes a listed column from
 *   the code's values without a funnel in its own call (review M-3: per statement, not per file),
 *   unless the statement carries a `free-text-writer: <reason>` comment (an erasure's rewrite);
 *   __tests__/db/free-text-plants.db.test.ts plants an address through every writer.
 * - NOT_FREE_TEXT_COLUMNS: every other one, with the reason no person's words reach it.
 *
 * An app adds its own tables' columns through APP_FREE_TEXT_COLUMNS and APP_NOT_FREE_TEXT_COLUMNS
 * (platform/auth/app-free-text-columns.ts, the app's own file).
 */

import { AUTH_SESSIONS_TABLE } from "@/platform/data/auth-sessions";
import { AUDIT_TEXT_KEYS } from "./audit-details";

/** One free-text column: why a person's words reach it. */
export interface FreeTextColumn {
  /** Why a person's words reach the column. */
  readonly why: string;
  /** Only these keys of a JSON document are free text (the rest runs as typed on approval). */
  readonly textKeys?: ReadonlySet<string>;
}

/**
 * The free-text operands of the held actions (review M-2): every operand an action's executor
 * stores through `storedFreeText` when it runs (app/api/admin/ai/handlers), by name, with the
 * actions that take it. __tests__/held-operand-text.test.ts holds this to the executors: an
 * executor that funnels an operand not named here fails it. Funnelled when the action is held
 * (PostgresProposalStore.create), so what runs once approved is what the executor would store
 * anyway — storedFreeText is idempotent.
 */
export const HELD_OPERAND_TEXT_KEYS: Readonly<Record<string, string>> = {
  display_name: "create_role, create_entitlement_group: the name an administrator types",
  description: "create_role: the role's description an administrator types",
  new_display_name: "duplicate_role: the copy's name an administrator types",
  reason: "block_user_feature and every audited act: why, as typed",
};

/**
 * The text keys of a held action's input (proposals.payload): the audit's text keys and the
 * actions' free-text operands (HELD_OPERAND_TEXT_KEYS). A held action's other values run as typed
 * when it is approved — a configuration value may itself be an address — so only these are
 * rewritten at write; the erased account's own address in any other value, whole or inside a
 * sentence, becomes its id at its erasure (rewriteHeldAddress, platform/auth/gdpr-deletion.ts).
 */
export const HELD_INPUT_TEXT_KEYS: ReadonlySet<string> = new Set([
  ...AUDIT_TEXT_KEYS,
  ...Object.keys(HELD_OPERAND_TEXT_KEYS),
]);

const NOTE =
  "a platform note: a catalog key and its values (066/067); a value may quote what a person typed";
const STAFF = "what a member of staff typed";

/** The columns a person's own words can reach. Keyed `table.column`. */
export const FREE_TEXT_COLUMNS: Readonly<Record<string, FreeTextColumn>> = {
  "config_pending_approvals.change_comment": {
    why: `${STAFF} with a change for approval`,
  },
  "config_pending_approvals.review_comment": { why: `${STAFF} reviewing a change` },
  "config_pending_approvals.impact_summary": {
    why: "a change's described impact (no longer written; older rows converted by 078)",
  },
  "config_pending_approvals.change_shown": { why: NOTE },
  "config_pending_approvals.review_shown": { why: NOTE },
  "platform_config_history.change_comment": { why: `${STAFF} with an applied change` },
  "platform_config_history.change_shown": { why: NOTE },
  "proposals.decision_note": { why: `${STAFF} deciding a held action` },
  "proposals.last_run_error": {
    why: "a held action's failure, which may quote its input",
  },
  "proposals.payload": {
    why: "a held action's input: its text keys are what the proposer typed",
    textKeys: HELD_INPUT_TEXT_KEYS,
  },
  "proposals.effects": {
    why: "a held action's described effects, which may quote its input",
  },
  "proposals.decision_shown": { why: NOTE },
  "effect_ledger.request": {
    why: "a record of an external call: a tool's input, built from a person's words (review L-7)",
  },
  "effect_ledger.receipt": {
    why: "an external call's result, replayed as kept; it may quote the input (review L-7)",
  },
  "proposals.label": { why: "a held action's label, which may quote its input" },
  "review_queue.reviewer_notes": { why: `${STAFF} reviewing a case` },
  "review_queue.appeal_reason": { why: "what the appellant typed" },
  "review_queue.moderation_result": {
    why: "a moderation verdict, which may quote its subject",
  },
  "review_queue.explanation_chain": {
    why: "a moderation explanation, which may quote its subject",
  },
  "review_queue.notes_shown": { why: NOTE },
  "user_feature_restrictions.reason": { why: `${STAFF} restricting an account` },
  "user_strikes.reason": { why: "a strike's reason, which may quote what was screened" },
  "tenant_lifecycle_requests.reason": { why: `${STAFF} asking for a tenant's change` },
  "tenant_lifecycle_requests.decision_note": {
    why: `${STAFF} deciding a tenant's change`,
  },
  "tenants.status_reason": { why: `${STAFF} changing a tenant's status` },
  "tenants.name": { why: "a tenant's name, as its operator typed it" },
  "document_embeddings.content": { why: "a document's text" },
  "document_embeddings.metadata": { why: "a document's own description" },
  "groups.name": { why: "a group's name, as its owner typed it" },
  "groups.description": { why: "a group's description, as its owner typed it" },
  "groups.metadata": { why: "a group's own details" },
  "user_devices.device_name": { why: "a device's name, as its owner typed it" },
  "user_interactions.input": { why: "what a person asked (no writer today)" },
  "user_interactions.output": { why: "what was answered (no writer today)" },
  "users.display_name": { why: "the account's own name, as typed" },
  "users.real_name": { why: "the account's own name, as typed" },
  "users.ban_reason": {
    why: `${STAFF} banning an account (no writer sets a value today: each sets it to null)`,
  },
  "users.avatar_url": { why: "the account's own picture's address, as given" },
  "roles.description": { why: `${STAFF} describing a role` },
  "roles.display_name": { why: `${STAFF} naming a role` },
  "roles.description_note": { why: NOTE },
  "entitlement_groups.description": {
    why: `${STAFF} describing an entitlement group (no writer today)`,
  },
  "entitlement_groups.display_name": { why: `${STAFF} naming an entitlement group` },
  "user_ai_context.patterns": {
    why: "what was learned of a person's use (no writer today)",
  },
  "user_ai_context.preferences": {
    why: "a person's stated preferences (no writer today)",
  },
  "audit_log.details": {
    why: "an audited act's details: its text keys are what a person typed",
  },
  "agent_trajectory_steps.step": {
    why: "a run's step: its input and output quote what was asked",
  },
  "app_sessions.state": {
    why: "an app's session state, which holds what its users typed",
  },
  "app_sessions.meta": {
    why: "an app's session details, which may hold what its users typed",
  },
};

const each = (columns: readonly string[], reason: string): Record<string, string> =>
  Object.fromEntries(columns.map((c) => [c, reason]));

/** Every other text-like column, with why no person's words reach it. Keyed `table.column`. */
export const NOT_FREE_TEXT_COLUMNS: Readonly<Record<string, string>> = {
  ...each(
    [
      "agent_approval_policy.decided_by",
      "agent_approval_policy.default_approver",
      "agent_budgets.agent_id",
      "agent_budgets.period",
      "agent_budgets.scope_id",
      "agent_trajectories.scope_id",
      "agent_trajectories.subject_id",
      "agent_trajectories.subject_kind",
      "agent_trajectories.trigger",
      "ai_metrics.name",
      "ai_metrics.trace_id",
      "app_sessions.id",
      "app_sessions.produced_by",
      "applied_migrations.checksum",
      "applied_migrations.confidence",
      "applied_migrations.filename",
      `${AUTH_SESSIONS_TABLE}.csrf_token`,
      `${AUTH_SESSIONS_TABLE}.id_hash`,
      `${AUTH_SESSIONS_TABLE}.kind`,
      `${AUTH_SESSIONS_TABLE}.method`,
      `${AUTH_SESSIONS_TABLE}.revoked_reason`,
      `${AUTH_SESSIONS_TABLE}.subject`,
      "config_dual_control_seeded.key",
      "config_dual_control_seeded.outcome",
      "config_dual_control_seeded.seeded_by",
      "config_pending_approvals.action",
      "config_pending_approvals.config_key",
      "config_pending_approvals.scope",
      "consent_records.consent_type",
      "consent_records.consent_version",
      "content_safety_audit.agent_id",
      "content_safety_audit.categories_flagged",
      "content_safety_audit.context_factors",
      "content_safety_audit.input_hash",
      "content_safety_audit.request_id",
      "content_safety_audit.severity",
      "content_safety_audit.trajectory_id",
      "content_safety_audit.user_id",
      "deletion_manifest.module_name",
      "deletion_manifest.table_names",
      "document_embeddings.chunk_id",
      "document_embeddings.document_id",
      "document_embeddings.scope_key",
      "effect_ledger.effect_key",
      "effect_ledger.effect_type",
      "effect_ledger.idempotency_key",
      "effect_ledger.operation_id",
      "effect_ledger.status",
      "entitlement_groups.code",
      "guest_usage.guest_id",
      "job_schedule_outcomes.kind",
      "job_schedule_outcomes.status",
      "job_schedules.kind",
      "jobs.idempotency_key",
      "jobs.kind",
      "jobs.locked_by",
      "jobs.source",
      "jobs.status",
      "permissions.category",
      "permissions.code",
      "platform_config.category",
      "platform_config.key",
      "platform_config.permission_tier",
      "platform_config.value_type",
      "platform_config_history.change_source",
      "platform_config_history.config_key",
      "platform_config_history.scope",
      "proposals.actor_id",
      "proposals.actor_role",
      "proposals.decided_by",
      "proposals.effective_risk",
      "proposals.operation_id",
      "proposals.session_id",
      "proposals.status",
      "proposals.trajectory_id",
      "provider_usage.provider",
      "purge_log.purge_id",
      "purge_log.reason",
      "purge_log.requested_by",
      "purge_log.status",
      "purge_log.user_id",
      "rate_limit_events.bucket",
      "review_queue.claimed_by",
      "review_queue.decision",
      "review_queue.modified_action",
      "review_queue.original_decision_id",
      "review_queue.previous_account_status",
      "review_queue.priority",
      "review_queue.related_strike_id",
      "review_queue.request_id",
      "review_queue.resolved_by",
      "review_queue.source",
      "review_queue.status",
      "roles.name",
      "tenant_config_overrides.key",
      "tenant_domains.host",
      "tenant_lifecycle_requests.action",
      "tenant_lifecycle_requests.decided_by",
      "tenant_lifecycle_requests.requested_by",
      "tenant_lifecycle_requests.status",
      "tenants.slug",
      "tenants.status",
      "tenants.status_changed_by",
      "user_ai_context.user_id",
      "user_deletions.cognito_sub",
      "user_deletions.email_hash",
      "user_deletions.email_hash_key",
      "user_deletions.email_hash_scheme",
      "user_deletions.identity_pool",
      "user_deletions.requested_by",
      "user_deletions.standing",
      "user_devices.device_id",
      "user_feature_restrictions.created_by",
      "user_feature_restrictions.feature",
      "user_interactions.feature",
      "user_interactions.user_id",
      "user_strikes.agent_id",
      "user_strikes.category",
      "user_strikes.guardian_decision_id",
      "user_strikes.severity",
      "user_strikes.trajectory_id",
      "users.cognito_sub",
      "users.language_preference",
      "users.status_changed_by",
      "users.timezone",
    ],
    "an id, key, code, status, kind, hash or other value the platform chooses — not words a person types"
  ),
  ...each(
    [
      "applied_migrations.note",
      "deletion_manifest.description",
      "permissions.description",
      "permissions.display_name",
      "platform_config.description",
    ],
    "the platform's own catalog text, written by migrations and the platform's code"
  ),
  ...each(
    [
      "agent_approval_policy.rules",
      "config_pending_approvals.current_value",
      "config_pending_approvals.proposed_value",
      "platform_config.value",
      "platform_config.default_value",
      "platform_config.min_value",
      "platform_config.max_value",
      "platform_config.allowed_values",
      "platform_config_history.new_value",
      "platform_config_history.previous_value",
      "tenant_config_overrides.value",
    ],
    "a configuration value, run as typed when applied (an address in it may be the value itself); bounded by storedJsonViolation"
  ),
  ...each(
    [
      "agent_trajectories.total_cost",
      "ai_metrics.tags",
      "ai_metrics.values",
      "content_safety_audit.classifier_output",
      "content_safety_audit.context_factors_shown",
      "content_safety_audit.reasoning",
      "content_safety_audit.reasoning_shown",
      "proposals.actor_identity",
      "purge_log.steps_json",
      "user_deletions.external_erasures",
      "user_deletions.modules",
      "users.ban_note",
    ],
    "built by construction from codes, catalog keys, ids and numbers (066/067/072), never from what a person typed"
  ),
  ...each(
    [
      "jobs.last_error",
      "job_schedule_outcomes.last_error",
      "user_deletions.last_purge_error",
    ],
    "the platform's own failure wording: a JobFailure's text or the names of failed steps (platform/jobs/errors.ts)"
  ),
  ...each(
    ["effect_ledger.error"],
    "a coded failure, never text: EFFECT_FAILED, EFFECT_UNKNOWN or EFFECT_UNRESOLVED (platform/agents/external-effect.ts, the ledger's only resolver)"
  ),
  ...each(
    ["jobs.payload"],
    "a queued job's input, kept 90 days (RETENTION_REGISTER) and never shown as text; an address in it is an input the job needs, and no job is queued per person (ADR-060, residual)"
  ),
  ...each(
    ["users.email", "users.parental_consent_email"],
    "the account's own address, a typed field (not free text), erased with its row"
  ),
  ...each(
    ["audit_log.user_agent", "consent_records.user_agent"],
    "a browser's user-agent header, as sent"
  ),
  [`${AUTH_SESSIONS_TABLE}.sealed_tokens`]:
    "a session's tokens, sealed (encrypted) by the platform",
};
