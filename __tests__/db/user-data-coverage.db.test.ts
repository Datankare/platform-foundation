/**
 * @jest-environment node
 */
/**
 * Erasure and export cover every table that holds a user's data (audit X-15, E-7, E-8, RR-23),
 * against the replayed database.
 *
 * @guard a table or column holding a user's data that erasure and export do not cover
 *
 *   - Every table of the schema is classified: in the register (platform/auth/user-data.ts) or in
 *     NO_USER_DATA with its reason. A new table that is neither fails here, so it cannot hold
 *     users' data the erasure does not know about. An app inherits this test unchanged: its own
 *     tables are classified by its own declarations (helpers/user-data-classification.ts — its
 *     deletion modules' tables, its app manifest's noUserData), and an app table it does not
 *     declare fails here too.
 *   - The deletion manifest names the register's tables, and no table that does not exist (E-7).
 *   - A user with rows in every register table is erased: afterwards no row of any table still
 *     names them, the rows kept are anonymised, another user's rows are untouched, and nothing
 *     is left half-done (one transaction).
 *   - An export holds every exported section, and is refused whole when a part cannot be read.
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { randomUUID } from "node:crypto";
import { withOwnerTx, withTenantTx } from "@/platform/data";
import {
  NO_USER_DATA,
  NO_USER_DATA_COLUMNS,
  USER_DATA_TABLES,
  eraseUserData,
} from "@/platform/auth/user-data";
import {
  eraseAccount,
  hardPurgeUser,
  softDeleteUser,
} from "@/platform/auth/gdpr-deletion";
import { exportUserData, registerExportModule } from "@/platform/auth/data-export";
import { exportUserTables } from "@/platform/auth/user-data";
import { JSON_ACCOUNT_ID_KEYS } from "@/platform/auth/json-id-fields";
import { createPlatformPurgePipeline } from "@/platform/gdpr";
import { getDeletionModules } from "@/platform/auth/gdpr-deletion";
import {
  appManifestTables,
  declaredButAbsent,
  isAppColumn,
  unclassifiedTables,
  type Declarations,
} from "../helpers/user-data-classification";

const mm = require("../../scripts/module-manifest.cjs");

/** What the platform and the app declare (the app's deletion manifest rows read from the DB). */
async function declarations(t: TestTenant): Promise<Declarations> {
  const rows = (await sql(
    t,
    "select module_name, table_names from deletion_manifest"
  )) as {
    module_name: string;
    table_names: string[];
  }[];
  return {
    platformTables: new Set([
      ...USER_DATA_TABLES.map((e) => e.table),
      ...Object.keys(NO_USER_DATA),
    ]),
    appErased: new Set([
      ...appManifestTables(rows),
      ...getDeletionModules().flatMap((m) => m.tables),
    ]),
    appNoUserData: new Set(Object.keys(mm.loadManifest().noUserData ?? {})),
  };
}
import {
  DB_ENABLED,
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  type TestTenant,
} from "../helpers/db";

type Row = Record<string, unknown>;
const SUITE = "user data: erasure and export cover every table (Postgres)";

async function sql(t: TestTenant, text: string, values: unknown[] = []): Promise<Row[]> {
  return t.run(() => withTenantTx(async (tx) => (await tx.query(text, values)).rows));
}

/** As the owner, across the deployment: the attribution entries' tables (ADR-060 E3). */
async function ownerSql(text: string, values: unknown[] = []): Promise<Row[]> {
  return withOwnerTx("erasure", async (tx) => (await tx.query(text, values)).rows);
}

/**
 * The columns the register erases only across the deployment, on the owner's connection: claimed by
 * deployment entries alone (a column a tenant entry claims too is planted in the tenant, where that
 * entry runs).
 */
const DEPLOYMENT_COLUMNS = new Set(
  USER_DATA_TABLES.filter((e) => e.deployment)
    .flatMap((e) => e.columns)
    .filter((c) => !USER_DATA_TABLES.some((e) => !e.deployment && e.columns.includes(c)))
);
/** A statement about `column` (`table.column`), as the register runs it. */
async function on(t: TestTenant, column: string, text: string, values: unknown[] = []) {
  return DEPLOYMENT_COLUMNS.has(column) ? ownerSql(text, values) : sql(t, text, values);
}

/** Rows naming `user`, per register entry. */
async function remaining(t: TestTenant, user: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const entry of USER_DATA_TABLES) {
    const [r] = entry.deployment
      ? await ownerSql(entry.count, [user])
      : await sql(t, entry.count, [user]);
    out[entry.name] = r.n as number;
  }
  return out;
}

/**
 * A platform note naming $1 as JSON_ACCOUNT_ID_KEYS name it (review M-1):
 * `{"key": …, "params": {"approvedBy": $1, "by": $1, …}}`.
 */
const NOTE_NAMING = `jsonb_build_object('key', 'screens.records.config_withdrawn', 'params', jsonb_build_object(${Object.keys(
  JSON_ACCOUNT_ID_KEYS
)
  .map((k) => `'${k}', $1::text`)
  .join(", ")}))`;

