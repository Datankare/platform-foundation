#!/usr/bin/env bash
# scripts/migration-replay.sh — build a database from zero the way a new instance is built
# (TASK-091): Supabase shim, schema baseline, then every migration the baseline does not
# record, in filename order. Any SQL error fails. Then checks what the platform needs is there.
#
# "Covered" means recorded in the baseline's applied_migrations seed — not "numbered at or below
# baseline-covers-through". A consuming app's own migrations (Playform's 007_playform_*, 031–036)
# share that number range but are not the platform's, so the baseline never contains them; they
# are replayed after it like any newer migration (TASK-119).
#
# Migrations are applied core first, then the selected product modules' (REPLAY_MODULES, default
# all — ADR-054 D5). Uses the standard PG* environment (PGHOST, PGPORT, PGUSER, PGPASSWORD,
# PGDATABASE) and expects an EMPTY database. CI runs it against a pgvector Postgres service; locally:
#   PGDATABASE=replay scripts/migration-replay.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASELINE="$ROOT/supabase/baseline/000_baseline.sql"
PSQL=(psql -X -q -v ON_ERROR_STOP=1)

through=$(sed -nE 's/^-- baseline-covers-through: ([0-9]+)$/\1/p' "$BASELINE")
[ -n "$through" ] || { echo "✗ baseline has no 'baseline-covers-through' marker"; exit 1; }

step() { echo "▸ $1"; }

step "shim"
"${PSQL[@]}" -f "$ROOT/supabase/baseline/supabase-shim.sql" >/dev/null

# Realtime, replay only: a minimal stand-in for Supabase's realtime.messages and the two
# functions 049's topic policies call, so those policies are created here and exercised below
# (049 creates them only where Realtime exists). Supabase's own definitions read the same
# settings: the request's JWT claims and the message's topic.
step "realtime stand-in (replay only)"
"${PSQL[@]}" <<'SQL' >/dev/null
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE SCHEMA IF NOT EXISTS realtime;
CREATE TABLE IF NOT EXISTS realtime.messages (
  id bigserial PRIMARY KEY,
  topic text NOT NULL,
  extension text NOT NULL DEFAULT 'broadcast',
  payload jsonb,
  private boolean NOT NULL DEFAULT true,
  inserted_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('realtime.topic', true), '') $$;
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA realtime, auth TO authenticated;
GRANT SELECT, INSERT ON realtime.messages TO authenticated;
GRANT USAGE ON SEQUENCE realtime.messages_id_seq TO authenticated;
GRANT EXECUTE ON FUNCTION realtime.topic(), auth.jwt() TO authenticated;
SQL

step "baseline (covers 001–$through)"
"${PSQL[@]}" --single-transaction -f "$BASELINE" >/dev/null

# ADR-054 D5: the core's migrations, then each selected module's (REPLAY_MODULES, comma-separated;
# default: every module in platform/modules/manifest.json), modules in dependency order — the order
# scripts/module-manifest.cjs computes. A module's migrations are listed in its manifest entry.
order=$(node "$ROOT/scripts/module-manifest.cjs" --replay-order "${REPLAY_MODULES:-}") || {
  echo "✗ migration order (platform/modules/manifest.json)"; exit 1; }
# TASK-197 (audit D-11): every migration is applied twice, the second time straight after the
# first, and must change nothing. The per-migration steps further down (049, 050–063) check a
# second application with the data each could disturb; this is the generic floor under them — the
# hand-written list had missed the platform's older migrations and every app migration (Playform's
# 007, 031–036, 052a, 052b). Compared (review round 1, L6): the catalog — columns, constraints,
# indexes, policies, triggers, functions and procedures, grants, row-level security, types and
# enums with their labels, sequences' definitions, extensions — and every public table's
# CONTENTS (a hash of its rows, not a count), so a seed that inserts twice, an update that moves
# a timestamp or a policy re-created differently is caught — except applied_migrations'
# recorded_at, which says when a migration was last recorded: a re-application records itself
# again (Playform's 031–036 set it to now()), by design. The migrations the schema baseline
# covers (001–037) are never applied by the replay — the baseline is — so they are not re-applied
# either: they were written for the chain, not against the baseline. A migration that cannot hold
# this is listed in REAPPLY_EXEMPT ("file:reason").
REAPPLY_EXEMPT=()
schema_snapshot() {
  "${PSQL[@]}" -At <<'SQL'
SELECT 'policy|' || schemaname || '.' || tablename || '.' || policyname || '|' || cmd || '|'
  || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '')
  FROM pg_policies WHERE schemaname IN ('public', 'realtime')
UNION ALL SELECT 'constraint|' || conrelid::regclass || '.' || conname || '|' || pg_get_constraintdef(oid)
  || '|' || convalidated FROM pg_constraint WHERE connamespace = 'public'::regnamespace
UNION ALL SELECT 'index|' || pg_get_indexdef(i.indexrelid) FROM pg_index i
  JOIN pg_class c ON c.oid = i.indrelid WHERE c.relnamespace = 'public'::regnamespace
UNION ALL SELECT 'column|' || a.attrelid::regclass || '.' || a.attname || '|' || format_type(a.atttypid, a.atttypmod)
  || '|' || a.attnotnull || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'function|' || p.oid::regprocedure || '|' || md5(pg_get_functiondef(p.oid)) || '|'
  || coalesce(p.proacl::text, '') FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p')
UNION ALL SELECT 'type|' || t.typname || '|' || t.typtype::text || '|' || coalesce((SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
    FROM pg_enum e WHERE e.enumtypid = t.oid), '') || '|' || coalesce(format_type(t.typbasetype, t.typtypmod), '')
  FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e', 'd')
UNION ALL SELECT 'sequence|' || s.seqrelid::regclass || '|' || s.seqtypid::regtype || '|' || s.seqincrement || '|'
  || s.seqmin || '|' || s.seqmax || '|' || s.seqcycle FROM pg_sequence s
  JOIN pg_class c ON c.oid = s.seqrelid WHERE c.relnamespace = 'public'::regnamespace
