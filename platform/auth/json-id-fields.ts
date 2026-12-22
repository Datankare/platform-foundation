/**
 * platform/auth/json-id-fields.ts — where an account's id can sit inside stored JSON, and what the
 * erasure does about it (platform TASK-231, review M-1)
 *
 * An id is not only a uuid or text column: a platform note keeps who approved (`approvedBy`,
 * configWithdrawn, withdrawalRecord), a step keeps who acted (`actorId`), a SQL writer builds
 * `jsonb_build_object('approvedBy', …)`. Review M-1 found an approver's id outliving their erasure
 * in config_pending_approvals.review_shown, a column the register listed as kept. So:
 *
 * - JSON_ACCOUNT_ID_KEYS: every key under which a writer stores an account's id in JSON, and
 *   JSON_OTHER_ID_KEYS: every other id-named key (a hold's, a request's, an agent's), each with
 *   why. __tests__/json-id-fields.test.ts reads every writer (a recorded text's `params`, a
 *   `shown(…)` call, a SQL write's `jsonb_build_object`) and fails on an id-named key in neither.
 * - Every json and jsonb column of the schema is claimed by an entry of the register
 *   (platform/auth/user-data.ts) whose erasure runs `jsonb_erase_id_text` over it — the id, under
 *   any key and in any string, becomes `erased` — or is in JSON_COLUMNS_WITHOUT_ACCOUNT_IDS with why
 *   no account id can be in it. __tests__/db/user-data-coverage.db.test.ts holds this to the live
 *   schema, plants an id under every JSON_ACCOUNT_ID_KEYS key in every claimed column, and after a
 *   full erasure scans every table for the id.
 * - JSON_ID_ERASURE: the claims made here (deployment-wide entries, on the owner connection: a
 *   staff member's id sits in other tenants' rows and in the catalog), one per table.
 *
 * @module platform/auth
 */

/** The keys under which a writer stores an account's id inside JSON, with where. */
export const JSON_ACCOUNT_ID_KEYS: Readonly<Record<string, string>> = {
  approvedBy:
    "who approved a withdrawn change or hold (configWithdrawn, withdrawalRecord; hold-expiry's audit record)",
  by: "who marked a hold executed (markedExecuted), or approved a change (configWithdrawn's input)",
  actorId: "who acted: a step's actor, a session's participant, an audit record",
  actor_id: "who acted, in an audit row's JSON",
  target_id: "whom an act was about, in an audit row's JSON",
  requestedBy:
    "who asked for an erasure's attestation (user_deletions.external_erasures: the erasure's own record, kept)",
};

/** Every other id-named key a writer stores in JSON: not an account's, with why. */
export const JSON_OTHER_ID_KEYS: Readonly<Record<string, string>> = {
  id: "the row's own key (a hold's, an audit record's)",
  holdId: "a held action's id",
  trajectoryId: "a run's (trajectory's) id",
  requestId: "a request's correlation id",
  agent: "an agent's name (a registered agent, never an account)",
  triggeredBy: "a Sentinel category's code (strikeReasonText), never an account",
  tenant: "a tenant's id",
};

/**
 * The JSON columns the erasure rewrites by register with jsonb_erase_id_text, beyond the ones other
 * entries of the register already claim: table → columns. Each becomes one deployment-wide entry of
 * USER_DATA_TABLES (`<table>JsonIds`).
 */
export const JSON_ID_ERASURE: Readonly<Record<string, readonly string[]>> = {
  config_pending_approvals: ["change_shown", "review_shown"],
  platform_config_history: ["change_shown"],
  roles: ["description_note"],
  agent_approval_policy: ["rules"],
  review_queue: ["notes_shown"],
  users: ["ban_note"],
  groups: ["metadata"],
  document_embeddings: ["metadata"],
  effect_ledger: ["request", "receipt"],
  jobs: ["payload"],
  content_safety_audit: ["classifier_output", "context_factors_shown", "reasoning_shown"],
};

/**
 * The JSON columns that cannot hold an account's id, each with why — every other is claimed. An app
 * lists its own in APP_JSON_COLUMNS_WITHOUT_ACCOUNT_IDS (platform/auth/app-json-columns.ts), which
 * `__tests__/db/json-id-erasure.db.test.ts` reads with this list.
 */
export const JSON_COLUMNS_WITHOUT_ACCOUNT_IDS: Readonly<Record<string, string>> = {
  "ai_metrics.values": "numbers only (a metric's measured values)",
  "agent_trajectories.total_cost": "numbers only (a run's cost)",
  "purge_log.steps_json":
    "the erasure's own record: the names of its steps and their counts, never an id",
  "user_deletions.modules": "the erasure's own record: the app's module names",
  "user_deletions.external_erasures":
    "the erasure's own record: each outside store's outcome — and, for a step closed by attestation, the two operators who attested it (`by`, `requestedBy`), kept as the record of the erasure, which must outlive it, as user_deletions.requested_by and purge_log.requested_by are",
  "config_pending_approvals.current_value":
    "a setting's value, run as typed when applied: erasing in it would change what runs",
  "config_pending_approvals.proposed_value":
    "a setting's value, run as typed when applied: erasing in it would change what runs",
  "platform_config.value": "a setting's value, run as typed",
  "platform_config.default_value": "a setting's definition (migrations)",
  "platform_config.min_value": "a setting's definition (migrations)",
  "platform_config.max_value": "a setting's definition (migrations)",
  "platform_config.allowed_values": "a setting's definition (migrations)",
  "platform_config_history.new_value": "a setting's value, as it was applied",
  "platform_config_history.previous_value": "a setting's value, as it was before",
  "tenant_config_overrides.value": "a setting's value, run as typed",
};