/** Attribution rows naming `who` in `t` (ADR-060 E3): the register's deployment entries' tables. */
async function seedAttribution(
  t: TestTenant,
  who: string,
  overrideKey = "jobs.gdpr.retention-purge.enabled"
): Promise<void> {
  // Attribution kept for others (ADR-060 E3): rows the register's deployment entries rewrite.
  const eg = randomUUID();
  catalog.push(eg);
  const attribution: [string, unknown[]][] = [
    [
      `insert into config_pending_approvals (tenant_id, config_key, proposed_value, change_comment, requested_by, scope, change_shown, review_shown)
       values ($2::uuid, 'jobs.gdpr.retention-purge.enabled', 'true', 'seed', $1::uuid, 'tenant', ${NOTE_NAMING}, ${NOTE_NAMING})`,
      [who, t.id],
    ],
    [
      `insert into platform_config_history (tenant_id, config_key, new_value, change_comment, changed_by, scope, change_shown)
       values ($2::uuid, 'jobs.gdpr.retention-purge.enabled', 'true', 'seed', $1::uuid, 'tenant', ${NOTE_NAMING})`,
      [who, t.id],
    ],
    // Review M-1: an id held inside JSON, on every column JSON_ID_ERASURE claims. A test role's
    // name (`t…_…`), so a suite reading the seeded roles leaves it out; removed after the run.
    [
      `insert into roles (name, display_name, description, description_note)
       values ($2, 'Seed role', 'seed', ${NOTE_NAMING})`,
      [who, seededRole()],
    ],
    [
      `insert into effect_ledger (tenant_id, operation_id, effect_key, effect_type, idempotency_key, request, receipt)
       values ($2::uuid, 'op-' || $3::text, 'k', 'externalCall', 'i-' || $3::text, ${NOTE_NAMING}, ${NOTE_NAMING})`,
      [who, t.id, randomUUID()],
    ],
    [
      `insert into jobs (tenant_id, kind, payload, idempotency_key, status)
       values ($2::uuid, 'seed.kind', ${NOTE_NAMING}, 'i-' || $3::text, 'succeeded')`,
      [who, t.id, randomUUID()],
    ],
    [
      `insert into content_safety_audit (tenant_id, input_hash, trajectory_id, agent_id, request_id, user_id, classifier_output, context_factors_shown, reasoning_shown)
       values ($2::uuid, 'h', 't', 'guardian', 'r', 'someone-else', ${NOTE_NAMING}, jsonb_build_array(${NOTE_NAMING}), jsonb_build_array(${NOTE_NAMING}))`,
      [who, t.id],
    ],
    [
      `insert into document_embeddings (tenant_id, chunk_id, document_id, content, scope_key, metadata)
       values ($2::uuid, 'c-' || $3::text, 'd-' || $3::text, 'text', 'kb::shared', ${NOTE_NAMING})`,
      [who, t.id, randomUUID()],
    ],
    [
      `insert into entitlement_groups (id, code, display_name, created_by)
       values ($2::uuid, 'eg-' || $2::text, 'Seed group', $1::uuid)`,
      [who, eg],
    ],
    [
      `insert into agent_approval_policy (tenant_id, id, version, decided_by, rules)
       values ($2::uuid, gen_random_uuid(),
               (select coalesce(max(version), 0) + 1 from agent_approval_policy where tenant_id = $2::uuid),
               $1::text, ${NOTE_NAMING})`,
      [who, t.id],
    ],
    [
      `insert into tenant_lifecycle_requests (tenant_id, action, reason, requested_by, status, decided_at)
       values ($2::uuid, 'delete', 'seed reason', $1::text, 'rejected', now())`,
      [who, t.id],
    ],
    [
      `insert into tenant_config_overrides (tenant_id, key, value, updated_by)
       values ($2::uuid, $3, 'true', $1::uuid)`,
      [who, t.id, overrideKey],
    ],
  ];
  for (const [text, values] of attribution) await ownerSql(text, values);
}