UNION ALL SELECT 'extension|' || extname || '|' || extversion FROM pg_extension
UNION ALL SELECT 'relation|' || c.oid::regclass || '|' || c.relkind::text || '|' || coalesce(c.relacl::text, '') || '|'
  || c.relrowsecurity || '|' || c.relforcerowsecurity
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S', 'v', 'm')
UNION ALL SELECT 'trigger|' || tgrelid::regclass || '.' || tgname || '|' || pg_get_triggerdef(oid)
  FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN
    (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
UNION ALL SELECT 'database|' || coalesce(datacl::text, '') FROM pg_database WHERE datname = current_database()
UNION ALL SELECT 'rows|' || c.relname || '|' || (xpath('/row/n/text()', query_to_xml(
    format('SELECT count(*) || '':'' || md5(coalesce(string_agg((to_jsonb(x) - %L)::text, '','' ORDER BY (to_jsonb(x) - %L)::text), '''')) AS n FROM public.%I x',
      CASE WHEN c.relname = 'applied_migrations' THEN 'recorded_at' ELSE '' END,
      CASE WHEN c.relname = 'applied_migrations' THEN 'recorded_at' ELSE '' END, c.relname),
    false, true, '')))[1]::text
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
UNION ALL SELECT 'config|' || md5(coalesce(string_agg(to_jsonb(c)::text, '' ORDER BY c.key), ''))
  FROM public.platform_config c
ORDER BY 1
SQL
}
# TASK-230 (ADR-059): migrations from 076 on are applied after the per-migration checks below,
# which write and read agent_trajectories.steps — the column 076 converts into rows and drops (and
# 052's re-application below restores 052's chain guard, which 076 replaces). Every check runs right
# after the migration it checks, as an instance applies them.
LATE_FROM="076"
late=$(echo "$order" | while read -r f; do [ -n "$f" ] && ! [ "${f:0:3}" \< "$LATE_FROM" ] && echo "$f"; done || true)
order=$(echo "$order" | while read -r f; do [ -n "$f" ] && [ "${f:0:3}" \< "$LATE_FROM" ] && echo "$f"; done || true)
apply_twice() {
  local f=$1
  step "migration $f (applied twice)"
  "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null
  applied=$((applied + 1))
  local before after
  before=$(schema_snapshot)
  "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null 2>&1 \
    || { echo "✗ $f failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null; exit 1; }
  after=$(schema_snapshot)
  if [ "$before" != "$after" ]; then
    echo "✗ applying $f a second time changed the database:"
    diff <(echo "$before") <(echo "$after") || true
    exit 1
  fi
}
applied=0
for f in $order; do
  if ! grep -qF "('$f', 'verified'" "$BASELINE"; then
    step "migration $f (applied twice)"
    "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null
    applied=$((applied + 1))
    exempt=""
    for x in ${REAPPLY_EXEMPT[@]+"${REAPPLY_EXEMPT[@]}"}; do [ "${x%%:*}" = "$f" ] && exempt=1; done
    [ -n "$exempt" ] && continue
    before=$(schema_snapshot)
    "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null 2>&1 \
      || { echo "✗ $f failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null; exit 1; }
    after=$(schema_snapshot)
    if [ "$before" != "$after" ]; then
      echo "✗ applying $f a second time changed the database:"
      diff <(echo "$before") <(echo "$after") || true
      exit 1
    fi
  fi
done

# TASK-203 (N-53): from 064 a migration applied before is refused when another was recorded since
# (applied_migrations_in_order). Shown here, then the steps below — which re-apply older migrations
# on purpose, to check each is idempotent against the data it could disturb — name themselves as
# deliberate re-applications (platform.migration_reapply), as a documented step would.
step "064: an older migration re-applied out of order is refused, and changes nothing"
# The oldest replayed migration that records itself (an app's own may not: Playform's 007).
oldest=$(echo "$order" | while read -r f; do
  grep -qF "('$f', 'verified'" "$BASELINE" && continue
  grep -qF "'$f'" "$ROOT/supabase/migrations/$f" && { echo "$f"; break; }
done)
newest=$("${PSQL[@]}" -At -c "SELECT filename FROM public.applied_migrations ORDER BY recorded_at DESC, filename DESC LIMIT 1")
if [ -n "$oldest" ] && [ "$oldest" != "$newest" ]; then
  before=$(schema_snapshot)
  refused=$("${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$oldest" 2>&1 >/dev/null || true)
  case "$refused" in
    *"re-applying an older migration out of order is refused"*) ;;
    *) echo "✗ re-applying $oldest after $newest was not refused: $refused"; exit 1 ;;
  esac
  [ "$before" = "$(schema_snapshot)" ] \
    || { echo "✗ the refused re-application of $oldest changed the database"; exit 1; }
fi
# Named as a deliberate re-application, an older one is applied: 063 (it only records its checksum
# again, so nothing later depends on what it would put back).
PGOPTIONS="${PGOPTIONS:-} -c platform.migration_reapply=063_applied_migrations_checksum.sql" \
  "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/063_applied_migrations_checksum.sql" >/dev/null \
  || { echo "✗ 063 named as a deliberate re-application was still refused"; exit 1; }
export PGOPTIONS="${PGOPTIONS:-} -c platform.migration_reapply=all"

step "064: retention settings seeded; both retention duties dual-controlled once — an operator's removal stands; purge_log takes indeterminate"
# The platform's eight by name (an app's own retention settings may sit beside them: Playform's 064a).
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.platform_config WHERE key IN ('retention.network_identifiers_days', 'retention.user_interactions_days', 'retention.ai_metrics_days', 'retention.content_safety_audit_days', 'retention.effect_ledger_days', 'retention.guest_usage_days', 'retention.app_sessions_days', 'retention.agent_budgets_days') AND category = 'retention' AND permission_tier = 'safety' AND NOT tenant_overridable")" = "8" ] \
  || { echo "✗ 064 did not seed the eight operator-only retention settings"; exit 1; }
for k in jobs.agents.trajectory-retention.enabled jobs.data.retention.enabled; do
  [ "$("${PSQL[@]}" -At -c "SELECT (value @> to_jsonb('$k'::text))::text FROM public.platform_config WHERE key = 'config.dual_control_keys'")" = "true" ] \
    || { echo "✗ 064 did not put $k under dual control"; exit 1; }
done
# An operator removes one (a governed change, recorded in the history); 064 applied again keeps it out.
"${PSQL[@]}" >/dev/null <<'SQL'
WITH before AS (SELECT value FROM public.platform_config WHERE key = 'config.dual_control_keys')
INSERT INTO public.platform_config_history (config_key, previous_value, new_value, change_comment, change_source, scope)
SELECT 'config.dual_control_keys', b.value, b.value - 'jobs.data.retention.enabled', 'replay-064', 'replay', 'platform' FROM before b;
UPDATE public.platform_config SET value = value - 'jobs.data.retention.enabled' WHERE key = 'config.dual_control_keys';
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/064_retention_and_migration_order.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT (value @> '[\"jobs.data.retention.enabled\"]'::jsonb)::text FROM public.platform_config WHERE key = 'config.dual_control_keys'")" = "false" ] \
  || { echo "✗ applying 064 again put back a dual-control key an operator removed"; exit 1; }
"${PSQL[@]}" >/dev/null <<'SQL'
UPDATE public.platform_config SET value = value || '["jobs.data.retention.enabled"]'::jsonb WHERE key = 'config.dual_control_keys';
DELETE FROM public.platform_config_history WHERE change_comment = 'replay-064';
SQL
purge_status_def=$("${PSQL[@]}" -At -c "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'purge_log_status_check'")
grep -q "indeterminate" <<<"$purge_status_def" \
  || { echo "✗ purge_log does not accept a purge recorded indeterminate"; exit 1; }

step "065: a duplicated role's note is a catalog key and values; one written before is migrated, once"
# A role written by duplicate_role before 065, as its SQL wrote it; 065 applied again migrates it.
"${PSQL[@]}" >/dev/null <<'SQL'
INSERT INTO public.roles (name, display_name, description, is_default, sort_order)
SELECT 'replay_065_copy', 'Replay 065', 'Duplicated from ' || r.name || '. Its own words.', false, 900
  FROM public.roles r ORDER BY r.name LIMIT 1;
INSERT INTO public.roles (name, display_name, description, is_default, sort_order)
VALUES ('replay_065_written', 'Replay 065 b', 'Duplicated from the old catalog, by hand', false, 901);
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/065_role_description_note.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT description || '|' || (description_note->>'key') || '|' || (description_note->'params'->>'source' = (SELECT name::text FROM public.roles WHERE name <> 'replay_065_copy' AND name <> 'replay_065_written' ORDER BY name LIMIT 1))::text FROM public.roles WHERE name = 'replay_065_copy'")" = "Its own words.|screens.admin_console.roles.duplicated_from|true" ] \
  || { echo "✗ 065 did not migrate a duplicated role's English note to its key and values"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT (description_note IS NULL)::text || '|' || description FROM public.roles WHERE name = 'replay_065_written'")" = "true|Duplicated from the old catalog, by hand" ] \
  || { echo "✗ 065 changed a description an administrator wrote"; exit 1; }
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/065_role_description_note.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT description FROM public.roles WHERE name = 'replay_065_copy'")" = "Its own words." ] \
  || { echo "✗ 065 applied twice changed a migrated role again"; exit 1; }
"${PSQL[@]}" -c "DELETE FROM public.roles WHERE name IN ('replay_065_copy', 'replay_065_written')" >/dev/null

step "066: the platform's notes are a catalog key and values; ones written before are migrated, once — a person's are not"
# Rows as the code before 066 wrote them (a withdrawal's composed note, its undecided form with
# who and when unknown, the erased note's placeholder, one of 046's notes, a carried-over ban's
# reason, a run's steps), and a person's own words beside each; 066 applied again migrates them.
"${PSQL[@]}" --single-transaction >/dev/null <<'SQL'
INSERT INTO public.proposals (tenant_id, id, operation_id, session_id, trajectory_id, label, actor_id, actor_role, effective_risk, status, decided_by, decision_note)
SELECT t.id, v.id::uuid, v.op, 'replay', 'replay', 'replay', 'replay', 'replay', 'low', v.status, 'replay', v.note
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES
         ('06600000-0000-4000-8000-000000000001', 'replay-066-a', 'rejected', 'Approved by alice at 2026-01-02T03:04:05.000Z, never run; withdrawn: expired: not run within 1 day of its approval'),
         ('06600000-0000-4000-8000-000000000002', 'replay-066-b', 'rejected', E'Approved by unknown at unknown, its run undecided; withdrawn, verified not applied: checked\non two lines'),
         ('06600000-0000-4000-8000-000000000003', 'replay-066-c', 'rejected', 'erased with the account it was about'),
         ('06600000-0000-4000-8000-000000000004', 'replay-066-d', 'superseded', 'Superseded by migration 046: another proposal for this operation is newer.'),
         ('06600000-0000-4000-8000-000000000005', 'replay-066-e', 'rejected', 'Approved by hand, as a person wrote it')
       ) AS v(id, op, status, note);
INSERT INTO public.users (tenant_id, id, role_id, account_status, banned_at, ban_reason)
SELECT t.id, ('0660000' || n || '-0000-4000-8000-000000000000')::uuid, r.id, 'banned', now(),
       CASE n WHEN 1 THEN 'A ban on this address carried over to a new account.' ELSE 'Spam, as a moderator wrote it' END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (SELECT id FROM public.roles ORDER BY name LIMIT 1) r, generate_series(1, 2) n;
INSERT INTO public.agent_trajectories (tenant_id, id, trigger, subject_kind, subject_id, steps)
SELECT t.id, '06600000-0000-4000-8000-0000000000a1', 'replay', 'agent', 'replay-066', '[
   {"action": "trajectory-abandoned", "output": {"status": "failed", "reason": "no activity and no open hold since 2026-01-01T00:00:00Z"}},
   {"action": "replay", "output": {"note": "Approved by bob at 2026-01-01T00:00:00.000Z, never run; withdrawn: gone"}},
   {"action": "replay", "output": {"note": "erased with the account it was about"}},
   {"action": "replay", "output": {"note": "Approved by hand"}}]'::jsonb
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t;
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/066_recorded_notes.sql" >/dev/null
r066() {
  "${PSQL[@]}" -At <<'SQL'
SELECT string_agg(coalesce(decision_note, '-') || '|' || coalesce(decision_shown::text, '-'), E'\n' ORDER BY id)
  FROM public.proposals WHERE operation_id LIKE 'replay-066-%';
SELECT string_agg(coalesce(ban_reason, '-') || '|' || coalesce(ban_note::text, '-'), E'\n' ORDER BY id)
  FROM public.users WHERE id::text LIKE '0660000%';
SELECT steps::text FROM public.agent_trajectories WHERE subject_id = 'replay-066';
SQL
}
expected066='expired: not run within 1 day of its approval|{"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "alice"}}
checked
on two lines|{"key": "screens.records.withdrawn_undecided", "params": {"approvedAt": {"key": "screens.records.unknown"}, "approvedBy": {"key": "screens.records.unknown"}}}
-|{"key": "screens.records.note", "params": {"note": {"key": "screens.records.note_erased"}}}
-|{"key": "screens.records.superseded_newer_proposal"}
Approved by hand, as a person wrote it|-
-|{"key": "screens.records.ban_carried_over"}
Spam, as a moderator wrote it|-
[{"action": "trajectory-abandoned", "output": {"reason": {"key": "screens.records.trajectory_abandoned", "params": {"since": "2026-01-01T00:00:00Z"}}, "status": "failed"}}, {"action": "replay", "output": {"note": "gone", "decision": {"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-01T00:00:00.000Z", "approvedBy": "bob"}}}}, {"action": "replay", "output": {"note": {"key": "screens.records.note_erased"}}}, {"action": "replay", "output": {"note": "Approved by hand"}}]'
got066=$(r066)
[ "$got066" = "$expected066" ] \
  || { echo "✗ 066 did not migrate the platform's English notes to their keys and values (or changed a person's):"; diff <(echo "$expected066") <(echo "$got066") || true; exit 1; }
before=$(schema_snapshot)
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/066_recorded_notes.sql" >/dev/null
[ "$before" = "$(schema_snapshot)" ] && [ "$(r066)" = "$expected066" ] \
  || { echo "✗ 066 applied twice changed a migrated row again"; exit 1; }
"${PSQL[@]}" >/dev/null <<'SQL'
DELETE FROM public.proposals WHERE operation_id LIKE 'replay-066-%';
DELETE FROM public.users WHERE id::text LIKE '0660000%';
DELETE FROM public.agent_trajectories WHERE subject_id = 'replay-066';
SQL

step "067: the platform's notes TypeScript wrote are a catalog key and values or a code; ones written before are migrated, once — a person's are not"
# Rows as the code before 067 wrote them — a lapsed, undecided, withdrawn, refused, superseded,
# duplicate or stale hold's note, a decision's default note, a kept run's note, "marked executed
# by …", a system withdrawal of a two-person approval (and 062's), a change's comment the
# platform made, the Sentinel's ban and strike reasons, the reaper's note, the effect ledger's
# reasons, a dead lease — and a person's own words beside each; 067 applied again migrates them.
"${PSQL[@]}" --single-transaction >/dev/null <<'SQL'
INSERT INTO public.proposals (tenant_id, id, operation_id, session_id, trajectory_id, label, actor_id, actor_role, effective_risk, status, decided_by, decision_note, decision_shown, last_run_error)
SELECT t.id, v.id::uuid, v.op, 'replay', 'replay', 'replay', 'replay', 'replay', 'low', v.status, 'replay', v.note, v.shown::jsonb, v.run
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES
         ('06700000-0000-4000-8000-000000000001', 'replay-067-a', 'rejected', 'expired: not run within 7 days of its approval', '{"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "alice"}}', NULL),
         ('06700000-0000-4000-8000-000000000002', 'replay-067-b', 'rejected', 'expired: not decided within 1 day of being requested', NULL, NULL),
         ('06700000-0000-4000-8000-000000000003', 'replay-067-c', 'rejected', 'rejected_after_run_failed', '{"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": {"key": "screens.records.unknown"}, "approvedBy": "bob"}}', 'run failed, approval kept: approvals.run_failed'),
         ('06700000-0000-4000-8000-000000000004', 'replay-067-d', 'rejected', 'verified that its run did not take effect', '{"key": "screens.records.withdrawn_undecided", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "carol"}}', NULL),
         ('06700000-0000-4000-8000-000000000005', 'replay-067-e', 'approved', 'approved again: verified that its run did not take effect', NULL, 'run did not end within its lease; its outcome is unknown — verify, then mark it executed, approve it again or withdraw it'),
         ('06700000-0000-4000-8000-000000000006', 'replay-067-f', 'executed', NULL, NULL, 'marked executed by dave: verified as applied'),
         ('06700000-0000-4000-8000-000000000007', 'replay-067-g', 'executed', NULL, NULL, E'marked executed by erin: checked the\nlog by hand'),
         ('06700000-0000-4000-8000-000000000008', 'replay-067-h', 'superseded', 'state advanced 3 -> 5; approval is stale', NULL, NULL),
         ('06700000-0000-4000-8000-000000000009', 'replay-067-i', 'rejected', 'duplicate of hold 06700000-0000-4000-8000-000000000001, which stands', NULL, NULL),
         ('06700000-0000-4000-8000-00000000000a', 'replay-067-j', 'rejected', 'withdrawn: superseded — every agent was suspended: breach, as an operator wrote it', NULL, NULL),
         ('06700000-0000-4000-8000-00000000000b', 'replay-067-k', 'rejected', 'refused: "jobs.config.expire-approvals.enabled" turns on a job that is now required — always on, and set only as the platform default', '{"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "frank"}}', NULL),
         ('06700000-0000-4000-8000-00000000000c', 'replay-067-l', 'approved', NULL, NULL, 'run failed, approval kept: the run raised an error (the detail is in the log)'),
         ('06700000-0000-4000-8000-00000000000d', 'replay-067-m', 'approved', NULL, NULL, 'commit failed, approval kept'),
         ('06700000-0000-4000-8000-00000000000e', 'replay-067-n', 'rejected', 'expired: not run within 7 days of its approval, as a person wrote it', '{"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "gina"}}', 'run failed because I said so')
       ) AS v(id, op, status, note, shown, run);
INSERT INTO public.agent_trajectories (tenant_id, id, trigger, subject_kind, subject_id, steps)
SELECT t.id, '06700000-0000-4000-8000-0000000000a1', 'replay', 'agent', 'replay-067', '[
   {"action": "replay", "output": {"note": "expired: not run within 7 days of its approval", "decision": {"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "alice"}}}},
   {"action": "replay", "output": {"note": "marked executed by dave: verified as applied", "outputRecorded": false}},
   {"action": "replay", "output": {"note": "commit failed, approval kept"}},
   {"action": "replay", "output": {"note": "expired: as a person wrote it"}}]'::jsonb
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t;
INSERT INTO public.config_pending_approvals (tenant_id, id, config_key, proposed_value, change_comment, impact_summary, status, review_comment, scope)
SELECT t.id, v.id::uuid, 'signups_enabled', 'false'::jsonb, v.comment, v.impact, v.status::config_approval_status, v.review, 'tenant'
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES
         ('06700000-0000-4000-8000-0000000000b1', 'Changed on the config page', 'Changing "signups_enabled" from true to false. Disabling signups prevents new account creation.', 'rejected', 'withdrawn by the system: stale — "signups_enabled" changed since it was requested (approved by 06700000-0000-4000-8000-0000000000c1 at 2026-01-02T03:04:05.000Z)'),
         ('06700000-0000-4000-8000-0000000000b2', 'Turned off for the launch, as a person wrote it', NULL, 'rejected', 'withdrawn by the system: "jobs.config.expire-approvals.enabled" turns on a job that is now required — always on, and set only as the platform default (migration 062)'),
         ('06700000-0000-4000-8000-0000000000b3', 'Tenant settings', NULL, 'rejected', 'withdrawn: superseded — a power reduction was applied to the key'),
         ('06700000-0000-4000-8000-0000000000b4', 'why not', NULL, 'rejected', 'Not now, as a reviewer wrote it')
       ) AS v(id, comment, impact, status, review);
INSERT INTO public.platform_config_history (tenant_id, id, config_key, new_value, change_comment, scope)
SELECT t.id, v.id::uuid, 'signups_enabled', 'true'::jsonb, v.comment, 'tenant'
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES
         ('06700000-0000-4000-8000-0000000000d1', 'Approved: Changed on the config page'),
         ('06700000-0000-4000-8000-0000000000d2', 'Approved: launch week, as a person wrote it'),
         ('06700000-0000-4000-8000-0000000000d3', 'Emergency: every agent suspended — leaked key'),
         ('06700000-0000-4000-8000-0000000000d4', 'Command bar: Set the scope of agent-1 to read, write, and admin'),
         ('06700000-0000-4000-8000-0000000000d5', 'Command bar: Set the token ceiling of agent-1 to 3,600 seconds'),
         ('06700000-0000-4000-8000-0000000000d6', 'Remove signups_enabled from dual-control'),
         ('06700000-0000-4000-8000-0000000000d7', 'Use the platform default'),
         ('06700000-0000-4000-8000-0000000000d8', 'Command bar: something a person typed')
       ) AS v(id, comment);
INSERT INTO public.users (tenant_id, id, role_id, account_status, banned_at, ban_reason)
SELECT t.id, ('0670000' || n || '-0000-4000-8000-000000000000')::uuid, r.id, 'banned', now(),
       CASE n WHEN 1 THEN 'Automatic ban: strike threshold exceeded' ELSE 'Spam, as a moderator wrote it' END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (SELECT id FROM public.roles ORDER BY name LIMIT 1) r, generate_series(1, 2) n;
INSERT INTO public.review_queue (tenant_id, id, source, status, moderation_result, target_user_id, request_id, reviewer_notes)
SELECT t.id, ('0670000' || n || '-0000-4000-8000-0000000000e0')::uuid, 'escalation', 'resolved', '{}'::jsonb,
       '06700001-0000-4000-8000-000000000000', 'replay-067',
       CASE n WHEN 1 THEN 'Auto-blocked: escalation exceeded the 24h SLA without human review (ADR-041).' ELSE 'Upheld, as a reviewer wrote it' END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t, generate_series(1, 2) n;
INSERT INTO public.user_strikes (tenant_id, id, user_id, category, severity, trajectory_id, agent_id, reason)
SELECT t.id, ('0670000' || n || '-0000-4000-8000-0000000000f0')::uuid, '06700001-0000-4000-8000-000000000000',
       'hate', 'high', 'replay', 'sentinel',
       CASE n WHEN 1 THEN 'Guardian blocked content: hate (severity: high, triggered by: classifier).'
              WHEN 2 THEN 'Guardian blocked content: spam (severity: high, triggered by: classifier).'
              ELSE 'manual strike' END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t, generate_series(1, 3) n;
INSERT INTO public.effect_ledger (tenant_id, operation_id, effect_key, effect_type, status, idempotency_key, error)
SELECT t.id, 'replay-067', 'e' || n, 'externalCall', 'failed', 'replay-067-' || n,
       CASE n WHEN 1 THEN 'the call failed (the detail is in the log)'
              WHEN 2 THEN 'unresolved entry found on retry; downstream state unknown'
              ELSE 'a downstream said no' END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t, generate_series(1, 3) n;
INSERT INTO public.jobs (tenant_id, kind, idempotency_key, status, last_error)
SELECT t.id, 'replay.r067', 'replay-067-' || n, 'dead',
       CASE n WHEN 1 THEN 'The worker running the last attempt stopped before it finished (its lease expired).' ELSE 'sqlstate:57014' END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t, generate_series(1, 2) n;
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/067_recorded_notes_written_by_code.sql" >/dev/null
r067() {
  "${PSQL[@]}" -At <<'SQL'
SELECT string_agg(operation_id || '|' || coalesce(decision_note, '-') || '|' || coalesce(decision_shown::text, '-') || '|' || coalesce(last_run_error, '-'), E'\n' ORDER BY operation_id)
  FROM public.proposals WHERE operation_id LIKE 'replay-067-%';
SELECT steps::text FROM public.agent_trajectories WHERE subject_id = 'replay-067';
SELECT string_agg(change_comment || '|' || coalesce(change_shown::text, '-') || '|' || coalesce(impact_summary, '-') || '|' || coalesce(review_comment, '-') || '|' || coalesce(review_shown::text, '-'), E'\n' ORDER BY id)
  FROM public.config_pending_approvals WHERE id::text LIKE '06700000-%';
SELECT string_agg(change_comment || '|' || coalesce(change_shown::text, '-'), E'\n' ORDER BY id)
  FROM public.platform_config_history WHERE id::text LIKE '06700000-%';
SELECT string_agg(coalesce(ban_reason, '-') || '|' || coalesce(ban_note::text, '-'), E'\n' ORDER BY id)
  FROM public.users WHERE id::text LIKE '0670000%';
SELECT string_agg(coalesce(reviewer_notes, '-') || '|' || coalesce(notes_shown::text, '-'), E'\n' ORDER BY id)
  FROM public.review_queue WHERE request_id = 'replay-067';
SELECT string_agg(reason, E'\n' ORDER BY id) FROM public.user_strikes WHERE trajectory_id = 'replay' AND id::text LIKE '0670000%';
SELECT string_agg(error, E'\n' ORDER BY effect_key) FROM public.effect_ledger WHERE operation_id = 'replay-067';
SELECT string_agg(last_error, E'\n' ORDER BY idempotency_key) FROM public.jobs WHERE kind = 'replay.r067';
SQL
}
expected067='replay-067-a|-|{"key": "screens.records.withdrawn_after_approval", "params": {"note": {"key": "screens.records.expired_unused", "params": {"days": 7}}, "approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "alice"}}|-
replay-067-b|-|{"key": "screens.records.expired_undecided", "params": {"days": 1}}|-
replay-067-c|-|{"key": "screens.records.withdrawn_after_approval", "params": {"note": {"key": "screens.records.withdrawn_run_failed"}, "approvedAt": {"key": "screens.records.unknown"}, "approvedBy": "bob"}}|approvals.run_failed
replay-067-d|-|{"key": "screens.records.withdrawn_undecided", "params": {"note": {"key": "screens.records.verified_not_applied"}, "approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "carol"}}|-
replay-067-e|-|{"key": "screens.records.approved_again"}|screens.held.note_indeterminate
replay-067-f|-|{"key": "screens.records.marked_executed", "params": {"by": "dave", "note": {"key": "screens.records.verified_applied"}}}|-
replay-067-g|-|{"key": "screens.records.marked_executed", "params": {"by": "erin", "note": "checked the\nlog by hand"}}|-
replay-067-h|-|{"key": "screens.records.stale_state", "params": {"current": 5, "observed": 3}}|-
replay-067-i|-|{"key": "screens.records.duplicate_of", "params": {"holdId": "06700000-0000-4000-8000-000000000001"}}|-
replay-067-j|-|{"key": "screens.records.superseded", "params": {"reason": {"key": "screens.records.agents_suspended", "params": {"reason": "breach, as an operator wrote it"}}}}|-
replay-067-k|-|{"key": "screens.records.withdrawn_after_approval", "params": {"note": {"key": "screens.records.refused", "params": {"reason": {"key": "screens.records.required_job", "params": {"key": "jobs.config.expire-approvals.enabled"}}}}, "approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "frank"}}|-
replay-067-l|-|-|screens.held.note_run_failed
replay-067-m|-|-|screens.held.note_commit_failed
replay-067-n|expired: not run within 7 days of its approval, as a person wrote it|{"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "gina"}}|run failed because I said so
[{"action": "replay", "output": {"note": {"key": "screens.records.expired_unused", "params": {"days": 7}}, "decision": {"key": "screens.records.withdrawn_after_approval", "params": {"approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "alice"}}}}, {"action": "replay", "output": {"note": {"key": "screens.records.marked_executed", "params": {"by": "dave", "note": {"key": "screens.records.verified_applied"}}}, "outputRecorded": false}}, {"action": "replay", "output": {"note": {"key": "screens.held.note_commit_failed"}}}, {"action": "replay", "output": {"note": "expired: as a person wrote it"}}]
|{"key": "screens.records.changed_on_page"}|-|-|{"key": "screens.records.config_withdrawn", "params": {"why": {"key": "screens.records.config_stale", "params": {"key": "signups_enabled"}}, "approvedAt": "2026-01-02T03:04:05.000Z", "approvedBy": "06700000-0000-4000-8000-0000000000c1"}}
Turned off for the launch, as a person wrote it|-|-|-|{"key": "screens.records.config_required_job_062", "params": {"why": {"key": "screens.records.required_job", "params": {"key": "jobs.config.expire-approvals.enabled"}}}}
|{"key": "screens.records.changed_on_page"}|-|-|{"key": "screens.records.superseded", "params": {"reason": {"key": "screens.records.power_reduced"}}}
why not|-|-|Not now, as a reviewer wrote it|-
|{"key": "screens.records.change_approved", "params": {"note": {"key": "screens.records.changed_on_page"}}}
|{"key": "screens.records.change_approved", "params": {"note": "launch week, as a person wrote it"}}
|{"key": "screens.records.emergency_suspended", "params": {"reason": "leaked key"}}
|{"key": "screens.admin_console.results.command_bar_comment", "params": {"what": {"key": "screens.admin_console.results.agent_scope", "params": {"agent": "agent-1", "count": 3, "scopes": ["read", "write", "admin"]}}}}
|{"key": "screens.admin_console.results.command_bar_comment", "params": {"what": {"key": "screens.admin_console.results.agent_ttl", "params": {"agent": "agent-1", "seconds": 3600}}}}
|{"key": "screens.records.dual_control_removed", "params": {"key": "signups_enabled"}}
|{"key": "screens.records.reset_to_default"}
Command bar: something a person typed|-
-|{"key": "screens.records.ban_strike_threshold"}
Spam, as a moderator wrote it|-
-|{"key": "screens.records.escalation_auto_blocked", "params": {"hours": 24}}
Upheld, as a reviewer wrote it|-
guardian_block:classifier
Guardian blocked content: spam (severity: high, triggered by: classifier).
manual strike
screens.records.effect_failed
screens.records.effect_unresolved
a downstream said no
lease_expired
sqlstate:57014'
got067=$(r067)
[ "$got067" = "$expected067" ] \
  || { echo "✗ 067 did not migrate the platform's English notes to their keys and codes (or changed a person's):"; diff <(echo "$expected067") <(echo "$got067") || true; exit 1; }
before=$(schema_snapshot)
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/067_recorded_notes_written_by_code.sql" >/dev/null
[ "$before" = "$(schema_snapshot)" ] && [ "$(r067)" = "$expected067" ] \
  || { echo "✗ 067 applied twice changed a migrated row again"; exit 1; }
step "067: the moderation pipeline's reasons, factors and classifier notes are catalog keys; ones written before are migrated part by part, once — a person's are not"
# Rows as the Guardian wrote them before 067: a reasoning of several parts, one escalation, one a
# person wrote; factors of the pipeline's and one of a person's; a classifier note and a model's
# own words. 067 applied again migrates them; applied twice, nothing changes.
"${PSQL[@]}" -q <<'SQL'
INSERT INTO public.content_safety_audit (tenant_id, id, input_hash, trajectory_id, agent_id, request_id, reasoning, context_factors, classifier_output)
SELECT t.id, v.id::uuid, 'h', 'replay', 'guardian', 'replay-067-m', v.reasoning, v.factors::text[], v.classifier::jsonb
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES
         ('06700000-0000-4000-8000-0000000000f1', 'Context: ai-output: strikes not attributed to user; language-context: en → fr. Classifier: safe (confidence 0.93). Low-severity blocklist match — warning applied.', '{"ai-output: strikes not attributed to user","language-context: en → fr"}', '{"safe": true, "reason": "looks fine"}'),
         ('06700000-0000-4000-8000-0000000000f2', 'Confidence 0.40 below threshold 0.5 for adult (18+) — escalating for human review.', '{"repeat-flags: 3+ flags in last 24h","a factor a person wrote"}', '{"safe": false, "reason": "Classifier unavailable"}'),
         ('06700000-0000-4000-8000-0000000000f3', 'Blocked by a moderator by hand.', '{}', NULL),
         ('06700000-0000-4000-8000-0000000000f4', 'Adjusted severity high ≥ block threshold medium for child (under 13). Something else.', '{}', NULL)
       ) AS v(id, reasoning, factors, classifier);
INSERT INTO public.review_queue (tenant_id, id, source, status, moderation_result, target_user_id, request_id)
SELECT t.id, v.id::uuid, 'escalation', 'pending', v.result::jsonb, '06700001-0000-4000-8000-000000000000', 'replay-067-mq'
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES
         ('06700000-0000-4000-8000-0000000000e1', '{"action": "escalate", "reasoning": "Screening run did not complete — escalated for human review (fail-closed).", "contextFactors": ["clean-history: user has long clean record", "by hand"], "classifierOutput": {"safe": false, "reason": "Classifier answer not fully readable (reason is not text)"}}'),
         ('06700000-0000-4000-8000-0000000000e2', '{"action": "block", "reasoning": "hand-written reason", "contextFactors": []}')
       ) AS v(id, result);
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/067_recorded_notes_written_by_code.sql" >/dev/null
r067m() {
  "${PSQL[@]}" -At <<'SQL'
SELECT string_agg(reasoning || '|' || coalesce(reasoning_shown::text, '-') || '|' || array_to_string(context_factors, ',') || '|' || coalesce(context_factors_shown::text, '-') || '|' || coalesce(classifier_output::text, '-'), E'\n' ORDER BY id)
  FROM public.content_safety_audit WHERE request_id = 'replay-067-m';
SELECT string_agg(moderation_result::text, E'\n' ORDER BY id) FROM public.review_queue WHERE request_id = 'replay-067-mq';
SQL
}
expected067m='|[{"key": "screens.moderation.reasons.context", "params": {"factors": [{"key": "screens.moderation.factors.ai_output"}, {"key": "screens.moderation.factors.language_context", "params": {"source": "en", "target": "fr"}}]}}, {"key": "screens.moderation.reasons.safe", "params": {"confidence": "0.93"}}, {"key": "screens.moderation.reasons.low_blocklist"}]||[{"key": "screens.moderation.factors.ai_output"}, {"key": "screens.moderation.factors.language_context", "params": {"source": "en", "target": "fr"}}]|{"safe": true, "rawReason": "looks fine"}
|[{"key": "screens.moderation.reasons.escalate_confidence", "params": {"level": {"key": "screens.moderation.levels.adult"}, "threshold": "0.5", "confidence": "0.40"}}]|a factor a person wrote|[{"key": "screens.moderation.factors.repeat_flags"}]|{"note": {"key": "screens.moderation.classifier.unavailable"}, "safe": false}
Blocked by a moderator by hand.|-||-|-
Adjusted severity high ≥ block threshold medium for child (under 13). Something else.|-||-|-
{"action": "escalate", "reasoning": [{"key": "screens.moderation.reasons.run_incomplete"}], "contextFactors": [{"key": "screens.moderation.factors.clean_history"}, "by hand"], "classifierOutput": {"note": {"key": "screens.moderation.classifier.unreadable", "params": {"problems": [{"key": "screens.moderation.problems.reason_not_text"}]}}, "safe": false}}
{"action": "block", "reasoning": "hand-written reason", "contextFactors": []}'
got067m=$(r067m)
[ "$got067m" = "$expected067m" ] \
  || { echo "✗ 067 did not migrate the moderation pipeline's reasons to their keys (or changed a person's):"; diff <(echo "$expected067m") <(echo "$got067m") || true; exit 1; }
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/067_recorded_notes_written_by_code.sql" >/dev/null
[ "$(r067m)" = "$expected067m" ] \
  || { echo "✗ 067 applied twice changed a migrated moderation row again"; exit 1; }
# A dead lease from job_claim itself is the code now (050's text is gone).
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM pg_proc WHERE proname = 'job_claim' AND pg_get_functiondef(oid) LIKE '%stopped before it finished%'")" = "0" ] \
  || { echo "✗ job_claim still records a dead lease in English"; exit 1; }
"${PSQL[@]}" >/dev/null <<'SQL'
DELETE FROM public.proposals WHERE operation_id LIKE 'replay-067-%';
DELETE FROM public.agent_trajectories WHERE subject_id = 'replay-067';
DELETE FROM public.config_pending_approvals WHERE id::text LIKE '06700000-%';
DELETE FROM public.platform_config_history WHERE id::text LIKE '06700000-%';
DELETE FROM public.user_strikes WHERE id::text LIKE '0670000%';
DELETE FROM public.review_queue WHERE request_id = 'replay-067';
DELETE FROM public.users WHERE id::text LIKE '0670000%';
DELETE FROM public.effect_ledger WHERE operation_id = 'replay-067';
DELETE FROM public.jobs WHERE kind = 'replay.r067';
SQL

step "068: a moderation decision recorded before names the account its strike or review case names — once, never an erased account's, never an ambiguous one"
# Decisions as the Guardian recorded them before 068 (no account), each named — or not — by a
# strike or a review case: one by a strike, one by an escalation, one by an erased account's
# strike, one by two accounts, one by nothing, and one that already names an account. 068 applied
# again gives the first two theirs and leaves the rest; applied twice, nothing changes.
"${PSQL[@]}" -q <<'SQL'
INSERT INTO public.users (tenant_id, id, role_id, deleted_at)
SELECT t.id, ('0680000' || n || '-0000-4000-8000-000000000000')::uuid, r.id,
       CASE n WHEN 2 THEN now() END
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (SELECT id FROM public.roles WHERE is_default) r, generate_series(1, 3) n;
INSERT INTO public.content_safety_audit (tenant_id, id, input_hash, trajectory_id, agent_id, request_id, action_taken, user_id)
SELECT t.id, ('06800000-0000-4000-8000-00000000000' || v.n)::uuid, 'h', v.trajectory, 'guardian', 'replay-068', 'block', v.user_id
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES (1, 'replay-068-strike', NULL), (2, 'replay-068-review', NULL), (3, 'replay-068-erased', NULL),
               (4, 'replay-068-two', NULL), (5, 'replay-068-none', NULL), (6, 'replay-068-set', 'recorded-account')
       ) AS v(n, trajectory, user_id);
INSERT INTO public.user_strikes (tenant_id, id, user_id, category, severity, trajectory_id, agent_id, reason, guardian_decision_id)
SELECT t.id, ('06800000-0000-4000-8000-0000000000f' || v.n)::uuid, v.user_id::uuid, 'hate', 'high', 'replay-068', 'sentinel', 'screens.records.strike', v.decision
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES (1, '06800001-0000-4000-8000-000000000000', 'replay-068-strike'),
               (2, '06800002-0000-4000-8000-000000000000', 'replay-068-erased'),
               (3, '06800001-0000-4000-8000-000000000000', 'replay-068-two'),
               (4, '06800001-0000-4000-8000-000000000000', 'replay-068-set')
       ) AS v(n, user_id, decision);
INSERT INTO public.review_queue (tenant_id, id, source, status, moderation_result, target_user_id, request_id)
SELECT t.id, ('06800000-0000-4000-8000-0000000000e' || v.n)::uuid, 'escalation', 'pending',
       jsonb_build_object('action', 'escalate', 'trajectoryId', v.decision), v.user_id::uuid, 'replay-068'
  FROM (SELECT id FROM public.tenants ORDER BY created_at, id LIMIT 1) t,
       (VALUES (1, '06800003-0000-4000-8000-000000000000', 'replay-068-review'),
               (2, '06800003-0000-4000-8000-000000000000', 'replay-068-two')
       ) AS v(n, user_id, decision);
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/068_moderation_decision_accounts.sql" >/dev/null
r068() {
  "${PSQL[@]}" -At -c "SELECT string_agg(trajectory_id || '|' || coalesce(user_id, '-'), E'\n' ORDER BY trajectory_id) FROM public.content_safety_audit WHERE request_id = 'replay-068'"
}
expected068='replay-068-erased|-
replay-068-none|-
replay-068-review|06800003-0000-4000-8000-000000000000
replay-068-set|recorded-account
replay-068-strike|06800001-0000-4000-8000-000000000000
replay-068-two|-'
got068=$(r068)
[ "$got068" = "$expected068" ] \
  || { echo "✗ 068 did not give past decisions their accounts as its records name them:"; diff <(echo "$expected068") <(echo "$got068") || true; exit 1; }
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/068_moderation_decision_accounts.sql" >/dev/null
[ "$(r068)" = "$expected068" ] \
  || { echo "✗ 068 applied twice changed a decision's account again"; exit 1; }
"${PSQL[@]}" >/dev/null <<'SQL'
DELETE FROM public.content_safety_audit WHERE request_id = 'replay-068';
DELETE FROM public.review_queue WHERE request_id = 'replay-068';
DELETE FROM public.user_strikes WHERE trajectory_id = 'replay-068';
DELETE FROM public.users WHERE id::text LIKE '0680000%';
SQL

step "069: a provider's billed usage is counted through its two functions only (app_tenant), adds up, and refuses a malformed name"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE v bigint; refused boolean;
BEGIN
  IF has_table_privilege('app_tenant', 'public.provider_usage', 'SELECT')
     OR has_table_privilege('app_tenant', 'public.provider_usage', 'UPDATE') THEN
    RAISE EXCEPTION '069: app_tenant reaches provider_usage itself';
  END IF;
  IF has_function_privilege('anon', 'public.provider_usage_add(text, integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.provider_usage_read(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '069: a public role may call the usage functions';
  END IF;
  SET LOCAL ROLE app_tenant;
  PERFORM public.provider_usage_add('replay-069', 2);
  v := public.provider_usage_add('replay-069', 1);
  IF v <> 3 THEN RAISE EXCEPTION '069: the total is %, not 3', v; END IF;
  IF (SELECT r.billable_halves FROM public.provider_usage_read('replay-069') r) <> 3 THEN
    RAISE EXCEPTION '069: the read total is not 3';
  END IF;
  IF EXISTS (SELECT 1 FROM public.provider_usage_read('replay-069-none')) THEN
    RAISE EXCEPTION '069: a provider never counted has a row';
  END IF;
  refused := false;
  BEGIN
    PERFORM public.provider_usage_add('Not A Name', 1);
  EXCEPTION WHEN raise_exception THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION '069: a malformed provider name was counted'; END IF;
  refused := false;
  BEGIN
    PERFORM public.provider_usage_add('replay-069', -1);
  EXCEPTION WHEN raise_exception THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION '069: a negative count was added'; END IF;
  RESET ROLE;
  DELETE FROM public.provider_usage WHERE provider = 'replay-069';
END $$;
SQL

step "070: sign-in sessions are tenant-owned (another tenant's id finds no row), keep no raw id, end by revocation, and the migration applied twice changes nothing"
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/070_auth_sessions.sql" >/dev/null
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE
  t1 uuid; t2 uuid; n integer; refused boolean;
  h text := repeat('a', 64);
  csrf text := repeat('c', 43);
BEGIN
  SELECT id INTO t1 FROM public.tenants ORDER BY created_at, id LIMIT 1;
  t2 := '07000000-0000-4000-8000-000000000001';
  INSERT INTO public.tenants (id, slug, name) VALUES (t2, 'replay-070', 'Replay 070');
  IF (SELECT count(*) FROM public.platform_config
       WHERE key LIKE 'auth.session.%' AND permission_tier = 'safety' AND NOT tenant_overridable) <> 5 THEN
    RAISE EXCEPTION '070: the five session lifetimes are not all seeded in the safety tier';
  END IF;
  IF has_table_privilege('anon', 'public.auth_sessions', 'SELECT')
     OR has_table_privilege('authenticated', 'public.auth_sessions', 'SELECT') THEN
    RAISE EXCEPTION '070: a public role reads auth_sessions';
  END IF;
  SET LOCAL ROLE app_tenant;
  PERFORM set_config('app.tenant_id', t1::text, true);
  INSERT INTO public.auth_sessions (id_hash, kind, subject, method, csrf_token, sealed_tokens)
  VALUES (h, 'user', 'replay-070-user', 'password', csrf, 'v1.replay.sealed');
  PERFORM set_config('app.tenant_id', t2::text, true);
  SELECT count(*) INTO n FROM public.auth_sessions WHERE id_hash = h;
  IF n <> 0 THEN RAISE EXCEPTION '070: another tenant reads the session'; END IF;
  UPDATE public.auth_sessions SET revoked_at = now(), revoked_reason = 'sign_out' WHERE id_hash = h;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION '070: another tenant ended the session'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.auth_sessions (tenant_id, id_hash, kind, subject, method, csrf_token, sealed_tokens)
    VALUES (t1, repeat('b', 64), 'user', 'replay-070-user', 'password', csrf, 'v1.replay.sealed');
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION '070: a session was written into another tenant'; END IF;
  PERFORM set_config('app.tenant_id', t1::text, true);
  refused := false;
  BEGIN
    INSERT INTO public.auth_sessions (id_hash, kind, subject, method, csrf_token, sealed_tokens)
    VALUES ('not-a-hash', 'user', 'replay-070-user', 'password', csrf, 'v1.replay.sealed');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION '070: an id that is not a SHA-256 was stored'; END IF;
  refused := false;
  BEGIN
    UPDATE public.auth_sessions SET revoked_at = now() WHERE id_hash = h;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION '070: a session was ended without a reason'; END IF;
  UPDATE public.auth_sessions SET revoked_at = now(), revoked_reason = 'sign_out' WHERE id_hash = h;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION '070: the owning tenant could not end its session'; END IF;
  DELETE FROM public.auth_sessions WHERE subject = 'replay-070-user';
  RESET ROLE;
  DELETE FROM public.tenants WHERE id = t2;
END $$;
SQL
"${PSQL[@]}" -c "UPDATE public.platform_config SET value = '1200' WHERE key = 'auth.session.staff_idle_seconds'" >/dev/null
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/070_auth_sessions.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT value FROM public.platform_config WHERE key = 'auth.session.staff_idle_seconds'")" = "1200" ] \
  || { echo "✗ 070 applied again replaced an operator's session lifetime"; exit 1; }
"${PSQL[@]}" -c "UPDATE public.platform_config SET value = default_value WHERE key = 'auth.session.staff_idle_seconds'" >/dev/null
step "071: a tenant's export reads named columns only; the whole-row form is gone and every refusal holds"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE v_t uuid := gen_random_uuid(); v jsonb; refused boolean;
BEGIN
  IF to_regprocedure('public.tenant_export_rows(text, uuid)') IS NOT NULL THEN
    RAISE EXCEPTION '071: the whole-row tenant_export_rows(text, uuid) still exists';
  END IF;
  IF has_function_privilege('app_tenant', 'public.tenant_export_rows(text, uuid, text[])', 'EXECUTE') THEN
    RAISE EXCEPTION '071: app_tenant may read a tenant export';
  END IF;
  INSERT INTO public.tenants (id, slug, name) VALUES (v_t, 'replay-071', 'Replay 071');
  INSERT INTO public.audit_log (action, details, ip_address, user_agent, tenant_id)
    VALUES ('login_success', '{}', '192.0.2.71', 'replay-agent', v_t);
  SELECT r INTO v FROM public.tenant_export_rows('audit_log', v_t, array['id', 'action']) r;
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v) k) <> array['action', 'id'] THEN
    RAISE EXCEPTION '071: the export gave %', v;
  END IF;
  FOREACH v IN ARRAY array['["ip_address; select 1"]', '["tenant_id"]', '[]', '["id", "id"]']::jsonb[] LOOP
    refused := false;
    BEGIN
      PERFORM public.tenant_export_rows('audit_log', v_t, array(SELECT jsonb_array_elements_text(v)));
    EXCEPTION WHEN raise_exception THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION '071: % was exported', v; END IF;
  END LOOP;
  refused := false;
  BEGIN
    PERFORM public.tenant_export_rows('tenants', v_t, array['id']);
  EXCEPTION WHEN raise_exception THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION '071: a table that is not a tenant table was exported'; END IF;
  DELETE FROM public.audit_log WHERE tenant_id = v_t;
  DELETE FROM public.tenants WHERE id = v_t;
END $$;
SQL

step "072: no model words and no unkeyed hash of what a person wrote are left; keyed ones and a person's own records stay; applied again changes nothing"
"${PSQL[@]}" -At <<'SQL' >/dev/null
INSERT INTO public.tenants (id, slug, name) VALUES ('00000000-0000-4000-8000-000000000072', 'replay-072', 'Replay 072');
INSERT INTO public.content_safety_audit (tenant_id, input_hash, classifier_output, trajectory_id, agent_id, request_id)
VALUES
  ('00000000-0000-4000-8000-000000000072', repeat('a', 64), '{"safe": false, "rawReason": "quotes them", "categories": ["hate"]}', 't', 'guardian', 'replay-072-old'),
  ('00000000-0000-4000-8000-000000000072', 'hmac-sha256:0123456789abcdef:' || repeat('b', 64), '{"safe": true, "reason": "older words"}', 't', 'guardian', 'replay-072-keyed');
INSERT INTO public.users (id, cognito_sub, email, role_id, tenant_id)
SELECT '00000000-0000-4000-8000-0000000072aa', 'replay-072', 'replay-072@example.test', r.id, '00000000-0000-4000-8000-000000000072'
  FROM public.roles r WHERE r.is_default;
INSERT INTO public.review_queue (tenant_id, target_user_id, request_id, source, priority, status, moderation_result)
VALUES ('00000000-0000-4000-8000-000000000072', '00000000-0000-4000-8000-0000000072aa', 'replay-072', 'escalation', 'normal', 'pending',
        '{"action": "escalate", "classifierOutput": {"safe": false, "rawReason": "quotes them", "severity": "high"}}');
INSERT INTO public.audit_log (action, details, tenant_id)
VALUES ('admin_action', ('{"type": "identity_relinked", "previousSubject": "sha256:0123456789abcdef", "newSubject": "hmac-sha256:0123456789abcdef:' || repeat('c', 64) || '", "reason": "a person''s own words stay"}')::jsonb, '00000000-0000-4000-8000-000000000072');
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/072_record_text_and_hashes.sql" >/dev/null
r072() {
  "${PSQL[@]}" -At <<'SQL'
SELECT string_agg(request_id || '=' || coalesce(input_hash, 'null') || '|' || classifier_output::text, ';' ORDER BY request_id)
  FROM public.content_safety_audit WHERE tenant_id = '00000000-0000-4000-8000-000000000072'
UNION ALL SELECT moderation_result::text FROM public.review_queue WHERE tenant_id = '00000000-0000-4000-8000-000000000072'
UNION ALL SELECT details::text FROM public.audit_log WHERE tenant_id = '00000000-0000-4000-8000-000000000072'
UNION ALL SELECT (SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.content_safety_audit'::regclass AND attname = 'input_hash')::text
SQL
}
expected072='replay-072-keyed=hmac-sha256:0123456789abcdef:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb|{"safe": true};replay-072-old=null|{"safe": false, "categories": ["hate"]}
{"action": "escalate", "classifierOutput": {"safe": false, "severity": "high"}}
{"type": "identity_relinked", "reason": "a person'"'"'s own words stay", "newSubject": "hmac-sha256:0123456789abcdef:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "previousSubject": null}
false'
got072=$(r072)
[ "$got072" = "$expected072" ] \
  || { echo "✗ 072 left model words or an unkeyed hash (or changed what it should keep):"; diff <(echo "$expected072") <(echo "$got072") || true; exit 1; }
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/072_record_text_and_hashes.sql" >/dev/null
[ "$(r072)" = "$expected072" ] \
  || { echo "✗ 072 applied again changed its result:"; diff <(echo "$expected072") <(r072) || true; exit 1; }
"${PSQL[@]}" -At <<'SQL' >/dev/null
DELETE FROM public.content_safety_audit WHERE tenant_id = '00000000-0000-4000-8000-000000000072';
DELETE FROM public.review_queue WHERE tenant_id = '00000000-0000-4000-8000-000000000072';
DELETE FROM public.audit_log WHERE tenant_id = '00000000-0000-4000-8000-000000000072';
DELETE FROM public.users WHERE tenant_id = '00000000-0000-4000-8000-000000000072';
DELETE FROM public.tenants WHERE id = '00000000-0000-4000-8000-000000000072';
SQL

step "073: a session's runs go with it, whatever deletes it; runs of sessions already gone are deleted once; the two settings are seeded operator-only"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE v_t uuid := gen_random_uuid(); n int;
BEGIN
  INSERT INTO public.tenants (id, slug, name) VALUES (v_t, 'replay-073', 'Replay 073');
  INSERT INTO public.app_sessions (id, tenant_id, state) VALUES ('replay-073-a', v_t, '{}'), ('replay-073-b', v_t, '{}');
  INSERT INTO public.agent_trajectories (tenant_id, trigger, subject_kind, subject_id, scope_type, steps, status)
  VALUES (v_t, 'session', 'session', 'replay-073-a', 'user', '[]', 'running'),
         (v_t, 'session', 'session', 'replay-073-a', 'user', '[]', 'completed'),
         (v_t, 'session', 'session', 'replay-073-b', 'user', '[]', 'running'),
         (v_t, 'session', 'session', 'replay-073-gone', 'user', '[]', 'running'),
         (v_t, 'agent', 'agent', 'replay-agent', 'platform', '[]', 'running');
  DELETE FROM public.app_sessions WHERE id = 'replay-073-a' AND tenant_id = v_t;
  SELECT count(*) INTO n FROM public.agent_trajectories WHERE tenant_id = v_t AND subject_id = 'replay-073-a';
  IF n <> 0 THEN RAISE EXCEPTION '073: % run(s) of a deleted session stayed', n; END IF;
  SELECT count(*) INTO n FROM public.agent_trajectories WHERE tenant_id = v_t AND subject_id IN ('replay-073-b', 'replay-agent', 'replay-073-gone');
  IF n <> 3 THEN RAISE EXCEPTION '073: a live session''s or an agent''s run went (% left of 3)', n; END IF;
  IF (SELECT count(*) FROM public.platform_config
       WHERE key IN ('retention.rate_limit_events_days', 'effects.pending_timeout_minutes')
         AND NOT tenant_overridable AND permission_tier = 'safety') <> 2 THEN
    RAISE EXCEPTION '073: a setting is missing or tenant-overridable';
  END IF;
END $$;
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/073_retention_lifecycles.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT string_agg(subject_id, ',' ORDER BY subject_id) FROM public.agent_trajectories WHERE subject_id LIKE 'replay-073%' OR subject_id = 'replay-agent'")" = "replay-073-b,replay-agent" ] \
  || { echo "✗ 073 did not delete the run of a session already gone, or deleted another"; exit 1; }
"${PSQL[@]}" -At <<'SQL' >/dev/null
DELETE FROM public.agent_trajectories WHERE subject_id IN ('replay-073-b', 'replay-agent');
DELETE FROM public.app_sessions WHERE id LIKE 'replay-073%';
DELETE FROM public.tenants WHERE slug = 'replay-073';
SQL

step "checks"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE missing text;
BEGIN
  -- Every tracked migration file is recorded.
  IF (SELECT count(*) FROM public.applied_migrations) < 2 THEN
    RAISE EXCEPTION 'applied_migrations is empty';
  END IF;
  -- Tables and functions the platform calls.
  SELECT string_agg(t, ', ') INTO missing FROM unnest(ARRAY[
    'users','roles','permissions','role_permissions','platform_config','platform_config_history',
    'guest_usage','user_devices','user_entitlements','groups','group_memberships',
    'group_invites','review_queue','user_strikes','content_safety_audit','agent_budgets',
    'agent_trajectories','proposals','effect_ledger','app_sessions','document_embeddings',
    'rate_limit_events','applied_migrations','ai_metrics','tenants','tenant_domains',
    'tenant_config_overrides','tenant_lifecycle_requests','jobs','job_schedules',
    'config_dual_control_seeded','provider_usage','auth_sessions'
  ]) AS t WHERE to_regclass('public.' || t) IS NULL;
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'missing tables: %', missing; END IF;
  SELECT string_agg(f, ', ') INTO missing FROM unnest(ARRAY[
    'agent_budget_consume','guest_allowance_consume','rate_limit_hit','rate_limit_reset',
    'app_current_tenant','directory_host','directory_tenant','tenant_own_domains','job_claim',
    'provider_usage_add','provider_usage_read'
  ]) AS f WHERE NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = f);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'missing functions: %', missing; END IF;
  -- Every table in public has row-level security (production has no automatic-RLS trigger).
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity;
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tables without row-level security: %', missing; END IF;
  -- No function that runs as its owner (SECURITY DEFINER) is executable by anon or
  -- authenticated: it would bypass row-level security for anyone holding the public key
  -- (TASK-137). Every one, whatever its volatility — a stable one that reads is as much a hole as
  -- one that writes (audit E-11: only volatile ones were checked).
  SELECT string_agg(p.proname, ', ') INTO missing FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND (has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'owner-rights functions that anon or authenticated can execute: %', missing;
  END IF;
  -- Every owner-rights function fixes its search_path, so no caller's schema can shadow what it
  -- calls (audit E-18).
  SELECT string_agg(p.proname, ', ') INTO missing FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) AS c WHERE c LIKE 'search_path=%');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'owner-rights functions without a fixed search_path: %', missing;
  END IF;
  -- A view runs as its owner unless it is security_invoker, so one anon or authenticated can read
  -- would bypass row-level security (audit E-11: views were not checked).
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')
      AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)
      AND (has_table_privilege('anon', c.oid, 'SELECT')
        OR has_table_privilege('authenticated', c.oid, 'SELECT'));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'owner-rights views that anon or authenticated can read: %', missing;
  END IF;
  -- Governance seed is present.
  IF NOT EXISTS (SELECT 1 FROM public.roles WHERE name = 'super_admin') THEN
    RAISE EXCEPTION 'seed missing: super_admin role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_config WHERE key = 'guest.translate_allowance') THEN
    RAISE EXCEPTION 'seed missing: guest.translate_allowance';
  END IF;
END $$;
SQL

step "role catalog the tests use matches the database"
# scripts/role-catalog.cjs computes each role's permissions from the SQL; test identities and the
# authorization matrix are built from it. Equal here means those tests use the real roles.
for view in pairs inheritance; do
  if [ "$view" = pairs ]; then
    query="SELECT r.name || '|' || p.code FROM public.role_permissions rp JOIN public.roles r ON r.id = rp.role_id JOIN public.permissions p ON p.id = rp.permission_id ORDER BY 1"
  else
    query="SELECT r.name || '|' || f.name FROM public.role_inheritance ri JOIN public.roles r ON r.id = ri.role_id JOIN public.roles f ON f.id = ri.inherits_from_id ORDER BY 1"
  fi
  expected=$(node "$ROOT/scripts/role-catalog.cjs" "--$view" | sed '/^$/d' | LC_ALL=C sort)
  actual=$("${PSQL[@]}" -At -c "$query" | LC_ALL=C sort)
  if [ "$expected" != "$actual" ]; then
    echo "✗ role catalog ($view) differs from the database:"
    diff <(echo "$expected") <(echo "$actual") || true
    exit 1
  fi
done
missing=$(comm -23 <(node -e 'process.stdout.write(require(process.argv[1]).loadRoleCatalog().permissions.join("\n")+"\n")' "$ROOT/scripts/role-catalog.cjs" | LC_ALL=C sort) \
  <("${PSQL[@]}" -At -c "SELECT code FROM public.permissions" | LC_ALL=C sort))
[ -z "$missing" ] || { echo "✗ permissions in the catalog but not the database: $missing"; exit 1; }

step "ai_metrics is server-only (TASK-113)"
open_to=$("${PSQL[@]}" -At -c "SELECT string_agg(r, ',') FROM unnest(ARRAY['anon','authenticated']) r WHERE has_table_privilege(r, 'public.ai_metrics', 'SELECT,INSERT,UPDATE,DELETE')")
[ -z "$open_to" ] || { echo "✗ ai_metrics is readable or writable by: $open_to"; exit 1; }
sink_ok=$("${PSQL[@]}" -At -c "SELECT has_table_privilege('service_role', 'public.ai_metrics', 'SELECT') AND has_table_privilege('service_role', 'public.ai_metrics', 'INSERT')")
[ "$sink_ok" = "t" ] || { echo "✗ the service role cannot read and write ai_metrics (the sink would fail)"; exit 1; }

step "the default role the code provisions exists and is the default (TASK-148)"
# platform/auth/user-provisioning.ts DEFAULT_USER_ROLE is the role every new user gets; if the
# database lacks it, or another role is the default, first sign-in fails or diverges.
default_role=$(sed -nE 's/^export const DEFAULT_USER_ROLE = "([a-z_]+)";$/\1/p' "$ROOT/platform/auth/user-provisioning.ts")
[ -n "$default_role" ] || { echo "✗ could not read DEFAULT_USER_ROLE from platform/auth/user-provisioning.ts"; exit 1; }
db_default=$("${PSQL[@]}" -At -c "SELECT string_agg(name, ',' ORDER BY name) FROM public.roles WHERE is_default")
[ "$db_default" = "$default_role" ] || { echo "✗ default role: code provisions '$default_role', database default is '$db_default'"; exit 1; }

step "no migration is recorded as applied while its effect is absent (TASK-148)"
# 007_seed_separation creates the `registered` role; a database without it must not record 007 as
# applied. 047 corrects the record.
claimed=$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.applied_migrations WHERE filename = '007_seed_separation.sql' AND confidence <> 'absent' AND NOT EXISTS (SELECT 1 FROM public.roles WHERE name = 'registered')")
[ "$claimed" = "0" ] || { echo "✗ 007_seed_separation recorded as applied, but no registered role exists"; exit 1; }

step "config values are JSON, and stringified values are repaired (045)"
"${PSQL[@]}" <<'SQL'
BEGIN;
-- No governed value of a non-string type is stored as JSON text.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.platform_config
             WHERE value_type NOT IN ('string','string_enum') AND jsonb_typeof(value) = 'string') THEN
    RAISE EXCEPTION 'a non-string setting is stored as JSON text';
  END IF;
END $$;
-- Rows written the old way are repaired; strings and non-JSON text are left alone.
UPDATE public.platform_config SET value = to_jsonb('200'::text) WHERE key = 'ai.daily_paid_requests_per_actor';
UPDATE public.platform_config SET value = to_jsonb('["ai.daily_paid_requests_per_actor"]'::text)
  WHERE key = 'config.dual_control_keys';
INSERT INTO public.platform_config (key, value, default_value, description, category, value_type, permission_tier)
  VALUES ('replay.text_setting', to_jsonb('123'::text), to_jsonb('123'::text), 'replay', 'replay', 'string', 'standard'),
         ('replay.bad_number', to_jsonb('not json'::text), '1', 'replay', 'replay', 'number', 'standard');
SELECT public.normalize_config_json();
DO $$ BEGIN
  IF (SELECT jsonb_typeof(value) FROM public.platform_config WHERE key = 'ai.daily_paid_requests_per_actor') <> 'number'
  OR (SELECT jsonb_typeof(value) FROM public.platform_config WHERE key = 'config.dual_control_keys') <> 'array'
  OR (SELECT jsonb_typeof(value) FROM public.platform_config WHERE key = 'replay.text_setting') <> 'string'
  OR (SELECT jsonb_typeof(value) FROM public.platform_config WHERE key = 'replay.bad_number') <> 'string' THEN
    RAISE EXCEPTION 'normalize_config_json repaired the wrong rows';
  END IF;
END $$;
ROLLBACK;
SQL

step "daily paid-call quota is governed and dual-controlled (044)"
quota044=$("${PSQL[@]}" -tAc "SELECT 1 FROM public.platform_config c, public.platform_config d WHERE c.key = 'ai.daily_paid_requests_per_actor' AND c.value = '200'::jsonb AND c.permission_tier = 'safety' AND d.key = 'config.dual_control_keys' AND d.value @> '[\"ai.daily_paid_requests_per_actor\"]'::jsonb")
grep -qx 1 <<<"$quota044" || { echo "✗ 044 quota setting missing or not dual-controlled"; exit 1; }

step "one password policy per scope (042)"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE r uuid;
BEGIN
  PERFORM set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true);
  -- The global scope (both null) is unique too: NULLS NOT DISTINCT.
  IF NOT EXISTS (SELECT 1 FROM public.password_policy WHERE role_id IS NULL AND user_id IS NULL) THEN
    INSERT INTO public.password_policy (role_id, user_id) VALUES (NULL, NULL);
  END IF;
  BEGIN
    INSERT INTO public.password_policy (role_id, user_id) VALUES (NULL, NULL);
    RAISE EXCEPTION 'a second global password policy was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  SELECT id INTO r FROM public.roles ORDER BY name LIMIT 1;
  INSERT INTO public.password_policy (role_id, user_id) VALUES (r, NULL);
  BEGIN
    INSERT INTO public.password_policy (role_id, user_id) VALUES (r, NULL);
    RAISE EXCEPTION 'a second password policy for one role was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  DELETE FROM public.password_policy WHERE role_id = r;
END $$;
SQL

step "rate limiting behaves (ADR-052)"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE r record; n integer;
BEGIN
  PERFORM set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true);
  -- Counts up to the limit, then refuses with a positive retry-after within the window.
  SELECT * INTO r FROM public.rate_limit_hit('replay:a', 2, 60);
  IF NOT r.allowed OR r.used <> 1 THEN RAISE EXCEPTION 'first hit: %', r; END IF;
  SELECT * INTO r FROM public.rate_limit_hit('replay:a', 2, 60);
  IF NOT r.allowed OR r.used <> 2 THEN RAISE EXCEPTION 'second hit: %', r; END IF;
  SELECT * INTO r FROM public.rate_limit_hit('replay:a', 2, 60);
  IF r.allowed OR r.used <> 2 OR r.retry_after_seconds NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'over the limit: %', r;
  END IF;
  -- A refusal is not counted.
  SELECT count(*) INTO n FROM public.rate_limit_events WHERE bucket = 'replay:a';
  IF n <> 2 THEN RAISE EXCEPTION 'refusal was counted: % rows', n; END IF;
  -- Peeking does not count; buckets are independent.
  SELECT * INTO r FROM public.rate_limit_hit('replay:b', 1, 60, false);
  IF NOT r.allowed OR r.used <> 0 THEN RAISE EXCEPTION 'peek: %', r; END IF;
  SELECT * INTO r FROM public.rate_limit_hit('replay:b', 1, 60);
  IF NOT r.allowed OR r.used <> 1 THEN RAISE EXCEPTION 'independent bucket: %', r; END IF;
  -- Reset forgets a bucket.
  PERFORM public.rate_limit_reset('replay:a');
  SELECT * INTO r FROM public.rate_limit_hit('replay:a', 2, 60);
  IF NOT r.allowed OR r.used <> 1 THEN RAISE EXCEPTION 'after reset: %', r; END IF;
  -- Invalid input is refused, not coerced.
  BEGIN
    PERFORM public.rate_limit_hit('replay:c', 0, 60);
    RAISE EXCEPTION 'a zero limit was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'rate_limit_hit: invalid limit%' THEN RAISE; END IF;
  END;
  DELETE FROM public.rate_limit_events WHERE bucket LIKE 'replay:%';
END $$;
SQL

# Concurrency: 20 simultaneous requests for one bucket with a limit of 5 admit exactly 5.
tmp=$(mktemp -d)
for i in $(seq 20); do
  "${PSQL[@]}" -At -c "SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true) IS NULL; SELECT allowed FROM public.rate_limit_hit('replay:concurrent', 5, 60)" | tail -1 >"$tmp/$i" &
done
wait
admitted=$(cat "$tmp"/* | grep -c '^t$' || true)
rm -rf "$tmp"
"${PSQL[@]}" -At -c "DELETE FROM public.rate_limit_events WHERE bucket = 'replay:concurrent'" >/dev/null
[ "$admitted" -eq 5 ] || { echo "✗ concurrent rate_limit_hit admitted $admitted of 20 with a limit of 5"; exit 1; }

step "tenancy: every table is classified, forced, and isolated (ADR-053 D4, D8)"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE missing text;
BEGIN
  -- Every table forces row-level security, so not even its owner reads it unfiltered by mistake.
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND NOT c.relforcerowsecurity;
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tables without FORCE ROW LEVEL SECURITY: %', missing; END IF;
  -- A table either names its tenant (and is isolated by it), or is on the platform list.
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND c.relname NOT IN ('permissions','roles','role_permissions','role_inheritance','entitlement_groups',
        'entitlement_permissions','deletion_manifest','platform_config','applied_migrations','tenants',
        'job_schedules','config_dual_control_seeded','provider_usage','auth_sessions');
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tables with no tenant_id that are not platform-owned: %', missing; END IF;
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
      AND c.relname NOT IN ('tenant_domains', 'tenant_lifecycle_requests', 'tenant_config_overrides')
      AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
        AND p.policyname = 'tenant_isolation' AND p.roles = '{app_tenant}' AND p.cmd = 'ALL'
        AND p.qual LIKE '%tenant_id = app_current_tenant()%' AND p.with_check LIKE '%tenant_id = app_current_tenant()%');
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tenant tables without the tenant_isolation policy: %', missing; END IF;
  -- A tenant's own configuration: one policy per command; every write needs a tenant-settable key.
  SELECT string_agg(x.cmd, ', ') INTO missing FROM (VALUES
      ('SELECT', 'tenant_config_read', false, false), ('INSERT', 'tenant_config_insert', false, true),
      ('UPDATE', 'tenant_config_update', true, true), ('DELETE', 'tenant_config_delete', true, false)
    ) AS x (cmd, name, using_overridable, check_overridable)
    WHERE NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'
      AND p.tablename = 'tenant_config_overrides' AND p.policyname = x.name AND p.cmd = x.cmd
      AND p.roles = '{app_tenant}'
      AND (x.cmd = 'INSERT' OR p.qual LIKE '%tenant_id = app_current_tenant()%')
      AND (NOT x.using_overridable OR p.qual LIKE '%tenant_overridable%')
      AND (NOT x.check_overridable OR p.with_check LIKE '%tenant_overridable%'));
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tenant_config_overrides lacks its per-command policy for: %', missing; END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenant_config_overrides') <> 4 THEN
    RAISE EXCEPTION 'tenant_config_overrides has policies other than its four';
  END IF;
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
      AND c.relname NOT IN ('platform_config_history','config_pending_approvals','jobs','job_schedule_outcomes') AND NOT a.attnotnull;
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tenant tables where tenant_id may be null: %', missing; END IF;
  -- Every tenant table's primary key starts with tenant_id (users: the identity's own id; jobs and
  -- job_schedule_outcomes: a generated id, since a platform row has no tenant — 050).
  SELECT string_agg(c.conrelid::regclass::text, ', ') INTO missing FROM pg_constraint c
    WHERE c.contype = 'p' AND c.connamespace = 'public'::regnamespace
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'tenant_id')
      AND c.conrelid::regclass::text NOT IN ('users', 'tenant_domains', 'tenant_lifecycle_requests', 'platform_config_history', 'config_pending_approvals', 'jobs', 'job_schedule_outcomes')
      AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = c.conkey[1]) <> 'tenant_id';
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tenant tables whose primary key is not per tenant: %', missing; END IF;
  -- No policy other than the platform's own exists (the auth.uid()-era ones are gone).
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO missing FROM pg_policies
    WHERE schemaname = 'public' AND policyname NOT IN ('tenant_isolation','catalog_read',
      'tenant_config_read','tenant_config_insert','tenant_config_update','tenant_config_delete');
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'unexpected policies: %', missing; END IF;
  -- Every foreign key between tenant tables carries tenant_id.
  SELECT string_agg(conrelid::regclass || '.' || conname, ', ') INTO missing FROM pg_constraint c
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'tenant_id')
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.confrelid AND a.attname = 'tenant_id')
      AND c.confrelid <> 'public.tenants'::regclass
      AND NOT (SELECT bool_or(a.attname = 'tenant_id') FROM pg_attribute a
               WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey));
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'foreign keys that can cross tenants: %', missing; END IF;
  -- Constraints added unchecked (to avoid long locks) were validated afterwards.
  SELECT string_agg(conrelid::regclass || '.' || conname, ', ') INTO missing FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace AND NOT convalidated;
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'constraints never validated: %', missing; END IF;
  -- Every unique key on a tenant-owned table includes tenant_id, except these (049 says why):
  -- users' id and identity subject (one identity, one tenant), keys led by a user id (itself of
  -- one tenant), generated ids of config history, approvals, jobs and schedule outcomes
  -- (tenant_id null for platform rows; 050), and the directory's own tables (a host serves one
  -- tenant platform-wide).
  SELECT string_agg(i.indexrelid::regclass::text, ', ') INTO missing FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    WHERE c.relnamespace = 'public'::regnamespace AND i.indisunique
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND NOT EXISTS (SELECT 1 FROM unnest(i.indkey) k JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k
                      WHERE a.attname = 'tenant_id')
      AND (c.relname, (SELECT string_agg(a.attname, ',' ORDER BY u.ord) FROM unnest(i.indkey) WITH ORDINALITY u(k, ord)
                       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.k))
          NOT IN (('users', 'id'), ('users', 'cognito_sub'), ('user_devices', 'user_id,device_id'),
                  ('user_entitlements', 'user_id,entitlement_group_id'), ('platform_config_history', 'id'),
                  ('config_pending_approvals', 'id'), ('tenant_domains', 'host'), ('tenant_lifecycle_requests', 'id'),
                  ('jobs', 'id'), ('job_schedule_outcomes', 'id'));
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'unique keys on tenant tables that span tenants: %', missing; END IF;
  -- The request role cannot step outside row-level security.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant' AND (rolbypassrls OR rolsuper OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'app_tenant can bypass row-level security or create roles';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'app_tenant') THEN
    RAISE EXCEPTION 'app_tenant is a member of another role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = 'app_tenant') THEN
    RAISE EXCEPTION 'app_tenant owns a table';
  END IF;
  -- The public key reaches no table and no platform function.
  SELECT string_agg(c.relname, ', ') INTO missing FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v')
      AND (has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
        OR has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE'));
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tables the public key can reach: %', missing; END IF;
  SELECT string_agg(p.proname, ', ') INTO missing FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'functions the public key can run: %', missing; END IF;
END $$;
SQL

step "tenancy: app_tenant sees only its tenant, and nothing without one (ADR-053 D8)"
"${PSQL[@]}" -At <<'SQL'
-- Two tenants with a user each, written by the owner.
INSERT INTO public.tenants (id, slug, name) VALUES
  ('aaaaaaaa-0000-4000-8000-00000000000a', 'replay-a', 'Replay A'),
  ('bbbbbbbb-0000-4000-8000-00000000000b', 'replay-b', 'Replay B');
INSERT INTO public.tenant_domains (host, tenant_id) VALUES ('a.replay.example', 'aaaaaaaa-0000-4000-8000-00000000000a');
INSERT INTO public.users (id, cognito_sub, email, role_id, tenant_id)
  SELECT 'aaaaaaaa-1111-4111-8111-11111111111a', 'aaaaaaaa-1111-4111-8111-11111111111a', 'a@replay.example', id,
         'aaaaaaaa-0000-4000-8000-00000000000a' FROM public.roles WHERE is_default;
INSERT INTO public.users (id, cognito_sub, email, role_id, tenant_id)
  SELECT 'bbbbbbbb-1111-4111-8111-11111111111b', 'bbbbbbbb-1111-4111-8111-11111111111b', 'b@replay.example', id,
         'bbbbbbbb-0000-4000-8000-00000000000b' FROM public.roles WHERE is_default;

-- An operator's value for tenant A of a key no tenant may set.
INSERT INTO public.tenant_config_overrides (tenant_id, key, value)
  VALUES ('aaaaaaaa-0000-4000-8000-00000000000a', 'ai.daily_paid_requests_per_actor', '50');

-- No tenant: nothing is visible, nothing can be written.
BEGIN;
SET LOCAL ROLE app_tenant;
DO $$ BEGIN
  IF (SELECT count(*) FROM public.users) <> 0 THEN RAISE EXCEPTION 'users visible with no tenant'; END IF;
  BEGIN
    INSERT INTO public.user_devices (user_id, device_id) VALUES ('aaaaaaaa-1111-4111-8111-11111111111a', 'replay');
    RAISE EXCEPTION 'insert accepted with no tenant';
  EXCEPTION WHEN not_null_violation OR insufficient_privilege OR check_violation OR invalid_text_representation OR undefined_column THEN NULL;
  END;
  -- The catalog is readable; the directory answers one host; the tables behind it are not.
  IF (SELECT count(*) FROM public.roles) = 0 THEN RAISE EXCEPTION 'role catalog unreadable'; END IF;
  IF public.directory_host('a.replay.example') <> 'aaaaaaaa-0000-4000-8000-00000000000a' THEN
    RAISE EXCEPTION 'directory_host did not answer';
  END IF;
  BEGIN
    PERFORM 1 FROM public.tenants;
    RAISE EXCEPTION 'tenants table readable by app_tenant';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.applied_migrations;
    RAISE EXCEPTION 'migration records readable by app_tenant';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.roles SET description = 'x';
    RAISE EXCEPTION 'catalog writable by app_tenant';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
ROLLBACK;

-- Tenant A: its own rows only; B's are invisible, unmodifiable, undeletable, unreferenceable.
BEGIN;
SET LOCAL ROLE app_tenant;
DO $$ BEGIN PERFORM set_config('app.tenant_id', 'aaaaaaaa-0000-4000-8000-00000000000a', true); END $$;
DO $$ DECLARE n integer; BEGIN
  IF (SELECT count(*) FROM public.users) <> 1 THEN RAISE EXCEPTION 'tenant A sees % users', (SELECT count(*) FROM public.users); END IF;
  UPDATE public.users SET email = 'x' WHERE id = 'bbbbbbbb-1111-4111-8111-11111111111b';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'tenant A updated B''s user'; END IF;
  DELETE FROM public.users WHERE id = 'bbbbbbbb-1111-4111-8111-11111111111b';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'tenant A deleted B''s user'; END IF;
  -- Writing a row for another tenant is refused by the policy's check.
  BEGIN
    INSERT INTO public.user_devices (user_id, device_id, tenant_id)
      VALUES ('bbbbbbbb-1111-4111-8111-11111111111b', 'replay', 'bbbbbbbb-0000-4000-8000-00000000000b');
    RAISE EXCEPTION 'tenant A wrote a row for tenant B';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Pointing its own row at B's user is refused by the tenant-scoped foreign key.
  BEGIN
    INSERT INTO public.user_devices (user_id, device_id)
      VALUES ('bbbbbbbb-1111-4111-8111-11111111111b', 'replay');
    RAISE EXCEPTION 'tenant A referenced tenant B''s user';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  -- Moving its own row to B is refused.
  BEGIN
    UPDATE public.users SET tenant_id = 'bbbbbbbb-0000-4000-8000-00000000000b' WHERE id = 'aaaaaaaa-1111-4111-8111-11111111111a';
    RAISE EXCEPTION 'tenant A moved a row to tenant B';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A row it writes is its own without naming the tenant.
  INSERT INTO public.user_devices (user_id, device_id) VALUES ('aaaaaaaa-1111-4111-8111-11111111111a', 'replay');
  IF (SELECT tenant_id FROM public.user_devices WHERE user_id = 'aaaaaaaa-1111-4111-8111-11111111111a')
     <> 'aaaaaaaa-0000-4000-8000-00000000000a' THEN RAISE EXCEPTION 'default tenant_id not applied'; END IF;
  -- Its own configuration, only for keys a tenant may set.
  INSERT INTO public.tenant_config_overrides (key, value) VALUES ('default_language', '"fr"');
  BEGIN
    INSERT INTO public.tenant_config_overrides (key, value) VALUES ('config.dual_control_keys', '[]');
    RAISE EXCEPTION 'tenant A overrode an operator-only key';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- An operator's value for a key the tenant may not set (written by the owner, below the
  -- tenant's reach): readable, as it applies to the tenant, but not removable or changeable.
  IF (SELECT count(*) FROM public.tenant_config_overrides WHERE key = 'ai.daily_paid_requests_per_actor') <> 1 THEN
    RAISE EXCEPTION 'tenant A cannot see the operator''s value that applies to it';
  END IF;
  DELETE FROM public.tenant_config_overrides WHERE key = 'ai.daily_paid_requests_per_actor';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'tenant A deleted an operator-only override'; END IF;
  UPDATE public.tenant_config_overrides SET value = '9999' WHERE key = 'ai.daily_paid_requests_per_actor';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'tenant A changed an operator-only override'; END IF;
  -- Nor moved away onto a key it may set (the new row would pass a check on the new row alone).
  UPDATE public.tenant_config_overrides SET key = 'supported_languages', value = '["en"]'
    WHERE key = 'ai.daily_paid_requests_per_actor';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'tenant A moved an operator-only override onto its own key'; END IF;
  -- Nor turned into one: its own value of a settable key cannot be re-keyed to an operator-only one.
  BEGIN
    UPDATE public.tenant_config_overrides SET key = 'config.dual_control_keys', value = '[]' WHERE key = 'default_language';
    RAISE EXCEPTION 'tenant A re-keyed its value to an operator-only key';
  EXCEPTION WHEN insufficient_privilege OR unique_violation THEN NULL;
  END;
  -- Its own settable values it changes and removes freely.
  UPDATE public.tenant_config_overrides SET value = '"de"' WHERE key = 'default_language';
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'tenant A could not change its own value'; END IF;
  -- The budget function runs as the caller and counts in its tenant.
  PERFORM public.agent_budget_consume('agent:replay', 'user', 'u', '2026-10-23', 1.5, 1);
  IF (SELECT tenant_id FROM public.agent_budgets WHERE agent_id = 'agent:replay') <> 'aaaaaaaa-0000-4000-8000-00000000000a' THEN
    RAISE EXCEPTION 'budget counted outside the tenant';
  END IF;
  -- Rate-limit buckets of the same name are per tenant.
  PERFORM public.rate_limit_hit('replay:tenant', 1, 60);
END $$;
COMMIT;

BEGIN;
SET LOCAL ROLE app_tenant;
DO $$ BEGIN PERFORM set_config('app.tenant_id', 'bbbbbbbb-0000-4000-8000-00000000000b', true); END $$;
DO $$ DECLARE r record; BEGIN
  IF (SELECT count(*) FROM public.user_devices) <> 0 THEN RAISE EXCEPTION 'tenant B sees A''s devices'; END IF;
  IF (SELECT count(*) FROM public.tenant_config_overrides) <> 0 THEN RAISE EXCEPTION 'tenant B sees A''s config'; END IF;
  IF (SELECT count(*) FROM public.agent_budgets) <> 0 THEN RAISE EXCEPTION 'tenant B sees A''s budget'; END IF;
  SELECT * INTO r FROM public.rate_limit_hit('replay:tenant', 1, 60);
  IF NOT r.allowed THEN RAISE EXCEPTION 'tenant B shares tenant A''s rate-limit bucket'; END IF;
  PERFORM public.agent_budget_consume('agent:replay', 'user', 'u', '2026-10-23', 2, 1);
  IF (SELECT used_usd FROM public.agent_budgets WHERE agent_id = 'agent:replay') <> 2 THEN
    RAISE EXCEPTION 'tenant B''s budget includes tenant A''s spend';
  END IF;
END $$;
ROLLBACK;

-- Clean up as the owner.
DELETE FROM public.rate_limit_events WHERE bucket = 'replay:tenant';
DELETE FROM public.agent_budgets WHERE agent_id = 'agent:replay';
DELETE FROM public.tenant_config_overrides WHERE tenant_id = 'aaaaaaaa-0000-4000-8000-00000000000a';
DELETE FROM public.user_devices WHERE tenant_id IN ('aaaaaaaa-0000-4000-8000-00000000000a','bbbbbbbb-0000-4000-8000-00000000000b');
DELETE FROM public.users WHERE tenant_id IN ('aaaaaaaa-0000-4000-8000-00000000000a','bbbbbbbb-0000-4000-8000-00000000000b');
DELETE FROM public.tenants WHERE slug IN ('replay-a','replay-b');
SQL

step "tenancy: Realtime topics are per tenant (ADR-053 A7)"
"${PSQL[@]}" -At <<'SQL'
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages'
      AND policyname IN ('tenant_topics_read', 'tenant_topics_write')) <> 2 THEN
    RAISE EXCEPTION 'the Realtime topic policies were not created';
  END IF;
END $$;
INSERT INTO realtime.messages (topic, payload) VALUES
  ('t:aaaaaaaa-0000-4000-8000-00000000000a:room', '{}'),
  ('t:bbbbbbbb-0000-4000-8000-00000000000b:room', '{}');
BEGIN;
SET LOCAL ROLE authenticated;
DO $$ DECLARE n integer; BEGIN
  PERFORM set_config('request.jwt.claims', '{"tenant_id":"aaaaaaaa-0000-4000-8000-00000000000a"}', true);
  -- Reading: Realtime sets the topic of the channel being joined; only the token's tenant's.
  PERFORM set_config('realtime.topic', 't:aaaaaaaa-0000-4000-8000-00000000000a:room', true);
  SELECT count(*) INTO n FROM realtime.messages;
  IF n = 0 THEN RAISE EXCEPTION 'a browser cannot read its own tenant''s topic'; END IF;
  PERFORM set_config('realtime.topic', 't:bbbbbbbb-0000-4000-8000-00000000000b:room', true);
  SELECT count(*) INTO n FROM realtime.messages;
  IF n <> 0 THEN RAISE EXCEPTION 'a browser of tenant A read tenant B''s topic'; END IF;
  -- Writing: only to its own tenant's topic.
  PERFORM set_config('realtime.topic', 't:aaaaaaaa-0000-4000-8000-00000000000a:room', true);
  INSERT INTO realtime.messages (topic, payload) VALUES ('t:aaaaaaaa-0000-4000-8000-00000000000a:room', '{}');
  PERFORM set_config('realtime.topic', 't:bbbbbbbb-0000-4000-8000-00000000000b:room', true);
  BEGIN
    INSERT INTO realtime.messages (topic, payload) VALUES ('t:bbbbbbbb-0000-4000-8000-00000000000b:room', '{}');
    RAISE EXCEPTION 'a browser of tenant A sent on tenant B''s topic';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A token with no tenant, or a malformed one, reaches no topic.
  PERFORM set_config('request.jwt.claims', '{"tenant_id":"aaaaaaaa"}', true);
  PERFORM set_config('realtime.topic', 't:aaaaaaaa:room', true);
  SELECT count(*) INTO n FROM realtime.messages;
  IF n <> 0 THEN RAISE EXCEPTION 'a malformed tenant claim reached a topic'; END IF;
  PERFORM set_config('request.jwt.claims', '{}', true);
  PERFORM set_config('realtime.topic', 't::room', true);
  SELECT count(*) INTO n FROM realtime.messages;
  IF n <> 0 THEN RAISE EXCEPTION 'a token without a tenant reached a topic'; END IF;
END $$;
ROLLBACK;
DELETE FROM realtime.messages;
SQL

step "jobs: the claim is closed, exclusive, leased and per tenant (ADR-056 D2, TASK-137)"
"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE missing text;
BEGIN
  -- The claim runs as its owner, with a fixed search path; no public, request or anonymous role
  -- may call it (it reads every tenant's due work).
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = 'public.job_claim(text,text[],integer,integer)'::regprocedure AND p.prosecdef
       AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')
  ) THEN
    RAISE EXCEPTION 'job_claim is not an owner-rights function with a fixed search_path';
  END IF;
  SELECT string_agg(r, ', ') INTO missing FROM unnest(ARRAY['public','anon','authenticated','app_tenant']) r
   WHERE has_function_privilege(r, 'public.job_claim(text,text[],integer,integer)', 'EXECUTE');
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'job_claim is executable by: %', missing; END IF;
  -- The request role reads its tenant's jobs; it inserts, changes and removes none (every enqueue
  -- goes through platform/jobs on the owner connection, bound to the caller's tenant and the
  -- kind's scope); the schedules and their outcomes are the owner's alone.
  SELECT string_agg(x, ', ') INTO missing FROM (VALUES
      ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('INSERT')) AS v (x)
   WHERE has_table_privilege('app_tenant', 'public.jobs', x);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'app_tenant may % jobs', missing; END IF;
  IF has_any_column_privilege('app_tenant', 'public.jobs', 'INSERT') THEN
    RAISE EXCEPTION 'app_tenant may insert some jobs columns';
  END IF;
  IF has_table_privilege('app_tenant', 'public.job_schedules', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_tenant can reach job_schedules';
  END IF;
  IF has_table_privilege('app_tenant', 'public.job_schedule_outcomes', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_tenant can reach job_schedule_outcomes';
  END IF;
  -- Bounded inputs.
  BEGIN
    PERFORM public.job_claim('w', ARRAY['replay.job'], 0, 60);
    RAISE EXCEPTION 'job_claim accepted a zero limit';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'job_claim: invalid limit%' THEN RAISE; END IF;
  END;
END $$;

INSERT INTO public.tenants (id, slug, name) VALUES
  ('aaaaaaaa-0000-4000-8000-0000000000a1', 'replay-jobs-a', 'Replay jobs A'),
  ('bbbbbbbb-0000-4000-8000-0000000000b1', 'replay-jobs-b', 'Replay jobs B');
-- Forty due jobs across the two tenants and the platform, for the concurrent claim below.
INSERT INTO public.jobs (tenant_id, kind, idempotency_key)
  SELECT CASE i % 3 WHEN 0 THEN 'aaaaaaaa-0000-4000-8000-0000000000a1'::uuid
                    WHEN 1 THEN 'bbbbbbbb-0000-4000-8000-0000000000b1'::uuid END,
         'replay.job', 'k' || i
    FROM generate_series(1, 40) i;
SQL

# Four workers claim at once, ten each: every job is taken exactly once (FOR UPDATE SKIP LOCKED).
tmp=$(mktemp -d)
for w in 1 2 3 4; do
  "${PSQL[@]}" -At -c "SELECT id FROM public.job_claim('replay-w$w', ARRAY['replay.job'], 10, 60)" >"$tmp/$w" &
done
wait
claimed=$(cat "$tmp"/* | sed '/^$/d' | wc -l)
distinct=$(cat "$tmp"/* | sed '/^$/d' | sort -u | wc -l)
rm -rf "$tmp"
[ "$claimed" -eq 40 ] && [ "$distinct" -eq 40 ] \
  || { echo "✗ concurrent job_claim: $claimed claims of $distinct distinct jobs (expected 40 of 40)"; exit 1; }

"${PSQL[@]}" -At <<'SQL'
DO $$
DECLARE r record; n integer; tok uuid;
BEGIN
  -- Nothing is due while every lease holds.
  SELECT count(*) INTO n FROM public.job_claim('replay-w5', ARRAY['replay.job'], 100, 60);
  IF n <> 0 THEN RAISE EXCEPTION 'job_claim took % jobs that are leased', n; END IF;
  -- A lapsed lease (the worker died) makes the job due again: a new attempt, a new token.
  SELECT id, lease_token INTO r FROM public.jobs WHERE idempotency_key = 'k1';
  UPDATE public.jobs SET locked_until = now() - interval '1 second' WHERE id = r.id;
  SELECT lease_token INTO tok FROM public.job_claim('replay-w6', ARRAY['replay.job'], 100, 60) LIMIT 1;
  IF tok IS NULL OR tok = r.lease_token THEN RAISE EXCEPTION 'a lapsed lease was not recovered with a new token'; END IF;
  IF (SELECT attempts FROM public.jobs WHERE id = r.id) <> 2 THEN RAISE EXCEPTION 'the recovered job did not count an attempt'; END IF;
  -- A lease that lapsed on the last attempt: dead, not run again.
  UPDATE public.jobs SET max_attempts = 2, locked_until = now() - interval '1 second' WHERE id = r.id;
  SELECT count(*) INTO n FROM public.job_claim('replay-w7', ARRAY['replay.job'], 100, 60);
  IF n <> 0 OR (SELECT status FROM public.jobs WHERE id = r.id) <> 'dead' THEN
    RAISE EXCEPTION 'a job whose last attempt lapsed was not dead-lettered';
  END IF;
  -- Only the kinds asked for; and a suspended tenant's jobs wait, parked — except a kind that
  -- runs for suspended tenants (a legal obligation).
  INSERT INTO public.jobs (tenant_id, kind, idempotency_key)
    VALUES ('aaaaaaaa-0000-4000-8000-0000000000a1', 'replay.other', 'o1'),
           ('bbbbbbbb-0000-4000-8000-0000000000b1', 'replay.other', 'o2');
  INSERT INTO public.jobs (tenant_id, kind, idempotency_key, runs_for_suspended)
    VALUES ('bbbbbbbb-0000-4000-8000-0000000000b1', 'replay.legal', 'l1', true);
  UPDATE public.tenants SET status = 'suspended' WHERE id = 'bbbbbbbb-0000-4000-8000-0000000000b1';
  IF (SELECT status FROM public.jobs WHERE idempotency_key = 'o2') <> 'parked' THEN
    RAISE EXCEPTION 'a suspended tenant''s queued job was not parked';
  END IF;
  IF (SELECT status FROM public.jobs WHERE idempotency_key = 'l1') <> 'queued' THEN
    RAISE EXCEPTION 'a job that runs for suspended tenants was parked';
  END IF;
  -- Enqueued while suspended: parked as it is written.
  INSERT INTO public.jobs (tenant_id, kind, idempotency_key)
    VALUES ('bbbbbbbb-0000-4000-8000-0000000000b1', 'replay.other', 'o3');
  IF (SELECT status FROM public.jobs WHERE idempotency_key = 'o3') <> 'parked' THEN
    RAISE EXCEPTION 'a job enqueued for a suspended tenant was not parked';
  END IF;
  SELECT count(*) INTO n FROM public.job_claim('replay-w8', ARRAY['replay.job'], 100, 60);
  IF n <> 0 THEN RAISE EXCEPTION 'job_claim took a kind it was not asked for'; END IF;
  SELECT count(*) INTO n FROM public.job_claim('replay-w8', ARRAY['replay.other'], 100, 60);
  IF n <> 1 THEN RAISE EXCEPTION 'job_claim took % jobs (expected the active tenant''s one)', n; END IF;
  SELECT count(*) INTO n FROM public.job_claim('replay-w8', ARRAY['replay.legal'], 100, 60);
  IF n <> 1 THEN RAISE EXCEPTION 'job_claim took % legal-obligation jobs of a suspended tenant (expected 1)', n; END IF;
  -- Resumed: its parked jobs are queued again.
  UPDATE public.tenants SET status = 'active' WHERE id = 'bbbbbbbb-0000-4000-8000-0000000000b1';
  IF (SELECT count(*) FROM public.jobs WHERE idempotency_key IN ('o2', 'o3') AND status = 'queued') <> 2 THEN
    RAISE EXCEPTION 'a resumed tenant''s parked jobs were not queued again';
  END IF;
  -- A deleted tenant's jobs are all parked, legal obligations too.
  UPDATE public.tenants SET status = 'deleted', purge_after = now() + interval '30 days'
   WHERE id = 'bbbbbbbb-0000-4000-8000-0000000000b1';
  IF EXISTS (SELECT 1 FROM public.jobs WHERE tenant_id = 'bbbbbbbb-0000-4000-8000-0000000000b1' AND status = 'queued') THEN
    RAISE EXCEPTION 'a deleted tenant''s job stayed queued';
  END IF;
  UPDATE public.tenants SET status = 'active', purge_after = NULL
   WHERE id = 'bbbbbbbb-0000-4000-8000-0000000000b1';
  -- No job is due before it was written: a past run_at is clamped to now().
  INSERT INTO public.jobs (tenant_id, kind, idempotency_key, run_at)
    VALUES (NULL, 'replay.other', 'past', '1970-01-01');
  IF (SELECT run_at FROM public.jobs WHERE idempotency_key = 'past') < now() THEN
    RAISE EXCEPTION 'a backdated run_at was accepted';
  END IF;
  -- One key per tenant and kind: the same key in another tenant is another job; twice in one is refused.
  BEGIN
    INSERT INTO public.jobs (tenant_id, kind, idempotency_key)
      VALUES ('aaaaaaaa-0000-4000-8000-0000000000a1', 'replay.other', 'o1');
    RAISE EXCEPTION 'a duplicate idempotency key was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.jobs (tenant_id, kind, idempotency_key) VALUES (NULL, 'replay.job', 'k3');
    INSERT INTO public.jobs (tenant_id, kind, idempotency_key) VALUES (NULL, 'replay.job', 'k3');
    RAISE EXCEPTION 'a duplicate platform idempotency key was accepted (nulls must not be distinct)';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;

-- The request role, as tenant A: its own jobs only, read only.
BEGIN;
SET LOCAL ROLE app_tenant;
DO $$ BEGIN PERFORM set_config('app.tenant_id', 'aaaaaaaa-0000-4000-8000-0000000000a1', true); END $$;
DO $$ DECLARE n integer; BEGIN
  IF EXISTS (SELECT 1 FROM public.jobs WHERE tenant_id IS DISTINCT FROM 'aaaaaaaa-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION 'tenant A sees another tenant''s or a platform job';
  END IF;
  IF (SELECT count(*) FROM public.jobs) = 0 THEN RAISE EXCEPTION 'tenant A cannot see its own jobs'; END IF;
  BEGIN
    INSERT INTO public.jobs (kind, idempotency_key, payload) VALUES ('replay.mine', 'm1', '{"a":1}');
    RAISE EXCEPTION 'tenant A inserted a job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.jobs (kind, idempotency_key, status) VALUES ('replay.mine', 'm2', 'succeeded');
    RAISE EXCEPTION 'tenant A set a job''s status';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.jobs SET run_at = now();
    RAISE EXCEPTION 'tenant A changed a job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.job_claim('tenant', ARRAY['replay.job'], 1, 60);
    RAISE EXCEPTION 'tenant A ran job_claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.job_schedules;
    RAISE EXCEPTION 'tenant A read job_schedules';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
ROLLBACK;

DELETE FROM public.jobs WHERE kind IN ('replay.job', 'replay.other', 'replay.mine', 'replay.legal');
DELETE FROM public.tenants WHERE slug IN ('replay-jobs-a', 'replay-jobs-b');
SQL

# A later migration takes back a privilege 049 and 050 grant: their "grant all … to service_role"
# (user_deletions, tenants, tenant_domains, tenant_config_overrides; jobs) includes TRIGGER, which
# 074 takes away from the API's roles on every table the JSON bound covers (a role holding it
# could replace a trigger of the bound: TASK-229). After either is applied again, readiness names
# those tables and json_bound_install() repairs them — which must be all it does: no trigger
# (re)made. $1: the migration applied again.
bound_privileges_again() {
  local named repaired there
  there=$("${PSQL[@]}" -At -c "SELECT to_regprocedure('public.json_bound_install(regclass[])') IS NOT NULL")
  if [ "$there" = t ]; then
    named=$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.json_bound_missing() m WHERE m LIKE '%holds TRIGGER on it%'")
    [ "$named" -ge 1 ] || { echo "✗ $1 applied again grants TRIGGER to service_role, and readiness did not name it"; exit 1; }
    repaired=$("${PSQL[@]}" -At -c "SELECT public.json_bound_install()")
    case "$repaired" in
      *", 0 (re)made") ;;
      *) echo "✗ $1 applied again changed a trigger of the JSON bound: $repaired"; exit 1 ;;
    esac
  fi
}
step "tenancy: 049 applied again changes nothing (idempotent)"
# What an operator may have changed since 049 ran, and what a later migration may have added:
# re-running 049 must keep all of it — a platform history row (tenant_id null by design), a
# tenant-settable key an operator closed, a later migration's policies.
"${PSQL[@]}" -At <<'SQL' >/dev/null
INSERT INTO public.platform_config_history (config_key, previous_value, new_value, change_comment, scope, tenant_id)
  VALUES ('default_language', '"en"', '"fr"', 'replay: a platform change', 'platform', NULL);
UPDATE public.platform_config SET tenant_overridable = false WHERE key = 'signups_enabled';
CREATE TABLE public.replay_later (id int PRIMARY KEY, tenant_id uuid NOT NULL);
ALTER TABLE public.replay_later ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.replay_later FROM anon, authenticated;
CREATE POLICY tenant_isolation ON public.replay_later FOR ALL TO app_tenant
  USING (tenant_id = public.app_current_tenant()) WITH CHECK (tenant_id = public.app_current_tenant());
CREATE POLICY replay_later_read ON public.users FOR SELECT TO service_role USING (true);
SQL
snapshot() {
  "${PSQL[@]}" -At <<'SQL'
SELECT 'config|' || md5(string_agg(to_jsonb(c)::text, '' ORDER BY c.key)) FROM public.platform_config c
UNION ALL SELECT 'history|' || count(*) || '|' || count(*) FILTER (WHERE tenant_id IS NULL) || '|'
  || md5(coalesce(string_agg(id::text || ':' || coalesce(tenant_id::text, '-'), ',' ORDER BY id), ''))
  FROM public.platform_config_history
UNION ALL SELECT 'approvals|' || count(*) || '|' || count(*) FILTER (WHERE tenant_id IS NULL)
  FROM public.config_pending_approvals
UNION ALL SELECT 'policy|' || schemaname || '.' || tablename || '.' || policyname || '|' || cmd || '|'
  || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '')
  FROM pg_policies WHERE schemaname IN ('public', 'realtime')
UNION ALL SELECT 'constraint|' || conrelid::regclass || '.' || conname || '|' || pg_get_constraintdef(oid)
  || '|' || convalidated FROM pg_constraint WHERE connamespace = 'public'::regnamespace
UNION ALL SELECT 'index|' || pg_get_indexdef(i.indexrelid) FROM pg_index i
  JOIN pg_class c ON c.oid = i.indrelid WHERE c.relnamespace = 'public'::regnamespace
UNION ALL SELECT 'column|' || a.attrelid::regclass || '.' || a.attname || '|' || format_type(a.atttypid, a.atttypmod)
  || '|' || a.attnotnull || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'function|' || p.oid::regprocedure || '|' || md5(pg_get_functiondef(p.oid)) || '|'
  || coalesce(p.proacl::text, '') FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
UNION ALL SELECT 'relation|' || c.oid::regclass || '|' || coalesce(c.relacl::text, '') || '|'
  || c.relrowsecurity || '|' || c.relforcerowsecurity
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S', 'v')
UNION ALL SELECT 'database|' || coalesce(datacl::text, '') FROM pg_database WHERE datname = current_database()
UNION ALL SELECT 'rows|' || (SELECT count(*) FROM public.tenants) || '|' || (SELECT count(*) FROM public.users)
  || '|' || (SELECT count(*) FROM public.applied_migrations) || '|' || (SELECT count(*) FROM public.permissions)
ORDER BY 1
SQL
}
# One later migration redefines an object 049 creates: 071 (TASK-215) replaces 049's whole-row
# tenant_export_rows with the named-column form and drops the old one. 049 applied again puts its
# own back, so a re-application of 049 is followed by 071's — as a documented step re-applying 049
# would be (071's header says so).
redefines_049=(071_tenant_export_named_columns.sql)
before=$(snapshot)
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/049_tenancy.sql" >/dev/null 2>&1 \
  || { echo "✗ 049 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/049_tenancy.sql" >/dev/null; exit 1; }
for r in "${redefines_049[@]}"; do
  "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$r" >/dev/null 2>&1 \
    || { echo "✗ $r failed when applied after 049 again:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$r" >/dev/null; exit 1; }
done
bound_privileges_again 049
after=$(snapshot)
if [ "$before" != "$after" ]; then
  echo "✗ applying 049 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
"${PSQL[@]}" -At <<'SQL' >/dev/null
DELETE FROM public.platform_config_history WHERE change_comment = 'replay: a platform change';
UPDATE public.platform_config SET tenant_overridable = true WHERE key = 'signups_enabled';
DROP TABLE public.replay_later;
DROP POLICY replay_later_read ON public.users;
SQL

step "jobs: 050 and 051 applied again change nothing (idempotent) — with 067, which redefines 050's job_claim"
# An operator's choice since (a schedule turned off, a stretched interval, a duty taken off the
# dual-control list) and a schedule's state must survive a re-run, as must every later object.
# One later migration redefines an object 050 creates: 067 (TASK-209) records job_claim's dead
# lease as a code. 050 applied again puts back its own job_claim, so a re-application of 050 is
# followed by 067's — as a documented step re-applying 050 would be (067's header says so).
redefines_050=(067_recorded_notes_written_by_code.sql)
reapply_050_redefinitions() {
  for r in "${redefines_050[@]}"; do
    "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$r" >/dev/null 2>&1 \
      || { echo "✗ $r failed when applied after 050 again:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$r" >/dev/null; exit 1; }
  done
  bound_privileges_again 050
}
dual_before=$("${PSQL[@]}" -At -c "SELECT value::text FROM public.platform_config WHERE key = 'config.dual_control_keys'")
"${PSQL[@]}" -At <<'SQL' >/dev/null
UPDATE public.platform_config SET value = 'false' WHERE key = 'jobs.jobs.prune.enabled';
UPDATE public.platform_config SET value = value - 'jobs.tenancy.purge-due.enabled'
 WHERE key = 'config.dual_control_keys';
INSERT INTO public.job_schedules (kind, last_enqueued) VALUES ('replay.schedule', 3);
SQL
before=$(snapshot)
for f in $order; do
  case "$f" in 050_jobs.sql|051_social_scheduled_agents.sql) ;; *) continue ;; esac
  "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null 2>&1 \
    || { echo "✗ $f failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/$f" >/dev/null; exit 1; }
done
reapply_050_redefinitions
after=$(snapshot)
if [ "$before" != "$after" ]; then
  echo "✗ applying 050 and 051 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
[ "$("${PSQL[@]}" -At -c "SELECT value::text FROM public.platform_config WHERE key = 'jobs.jobs.prune.enabled'")" = "false" ] \
  || { echo "✗ re-running 050 undid an operator's schedule choice"; exit 1; }
# A third application: still removed (050 seeds dual control on its first application only).
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/050_jobs.sql" >/dev/null 2>&1 \
  || { echo "✗ 050 failed when applied a third time"; exit 1; }
reapply_050_redefinitions
[ "$("${PSQL[@]}" -At -c "SELECT value @> '[\"jobs.tenancy.purge-due.enabled\"]' FROM public.platform_config WHERE key = 'config.dual_control_keys'")" = "f" ] \
  || { echo "✗ re-running 050 put back a dual-control key an operator removed"; exit 1; }
"${PSQL[@]}" -At <<SQL >/dev/null
UPDATE public.platform_config SET value = 'true' WHERE key = 'jobs.jobs.prune.enabled';
UPDATE public.platform_config SET value = '$dual_before'::jsonb WHERE key = 'config.dual_control_keys';
DELETE FROM public.job_schedules WHERE kind = 'replay.schedule';
SQL

step "audit wave 2: 052's changes are present"
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
DECLARE missing text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                  WHERE t.typname = 'audit_action' AND e.enumlabel = 'logout') THEN
    RAISE EXCEPTION '052: audit_action has no logout';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
       AND table_name = 'user_deletions' AND column_name IN ('standing', 'email_hash', 'email_hash_key')) <> 3 THEN
    RAISE EXCEPTION '052: user_deletions lacks standing, email_hash or email_hash_key';
  END IF;
  -- Review 8 H-C: whole-value replacement; callable by the request role, not by the public key.
  IF to_regprocedure('public.jsonb_replace_text_value(jsonb, text, text)') IS NULL
     OR NOT has_function_privilege('app_tenant', 'public.jsonb_replace_text_value(jsonb, text, text)', 'execute')
     OR has_function_privilege('public', 'public.jsonb_replace_text_value(jsonb, text, text)', 'execute') THEN
    RAISE EXCEPTION '052: jsonb_replace_text_value missing, or granted wrongly';
  END IF;
  IF public.jsonb_replace_text_value('{"a": ["Ann@X.Y", "joann@x.y", {"b": "ann@x.y"}], "c": "mail ann@x.y"}', 'ann@x.y', 'id')
     <> '{"a": ["id", "joann@x.y", {"b": "id"}], "c": "mail ann@x.y"}'::jsonb THEN
    RAISE EXCEPTION '052: jsonb_replace_text_value replaced more or less than whole values';
  END IF;
  -- Review 8 M2: every setting whose change is a change of power is under dual control.
  SELECT string_agg(k, ', ') INTO missing FROM unnest(ARRAY[
      'auth.token_cache_seconds', 'auth.token_stale_grace_seconds', 'agent.capability_features',
      'agent.trusted_agents', 'agent.delegation.max_ttl_seconds', 'agent.budget.tenant_max_cost_per_day',
      'account_status.known_features', 'account_status.restricted_features',
      'account_status.suspended_features', 'coppa.enforcement_enabled', 'coppa.blocked_features',
      'profile.screened_fields', 'moderation.level3.block_severity', 'moderation.level3.warn_severity',
      'moderation.level3.escalate_below', 'moderation.strike_suspend_threshold',
      'config.approval_expiry_days']) AS k
   WHERE NOT (SELECT value @> to_jsonb(k) FROM public.platform_config WHERE key = 'config.dual_control_keys');
  IF missing IS NOT NULL THEN RAISE EXCEPTION '052: not under dual control: %', missing; END IF;
  SELECT string_agg(k, ', ') INTO missing FROM unnest(ARRAY['auth.staff_mfa_required', 'admin.dual_control_actions']) AS k
   WHERE NOT EXISTS (SELECT 1 FROM public.platform_config c WHERE c.key = k AND c.permission_tier = 'safety')
      OR NOT (SELECT value @> to_jsonb(k) FROM public.platform_config WHERE key = 'config.dual_control_keys');
  IF missing IS NOT NULL THEN RAISE EXCEPTION '052: not seeded under dual control: %', missing; END IF;
  SELECT string_agg(key, ', ') INTO missing FROM public.platform_config
   WHERE key IN ('account_status.known_features', 'coppa.blocked_features') AND NOT value @> '["stream"]';
  IF missing IS NOT NULL THEN RAISE EXCEPTION '052: stream missing from %', missing; END IF;
  -- Retired, not deleted: the row (and so its history) stays, marked, off the dual-control list.
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'moderation.blocklist_only_surfaces' AND category = 'retired')
     OR (SELECT value ? 'moderation.blocklist_only_surfaces' FROM public.platform_config WHERE key = 'config.dual_control_keys') THEN
    RAISE EXCEPTION '052: moderation.blocklist_only_surfaces not retired';
  END IF;
  -- The entitlement actions are under dual control (review 7 M6).
  SELECT string_agg(a, ', ') INTO missing
    FROM unnest(ARRAY['create_entitlement_group', 'set_entitlement_group_active']) AS a
   WHERE NOT (SELECT value @> to_jsonb(a) FROM public.platform_config WHERE key = 'admin.dual_control_actions');
  IF missing IS NOT NULL THEN RAISE EXCEPTION '052: not held for a second admin: %', missing; END IF;
  -- One hold per change (review 10 H1): no config-writing action is held as an action — the keys
  -- they write are, under their own rules.
  SELECT string_agg(a, ', ') INTO missing
    FROM unnest(ARRAY['set_capability_mapping', 'register_agent', 'suspend_agent', 'set_agent_scope', 'set_agent_ttl']) AS a
   WHERE (SELECT value @> to_jsonb(a) FROM public.platform_config WHERE key = 'admin.dual_control_actions')
      OR (SELECT default_value @> to_jsonb(a) FROM public.platform_config WHERE key = 'admin.dual_control_actions');
  IF missing IS NOT NULL THEN RAISE EXCEPTION '052: a config write is held as an action too: %', missing; END IF;
  -- Review 10 H2: a run's claim of its approval.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'proposals_status_check'
                  AND pg_get_constraintdef(oid) LIKE '%executing%')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_proposals_tenant_one_live'
                     AND indexdef LIKE '%executing%')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'proposals' AND column_name = 'last_run_error') THEN
    RAISE EXCEPTION '052: proposals cannot record a run in progress (executing, last_run_error)';
  END IF;
  -- Review 11 H-1: a claim's generation, and a run whose outcome is unknown.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'proposals_status_check'
                  AND pg_get_constraintdef(oid) LIKE '%indeterminate%')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_proposals_tenant_one_live'
                     AND indexdef LIKE '%indeterminate%')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'proposals' AND column_name = 'run_token') THEN
    RAISE EXCEPTION '052: proposals cannot record a claim''s token or an undecided run (run_token, indeterminate)';
  END IF;
  SELECT string_agg(t, ', ') INTO missing FROM public.deletion_manifest m, unnest(m.table_names) AS t
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = t);
  IF missing IS NOT NULL THEN RAISE EXCEPTION '052: the deletion manifest names missing tables: %', missing; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.deletion_manifest WHERE module_name = 'platform') THEN
    RAISE EXCEPTION '052: the deletion manifest has no platform module';
  END IF;
END $$;
SQL

step "audit wave 2: a hostile trajectory chain is refused (review 12 L6)"
# The chain guard (052) keeps every chain linear, numbered, in one tenant: each hostile row below
# must be refused — a cycle, a skipped segment, another tenant's predecessor, a wrong step_offset,
# a fork, a chain column changed, a step appended to a continued segment. All rolled back.
"${PSQL[@]}" -At <<'SQL' >/dev/null
BEGIN;
DO $$
DECLARE
  ta uuid := gen_random_uuid();
  tb uuid := gen_random_uuid();
  r uuid := gen_random_uuid();
  c uuid := gen_random_uuid();
  root uuid;
  refused boolean;
BEGIN
  INSERT INTO public.tenants (id, slug, name) VALUES
    (ta, 'replay-chain-a', 'Replay chain A'), (tb, 'replay-chain-b', 'Replay chain B');
  INSERT INTO public.agent_trajectories (id, tenant_id, subject_kind, subject_id, trigger, scope_type, status, steps, total_cost, version)
    VALUES (r, ta, 'agent', 'replay-chain', 't', 'platform', 'running', '[{"s":1},{"s":2}]', '{}', 1);
  IF (SELECT chain_root_id FROM public.agent_trajectories WHERE id = r) <> r THEN
    RAISE EXCEPTION 'a first segment is not its own chain root';
  END IF;
  -- A skipped segment, another tenant's predecessor, a wrong step_offset, a root not the chain's.
  FOR i IN 1..4 LOOP
    refused := false;
    BEGIN
      INSERT INTO public.agent_trajectories (id, tenant_id, subject_kind, subject_id, trigger, scope_type, status, steps, total_cost, version, segment, previous_trajectory_id, step_offset, chain_root_id)
        VALUES (gen_random_uuid(), CASE WHEN i = 2 THEN tb ELSE ta END, 'agent', 'replay-chain', 't', 'platform', 'running', '[]', '{}', 1,
                CASE WHEN i = 1 THEN 3 ELSE 2 END, r, CASE WHEN i = 3 THEN 5 ELSE 2 END,
                CASE WHEN i = 4 THEN gen_random_uuid() ELSE NULL END);
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'hostile continuation % was accepted', i; END IF;
  END LOOP;
  -- The one valid continuation: its chain root is set by the database.
  INSERT INTO public.agent_trajectories (id, tenant_id, subject_kind, subject_id, trigger, scope_type, status, steps, total_cost, version, segment, previous_trajectory_id, step_offset)
    VALUES (c, ta, 'agent', 'replay-chain', 't', 'platform', 'running', '[]', '{}', 1, 2, r, 2);
  SELECT chain_root_id INTO root FROM public.agent_trajectories WHERE id = c;
  IF root <> r THEN RAISE EXCEPTION 'a continuation''s chain root is not its chain''s first segment'; END IF;
  -- A fork: a second continuation of the same segment.
  refused := false;
  BEGIN
    INSERT INTO public.agent_trajectories (id, tenant_id, subject_kind, subject_id, trigger, scope_type, status, steps, total_cost, version, segment, previous_trajectory_id, step_offset)
      VALUES (gen_random_uuid(), ta, 'agent', 'replay-chain', 't', 'platform', 'running', '[]', '{}', 1, 2, r, 2);
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a forked chain was accepted'; END IF;
  -- A cycle: the first segment re-linked after its own continuation.
  refused := false;
  BEGIN
    UPDATE public.agent_trajectories SET previous_trajectory_id = c, segment = 3 WHERE id = r;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a cyclic chain was accepted'; END IF;
  -- A step appended to a segment that has been continued.
  refused := false;
  BEGIN
    UPDATE public.agent_trajectories SET steps = steps || '[{"s":3}]'::jsonb WHERE id = r;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a step was appended to a continued segment'; END IF;
  -- An erasure's same-length rewrite of a continued segment's steps is allowed.
  UPDATE public.agent_trajectories SET steps = '[{"s":"x"},{"s":"y"}]'::jsonb WHERE id = r;
END $$;
ROLLBACK;
SQL

step "audit wave 2: 052 applied again changes nothing (idempotent)"
# An operator's choices since 052 (a key taken off dual control, stream taken off the consent-gated
# list) must survive a re-run, as must every other object.
dual_before=$("${PSQL[@]}" -At -c "SELECT value::text FROM public.platform_config WHERE key = 'config.dual_control_keys'")
blocked_before=$("${PSQL[@]}" -At -c "SELECT value::text FROM public.platform_config WHERE key = 'coppa.blocked_features'")
"${PSQL[@]}" -At <<'SQL' >/dev/null
UPDATE public.platform_config SET value = value - 'admin.dual_control_actions'
 WHERE key = 'config.dual_control_keys';
UPDATE public.platform_config SET value = value - 'stream' WHERE key = 'coppa.blocked_features';
SQL
before=$(snapshot)
# Review 11 L-6: the email-hash scheme CHECK is not dropped and re-added (a full scan under an
# exclusive lock) when it is already this release's form — the same constraint object afterwards.
hash_check_q="SELECT c.oid::text || ':' || c.convalidated::text FROM pg_constraint c WHERE c.conrelid = 'public.user_deletions'::regclass AND c.conname = 'user_deletions_email_hash_scheme_known'"
hash_check_before=$("${PSQL[@]}" -At -c "$hash_check_q")
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/052_audit_wave2.sql" >/dev/null 2>&1 \
  || { echo "✗ 052 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/052_audit_wave2.sql" >/dev/null; exit 1; }
hash_check_after=$("${PSQL[@]}" -At -c "$hash_check_q")
case "$hash_check_before" in
  *:true) ;;
  *) echo "✗ the email-hash scheme CHECK is missing or not validated: $hash_check_before"; exit 1 ;;
esac
if [ "$hash_check_before" != "$hash_check_after" ]; then
  echo "✗ 052 re-created the email-hash scheme CHECK on a second application ($hash_check_before → $hash_check_after)"
  exit 1
fi
after=$(snapshot)
if [ "$before" != "$after" ]; then
  echo "✗ applying 052 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
"${PSQL[@]}" -At <<SQL >/dev/null
UPDATE public.platform_config SET value = '$dual_before'::jsonb WHERE key = 'config.dual_control_keys';
UPDATE public.platform_config SET value = '$blocked_before'::jsonb WHERE key = 'coppa.blocked_features';
SQL

step "audit wave 2: a database that ran an earlier 052 gets the keys added since, removals stand (review 13 L4)"
# An earlier 052 seeded the dual-control list once and kept no per-key record. Simulated here: no
# record; agent.trajectory_max_segments never seeded (an earlier list lacked it); and
# coppa.enforcement_enabled removed by an operator (a config-history row says so). Re-applied, 052
# adds the never-seeded key and leaves the removed one off. Rolled back afterwards.
"${PSQL[@]}" -At <<SQL >/dev/null
BEGIN;
SET LOCAL client_min_messages = warning;
DELETE FROM public.config_dual_control_seeded;
UPDATE public.platform_config
   SET value = value - 'agent.trajectory_max_segments' - 'coppa.enforcement_enabled'
 WHERE key = 'config.dual_control_keys';
INSERT INTO public.platform_config_history
  (config_key, previous_value, new_value, change_comment, change_source, scope)
SELECT 'config.dual_control_keys', value || '["coppa.enforcement_enabled"]'::jsonb, value,
       'replay: an operator takes coppa.enforcement_enabled off dual control', 'admin_ui', 'platform'
  FROM public.platform_config WHERE key = 'config.dual_control_keys';
\i $ROOT/supabase/migrations/052_audit_wave2.sql
DO \$\$
DECLARE v jsonb := (SELECT value FROM public.platform_config WHERE key = 'config.dual_control_keys');
BEGIN
  IF NOT v ? 'agent.trajectory_max_segments' THEN
    RAISE EXCEPTION 'a key never seeded on this database was not added: %', v;
  END IF;
  IF v ? 'coppa.enforcement_enabled' THEN
    RAISE EXCEPTION 'an operator''s removal was undone: %', v;
  END IF;
  IF (SELECT outcome FROM public.config_dual_control_seeded WHERE key = 'agent.trajectory_max_segments') <> 'added'
     OR (SELECT outcome FROM public.config_dual_control_seeded WHERE key = 'coppa.enforcement_enabled') <> 'removed_by_operator'
     OR (SELECT outcome FROM public.config_dual_control_seeded WHERE key = 'agent.trusted_agents') <> 'already_listed' THEN
    RAISE EXCEPTION 'the seeded-keys record is wrong: %',
      (SELECT jsonb_object_agg(key, outcome) FROM public.config_dual_control_seeded);
  END IF;
END \$\$;
ROLLBACK;
SQL

step "audit wave 2: 052 keeps what is not the platform's to remove (review 7 L2)"
# Re-applied over hostile rows: an app module's manifest row naming a table a later migration of
# the app creates, a schema-qualified name, a quoted mixed-case name, a legacy row naming a
# retired platform table beside a live one; and the retired key's history and a pending approval.
"${PSQL[@]}" -At <<'SQL' >/dev/null
INSERT INTO public.deletion_manifest (module_name, table_names, description) VALUES
  ('replay_app_later', ARRAY['quiz_scores'], 'replay'),
  ('replay_app_qualified', ARRAY['public.users', 'other.schema.name'], 'replay'),
  ('replay_app_mixed', ARRAY['Foo'], 'replay'),
  ('replay_legacy', ARRAY['players', 'consent_records', 'player_devices'], 'replay'),
  ('replay_legacy_only', ARRAY['player_entitlements'], 'replay');
INSERT INTO public.platform_config_history (config_key, previous_value, new_value, changed_by, change_comment, change_source)
  VALUES ('moderation.blocklist_only_surfaces', '[]', '["x"]', NULL, 'replay', 'admin_ui');
INSERT INTO public.config_pending_approvals (config_key, proposed_value, change_comment, scope, tenant_id)
  VALUES ('moderation.blocklist_only_surfaces', '["y"]', 'replay', 'platform', NULL);
SQL
history_before=$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.platform_config_history WHERE config_key = 'moderation.blocklist_only_surfaces'")
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/052_audit_wave2.sql" >/dev/null 2>&1 \
  || { echo "✗ 052 failed over hostile deletion-manifest rows:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/052_audit_wave2.sql" >/dev/null; exit 1; }
"${PSQL[@]}" -At <<SQL >/dev/null
DO \$\$
DECLARE got text;
BEGIN
  SELECT string_agg(module_name || '=' || array_to_string(table_names, '|'), ' ' ORDER BY module_name) INTO got
    FROM public.deletion_manifest WHERE module_name LIKE 'replay\\_%';
  IF got IS DISTINCT FROM 'replay_app_later=quiz_scores replay_app_mixed=Foo replay_app_qualified=public.users|other.schema.name replay_legacy=consent_records' THEN
    RAISE EXCEPTION '052 changed rows that are not the platform''s to remove: %', got;
  END IF;
  IF (SELECT count(*) FROM public.platform_config_history WHERE config_key = 'moderation.blocklist_only_surfaces') <> $history_before THEN
    RAISE EXCEPTION '052 lost the retired setting''s history';
  END IF;
  IF EXISTS (SELECT 1 FROM public.config_pending_approvals
              WHERE config_key = 'moderation.blocklist_only_surfaces' AND status = 'pending') THEN
    RAISE EXCEPTION '052 left an approval of the retired setting pending';
  END IF;
END \$\$;
DELETE FROM public.deletion_manifest WHERE module_name LIKE 'replay\\_%';
DELETE FROM public.config_pending_approvals WHERE config_key = 'moderation.blocklist_only_surfaces' AND change_comment = 'replay';
DELETE FROM public.platform_config_history WHERE config_key = 'moderation.blocklist_only_surfaces' AND change_comment = 'replay';
SQL

step "audit wave 2: an email hash's key id never stands without its scheme (review 10 L12)"
# The CHECK passed on NULL: `email_hash_scheme = 'hmac-of-sha256'` is NULL for a key id with no
# scheme, and a CHECK passes on NULL. A hostile row is refused; the valid forms are accepted.
hostile=$("${PSQL[@]}" -At -c "INSERT INTO public.user_deletions (tenant_id, user_id, requested_by, email_hash, email_hash_key, email_hash_scheme) SELECT id, gen_random_uuid(), 'replay', repeat('a', 64), repeat('b', 16), NULL FROM public.tenants ORDER BY id LIMIT 1" 2>&1 || true)
case "$hostile" in
  *user_deletions_email_hash_scheme_known*) ;;
  *) echo "✗ a key id with no scheme was not refused: $hostile"; exit 1 ;;
esac
"${PSQL[@]}" -At <<'SQL' >/dev/null
INSERT INTO public.user_deletions (tenant_id, user_id, requested_by, email_hash, email_hash_key, email_hash_scheme)
SELECT id, gen_random_uuid(), 'replay-valid', repeat('a', 64), k, s
  FROM (SELECT id FROM public.tenants ORDER BY id LIMIT 1) t,
       (VALUES (repeat('b', 16), 'hmac-of-sha256'), (NULL, 'sha256'), (NULL, NULL)) v(k, s);
DELETE FROM public.user_deletions WHERE requested_by = 'replay-valid';
SQL
for bad in "repeat('b', 16), 'sha256'" "NULL, 'unknown'"; do
  refused=$("${PSQL[@]}" -At -c "INSERT INTO public.user_deletions (tenant_id, user_id, requested_by, email_hash, email_hash_key, email_hash_scheme) SELECT id, gen_random_uuid(), 'replay', repeat('a', 64), $bad FROM public.tenants ORDER BY id LIMIT 1" 2>&1 || true)
  case "$refused" in
    *user_deletions_email_hash_scheme_known*) ;;
    *) echo "✗ ($bad) was not refused: $refused"; exit 1 ;;
  esac
done

step "053: a workflow can wait to be approved again (awaiting_retry); applied again changes nothing"
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                  WHERE t.typname = 'trajectory_status' AND e.enumlabel = 'awaiting_retry') THEN
    RAISE EXCEPTION '053: trajectory_status has no awaiting_retry';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '053_trajectory_awaiting_retry.sql') THEN
    RAISE EXCEPTION '053 is not recorded in applied_migrations';
  END IF;
  PERFORM 'awaiting_retry'::public.trajectory_status;
END $$;
SQL
enum_before=$("${PSQL[@]}" -At -c "SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = 'public.trajectory_status'::regtype")
before=$(snapshot)
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/053_trajectory_awaiting_retry.sql" >/dev/null 2>&1 \
  || { echo "✗ 053 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/053_trajectory_awaiting_retry.sql" >/dev/null; exit 1; }
after=$(snapshot)
enum_after=$("${PSQL[@]}" -At -c "SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = 'public.trajectory_status'::regtype")
if [ "$before" != "$after" ] || [ "$enum_before" != "$enum_after" ]; then
  echo "✗ applying 053 a second time changed the database:"
  diff <(echo "$before"; echo "$enum_before") <(echo "$after"; echo "$enum_after") || true
  exit 1
fi

step "054: an erasure remembers the identity it closed (user_deletions.cognito_sub); applied again changes nothing"
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'user_deletions'
                    AND column_name = 'cognito_sub' AND data_type = 'text') THEN
    RAISE EXCEPTION '054: user_deletions has no cognito_sub';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                  WHERE schemaname = 'public' AND indexname = 'user_deletions_cognito_sub_idx') THEN
    RAISE EXCEPTION '054: user_deletions_cognito_sub_idx is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '054_user_deletions_subject.sql') THEN
    RAISE EXCEPTION '054 is not recorded in applied_migrations';
  END IF;
END $$;
SQL
# The backfill: a soft-deleted account's record is given its subject; one already set is kept.
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
DECLARE t uuid; a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); got text;
BEGIN
  SELECT id INTO t FROM public.tenants ORDER BY id LIMIT 1;
  INSERT INTO public.users (id, cognito_sub, role_id, tenant_id, deleted_at)
  SELECT a, 'replay-054-sub', r.id, t, now() FROM public.roles r WHERE r.is_default LIMIT 1;
  INSERT INTO public.user_deletions (tenant_id, user_id, requested_by) VALUES (t, a, 'replay-054');
  INSERT INTO public.user_deletions (tenant_id, user_id, requested_by, cognito_sub)
  VALUES (t, b, 'replay-054', 'replay-054-kept');
  UPDATE public.user_deletions d SET cognito_sub = u.cognito_sub FROM public.users u
   WHERE u.tenant_id = d.tenant_id AND u.id = d.user_id AND u.cognito_sub IS NOT NULL
     AND d.cognito_sub IS NULL;
  SELECT cognito_sub INTO got FROM public.user_deletions WHERE user_id = a;
  IF got IS DISTINCT FROM 'replay-054-sub' THEN RAISE EXCEPTION '054 backfill: %', got; END IF;
  SELECT cognito_sub INTO got FROM public.user_deletions WHERE user_id = b;
  IF got IS DISTINCT FROM 'replay-054-kept' THEN RAISE EXCEPTION '054 backfill overwrote: %', got; END IF;
  DELETE FROM public.user_deletions WHERE requested_by = 'replay-054';
  DELETE FROM public.users WHERE id = a;
END $$;
SQL
ud_sql="SELECT md5(coalesce(string_agg(to_jsonb(d)::text, '' ORDER BY d.tenant_id, d.user_id), '')) || '|' || (SELECT count(*) FROM pg_indexes WHERE tablename = 'user_deletions') FROM public.user_deletions d"
before="$(snapshot)$("${PSQL[@]}" -At -c "$ud_sql")"
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/054_user_deletions_subject.sql" >/dev/null 2>&1 \
  || { echo "✗ 054 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/054_user_deletions_subject.sql" >/dev/null; exit 1; }
after="$(snapshot)$("${PSQL[@]}" -At -c "$ud_sql")"
if [ "$before" != "$after" ]; then
  echo "✗ applying 054 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi

step "055: accounts are found by their address with an index; applied again changes nothing"
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                  WHERE schemaname = 'public' AND tablename = 'users'
                    AND indexname = 'users_tenant_email_lookup_idx'
                    AND indexdef ILIKE '%(tenant_id, lower(btrim(email)))%') THEN
    RAISE EXCEPTION '055: users_tenant_email_lookup_idx is missing or not on (tenant_id, lower(btrim(email)))';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '055_users_email_lookup.sql') THEN
    RAISE EXCEPTION '055 is not recorded in applied_migrations';
  END IF;
END $$;
SQL
ix_sql="SELECT string_agg(indexname || ':' || indexdef, '|' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'users'"
before="$(snapshot)$("${PSQL[@]}" -At -c "$ix_sql")"
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/055_users_email_lookup.sql" >/dev/null 2>&1 \
  || { echo "✗ 055 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/055_users_email_lookup.sql" >/dev/null; exit 1; }
after="$(snapshot)$("${PSQL[@]}" -At -c "$ix_sql")"
if [ "$before" != "$after" ]; then
  echo "✗ applying 055 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi

step "056: the Users list's sort indexes (no search index); applied again changes nothing"
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'users'
                  AND indexname = 'users_tenant_created_idx'
                  AND indexdef ILIKE '%(tenant_id, created_at DESC, id)%') THEN
    RAISE EXCEPTION '056: users_tenant_created_idx is missing or not on (tenant_id, created_at desc, id)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'users'
                  AND indexname = 'users_tenant_last_login_idx'
                  AND indexdef ILIKE '%(tenant_id, last_login_at DESC NULLS LAST, id)%') THEN
    RAISE EXCEPTION '056: users_tenant_last_login_idx is missing or not on (tenant_id, last_login_at desc nulls last, id)';
  END IF;
  -- No trigram index: under row-level security the request role cannot use one (see 056).
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'users'
              AND indexdef ILIKE '%gin_trgm_ops%') THEN
    RAISE EXCEPTION '056: a trigram index on users is not expected';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '056_users_list_indexes.sql') THEN
    RAISE EXCEPTION '056 is not recorded in applied_migrations';
  END IF;
END $$;
SQL
ix_sql="SELECT string_agg(indexname || ':' || indexdef, '|' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'users'"
before="$(snapshot)$("${PSQL[@]}" -At -c "$ix_sql")"
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/056_users_list_indexes.sql" >/dev/null 2>&1 \
  || { echo "✗ 056 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/056_users_list_indexes.sql" >/dev/null; exit 1; }
after="$(snapshot)$("${PSQL[@]}" -At -c "$ix_sql")"
if [ "$before" != "$after" ]; then
  echo "✗ applying 056 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi

step "057: last sign-in filled from the record (latest non-refresh, never lowered); applied again changes nothing"
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
DECLARE t uuid; a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '057_users_last_login_backfill.sql') THEN
    RAISE EXCEPTION '057 is not recorded in applied_migrations';
  END IF;
  SELECT id INTO t FROM public.tenants ORDER BY id LIMIT 1;
  INSERT INTO public.users (id, cognito_sub, role_id, tenant_id, last_login_at)
  SELECT a, 'replay-057-a', r.id, t, NULL FROM public.roles r WHERE r.is_default LIMIT 1;
  INSERT INTO public.users (id, cognito_sub, role_id, tenant_id, last_login_at)
  SELECT b, 'replay-057-b', r.id, t, now() FROM public.roles r WHERE r.is_default LIMIT 1;
  INSERT INTO public.audit_log (tenant_id, action, actor_id, details, created_at) VALUES
    (t, 'login_success', a, '{"method":"password"}', now() - interval '2 days'),
    (t, 'login_success', a, '{"method":"refresh"}', now() - interval '1 day'),
    (t, 'login_success', b, '{"method":"sso"}', now() - interval '3 days');
END $$;
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/057_users_last_login_backfill.sql" >/dev/null
"${PSQL[@]}" -At <<'SQL' >/dev/null
DO $$
DECLARE a_at timestamptz; b_at timestamptz;
BEGIN
  SELECT last_login_at INTO a_at FROM public.users WHERE cognito_sub = 'replay-057-a';
  SELECT last_login_at INTO b_at FROM public.users WHERE cognito_sub = 'replay-057-b';
  IF a_at IS NULL OR a_at > now() - interval '47 hours' THEN
    RAISE EXCEPTION '057: last_login_at is not the latest non-refresh sign-in (got %)', a_at;
  END IF;
  IF b_at < now() - interval '1 hour' THEN
    RAISE EXCEPTION '057: a later last_login_at was lowered (got %)', b_at;
  END IF;
END $$;
SQL
ll_sql="SELECT string_agg(id::text || ':' || coalesce(last_login_at::text, '-') || ':' || updated_at::text, ',' ORDER BY id) FROM public.users"
before="$(snapshot)$("${PSQL[@]}" -At -c "$ll_sql")"
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/057_users_last_login_backfill.sql" >/dev/null 2>&1 \
  || { echo "✗ 057 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/057_users_last_login_backfill.sql" >/dev/null; exit 1; }
after="$(snapshot)$("${PSQL[@]}" -At -c "$ll_sql")"
if [ "$before" != "$after" ]; then
  echo "✗ applying 057 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
"${PSQL[@]}" -At -c "DELETE FROM public.audit_log WHERE actor_id IN (SELECT id FROM public.users WHERE cognito_sub LIKE 'replay-057-%')" \
  -c "DELETE FROM public.users WHERE cognito_sub LIKE 'replay-057-%'" >/dev/null

step "058: ai.prompt_cache_enabled seeded off, operator-only; applied again keeps an operator's value"
"${PSQL[@]}" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'ai.prompt_cache_enabled' AND value = 'false'::jsonb
                    AND value_type = 'boolean' AND tenant_overridable = false) THEN
    RAISE EXCEPTION '058: ai.prompt_cache_enabled is not seeded off and operator-only';
  END IF;
END $$;
UPDATE public.platform_config SET value = 'true'::jsonb WHERE key = 'ai.prompt_cache_enabled';
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/058_ai_prompt_cache_setting.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT value::text FROM public.platform_config WHERE key = 'ai.prompt_cache_enabled'")" = "true" ] \
  || { echo "✗ applying 058 a second time overwrote an operator's value"; exit 1; }
"${PSQL[@]}" -c "UPDATE public.platform_config SET value = 'false'::jsonb WHERE key = 'ai.prompt_cache_enabled'" >/dev/null

step "059: roles in the owner's order (platform/auth/catalog-order.ts), old defaults to 1000, a consumer's values kept; a missing role skipped; applied again changes nothing"
# The values are read from the code, so the migration and the lists' order cannot drift apart.
order_ts="$ROOT/platform/auth/catalog-order.ts"
seeded=$(sed -n '/^export const SEEDED_ROLE_SORT_ORDER/,/^};/p' "$order_ts" \
  | sed -nE 's/^  ([a-z_]+): ([0-9]+),$/\1|\2/p' | sort -t'|' -k2,2n | paste -sd, -)
new_order=$(sed -nE 's/^export const NEW_ROLE_SORT_ORDER = ([0-9]+);$/\1/p' "$order_ts")
[ -n "$seeded" ] && [ -n "$new_order" ] \
  || { echo "✗ could not read SEEDED_ROLE_SORT_ORDER / NEW_ROLE_SORT_ORDER from platform/auth/catalog-order.ts"; exit 1; }
db_seeded=$("${PSQL[@]}" -At -c "SELECT string_agg(name || '|' || sort_order, ',' ORDER BY sort_order, name) FROM public.roles WHERE sort_order < $new_order")
[ "$db_seeded" = "$seeded" ] \
  || { echo "✗ 059: seeded roles' order is '$db_seeded', the code's is '$seeded'"; exit 1; }
db_default=$("${PSQL[@]}" -At -c "SELECT column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'roles' AND column_name = 'sort_order'")
[ "$db_default" = "$new_order" ] \
  || { echo "✗ 059: roles.sort_order defaults to '$db_default', the code writes $new_order"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.applied_migrations WHERE filename = '059_roles_sort_order.sql'")" = "1" ] \
  || { echo "✗ 059 is not recorded in applied_migrations"; exit 1; }
# A database with roles of its own — one a consumer placed (55), two at an old default (99, the
# command bar's; 0, the column's), one inserted with the new default — and without one of the
# seeded roles, admin out of place: the placed role stays, the old defaults move to the rest,
# nothing else fails (TASK-192 round 1). Rolled back.
odd=$("${PSQL[@]}" -At 2>&1 <<SQL
BEGIN;
INSERT INTO public.roles (name, display_name, sort_order) VALUES
  ('replay_059_placed', 'Replay 059 placed', 55),
  ('replay_059_old99', 'Replay 059 old 99', 99),
  ('replay_059_old0', 'Replay 059 old 0', 0);
INSERT INTO public.roles (name, display_name) VALUES ('replay_059_defaulted', 'Replay 059 default');
DELETE FROM public.role_permissions WHERE role_id = (SELECT id FROM public.roles WHERE name = 'lifetime');
DELETE FROM public.roles WHERE name = 'lifetime';
UPDATE public.roles SET sort_order = 0 WHERE name = 'admin';
\i $ROOT/supabase/migrations/059_roles_sort_order.sql
SELECT string_agg(name || '|' || sort_order, ',' ORDER BY sort_order, name) FROM public.roles
 WHERE name LIKE 'replay_059_%' OR name IN ('admin', 'lifetime');
ROLLBACK;
SQL
)
[ "$odd" = "admin|20,replay_059_placed|55,replay_059_defaulted|$new_order,replay_059_old0|$new_order,replay_059_old99|$new_order" ] \
  || { echo "✗ 059 over roles of a consumer's own and a missing seeded role: $odd"; exit 1; }
roles_sql="SELECT string_agg(id::text || ':' || sort_order || ':' || updated_at::text, ',' ORDER BY id) FROM public.roles"
before="$(snapshot)$("${PSQL[@]}" -At -c "$roles_sql")$db_default"
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/059_roles_sort_order.sql" >/dev/null 2>&1 \
  || { echo "✗ 059 failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/059_roles_sort_order.sql" >/dev/null; exit 1; }
after="$(snapshot)$("${PSQL[@]}" -At -c "$roles_sql")$("${PSQL[@]}" -At -c "SELECT column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'roles' AND column_name = 'sort_order'")"
if [ "$before" != "$after" ]; then
  echo "✗ applying 059 a second time changed the database:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
step "060: lifecycle settings seeded, columns added, approved approvals marked applied only by their own change; applied again keeps an operator's value"
"${PSQL[@]}" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'agent.trajectory.abandon_after_hours' AND value = '24'::jsonb
                    AND value_type = 'number' AND tenant_overridable = true) THEN
    RAISE EXCEPTION '060: agent.trajectory.abandon_after_hours is not seeded (24, tenant-settable)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'agent.workflow.abandon_after_days' AND value = '30'::jsonb
                    AND value_type = 'number' AND tenant_overridable = true) THEN
    RAISE EXCEPTION '060: agent.workflow.abandon_after_days is not seeded (30, tenant-settable)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'coppa.consent_expiry_days' AND value = '14'::jsonb
                    AND permission_tier = 'safety' AND tenant_overridable = false) THEN
    RAISE EXCEPTION '060: coppa.consent_expiry_days is not seeded (14, operator-only)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'coppa.consent_expiry_enabled' AND value = 'false'::jsonb
                    AND value_type = 'boolean' AND permission_tier = 'safety'
                    AND tenant_overridable = false) THEN
    RAISE EXCEPTION '060: coppa.consent_expiry_enabled is not seeded (false, operator-only)';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
        AND ((table_name = 'user_deletions' AND column_name IN ('purge_attempts', 'purge_retry_at',
              'last_purge_error', 'external_erasures', 'mentions_erased_at', 'identity_pool'))
          OR (table_name = 'config_pending_approvals' AND column_name = 'applied_at')
          OR (table_name = 'proposals' AND column_name = 'reminded_at'))) <> 8 THEN
    RAISE EXCEPTION '060: a column is missing';
  END IF;
END $$;
UPDATE public.platform_config SET value = '48'::jsonb WHERE key = 'agent.trajectory.abandon_after_hours';
UPDATE public.platform_config SET value = '45'::jsonb WHERE key = 'agent.workflow.abandon_after_days';
UPDATE public.platform_config SET value = '30'::jsonb WHERE key = 'coppa.consent_expiry_days';
-- Two approved, unapplied approvals: one whose own change is in the history, one whose key was
-- written since with another value. Applied again, 060 marks only the first.
INSERT INTO public.config_pending_approvals
  (id, config_key, current_value, proposed_value, change_comment, tenant_id, scope, status, reviewed_by, reviewed_at)
VALUES
  ('00000000-0000-4000-8000-000000000601', 'agent.trajectory.abandon_after_hours', '24', '12', 'replay 060 applied', NULL, 'platform', 'approved', '00000000-0000-4000-8000-0000000006ff', now() - interval '1 hour'),
  ('00000000-0000-4000-8000-000000000602', 'agent.trajectory.abandon_after_hours', '24', '6', 'replay 060 other', NULL, 'platform', 'approved', '00000000-0000-4000-8000-0000000006ff', now() - interval '1 hour');
INSERT INTO public.platform_config_history
  (config_key, previous_value, new_value, changed_by, change_comment, tenant_id, scope, created_at)
VALUES
  ('agent.trajectory.abandon_after_hours', '24', '12', '00000000-0000-4000-8000-0000000006ff', 'replay 060', NULL, 'platform', now() - interval '50 minutes');
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/060_lifecycle_closure.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT string_agg(value::text, ',' ORDER BY key) FROM public.platform_config WHERE key IN ('agent.trajectory.abandon_after_hours', 'agent.workflow.abandon_after_days', 'coppa.consent_expiry_days')")" = "48,45,30" ] \
  || { echo "✗ applying 060 a second time overwrote an operator's value"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT string_agg(change_comment || '=' || (applied_at IS NOT NULL)::text, ',' ORDER BY change_comment) FROM public.config_pending_approvals WHERE change_comment LIKE 'replay 060 %'")" = "replay 060 applied=true,replay 060 other=false" ] \
  || { echo "✗ 060 marked an approval applied without its own change in the history (or missed one with it)"; exit 1; }
"${PSQL[@]}" -c "UPDATE public.platform_config SET value = '24'::jsonb WHERE key = 'agent.trajectory.abandon_after_hours'" \
  -c "UPDATE public.platform_config SET value = '30'::jsonb WHERE key = 'agent.workflow.abandon_after_days'" \
  -c "UPDATE public.platform_config SET value = '14'::jsonb WHERE key = 'coppa.consent_expiry_days'" \
  -c "DELETE FROM public.config_pending_approvals WHERE change_comment LIKE 'replay 060 %'" \
  -c "DELETE FROM public.platform_config_history WHERE change_comment = 'replay 060'" >/dev/null
step "061: every role holds the enforced feature permissions, safety_approver may approve an erasure; applied again grants nothing — not even a permission removed since; refuses a catalog without its permissions"
"${PSQL[@]}" <<'SQL'
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.roles r, public.permissions p
     WHERE p.code IN ('can_translate', 'can_view_profile', 'can_edit_profile')
       AND NOT EXISTS (SELECT 1 FROM public.role_permissions rp
                        WHERE rp.role_id = r.id AND rp.permission_id = p.id)
  ) THEN
    RAISE EXCEPTION '061: a role lacks one of the enforced feature permissions';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.role_permissions rp
      JOIN public.roles r ON r.id = rp.role_id
      JOIN public.permissions p ON p.id = rp.permission_id
     WHERE r.name = 'safety_approver' AND p.code = 'admin_purge_user_data'
  ) THEN
    RAISE EXCEPTION '061: safety_approver does not hold admin_purge_user_data (round 1, A2)';
  END IF;
  IF to_regclass('public.proposals_purge_one_open') IS NULL THEN
    RAISE EXCEPTION '061: the one-open-erasure index is missing (round 2, A6)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '061_feature_permissions_enforced.sql') THEN
    RAISE EXCEPTION '061 is not recorded in applied_migrations';
  END IF;
END $$;
SQL
# An administrator removes a grant after the first run; applying 061 again must not put it back
# (its applied_migrations row is the guard), and must change nothing else.
"${PSQL[@]}" -c "DELETE FROM public.role_permissions WHERE role_id = (SELECT id FROM public.roles WHERE name = 'moderator') AND permission_id = (SELECT id FROM public.permissions WHERE code = 'can_translate')" >/dev/null
before061=$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.role_permissions")
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/061_feature_permissions_enforced.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.role_permissions")" = "$before061" ] \
  || { echo "✗ applying 061 a second time changed role_permissions"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.role_permissions rp JOIN public.roles r ON r.id = rp.role_id JOIN public.permissions p ON p.id = rp.permission_id WHERE r.name = 'moderator' AND p.code = 'can_translate'")" = "0" ] \
  || { echo "✗ applying 061 a second time granted back a permission an administrator removed"; exit 1; }
# Put it back as 061's first run left it (the catalog check and the tests read the seeded state).
"${PSQL[@]}" -c "INSERT INTO public.role_permissions (role_id, permission_id) SELECT r.id, p.id FROM public.roles r, public.permissions p WHERE r.name = 'moderator' AND p.code = 'can_translate'" >/dev/null
# A development database that applied a draft of 061 (before round 3, L1: the index without
# lower(); or one not unique) gets the index as 061 defines it when 061 is applied again
# (TASK-199); the index as defined is left as it is.
"${PSQL[@]}" -c "DROP INDEX public.proposals_purge_one_open" \
  -c "CREATE UNIQUE INDEX proposals_purge_one_open ON public.proposals (tenant_id, (payload ->> 'userId')) WHERE label = 'purge_user_data' AND status IN ('proposed', 'approved', 'executing', 'indeterminate')" >/dev/null
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/061_feature_permissions_enforced.sql" >/dev/null
index061=$("${PSQL[@]}" -At -c "SELECT indexdef FROM pg_indexes WHERE indexname = 'proposals_purge_one_open'")
grep -q "lower((payload ->> 'userId'::text))" <<<"$index061" \
  || { echo "✗ applying 061 again left a draft's index without lower()"; exit 1; }
# A non-unique draft of the same columns (round 2, finding 5) is replaced too.
"${PSQL[@]}" -c "DROP INDEX public.proposals_purge_one_open" \
  -c "CREATE INDEX proposals_purge_one_open ON public.proposals (tenant_id, lower(payload ->> 'userId')) WHERE label = 'purge_user_data' AND status IN ('proposed', 'approved', 'executing', 'indeterminate')" >/dev/null
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/061_feature_permissions_enforced.sql" >/dev/null
index061=$("${PSQL[@]}" -At -c "SELECT indexdef FROM pg_indexes WHERE indexname = 'proposals_purge_one_open'")
grep -q "^CREATE UNIQUE INDEX" <<<"$index061" \
  || { echo "✗ applying 061 again left a draft's non-unique index"; exit 1; }
# A draft's database may hold two open erasure holds for one account (round 3, finding 6): 061
# then refuses — naming each account and its holds — and changes nothing, rather than choosing
# which erasure stands; once all but one are decided in Approvals, applying it again succeeds.
"${PSQL[@]}" -c "DROP INDEX public.proposals_purge_one_open" \
  -c "INSERT INTO public.proposals (id, tenant_id, operation_id, session_id, trajectory_id, label, status, actor_id, actor_role, effective_risk, payload, created_at)
      VALUES ('00000000-0000-4000-8000-0000000006a1', '00000000-0000-4000-8000-000000000001', 'replay-061-a', 's', 't', 'purge_user_data', 'proposed', 'command-bar', 'command-bar', 'restricted', '{\"userId\": \"00000000-0000-4000-8000-0000000006ff\"}', now() - interval '1 hour'),
             ('00000000-0000-4000-8000-0000000006a2', '00000000-0000-4000-8000-000000000001', 'replay-061-b', 's', 't', 'purge_user_data', 'approved', 'command-bar', 'command-bar', 'restricted', '{\"userId\": \"00000000-0000-4000-8000-0000000006FF\"}', now())" >/dev/null
dup061=$(mktemp)
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/061_feature_permissions_enforced.sql" >"$dup061" 2>&1 || true
grep -q "061: accounts with more than one open erasure hold" "$dup061" \
  && grep -q "00000000-0000-4000-8000-0000000006a1 (proposed)" "$dup061" \
  && grep -q "00000000-0000-4000-8000-0000000006a2 (approved)" "$dup061" \
  && grep -q "executing: wait for its run to end, then decide it by its new status" "$dup061" \
  && grep -q "indeterminate: verify whether its erasure took effect: it did, mark it executed; it did not, withdraw it" "$dup061" \
  && grep -q "never approve it again: that runs a second erasure" "$dup061" \
  || { echo "✗ 061 over two open erasure holds for one account did not refuse naming them:"; cat "$dup061"; rm -f "$dup061"; exit 1; }
rm -f "$dup061"
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM pg_indexes WHERE indexname = 'proposals_purge_one_open'")" = "0" ] \
  || { echo "✗ the refused 061 left an index behind"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT string_agg(status, ',' ORDER BY id) FROM public.proposals WHERE id IN ('00000000-0000-4000-8000-0000000006a1', '00000000-0000-4000-8000-0000000006a2')")" = "proposed,approved" ] \
  || { echo "✗ the refused 061 changed a hold"; exit 1; }
# Decided in Approvals (here: the newer rejected), 061 applies again and builds the index.
"${PSQL[@]}" -c "UPDATE public.proposals SET status = 'rejected' WHERE id = '00000000-0000-4000-8000-0000000006a2'" >/dev/null
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/061_feature_permissions_enforced.sql" >/dev/null
index061=$("${PSQL[@]}" -At -c "SELECT indexdef FROM pg_indexes WHERE indexname = 'proposals_purge_one_open'")
grep -q "^CREATE UNIQUE INDEX" <<<"$index061" \
  || { echo "✗ 061 did not build the index once the duplicates were decided"; exit 1; }
"${PSQL[@]}" -c "DELETE FROM public.proposals WHERE id IN ('00000000-0000-4000-8000-0000000006a1', '00000000-0000-4000-8000-0000000006a2')" >/dev/null
oid061=$("${PSQL[@]}" -At -c "SELECT 'public.proposals_purge_one_open'::regclass::oid")
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/061_feature_permissions_enforced.sql" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT 'public.proposals_purge_one_open'::regclass::oid")" = "$oid061" ] \
  || { echo "✗ applying 061 again rebuilt an index already as 061 defines it"; exit 1; }
# A catalog that lacks a permission 061 grants: it raises, and grants and records nothing (C5).
# Proved in a transaction that is rolled back: the permission is renamed away for the attempt.
missing061=$(mktemp)
"${PSQL[@]}" -At >"$missing061" 2>&1 <<SQL || true
BEGIN;
UPDATE public.permissions SET code = 'can_translate_hidden' WHERE code = 'can_translate';
DELETE FROM public.applied_migrations WHERE filename = '061_feature_permissions_enforced.sql';
\i $ROOT/supabase/migrations/061_feature_permissions_enforced.sql
ROLLBACK;
SQL
grep -q "061: permissions missing from the catalog: {can_translate}" "$missing061" \
  || { echo "✗ 061 did not refuse a catalog without can_translate:"; cat "$missing061"; rm -f "$missing061"; exit 1; }
rm -f "$missing061"
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.applied_migrations WHERE filename = '061_feature_permissions_enforced.sql'")" = "1" ] \
  || { echo "✗ the refused 061 attempt was not rolled back"; exit 1; }

step "062: config.expire-approvals' enabled setting on and no tenant override of it; applied again sets it on, deletes an override made since and withdraws the approvals pending for it (audited); recorded"
"${PSQL[@]}" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.platform_config
                  WHERE key = 'jobs.config.expire-approvals.enabled' AND value = 'true'::jsonb) THEN
    RAISE EXCEPTION '062: jobs.config.expire-approvals.enabled is not on';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenant_config_overrides
              WHERE key = 'jobs.config.expire-approvals.enabled') THEN
    RAISE EXCEPTION '062: a tenant override of jobs.config.expire-approvals.enabled remains';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.applied_migrations
                  WHERE filename = '062_expire_approvals_required.sql') THEN
    RAISE EXCEPTION '062 is not recorded in applied_migrations';
  END IF;
END $$;
-- Turned off by hand, and overridden by a tenant, since: applying 062 again puts both right.
UPDATE public.platform_config SET value = 'false'::jsonb WHERE key = 'jobs.config.expire-approvals.enabled';
INSERT INTO public.tenant_config_overrides (tenant_id, key, value)
  VALUES ('00000000-0000-4000-8000-000000000001', 'jobs.config.expire-approvals.enabled', 'false'::jsonb);
-- And approvals filed to turn it off (round 19, I-1), each pending — withdrawn — and one approved
-- and not yet applied, left to the job: a tenant's, and a row with no tenant (made by hand: every
-- approval the code files carries its tenant, a platform default's the operator's) — withdrawn
-- with the note, without an audit record.
INSERT INTO public.config_pending_approvals
    (config_key, current_value, proposed_value, change_comment, tenant_id, scope, status)
  VALUES ('jobs.config.expire-approvals.enabled', 'true', 'false', 'replay-062-tenant',
          '00000000-0000-4000-8000-000000000001', 'tenant', 'pending'),
         ('jobs.config.expire-approvals.enabled', 'true', 'false', 'replay-062-platform',
          null, 'platform', 'pending'),
         ('jobs.config.expire-approvals.enabled', 'true', 'false', 'replay-062-approved',
          '00000000-0000-4000-8000-000000000001', 'platform', 'approved');
SQL
"${PSQL[@]}" --single-transaction -f "$ROOT/supabase/migrations/062_expire_approvals_required.sql" >/dev/null
# The note is the code's (platform/jobs/required-schedule.ts requiredJobWithdrawalNote) and 062's.
note062='withdrawn by the system: "jobs.config.expire-approvals.enabled" turns on a job that is now required — always on, and set only as the platform default (migration 062)'
[ "$("${PSQL[@]}" -At -c "SELECT string_agg(change_comment || '=' || status::text || '/' || (reviewed_by IS NULL)::text || '/' || coalesce((review_comment = \$n\$$note062\$n\$)::text, '-'), ',' ORDER BY change_comment) FROM public.config_pending_approvals WHERE change_comment LIKE 'replay-062-%'")" \
  = "replay-062-approved=approved/true/-,replay-062-platform=rejected/true/true,replay-062-tenant=rejected/true/true" ] \
  || { echo "✗ applying 062 again did not withdraw (only) the pending approvals of config.expire-approvals' enabled setting"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.audit_log a JOIN public.config_pending_approvals c ON a.details->'holdIds' ? c.id::text WHERE c.change_comment LIKE 'replay-062-%' AND a.tenant_id = '00000000-0000-4000-8000-000000000001' AND a.details->>'type' = 'approval_withdrawn' AND a.details->>'reason' = 'refused'")" = "1" ] \
  || { echo "✗ applying 062 again did not audit the tenant's withdrawn approval (approval_withdrawn, reason refused) once"; exit 1; }
"${PSQL[@]}" -c "DELETE FROM public.config_pending_approvals WHERE change_comment LIKE 'replay-062-%'" >/dev/null
[ "$("${PSQL[@]}" -At -c "SELECT value::text FROM public.platform_config WHERE key = 'jobs.config.expire-approvals.enabled'")" = "true" ] \
  || { echo "✗ applying 062 again left config.expire-approvals turned off"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.tenant_config_overrides WHERE key = 'jobs.config.expire-approvals.enabled'")" = "0" ] \
  || { echo "✗ applying 062 again left a tenant override of config.expire-approvals' enabled setting"; exit 1; }
[ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM public.applied_migrations WHERE filename = '062_expire_approvals_required.sql'")" = "1" ] \
  || { echo "✗ applying 062 again recorded it twice"; exit 1; }

step "an app's own migrations marked idempotent: applied again change nothing"
# A consuming app's migration (not in supabase/platform-migrations.json) that carries the line
# `-- replay: applied again changes nothing` is applied a second time here and the database's
# shape compared (snapshot, above) — the app's re-apply check, in the one replay both run.
app_reapplied=0
for path in "$ROOT"/supabase/migrations/*.sql; do
  f=$(basename "$path")
  grep -q "\"$f\"" "$ROOT/supabase/platform-migrations.json" && continue
  grep -q '^-- replay: applied again changes nothing$' "$path" || continue
  before=$(snapshot)
  "${PSQL[@]}" --single-transaction -f "$path" >/dev/null 2>&1 \
    || { echo "✗ $f failed when applied a second time:"; "${PSQL[@]}" --single-transaction -f "$path" >/dev/null; exit 1; }
  after=$(snapshot)
  if [ "$before" != "$after" ]; then
    echo "✗ applying $f a second time changed the database:"
    diff <(echo "$before") <(echo "$after") || true
    exit 1
  fi
  app_reapplied=$((app_reapplied + 1))
done
echo "  ($app_reapplied app migration(s) re-applied)"

step "063: applied_migrations records each migration's checksum; a re-run records the file applied"
"${PSQL[@]}" <<'SQL'
DO $$
DECLARE c text;
BEGIN
  SELECT checksum INTO c FROM public.applied_migrations
   WHERE filename = '063_applied_migrations_checksum.sql';
  IF c IS NULL OR c !~ '^sha256:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION '063: its own record carries no checksum (%)', c;
  END IF;
  BEGIN
    UPDATE public.applied_migrations SET checksum = 'not-a-checksum'
     WHERE filename = '063_applied_migrations_checksum.sql';
    RAISE EXCEPTION '063: a malformed checksum was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
SQL
[ "$("${PSQL[@]}" -At -c "SELECT checksum FROM public.applied_migrations WHERE filename = '063_applied_migrations_checksum.sql'")" \
  = "$(node "$ROOT/scripts/migration-checksum.mjs" "$ROOT/supabase/migrations/063_applied_migrations_checksum.sql")" ] \
  || { echo "✗ 063 recorded a checksum other than its file's"; exit 1; }

# TASK-229 (design 56e-3a): after every check above — some re-apply older migrations on purpose —
# the JSON bound is in force on every jsonb column and the erasure's functions are 074's. The floor
# for every later migration: one that adds a jsonb column or table without calling
# public.json_bound_install() and public.json_bound_check(<table>) fails here.
# The migrations from 076 on (above: why after the checks). 076 converts what the steps column holds:
# a two-segment chain with an address, a key and a number that prints longer than it is stored
# (1e-18: 5 characters written, 20 printed — inside the bound's number range), written first, must
# come back as rows — same steps, same order, same text — with the counters, the first segment
# marked continued and the column gone; applied a second time, nothing changes; 076's readiness empty.
if [ -n "$late" ]; then
  "${PSQL[@]}" >/dev/null <<'SQL'
INSERT INTO public.tenants (id, slug, name) VALUES ('00000000-0000-4000-8000-000000000076', 'replay-076', 'Replay 076') ON CONFLICT DO NOTHING;
INSERT INTO public.agent_trajectories (id, tenant_id, trigger, subject_kind, subject_id, steps) VALUES
  ('00000000-0000-4000-8000-000000000761', '00000000-0000-4000-8000-000000000076', 'replay-076', 'agent', 'replay-076',
   '[{"stepIndex": 0, "to": "ann@x.test"}, {"stepIndex": 1, "ann@x.test": 1e-18}]');
INSERT INTO public.agent_trajectories (id, tenant_id, trigger, subject_kind, subject_id, steps, segment, previous_trajectory_id, step_offset) VALUES
  ('00000000-0000-4000-8000-000000000762', '00000000-0000-4000-8000-000000000076', 'replay-076', 'agent', 'replay-076',
   '[{"stepIndex": 2}]', 2, '00000000-0000-4000-8000-000000000761', 2);
CREATE SCHEMA IF NOT EXISTS replay_076;
CREATE TABLE replay_076.before AS
  SELECT id, n - 1 AS seq, s AS step FROM public.agent_trajectories, jsonb_array_elements(steps) WITH ORDINALITY e(s, n)
   WHERE tenant_id = '00000000-0000-4000-8000-000000000076';
SQL
  for f in $late; do apply_twice "$f"; done
  step "076: the steps written before it are rows — same steps, order and text; counters; column gone"
  # 078 (TASK-231) then converted the free text once: the address in the steps is '[address]'.
  expect="b.step"
  case "$late" in *078_*) expect="public.stored_free_json(b.step)" ;; esac
  [ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM replay_076.before b FULL JOIN public.agent_trajectory_steps s ON s.trajectory_id = b.id AND s.seq = b.seq WHERE s.step::text IS DISTINCT FROM ($expect)::text")" = "0" ] \
    || { echo "✗ 076 did not convert the steps exactly"; exit 1; }
  [ "$("${PSQL[@]}" -At -c "SELECT string_agg(step_count || ':' || (steps_bytes = (SELECT coalesce(sum(octet_length(s.step::text)), 0) FROM public.agent_trajectory_steps s WHERE s.tenant_id = t.tenant_id AND s.trajectory_id = t.id))::text, ',' ORDER BY segment) FROM public.agent_trajectories t WHERE tenant_id = '00000000-0000-4000-8000-000000000076'")" = "2:true,1:true" ] \
    || { echo "✗ 076's counters are not the rows'"; exit 1; }
  [ "$("${PSQL[@]}" -At -c "SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.agent_trajectories'::regclass AND attname = 'steps' AND NOT attisdropped")" = "0" ] \
    || { echo "✗ 076 left agent_trajectories.steps"; exit 1; }
  [ "$("${PSQL[@]}" -At -c "SELECT string_agg(continued::text, ',' ORDER BY segment) FROM public.agent_trajectories WHERE tenant_id = '00000000-0000-4000-8000-000000000076'")" = "true,false" ] \
    || { echo "✗ 076 did not mark the continued segment"; exit 1; }
  missing076=$("${PSQL[@]}" -At -c "SELECT string_agg(m, '; ' ORDER BY m) FROM public.trajectory_steps_missing() m")
  [ -z "$missing076" ] || { echo "✗ 076's readiness is not empty: $missing076"; exit 1; }
  "${PSQL[@]}" >/dev/null <<'SQL'
DROP SCHEMA replay_076 CASCADE;
DELETE FROM public.agent_trajectories WHERE tenant_id = '00000000-0000-4000-8000-000000000076';
DELETE FROM public.tenants WHERE id = '00000000-0000-4000-8000-000000000076';
SQL
fi

# After the late migrations (TASK-232: 077 adds an action the code writes, and is applied with
# them — from 076 on), so the enum read is the replayed database's whole one.
step "every audit action the code records is accepted by the database"
# platform/auth/audit-actions.ts AUDIT_ACTIONS (re-exported by audit.ts) is the list the code may
# write; an action the enum rejects means that record is never written (audit X-8).
code_actions=$(sed -n '/^export const AUDIT_ACTIONS = \[/,/^\] as const;/p' "$ROOT/platform/auth/audit-actions.ts" \
  | grep -oE '"[a-z_]+"' | tr -d '"' | LC_ALL=C sort -u)
[ -n "$code_actions" ] || { echo "✗ could not read AUDIT_ACTIONS from platform/auth/audit-actions.ts"; exit 1; }
db_actions=$("${PSQL[@]}" -At -c "SELECT unnest(enum_range(NULL::public.audit_action))::text" | LC_ALL=C sort -u)
missing=$(comm -23 <(echo "$code_actions") <(echo "$db_actions"))
[ -z "$missing" ] || { echo "✗ audit actions the database rejects: $missing"; exit 1; }

step "074/075: the JSON bound in force and the erasure's functions as 074 makes them"
missing=$("${PSQL[@]}" -At -c "SELECT string_agg(m, '; ' ORDER BY m) FROM public.json_bound_missing() m")
[ -z "$missing" ] || { echo "✗ the JSON bound is not in force after the replay: $missing"; exit 1; }

# The owner-rights checks of "checks" (TASK-137, audit E-18) ran before the late migrations: again
# here, over every function they add (077's floor readings among them; review R7-B L-3). And 077's
# readings as it makes them, closed to everyone but app_tenant and their owner (review R7-A L-1).
step "owner-rights functions after the late migrations: closed to anon and authenticated, search_path fixed; 077's floor readings intact"
"${PSQL[@]}" >/dev/null <<'SQL'
DO $$
DECLARE missing text;
BEGIN
  SELECT string_agg(p.proname, ', ') INTO missing FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND (has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'owner-rights functions that anon or authenticated can execute: %', missing;
  END IF;
  SELECT string_agg(p.proname, ', ') INTO missing FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) AS c WHERE c LIKE 'search_path=%');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'owner-rights functions without a fixed search_path: %', missing;
  END IF;
  SELECT string_agg(p.proname, ', ') INTO missing FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'erasure\_floor\_%'
      AND (has_function_privilege('service_role', p.oid, 'EXECUTE')
        OR has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
        OR NOT has_function_privilege('app_tenant', p.oid, 'EXECUTE'));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '077: floor readings not app_tenant''s alone: %', missing;
  END IF;
  SELECT string_agg(m, '; ') INTO missing FROM public.erasure_floor_missing() m;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '077: floor readings not as it makes them: %', missing;
  END IF;
END $$;
SQL

step "tenancy: signed in as app_tenant, the role cannot be left (ADR-053 D4)"
# SET ROLE is checked against the role that signed in, so this needs a real app_tenant login —
# given here for the check only, and taken away again.
pw="replay-$(date +%s%N)"
"${PSQL[@]}" -c "ALTER ROLE app_tenant LOGIN PASSWORD '$pw'" >/dev/null
switched=$(PGUSER=app_tenant PGPASSWORD="$pw" "${PSQL[@]}" -h "${PGHOST:-localhost}" -At \
  -c "SET ROLE postgres" -c "SELECT current_user" 2>&1 || true)
# Nor create a temporary table (049 revokes TEMPORARY; PUBLIC's is replaced by explicit grants).
temp=$(PGUSER=app_tenant PGPASSWORD="$pw" "${PSQL[@]}" -h "${PGHOST:-localhost}" -At \
  -c "CREATE TEMP TABLE replay_shadow (id int)" 2>&1 || true)
others=$("${PSQL[@]}" -At -c "SELECT string_agg(r, ',') FROM unnest(ARRAY['postgres','anon','authenticated','service_role']) r WHERE NOT has_database_privilege(r, current_database(), 'TEMPORARY')")
"${PSQL[@]}" -c "ALTER ROLE app_tenant NOLOGIN PASSWORD NULL" >/dev/null
case "$switched" in
  *"permission denied to set role"*) ;;
  *) echo "✗ app_tenant could switch role, or could not sign in to be checked: $switched"; exit 1 ;;
esac
case "$temp" in
  *"permission denied to create temporary tables"*) ;;
  *) echo "✗ app_tenant could create a temporary table, or could not sign in to be checked: $temp"; exit 1 ;;
esac
[ -z "$others" ] || { echo "✗ revoking TEMPORARY from app_tenant took it from: $others"; exit 1; }

step "catalog: every setting and permission the migrations define is named by the catalog, in every locale (TASK-209, N-113)"
# Here, before any test writes to the database: it holds what the migrations define — the
# platform's, every module's and the app's — and nothing a test made.
"${PSQL[@]}" -At -c "SELECT 'setting ' || key FROM public.platform_config UNION ALL SELECT 'permission ' || code FROM public.permissions" \
  | node "$ROOT/scripts/catalog-definitions-check.mjs" --root "$ROOT" \
  || { echo "✗ a setting or permission the catalog does not name (above)"; exit 1; }

echo "✓ replay: baseline + $applied migration(s) it does not record, checks passed"