/** One row of the user's in every register table the tests may write. */
async function seed(t: TestTenant, user: string, other: string): Promise<void> {
  const g = randomUUID();
  const statements: [string, unknown[]][] = [
    // Review M-1: the user's id inside another account's JSON — its ban's note, its group's
    // details.
    [`update users set ban_note = ${NOTE_NAMING} where id = $2::uuid`, [user, other]],
    [
      `insert into groups (id, name, owner_id, metadata) values ($3::uuid, 'Other''s group', $2::uuid, ${NOTE_NAMING})`,
      [user, other, randomUUID()],
    ],
    [
      `insert into review_queue (source, moderation_result, target_user_id, request_id)
       values ('escalation', '{}'::jsonb, $1::uuid, 'r1')`,
      [user],
    ],
    // The user reviewed another account's case.
    [
      `insert into review_queue (source, moderation_result, target_user_id, request_id,
                                 status, claimed_by, resolved_by, decision, notes_shown)
       values ('escalation', '{}'::jsonb, $2::uuid, 'r2', 'resolved', $1, $1, 'uphold', ${NOTE_NAMING})`,
      [user, other],
    ],
    [
      `insert into user_strikes (user_id, category, trajectory_id, agent_id, reason)
       values ($1::uuid, 'harassment', 't', 'sentinel', 'x')`,
      [user],
    ],
    [
      `insert into user_feature_restrictions (user_id, feature, created_by)
       values ($1::uuid, 'stream', 'admin')`,
      [user],
    ],
    [
      `insert into user_feature_restrictions (user_id, feature, created_by)
       values ($2::uuid, 'stream', $1)`,
      [user, other],
    ],
    [
      `insert into content_safety_audit (input_hash, trajectory_id, agent_id, request_id, user_id)
       values ('h', 't', 'guardian', 'r', $1)`,
      [user],
    ],
    [`insert into user_ai_context (user_id) values ($1)`, [user]],
    [
      `insert into auth_sessions (id_hash, kind, subject, method, csrf_token, sealed_tokens)
       values (md5('own' || $1::text) || md5($1::text), 'user', $1::text, 'password', repeat('c', 43), 'v1.sealed')`,
      [user],
    ],
    [
      `insert into app_sessions (id, state, version, meta)
       values ('s-own-' || $1::text, '{}'::jsonb, 1,
               jsonb_build_object('participants', jsonb_build_array(jsonb_build_object('actorId', $1::text))))`,
      [user],
    ],
    [
      `insert into app_sessions (id, state, version, meta)
       values ('s-shared-' || $1::text, '{}'::jsonb, 1,
               jsonb_build_object('participants', jsonb_build_array(
                 jsonb_build_object('actorId', $1::text), jsonb_build_object('actorId', $2::text))))`,
      [user, other],
    ],
    [
      `insert into user_interactions (user_id, input, output, feature) values ($1, 'i', 'o', 'f')`,
      [user],
    ],
    [
      `insert into proposals (operation_id, session_id, trajectory_id, label, actor_id,
                              actor_role, effective_risk, actor_identity)
       values ('op1', 's', 't', 'x', 'agent-1', 'agent', 'restricted',
               jsonb_build_object('actorId', 'agent-1', 'onBehalfOf', $1::text))`,
      [user],
    ],
    [
      `insert into proposals (operation_id, session_id, trajectory_id, label, actor_id,
                              actor_role, effective_risk, decided_by, status)
       values ('op2', 's', 't', 'x', $2, 'user', 'restricted', $1, 'approved')`,
      [user, other],
    ],
    [
      `insert into agent_trajectories (trigger, subject_kind, subject_id, scope_type, scope_id)
       values ('x', 'agent', 'a', 'user', $1)`,
      [user],
    ],
    [
      `insert into agent_budgets (agent_id, period, scope_type, scope_id)
       values ('a', 'day', 'user', $1)`,
      [user],
    ],
    [
      `insert into ai_metrics (name, "timestamp", tags)
       values ('m', now(), jsonb_build_object('userId', $1::text))`,
      [user],
    ],
    [
      `insert into document_embeddings (chunk_id, document_id, content, scope_key)
       values ('c', 'd', 'text', 'kb::userId=' || $1::text)`,
      [user],
    ],
    [
      `insert into rate_limit_events (bucket) values ('ai:per-user:actor:' || $1::text)`,
      [user],
    ],
    [
      `insert into groups (id, name, owner_id) values ($2::uuid, 'Test group', $1::uuid)`,
      [user, g],
    ],
    [
      `insert into group_memberships (group_id, user_id) values ($2::uuid, $1::uuid)`,
      [user, g],
    ],
    [
      `insert into group_invites (group_id, inviter_id, invitee_id)
       values ($2::uuid, $1::uuid, $3::uuid)`,
      [user, g, other],
    ],
    [
      `insert into consent_records (user_id, consent_type, consent_version, granted, ip_address)
       values ($1::uuid, 'analytics', '1', true, '192.0.2.1')`,
      [user],
    ],
    [`insert into user_devices (user_id, device_id) values ($1::uuid, 'dev')`, [user]],
    [`insert into password_policy (user_id) values ($1::uuid)`, [user]],
    [
      `insert into audit_log (action, actor_id, target_id, ip_address, user_agent)
       values ('login_success', $1::uuid, $1::uuid, '192.0.2.1', 'jest')`,
      [user],
    ],
    // Review 7 M4: the user, as a moderator, changed another account's standing.
    [`update users set status_changed_by = $1 where id = $2::uuid`, [user, other]],
    // An app session's runs (scope 'user', no scope id): the user's own session's, and the
    // shared one's, naming the user in a step — a move of the user's, with what they entered
    // (sessionMoveText, TASK-215).
    [
      `with src(subject_id, steps) as (
         values ('s-own-' || $1::text,
                 jsonb_build_array(jsonb_build_object('actor', jsonb_build_object('actorId', $1::text)))),
                ('s-shared-' || $1::text,
                 jsonb_build_array(jsonb_build_object('actor', jsonb_build_object('actorId', $1::text),
                                                      'input', jsonb_build_object('text', 'a move')),
                                   jsonb_build_object('actor', jsonb_build_object('actorId', $2::text))))),
       run as (
         insert into agent_trajectories (trigger, subject_kind, subject_id, scope_type)
         select 'session-created', 'session', subject_id, 'user' from src
         returning tenant_id, id, subject_id)
       insert into agent_trajectory_steps (tenant_id, trajectory_id, seq, step)
       select run.tenant_id, run.id, e.n - 1, e.s
         from run join src using (subject_id), jsonb_array_elements(src.steps) with ordinality e(s, n)
        order by run.id, e.n`,
      [user, other],
    ],
    // Review 8 M3: another account's records that mention the user — a case, a remembered
    // context, a session, an audit entry.
    [
      `insert into review_queue (source, moderation_result, target_user_id, request_id, explanation_chain)
       values ('escalation', jsonb_build_object('participant', $1::text), $2::uuid, 'r3',
               jsonb_build_array(jsonb_build_object('note', 'reported by ' || $1::text)))`,
      [user, other],
    ],
    [
      `insert into user_ai_context (user_id, preferences, patterns)
       values ($2, jsonb_build_object('friend', $1::text), array['plays with ' || $1::text])`,
      [user, other],
    ],
    [
      `insert into app_sessions (id, state, version, meta)
       values ('s-mention-' || $1::text, jsonb_build_object('invited', $1::text), 1,
               jsonb_build_object('participants', jsonb_build_array(jsonb_build_object('actorId', $2::text))))`,
      [user, other],
    ],
    [
      `insert into audit_log (action, actor_id, details)
       values ('admin_action', $2::uuid, jsonb_build_object('type', 'x', 'about', $1::text))`,
      [user, other],
    ],
    // Held and decided actions another account proposed about the user.
    [
      `insert into proposals (operation_id, session_id, trajectory_id, label, actor_id,
                              actor_role, effective_risk, payload, status)
       values ('op3', 's', 't', 'change_user_role', 'command-bar', 'agent', 'restricted',
               jsonb_build_object('user_identifier', $1::text), 'proposed'),
              ('op4', 's', 't', 'change_user_role', 'command-bar', 'agent', 'restricted',
               jsonb_build_object('user_identifier', $1::text), 'executed')`,
      [user],
    ],
    // TASK-193: a held action about the user, and the run it holds (heldAboutTrajectories), and
    // staff free text about the user in an audit record (auditText).
    [
      `with run as (
         insert into agent_trajectories (trigger, status, subject_kind, subject_id, scope_type)
         values ('command-bar', 'paused', 'agent', 'command-bar', 'platform') returning id
       )
       insert into proposals (operation_id, session_id, trajectory_id, label, actor_id,
                              actor_role, effective_risk, payload, status)
       select 'op5', 's', run.id::text, 'change_user_role', 'command-bar', 'agent', 'restricted',
              jsonb_build_object('user_identifier', $1::text), 'proposed'
         from run`,
      [user],
    ],
    [
      `insert into audit_log (action, actor_id, target_id, details)
       values ('admin_action', $2::uuid, $1::uuid,
               jsonb_build_object('type', 'block_user_feature', 'feature', 'chat',
                                  'reason', 'posted her home address'))`,
      [user, other],
    ],
    // Round 8, item 3: a decided hold about the user, its note in its run's step
    // (heldAboutStepNotes) and on the hold (proposalsAbout).
    [
      `with ids as (select gen_random_uuid() as hold_id),
       run as (
         insert into agent_trajectories (trigger, status, subject_kind, subject_id, scope_type)
         values ('command-bar', 'failed', 'agent', 'command-bar', 'platform')
         returning tenant_id, id
       ),
       steps as (
         insert into agent_trajectory_steps (tenant_id, trajectory_id, seq, step)
         select run.tenant_id, run.id, e.n - 1, e.s
           from ids, run, jsonb_array_elements(jsonb_build_array(
                  jsonb_build_object('proposalId', ids.hold_id::text, 'action', 'block_user_feature',
                    'input', jsonb_build_object('user_id', $1::text,
                                                'reason', 'her step reason, round 9'),
                    'output', jsonb_build_object('status', 'proposed')),
                  jsonb_build_object('proposalId', ids.hold_id::text,
                    'output', jsonb_build_object('status', 'rejected', 'note', 'she wrote from home'))))
                with ordinality e(s, n)
          order by e.n
       )
       insert into proposals (id, operation_id, session_id, trajectory_id, label, actor_id,
                              actor_role, effective_risk, payload, status, decision_note)
       select ids.hold_id, 'op6', 's', run.id::text, 'block_user_feature', 'command-bar', 'agent',
              'restricted', jsonb_build_object('user_id', $1::text, 'reason', 'her address',
                                               'note', 'a note about her, round 10'),
              'rejected', 'she wrote from home'
         from ids, run`,
      [user],
    ],
    // TASK-230 (trajectoryScopes): a run whose scope is the user's id, others' steps in it.
    [
      `insert into agent_trajectories (trigger, subject_kind, subject_id, scope_type, scope_id)
       values ('about-user', 'agent', 'helper', 'group', $1::text)`,
      [user],
    ],
    // Round 10, N-B and N-C: a run's steps — one about someone else keeps its free text; one
    // erasure step about the user keeps its listed reason.
    [
      `with run as (
         insert into agent_trajectories (trigger, status, subject_kind, subject_id, scope_type)
         values ('command-bar', 'completed', 'agent', 'command-bar', 'platform')
         returning tenant_id, id)
       insert into agent_trajectory_steps (tenant_id, trajectory_id, seq, step)
       select run.tenant_id, run.id, e.n - 1, e.s
         from run, jsonb_array_elements(jsonb_build_array(
                 jsonb_build_object('action', 'block_user_feature',
                   'input', jsonb_build_object('user_id', $2::text,
                                               'reason', 'about someone else, round 10')),
                 jsonb_build_object('action', 'purge_user_data',
                   'input', jsonb_build_object('userId', $1::text, 'reason', 'account-deletion',
                                               'operationId', 'op-round10-purge'))))
               with ordinality e(s, n)
        order by e.n`,
      [user, other],
    ],
    // Round 9, I-3: decided erasures about the user — one with a listed reason (kept), one with
    // free text in its reason (an old hold, or one held before the check: erased).
    [
      `insert into proposals (operation_id, session_id, trajectory_id, label, actor_id,
                              actor_role, effective_risk, payload, status)
       values ('op7', 's', 't', 'purge_user_data', 'command-bar', 'agent', 'restricted',
               jsonb_build_object('userId', $1::text, 'reason', 'legal-order'), 'rejected'),
              ('op8', 's', 't', 'purge_user_data', 'command-bar', 'agent', 'restricted',
               jsonb_build_object('userId', $1::text, 'reason', 'she asked, round 9 purge text'),
               'rejected')`,
      [user],
    ],
  ];
  for (const [text, values] of statements) await sql(t, text, values);
  // The entitlement catalog is platform-owned: a group is made on the owner connection.
  const group = randomUUID();
  await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query(
      "insert into entitlement_groups (id, code, display_name) values ($1::uuid, $2, 'Test')",
      [group, `test-${group}`]
    )
  );
  catalog.push(group);
  await sql(
    t,
    "insert into user_entitlements (user_id, entitlement_group_id) values ($1::uuid, $2::uuid)",
    [user, group]
  );
  await sql(
    t,
    "insert into user_entitlements (user_id, entitlement_group_id, granted_by, revoked_by) values ($1::uuid, $2::uuid, $3::uuid, $3::uuid)",
    [other, group, user]
  );
  await seedAttribution(t, user, "jobs.jobs.prune.enabled");
  // The deployment's own rows (no tenant): one each names the user, as an operator's change would.
  for (const text of [
    "update platform_config set updated_by = $1::uuid where key = (select min(key) from platform_config)",
    "update role_permissions set granted_by = $1::uuid where ctid = (select min(ctid) from role_permissions)",
    "update tenants set status_changed_by = $1::text where id = $2::uuid",
  ])
    await ownerSql(text, text.includes("$2") ? [user, t.id] : [user]);
}

/**
 * A row of the other account's in every register table, so the hostile scan has a row that is
 * not the user's to write the user's id into (review 8 M3).
 */
async function seedOther(t: TestTenant, other: string): Promise<void> {
  const statements: [string, unknown[]][] = [
    [
      `insert into review_queue (source, moderation_result, target_user_id, request_id)
       values ('escalation', '{}'::jsonb, $1::uuid, 'r-other')`,
      [other],
    ],
    [
      `insert into user_strikes (user_id, category, trajectory_id, agent_id, reason)
       values ($1::uuid, 'harassment', 't', 'sentinel', 'x')`,
      [other],
    ],
    [
      `insert into content_safety_audit (input_hash, trajectory_id, agent_id, request_id, user_id)
       values ('h', 't', 'guardian', 'r', $1)`,
      [other],
    ],
    [
      `insert into user_interactions (user_id, input, output, feature) values ($1, 'i', 'o', 'f')`,
      [other],
    ],
    [
      `insert into agent_budgets (agent_id, period, scope_type, scope_id) values ('a', 'day', 'user', $1)`,
      [other],
    ],
    [
      `insert into ai_metrics (name, "timestamp", tags) values ('m', now(), jsonb_build_object('userId', $1::text))`,
      [other],
    ],
    [
      `insert into document_embeddings (chunk_id, document_id, content, scope_key)
       values ('c2', 'd2', 'text', 'kb::userId=' || $1::text)`,
      [other],
    ],
    [
      `insert into rate_limit_events (bucket) values ('ai:per-user:actor:' || $1::text)`,
      [other],
    ],
    [
      `insert into auth_sessions (id_hash, kind, subject, method, csrf_token, sealed_tokens)
       values (md5('other' || $1::text) || md5($1::text), 'user', $1::text, 'password', repeat('c', 43), 'v1.sealed')`,
      [other],
    ],
    [
      `insert into app_sessions (id, state, version, meta)
       values ('s-other-' || $1::text, '{}'::jsonb, 1,
               jsonb_build_object('participants', jsonb_build_array(jsonb_build_object('actorId', $1::text))))`,
      [other],
    ],
    [
      `insert into groups (id, name, owner_id) values ($2::uuid, 'Other group', $1::uuid)`,
      [other, randomUUID()],
    ],
    [
      `insert into consent_records (user_id, consent_type, consent_version, granted) values ($1::uuid, 'analytics', '1', true)`,
      [other],
    ],
    [`insert into user_devices (user_id, device_id) values ($1::uuid, 'dev2')`, [other]],
    [`insert into password_policy (user_id) values ($1::uuid)`, [other]],
    [
      `insert into audit_log (action, actor_id, target_id) values ('login_success', $1::uuid, $1::uuid)`,
      [other],
    ],
    [
      `insert into agent_trajectories (trigger, subject_kind, subject_id, scope_type, scope_id)
       values ('x', 'agent', 'a', 'user', $1)`,
      [other],
    ],
  ];
  for (const [text, values] of statements) await sql(t, text, values);
  await seedAttribution(t, other);
  const [g] = await sql(t, "select id from groups where owner_id = $1::uuid", [other]);
  await sql(
    t,
    "insert into group_memberships (group_id, user_id) values ($1::uuid, $2::uuid)",
    [g.id, other]
  );
  await sql(
    t,
    "insert into group_invites (group_id, inviter_id, invitee_id) values ($1::uuid, $2::uuid, $2::uuid)",
    [g.id, other]
  );
}

/** Entitlement groups the tests made (the catalog is not a tenant's: removed by hand). */
const catalog: string[] = [];
/** Roles the tests made (the catalog's too: removed by hand). */
const seededRoles: string[] = [];
function seededRole(): string {
  const name = `tm1_${randomUUID()}`;
  seededRoles.push(name);
  return name;
}

/** Register entries the tests cannot seed (none, since review 8 M3). */
const UNSEEDED = new Set<string>();

let t: TestTenant;
let user: string;
let other: string;

if (DB_ENABLED) {
  beforeAll(connectTestDatabase);
  afterAll(async () => {
    await dropTestTenants();
    if (catalog.length > 0)
      await withOwnerTx("tenant-lifecycle", (tx) =>
        tx.query("delete from entitlement_groups where id = any($1::uuid[])", [catalog])
      );
    if (seededRoles.length > 0)
      await withOwnerTx("tenant-lifecycle", (tx) =>
        tx.query("delete from roles where name = any($1::text[])", [seededRoles])
      );
    await disconnectTestDatabase();
  });
  beforeEach(async () => {
    t = await createTestTenant();
    user = await t.user("erased");
    other = await t.user("other");
  });
}

dbDescribe(`${SUITE} classification`, () => {
  it("classifies every table of the schema, and names only tables that exist", async () => {
    const rows = await sql(
      t,
      "select tablename::text as name from pg_tables where schemaname = 'public' order by 1"
    );
    const tables = rows.map((r) => r.name as string);
    const declared = await declarations(t);
    expect(unclassifiedTables(tables, declared)).toEqual([]);
    expect(declaredButAbsent(tables, declared)).toEqual([]);
    for (const reason of Object.values(NO_USER_DATA))
      expect(reason.length).toBeGreaterThan(10);
  });

  it("the deletion manifest names the register's tables and no table that does not exist (E-7)", async () => {
    const rows = await sql(t, "select module_name, table_names from deletion_manifest");
    const all = rows.flatMap((r) => r.table_names as string[]);
    const tables = (
      await sql(
        t,
        "select tablename::text as name from pg_tables where schemaname = 'public'"
      )
    ).map((r) => r.name);
    expect(all.filter((name) => !tables.includes(name))).toEqual([]);
    const platform = rows.find((r) => r.module_name === "platform");
    expect(new Set(platform?.table_names as string[])).toEqual(
      new Set(USER_DATA_TABLES.map((e) => e.table))
    );
  });
});

describe(`${SUITE}: an app inherits the classification unchanged`, () => {
  // An app's tables, as the coverage test sees them in the app's database.
  const d: Declarations = {
    platformTables: new Set(["users", "audit_log"]),
    appErased: new Set(
      appManifestTables([
        { module_name: "platform", table_names: ["users"] },
        { module_name: "auth", table_names: ["players"] },
        {
          module_name: "playform:agent-delegation",
          table_names: ["agent_delegation_grant"],
        },
      ])
    ),
    appNoUserData: new Set(["quiz_catalog"]),
  };

  it("classifies an app table its deletion module names, or its manifest declares", () => {
    expect(
      unclassifiedTables(
        ["users", "audit_log", "agent_delegation_grant", "quiz_catalog"],
        d
      )
    ).toEqual([]);
    expect(isAppColumn("agent_delegation_grant.user_id", d)).toBe(true);
    expect(isAppColumn("users.status_changed_by", d)).toBe(false);
  });

  it("[self-test] still fails an app table nobody declares", () => {
    expect(unclassifiedTables(["users", "quiz_scores"], d)).toEqual(["quiz_scores"]);
    expect(isAppColumn("quiz_scores.user_id", d)).toBe(false);
  });

  it("a platform-written manifest row declares nothing for an app, and a declaration must exist", () => {
    expect(d.appErased.has("players")).toBe(false);
    expect(
      declaredButAbsent(["users", "audit_log", "agent_delegation_grant"], d)
    ).toEqual(["quiz_catalog"]);
  });

  it("the app manifest refuses a noUserData entry without a reason or with a bad name", () => {
    const platform = mm.loadPlatformManifest();
    expect(() =>
      mm.mergeManifests(platform, {
        app: "playform",
        modules: {},
        noUserData: { quiz_catalog: "x" },
      })
    ).toThrow(/noUserData\.quiz_catalog: say why/);
    expect(() =>
      mm.mergeManifests(platform, {
        app: "playform",
        modules: {},
        noUserData: {
          "Quiz Catalog": "the quiz catalog: questions, no answers by anyone",
        },
      })
    ).toThrow(/not a table name/);
    expect(
      mm.mergeManifests(platform, {
        app: "playform",
        modules: {},
        noUserData: { quiz_catalog: "the quiz catalog: questions, no answers by anyone" },
      }).noUserData
    ).toEqual({ quiz_catalog: "the quiz catalog: questions, no answers by anyone" });
  });
});

/**
 * Every column of a kind that can hold an identity or a text: uuid, the string types (text,
 * varchar, char, name), arrays of them, json and jsonb — of every table in public, plain or
 * partitioned (a partition is its parent's). Review 8 M3: candidates were found by name, on
 * plain tables only.
 */
const CANDIDATE_COLUMNS = `
  select r.relname || '.' || a.attname as name, format_type(a.atttypid, a.atttypmod) as type
    from pg_attribute a
    join pg_class r on r.oid = a.attrelid and r.relnamespace = 'public'::regnamespace
                   and r.relkind in ('r', 'p') and not r.relispartition
    join pg_type ty on ty.oid = a.atttypid
    left join pg_type el on el.oid = ty.typelem and ty.typcategory = 'A'
   where a.attnum > 0 and not a.attisdropped and a.attname <> 'tenant_id'
     and (ty.oid in ('uuid'::regtype, 'json'::regtype, 'jsonb'::regtype)
          or ty.typcategory = 'S'
          or el.oid in ('uuid'::regtype, 'json'::regtype, 'jsonb'::regtype)
          or el.typcategory = 'S')
   order by 1`;

dbDescribe(`${SUITE} columns`, () => {
  it("classifies every uuid, text, text[], json and jsonb column, and names only columns that exist", async () => {
    const rows = await sql(t, CANDIDATE_COLUMNS);
    // An app's own tables are its deletion module's to answer for, column by column.
    const declared = await declarations(t);
    const candidates = rows
      .map((r) => r.name as string)
      .filter((c) => !isAppColumn(c, declared));
    const claimed = new Set(USER_DATA_TABLES.flatMap((e) => e.columns));
    const listed = new Set(Object.keys(NO_USER_DATA_COLUMNS));
    expect(candidates.filter((c) => !claimed.has(c) && !listed.has(c))).toEqual([]);
    // A column is claimed or listed, not both: a claim is checked (below), a listing is not.
    expect([...claimed].filter((c) => listed.has(c))).toEqual([]);
    const all = new Set(
      (
        await sql(
          t,
          `select r.relname || '.' || a.attname as name from pg_attribute a
             join pg_class r on r.oid = a.attrelid and r.relnamespace = 'public'::regnamespace
            where a.attnum > 0 and not a.attisdropped`
        )
      ).map((r) => r.name as string)
    );
    expect([...claimed, ...listed].filter((c) => !all.has(c))).toEqual([]);
    for (const reason of Object.values(NO_USER_DATA_COLUMNS))
      expect(reason.length).toBeGreaterThan(10);
    for (const entry of USER_DATA_TABLES)
      for (const c of entry.columns)
        expect([entry.name, c.split(".")[0]]).toEqual([entry.name, entry.table]);
  });

  it("the candidate scan sees partitioned tables, arrays and json (self-test)", async () => {
    // A temporary table, on the owner connection (the tenant role may not create one): the
    // classification query's shape is what is checked.
    const shape = await withOwnerTx("tenant-lifecycle", async (tx) => {
      await tx.query(
        "create temporary table r8_scan_probe (reviewer_id uuid, requester_email text, participant_ids text[], doc json, n int) partition by list (n) "
      );
      await tx.query(
        "create temporary table r8_scan_probe_1 partition of r8_scan_probe for values in (1)"
      );
      return (
        await tx.query<{ name: string }>(
          CANDIDATE_COLUMNS.replace("'public'::regnamespace", "pg_my_temp_schema()")
        )
      ).rows.map((r) => r.name);
    });
    expect(shape).toEqual([
      "r8_scan_probe.doc",
      "r8_scan_probe.participant_ids",
      "r8_scan_probe.requester_email",
      "r8_scan_probe.reviewer_id",
    ]);
  });
});

/** JSON columns whose check requires an array of platform notes. */
const NOTE_ARRAYS = new Set([
  "content_safety_audit.context_factors_shown",
  "content_safety_audit.reasoning_shown",
]);

/**
 * What writes the user's id into a column of `type`, as $1: inside JSON, under every key
 * JSON_ACCOUNT_ID_KEYS names (review M-1).
 */
function idAs(type: string, column = ""): string {
  if (type === "uuid") return "$1::uuid";
  if (type === "uuid[]") return "array[$1::uuid]";
  if (type.endsWith("[]")) return "array[$1::text]";
  if (type === "jsonb")
    return NOTE_ARRAYS.has(column) ? `jsonb_build_array(${NOTE_NAMING})` : NOTE_NAMING;
  if (type === "json") return "json_build_object('mention', $1::text)";
  return "$1::text";
}

dbDescribe(`${SUITE} hostile scan`, () => {
  /**
   * Review 8 M3: a claim is proved. Every claimed column of another account's row is given the
   * user's id; after the erasure no row of the table holds it in that column. Before, a claim
   * counted as coverage whatever the erasure did: audit_log.details was never touched, and
   * review_queue's moderation record only on the user's own cases.
   */
  it("every claimed column, given the user's id in another row, holds it nowhere after erasure", async () => {
    await seed(t, user, other);
    await seedOther(t, other);
    const types = new Map(
      (await sql(t, CANDIDATE_COLUMNS)).map((r) => [r.name as string, r.type as string])
    );
    const claimed = [...new Set(USER_DATA_TABLES.flatMap((e) => e.columns))];
    const seeded: string[] = [];
    for (const column of claimed) {
      const [table, name] = column.split(".");
      const type = types.get(column);
      expect([column, type]).not.toEqual([column, undefined]);
      const [row] = await on(
        t,
        column,
        `select ctid::text as k from ${table} where coalesce(${name}::text, '') !~* $1::text limit 1`,
        [user]
      );
      // Every claimed table has a row that is not the user's (seedOther).
      expect([column, row === undefined]).toEqual([column, false]);
      try {
        await on(
          t,
          column,
          `update ${table} set ${name} = ${idAs(type!, column)} where ctid = $2::tid`,
          [user, row.k]
        );
      } catch (err) {
        // A key: the user already has such a row (seed), which the erasure must clear too.
        if ((err as { code?: string }).code !== "23505") throw err;
      }
      seeded.push(column);
    }
    expect(seeded).toEqual(claimed);

    // One call (ADR-060 E1): the account, the register, and its mentions and attribution across the
    // deployment (E2, E3).
    expect(await t.run(() => eraseAccount(user, user))).toMatchObject({
      recorded: true,
      purged: true,
      mentionsErased: true,
    });

    const left: string[] = [];
    for (const column of claimed) {
      const [table, name] = column.split(".");
      const [{ n }] = await on(
        t,
        column,
        `select count(*)::int as n from ${table} where coalesce(${name}::text, '') ~* $1::text`,
        [user]
      );
      if ((n as number) > 0) left.push(`${column}: ${n}`);
    }
    expect(left).toEqual([]);
  });

  /**
   * ADR-060 E3: every attribution column the register erases across the deployment, given the
   * user's id in ANOTHER tenant's row, holds it nowhere after the one call made in this tenant —
   * and a uuid column becomes null, a text column 'erased' (never a deleted record).
   */
  it("attribution in another tenant is erased by the same call: uuid null, text 'erased' (E2, E3)", async () => {
    const b = await createTestTenant();
    const columns = USER_DATA_TABLES.filter((e) => e.deployment).flatMap(
      (e) => e.columns
    );
    expect(columns.length).toBeGreaterThanOrEqual(11);
    const bOther = await b.user("b-other");
    await sql(b, "insert into user_ai_context (user_id) values ($1)", [bOther]);
    await seedOther(b, bOther);
    const types = new Map(
      (await sql(t, CANDIDATE_COLUMNS)).map((r) => [r.name as string, r.type as string])
    );
    const before: Record<string, number> = {};
    for (const column of columns) {
      const [table, name] = column.split(".");
      const scoped = [
        "tenants",
        "platform_config",
        "role_permissions",
        "entitlement_groups",
        "roles",
      ].includes(table)
        ? "true"
        : "tenant_id = $1::uuid";
      const scopeValues = scoped === "true" ? [] : [b.id];
      const [row] = await ownerSql(
        `select ctid::text as k from ${table} where ${scoped} and ${name} is not null limit 1`,
        scopeValues
      ).then(async (r) =>
        r.length
          ? r
          : ownerSql(
              `select ctid::text as k from ${table} where ${scoped} limit 1`,
              scopeValues
            )
      );
      expect([column, row === undefined]).toEqual([column, false]);
      await ownerSql(
        `update ${table} set ${name} = ${idAs(types.get(column)!, column)} where ctid = $2::tid`,
        [user, row.k]
      );
      const [{ n }] = await ownerSql(`select count(*)::int as n from ${table}`);
      before[table] = n as number;
    }
    expect(await t.run(() => eraseAccount(user, user))).toMatchObject({
      mentionsErased: true,
    });
    for (const column of columns) {
      const [table, name] = column.split(".");
      const [{ n }] = await ownerSql(
        `select count(*)::int as n from ${table} where coalesce(${name}::text, '') ~* $1::text`,
        [user]
      );
      expect([column, n]).toEqual([column, 0]);
      // The record stands (anonymised, never deleted); a text column now reads 'erased'.
      const [{ total }] = await ownerSql(`select count(*)::int as total from ${table}`);
      // (users: the erased account's own row is deleted — profile.)
      expect([table, total]).toEqual([
        table,
        before[table] - (table === "users" ? 1 : 0),
      ]);
      if (types.get(column) !== "uuid") {
        // A text column reads 'erased'; a JSON one holds 'erased' where the id was (review M-1).
        const [{ e }] = await ownerSql(
          types.get(column)?.startsWith("json")
            ? `select count(*)::int as e from ${table} where ${name}::text like '%"erased"%'`
            : `select count(*)::int as e from ${table} where ${name}::text = 'erased'`
        );
        expect([column, (e as number) > 0]).toEqual([column, true]);
      }
    }
  });
});

dbDescribe(`${SUITE} erasure`, () => {
  it("leaves no row naming the user in any table, and keeps others' rows", async () => {
    await seed(t, user, other);
    const before = await remaining(t, user);
    for (const entry of USER_DATA_TABLES) {
      if (!UNSEEDED.has(entry.name))
        expect([entry.name, before[entry.name]]).not.toEqual([entry.name, 0]);
    }
    const otherBefore = await sql(
      t,
      "select (select count(*) from review_queue where target_user_id = $1::uuid)::int as reviews, (select count(*) from user_feature_restrictions where user_id = $1::uuid)::int as restrictions, (select count(*) from proposals where actor_id = $1::text)::int as proposals",
      [other]
    );

    await expect(t.run(() => softDeleteUser(user, user))).resolves.toEqual({
      success: true,
      errors: [],
      recorded: true,
    });
    const purged = await t.run(() => hardPurgeUser(user));
    expect(purged).toMatchObject({ success: true, errors: [] });
    // The rest of the one call (TASK-231): the attribution across the deployment, resumed.
    expect(await t.run(() => eraseAccount(user, user))).toMatchObject({
      mentionsErased: true,
    });

    // Round 9, I-2: by text — the free text written about the user is gone from every run's
    // steps and every hold (a step's input reason, a decision's note, an erasure's free reason),
    // and an erasure's listed reason stays.
    for (const needle of [
      "her step reason, round 9",
      "she wrote from home",
      "her address",
      "round 9 purge text",
      // Round 10, I-B: any free-text key of a hold about the user, not only its reason.
      "a note about her, round 10",
    ]) {
      const [left] = await sql(
        t,
        `select (select count(*) from agent_trajectory_steps where step::text like '%' || $1 || '%')::int
                + (select count(*) from proposals where to_jsonb(proposals)::text like '%' || $1 || '%')::int as n`,
        [needle]
      );
      expect([needle, left.n]).toEqual([needle, 0]);
    }
    // TASK-208 (N-110): what is left in the note's place is the catalog's key, never English —
    // in the run's step and on the hold, whose own note is gone.
    const [held] = await sql(
      t,
      `select (select s.step->'output'->'note' from agent_trajectory_steps s
                where s.trajectory_id::text = p.trajectory_id and s.step->'output' ? 'note') as step_note,
              p.decision_note, p.decision_shown
         from proposals p where p.operation_id = 'op6'`,
      []
    );
    expect(held).toEqual({
      step_note: { key: "screens.records.note_erased" },
      decision_note: null,
      decision_shown: {
        key: "screens.records.note",
        params: { note: { key: "screens.records.note_erased" } },
      },
    });
    const [listed] = await sql(
      t,
      "select payload->>'reason' as reason from proposals where operation_id = 'op7'",
      []
    );
    expect(listed).toEqual({ reason: "legal-order" });
    // Round 10, N-B: a step that does not name the user keeps its free text; N-C: an erasure's
    // step keeps its listed reason.
    const [kept] = await sql(
      t,
      `select (select count(*) from agent_trajectory_steps
                where step::text like '%about someone else, round 10%')::int as other,
              (select count(*) from agent_trajectory_steps
                where step @> jsonb_build_object('input',
                  jsonb_build_object('operationId', 'op-round10-purge',
                                     'reason', 'account-deletion')))::int as listed`,
      []
    );
    expect(kept).toEqual({ other: 1, listed: 1 });

    const after = await remaining(t, user);
    // Every entry: nothing names the user — deleted, or anonymised so it no longer does. The
    // audit log keeps the account's id (it no longer names anyone) without address or browser.
    for (const entry of USER_DATA_TABLES) {
      if (entry.name === "auditLog") continue;
      expect([entry.name, after[entry.name]]).toEqual([entry.name, 0]);
    }
    const audit = await sql(
      t,
      "select ip_address, user_agent from audit_log where actor_id = $1::uuid or target_id = $1::uuid",
      [user]
    );
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((r) => r.ip_address === null && r.user_agent === null)).toBe(true);

    // Decisions about the other account stand, without the erased reviewer or approver.
    expect(
      await sql(
        t,
        "select (select count(*) from review_queue where target_user_id = $1::uuid)::int as reviews, (select count(*) from user_feature_restrictions where user_id = $1::uuid)::int as restrictions, (select count(*) from proposals where actor_id = $1::text)::int as proposals",
        [other]
      )
    ).toEqual(otherBefore);
    // N-114 (TASK-209): the other account has two cases — the one the user decided (r2) and one
    // that mentions the user (r3) — read by request, in order. The read had no order and took the
    // first row Postgres returned: the erasure's updates write new row versions, wherever a page
    // has room — which other sessions' writes change — so r3 was sometimes first ("pending").
    const reviews = await sql(
      t,
      "select request_id, status, decision, claimed_by, resolved_by from review_queue where target_user_id = $1::uuid order by request_id",
      [other]
    );
    expect(reviews).toEqual([
      {
        request_id: "r2",
        status: "resolved",
        decision: "uphold",
        claimed_by: null,
        resolved_by: null,
      },
      {
        request_id: "r3",
        status: "pending",
        decision: null,
        claimed_by: null,
        resolved_by: null,
      },
    ]);
    const [shared] = await sql(t, "select meta from app_sessions where id = $1", [
      `s-shared-${user}`,
    ]);
    expect(shared.meta).toEqual({ participants: [{ actorId: other }] });
    const [restriction] = await sql(
      t,
      "select created_by from user_feature_restrictions where user_id = $1::uuid",
      [other]
    );
    expect(restriction).toEqual({ created_by: "erased" });

    // The erasure is recorded as complete, and the steps say what was done.
    const [record] = await sql(
      t,
      "select purged_at from user_deletions where user_id = $1::uuid",
      [user]
    );
    expect(record.purged_at).toBeInstanceOf(Date);
    expect(purged.steps?.find((s) => s.name === "profile")).toMatchObject({ rows: 1 });
  });

  it("is all or nothing: a step that fails rolls every step back", async () => {
    await seed(t, user, other);
    const before = await remaining(t, user);
    await expect(
      t.run(() =>
        withTenantTx(async (tx) => {
          await eraseUserData(tx, user);
          throw new Error("a later step failed");
        })
      )
    ).rejects.toThrow("a later step failed");
    expect(await remaining(t, user)).toEqual(before);
  });

  it("a dry run counts and changes nothing; the admin purge erases and is logged", async () => {
    await seed(t, user, other);
    const before = await remaining(t, user);
    const admin = await t.user("admin");
    const dry = await t.run(() =>
      createPlatformPurgePipeline(admin).execute({
        userId: user,
        requestedBy: admin,
        reason: "admin-action",
        dryRun: true,
      })
    );
    expect(dry.status).toBe("completed");
    expect(dry.totalDeleted).toBe(Object.values(before).reduce((a, b) => a + b, 0));
    expect(await remaining(t, user)).toEqual(before);

    const run = await t.run(() =>
      createPlatformPurgePipeline(admin).execute({
        userId: user,
        requestedBy: admin,
        reason: "admin-action",
      })
    );
    expect(run.status).toBe("completed");
    expect(await sql(t, "select id from users where id = $1::uuid", [user])).toEqual([]);
    const [log] = await sql(t, "select user_id, requested_by, status from purge_log");
    expect(log).toEqual({ user_id: user, requested_by: admin, status: "completed" });
  });

  it("refuses a crafted id before any statement", async () => {
    for (const id of ["x' or '1'='1", "", "not-a-uuid"]) {
      await expect(
        t.run(() => withTenantTx((tx) => eraseUserData(tx, id)))
      ).rejects.toThrow("invalid user id");
    }
  });
});

dbDescribe(`${SUITE} export`, () => {
  it("holds every exported section of the user's, and none of another user's", async () => {
    await seed(t, user, other);
    const { data, errors } = await t.run(() => exportUserData(user));
    expect(errors).toEqual([]);
    for (const entry of USER_DATA_TABLES) {
      if (!entry.exportSql) continue;
      expect(Array.isArray(data[entry.name])).toBe(true);
      if (!UNSEEDED.has(entry.name)) {
        expect([entry.name, (data[entry.name] as Row[]).length]).not.toEqual([
          entry.name,
          0,
        ]);
      }
    }
    expect(data.profile).toMatchObject({ id: user });
    const theirs = await t.run(() => exportUserData(other));
    expect(theirs.data.strikes).toEqual([]);
    expect(theirs.data.aiInteractions).toEqual([]);
  });

  // Review 8 L2: another account's runs that mention the user are not the user's data. Before,
  // every step naming the user's id was exported, so anyone could fill a victim's export to the
  // size cap (413) by writing runs that name them.
  it("exports only the user's own steps: runs others write naming the user cannot inflate it", async () => {
    await seed(t, user, other);
    for (let i = 0; i < 40; i++)
      await sql(
        t,
        `with run as (
           insert into agent_trajectories (trigger, subject_kind, subject_id, scope_type, scope_id)
           values ('x', 'agent', 'attacker', 'group', 'g') returning tenant_id, id)
         insert into agent_trajectory_steps (tenant_id, trajectory_id, seq, step)
         select run.tenant_id, run.id, 0,
                jsonb_build_object('actor', jsonb_build_object('actorId', $2::text), 'input', jsonb_build_object('about', $1::text))
           from run`,
        [user, other]
      );
    const data = await t.run(() =>
      withTenantTx((tx) => exportUserTables(tx, user, { maxRows: 30 }))
    );
    const steps = data.trajectorySteps as { steps: { actor: { actorId: string } }[] }[];
    // The shared session's run, with the user's own step only.
    expect(steps).toHaveLength(1);
    expect(steps[0].steps.map((s) => s.actor.actorId)).toEqual([user]);
  });

  it("gives nothing when any part cannot be read (RR-23)", async () => {
    registerExportModule({
      moduleName: "db-coverage-failing",
      description: "x",
      collectData: async () => {
        throw new Error("module store down");
      },
    });
    const { data, errors } = await t.run(() => exportUserData(user));
    expect(data).toEqual({});
    // R-77/R-78: the part is named with a fixed reason; the cause is logged.
    expect(errors).toEqual(["db-coverage-failing: the read did not complete"]);
    expect(jest.requireMock("@/lib/logger").logger.error).toHaveBeenCalledWith(
      "Data export: a module could not be read",
      expect.objectContaining({
        module: "db-coverage-failing",
        error: "module store down",
      })
    );
    registerExportModule({
      moduleName: "db-coverage-failing",
      description: "x",
      collectData: async () => ({ data: {} }),
    });
  });
});
