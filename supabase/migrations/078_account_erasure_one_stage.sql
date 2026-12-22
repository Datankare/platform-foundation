-- 078_account_erasure_one_stage.sql — an account's erasure in one stage, its watched deadline, and
-- no address stored in free text (platform TASK-231, batch 56e-3c-1 v2, ADR-060)
--
-- What. The build that comes with this erases an account in one call (eraseAccount, ADR-060 E1):
-- there is no 30-day period between closing an account and erasing it. This migration:
--   1. user_deletions gains `requested_at` (when the erasure was asked for; null on the rows
--      written before, which are retried but never counted overdue — review N-6), `settled_at`
--      (when the settling pass, run at least five minutes after the purge, found nothing more to
--      erase: the erasure is complete) and `close_pending` (an account whose close failed: recorded,
--      alerted and retried by the job — review L-4). The default of `purge_after` becomes now(),
--      and every waiting erasure is made due now.
--   2. The deletion manifest's platform row names the twelve tables whose attribution columns, or an
--      account's id inside their JSON (review M-1), the register now erases (ADR-060 E3).
--   3. jobs.gdpr.retention-purge.interval_minutes: 5 minutes (bounds 5–60), the retry and the
--      settling pass of every erasure (E2, E5). A value still at the old default (1440) becomes 5;
--      any other is kept within the new bounds.
--   4. public.erasure_functions_missing() answers no row: 074's interim gate, and readiness line 8
--      with it, are retired (ADR-058 D3 foresaw it; ADR-060). jsonb_erase_address_text stays
--      in the database for a build before this one; this build no longer calls it (a held
--      action's address is rewritten in the build, rewriteHeldAddress). Refused when 074's
--      jsonb_erase_id_text is missing (the gate's other line still names it).
--   5. public.stored_free_text(text) and public.stored_free_json(jsonb, text[]) — the address rule
--      of platform/auth/stored-free-text.ts (ADDRESS_SOURCE, the same text) in SQL: every
--      address-shaped part becomes '[address]' (E4). Immutable; run by their owner and app_tenant.
--   6. The one-time conversion (E4): every column of the free-text register
--      (platform/auth/free-text-columns.ts; __tests__/db/free-text-columns.db.test.ts holds this
--      list to it) is passed through them, so no address written before this build stays in free
--      text. It converts and never clears: a row changes only where an address is replaced.
--   7. public.erasure_functions_changed() — readiness's check of the database functions the
--      erasure and its writers call (jsonb_erase_id_text, stored_free_text, stored_free_json): a
--      line for each one missing or not as 074 or this file made it (review L-4).
--
-- Why. ADR-060: one erasure for every entry point, finished within the request or retried on the
-- next tick; a deadline that alerts at 24 h and escalates at 72 h; attribution erased by register;
-- no address in free text, so an erasure never has to search for one.
--
-- Order, per database: after 077 (refused otherwise). Apply it BEFORE the build that comes with it
-- is deployed: that build reads requested_at and settled_at and calls stored_free_json; without
-- this, erasure and the deadline check fail (alerted) and a held approval's expiry cannot write
-- its record. playform-dev first, then staging and production at promotion
-- (docs/MIGRATION_v5_to_v6.md gives the pre-check and the check).
--
-- Older code keeps working: a build before this one writes user_deletions with its own
-- purge_after (the defaults are not read) and requested_at takes its default; its purge reads
-- `purge_after <= now()` the same way, so the erasures this makes due are purged by its next run;
-- it clamps the interval to its own bounds (60 minutes at least); erasure_functions_missing()
-- answering no row is its gate's "go on"; and the functions it calls are unchanged.
--
-- Rollback: supabase/optional/078_rollback.sql (refused while a close is pending) removes the
-- three functions, the three columns and this record, restores the 074 gate's answer, the interval's old seed and the manifest row. The
-- conversion is not undone: an address replaced is gone (pre-launch: test data only).
--
-- Idempotency: pasted again it changes nothing a reader sees: `if not exists` columns, functions
-- made afresh (create or replace keeps their grants), the manifest appended only with what it
-- lacks, the seed upserted, a converted row converted again is unchanged (so not written), and
-- the record upserted.
--
-- Locks: ALTER TABLE user_deletions (ADD COLUMN, SET DEFAULT) takes an ACCESS
-- EXCLUSIVE lock on that small table only; the conversion takes row locks on the rows it changes
-- only. ONE statement (a DO block): it applies whole or not at all. lock_timeout 5 s (local to
-- its transaction): a busy table makes it fail whole, nothing changed; paste it again.
do $m078$
declare
  r record;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  -- Local to this statement's transaction (set local): a busy table fails it whole.
  perform set_config('lock_timeout', '5s', true);
  if not (select ro.rolsuper or ro.rolbypassrls from pg_catalog.pg_roles ro where ro.rolname = current_user) then
    raise exception '078: % cannot see every row (row-level security); run it as the tables'' owner with BYPASSRLS, as postgres on Supabase', current_user;
  end if;
  if not exists (select 1 from public.applied_migrations where filename = '077_account_deletion_request_action.sql') then
    raise exception '078: apply 077_account_deletion_request_action.sql first';
  end if;

  -- 1. user_deletions: when asked for, when complete; due at once. A row written before this has
  --    no requested_at (review N-6): the deadline is this build's promise, so an erasure already
  --    waiting — one whose identity awaits two operators' attestation among them — is retried and
  --    shown, never counted overdue. close_pending: an erasure asked for whose closing transaction
  --    failed (review L-4), retried by the tick; a row written by a build before this is closed.
  alter table public.user_deletions add column if not exists requested_at timestamptz;
  alter table public.user_deletions alter column requested_at set default pg_catalog.now();
  alter table public.user_deletions add column if not exists settled_at timestamptz;
  alter table public.user_deletions add column if not exists close_pending boolean not null default false;
  alter table public.user_deletions alter column purge_after set default pg_catalog.now();
  update public.user_deletions set purge_after = pg_catalog.now()
   where purged_at is null and purge_after > pg_catalog.now();
  create index if not exists user_deletions_unsettled_idx
    on public.user_deletions (tenant_id, requested_at) where settled_at is null;

  -- 2. The manifest's platform row: the tables whose attribution the register erases.
  update public.deletion_manifest m
     set table_names = m.table_names || array(
           select t from pg_catalog.unnest(array['config_pending_approvals', 'platform_config_history',
             'platform_config', 'tenant_config_overrides', 'role_permissions', 'entitlement_groups',
             'agent_approval_policy', 'tenant_lifecycle_requests', 'tenants', 'roles', 'effect_ledger', 'jobs']::text[]) with ordinality u(t, o)
            where t <> all (m.table_names) order by o)
   where m.module_name = 'platform'
     and not (m.table_names @> array['config_pending_approvals', 'platform_config_history',
             'platform_config', 'tenant_config_overrides', 'role_permissions', 'entitlement_groups',
             'agent_approval_policy', 'tenant_lifecycle_requests', 'tenants', 'roles', 'effect_ledger', 'jobs']::text[]);

  -- 3. The erasure's tick: every 5 minutes (bounds 5–60).
  insert into public.platform_config
    (key, value, default_value, description, category, value_type, min_value, max_value, permission_tier)
  values
  ('jobs.gdpr.retention-purge.interval_minutes', '5', '5',
   'Minutes between runs of the erasure duty: each erasure not finished within its request is retried, settled and watched against its deadline (ADR-060).',
   'jobs', 'number', '5', '60', 'safety')
  on conflict (key) do update
     set value = case when public.platform_config.value = '1440'::jsonb then '5'::jsonb
                      else pg_catalog.to_jsonb(least(60, greatest(5,
                             pg_catalog.floor(coalesce((public.platform_config.value #>> '{}')::numeric, 5))::int)))
                 end,
         default_value = excluded.default_value, description = excluded.description,
         min_value = excluded.min_value, max_value = excluded.max_value;

  -- 4. 074's interim gate, retired: no row is "go on" to a build that still asks it.
  -- Before it is retired, its last answer on the one 074 function this build still calls: 078's
  -- readiness (7) fingerprints jsonb_erase_id_text as it finds it, so it must be 074's (pasted
  -- again, the gate already answers no row).
  if exists (select 1 from public.erasure_functions_missing() m where m like 'public.jsonb_erase_id_text(%') then
    raise exception '078: public.jsonb_erase_id_text is not as migration 074 makes it; paste 074 again first';
  end if;
  create or replace function public.erasure_functions_missing()
  returns setof text
  language sql
  stable
  security definer
  set search_path = pg_catalog, pg_temp
  as $g$
    select null::text where false
  $g$;

  -- 5. The address rule in SQL (platform/auth/stored-free-text.ts ADDRESS_SOURCE, the same text).
  create or replace function public.stored_free_text(t text)
  returns text
  language plpgsql
  immutable
  parallel safe
  set search_path = pg_catalog, pg_temp
  as $f$
  declare
    r text;
  begin
    -- The rule once (a plpgsql variable: an inlined SQL function ran it twice), then the run of
    -- local-part characters before each stand-in joined to it — only when the rule replaced one.
    r := pg_catalog.regexp_replace(t, $re$(?:"[^"\r\n]{1,64}"|[^\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff@＠﹫"'<>(),;:\[\]{}]{1,64})(?:@|＠|﹫|%40|%2540|\\u0040|\\x40|&#0{0,6}64;|&#x0{0,6}40;|&commat;)[^\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff@＠﹫"'<>(),;:\[\]{}.。．｡/?#=&]{1,63}(?:(?:\.|。|．|｡|%2e|%252e|\\u002e|\\x2e|&#0{0,6}46;|&#x0{0,6}2e;|&period;)[^\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff@＠﹫"'<>(),;:\[\]{}.。．｡/?#=&]{1,63}){0,7}(?:\.|。|．|｡|%2e|%252e|\\u002e|\\x2e|&#0{0,6}46;|&#x0{0,6}2e;|&period;)[^\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff@＠﹫"'<>(),;:\[\]{}.。．｡/?#=&0-9][^\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff@＠﹫"'<>(),;:\[\]{}.。．｡/?#=&]{0,62}$re$, '[address]', 'gi');
    if r is not distinct from t then
      return t;
    end if;
    return pg_catalog.regexp_replace(r, $j$[^\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff@＠﹫"'<>(),;:\[\]{}]+\[address\]$j$, '[address]', 'g');
  end
  $f$;

  create or replace function public.stored_free_json(doc jsonb, text_keys text[] default null)
  returns jsonb
  language plpgsql
  immutable
  parallel safe
  set search_path = pg_catalog, pg_temp
  as $f$
  declare
    k text;
    v jsonb;
    clean text;
    name text;
    i int;
    out jsonb;
    renamed text[] := '{}';
    renamed_v jsonb[] := '{}';
  begin
    if doc is null then
      return null;
    end if;
    case jsonb_typeof(doc)
      when 'string' then
        if text_keys is null then
          return to_jsonb(public.stored_free_text(doc #>> '{}'));
        end if;
        return doc;
      when 'array' then
        select coalesce(jsonb_agg(public.stored_free_json(e, text_keys) order by o), '[]'::jsonb)
          into out
          from jsonb_array_elements(doc) with ordinality a(e, o);
        return out;
      when 'object' then
        out := '{}'::jsonb;
        for k, v in select e.key, e.value from jsonb_each(doc) e loop
          if text_keys is not null then
            out := out || jsonb_build_object(k, public.stored_free_json(v,
                     case when k = any (text_keys) then null else text_keys end));
          else
            clean := public.stored_free_text(k);
            if clean = k then
              out := out || jsonb_build_object(k, public.stored_free_json(v, null));
            else
              renamed := renamed || clean;
              renamed_v := renamed_v || v;
            end if;
          end if;
        end loop;
        for i in 1 .. coalesce(array_length(renamed, 1), 0) loop
          name := renamed[i];
          k := name;
          v := renamed_v[i];
          clean := k;
          for n in 2 .. 1000000 loop
            exit when not (out ? clean);
            clean := name || '#' || n;
          end loop;
          out := out || jsonb_build_object(clean, public.stored_free_json(v, null));
        end loop;
        return out;
      else
        return doc;
    end case;
  end
  $f$;

  for r in select f from (values ('public.stored_free_text(text)'), ('public.stored_free_json(jsonb,text[])')) x(f) loop
    execute pg_catalog.format('alter function %s owner to %I', r.f, current_user);
    execute pg_catalog.format('revoke all on function %s from public', r.f);
  end loop;
  for r in select x.f, g.role
             from (values ('public.stored_free_text(text)'), ('public.stored_free_json(jsonb,text[])')) x(f)
             cross join (values ('anon'), ('authenticated'), ('service_role')) g(role)
            where pg_catalog.to_regrole(g.role) is not null loop
    execute pg_catalog.format('revoke all on function %s from %I', r.f, r.role);
  end loop;
  if pg_catalog.to_regrole('app_tenant') is not null then
    grant execute on function public.stored_free_text(text), public.stored_free_json(jsonb, text[]) to app_tenant;
  end if;

  -- 6. The one-time conversion over the free-text register (FREE_TEXT_COLUMNS; held to it by
  --    __tests__/db/free-text-columns.db.test.ts). keys: a document's text keys only (a held
  --    action's input: its other values run as typed once approved).
  for r in
    select x.tbl, x.col,
           case a.atttypid
             when 'pg_catalog.jsonb'::pg_catalog.regtype
               then pg_catalog.format('public.stored_free_json(%I, %L::text[])', x.col, x.keys)
             when 'pg_catalog.text[]'::pg_catalog.regtype
               then pg_catalog.format('array(select public.stored_free_text(e) from pg_catalog.unnest(%I) with ordinality u(e, o) order by o)', x.col)
             else pg_catalog.format('public.stored_free_text(%I)', x.col) end as conv
      from (values
        ('agent_trajectory_steps', 'step', null),
        ('app_sessions', 'meta', null),
        ('app_sessions', 'state', null),
        ('audit_log', 'details', null),
        ('config_pending_approvals', 'change_comment', null),
        ('config_pending_approvals', 'change_shown', null),
        ('config_pending_approvals', 'impact_summary', null),
        ('config_pending_approvals', 'review_comment', null),
        ('config_pending_approvals', 'review_shown', null),
        ('document_embeddings', 'content', null),
        ('document_embeddings', 'metadata', null),
        ('effect_ledger', 'receipt', null),
        ('effect_ledger', 'request', null),
        ('entitlement_groups', 'description', null),
        ('entitlement_groups', 'display_name', null),
        ('groups', 'description', null),
        ('groups', 'metadata', null),
        ('groups', 'name', null),
        ('platform_config_history', 'change_comment', null),
        ('platform_config_history', 'change_shown', null),
        ('proposals', 'decision_note', null),
        ('proposals', 'decision_shown', null),
        ('proposals', 'effects', null),
        ('proposals', 'label', null),
        ('proposals', 'last_run_error', null),
        ('proposals', 'payload', '{reason,deviceName,cause,changeComment,note,reviewerNotes,display_name,description,new_display_name}'),
        ('review_queue', 'appeal_reason', null),
        ('review_queue', 'explanation_chain', null),
        ('review_queue', 'moderation_result', null),
        ('review_queue', 'notes_shown', null),
        ('review_queue', 'reviewer_notes', null),
        ('roles', 'description', null),
        ('roles', 'description_note', null),
        ('roles', 'display_name', null),
        ('tenant_lifecycle_requests', 'decision_note', null),
        ('tenant_lifecycle_requests', 'reason', null),
        ('tenants', 'name', null),
        ('tenants', 'status_reason', null),
        ('user_ai_context', 'patterns', null),
        ('user_ai_context', 'preferences', null),
        ('user_devices', 'device_name', null),
        ('user_feature_restrictions', 'reason', null),
        ('user_interactions', 'input', null),
        ('user_interactions', 'output', null),
        ('user_strikes', 'reason', null),
        ('users', 'avatar_url', null),
        ('users', 'ban_reason', null),
        ('users', 'display_name', null),
        ('users', 'real_name', null)
      ) x(tbl, col, keys)
      join pg_catalog.pg_attribute a
        on a.attrelid = pg_catalog.to_regclass('public.' || x.tbl) and a.attname = x.col
       and not a.attisdropped
  loop
    execute pg_catalog.format(
      'update public.%I set %I = %s where %I::text ~* %L and %I is distinct from %s',
      r.tbl, r.col, r.conv,
      r.col, '(@|＠|﹫|%40|%2540|\\u0040|\\x40|&#0{0,6}64;|&#x0{0,6}40;|&commat;)', r.col, r.conv);
  end loop;

  -- 7. Readiness (review L-4): every database function this build's erasure and its writers call —
  --    jsonb_erase_id_text (074: the purge and the mentions), stored_free_text and stored_free_json
  --    (this migration: the SQL writers and the conversion) — as this migration finds it
  --    (definition, owner, grants), named when missing or changed. Read by the readiness probe
  --    json-bound (platform/auth/erasure-schema.ts): health degraded, the deploy smoke fails, the
  --    hourly health watch alerts until it is pasted again.
  execute pg_catalog.format($ddl$
  create or replace function public.erasure_functions_changed()
  returns setof text
  language sql
  stable
  security definer
  set search_path = pg_catalog, pg_temp
  as $g$
    select w.f || ': ' || case when p.oid is null then 'missing' else 'not as migration 078 found it (definition, owner or grants)' end
      from (values %s) w(f, h)
      left join pg_catalog.pg_proc p on p.oid = pg_catalog.to_regprocedure(w.f)
     where p.oid is null
        or pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid) || '|' || p.proowner::pg_catalog.regrole::text || '|' || coalesce(p.proacl::text, '')) <> w.h
  $g$
  $ddl$, (select pg_catalog.string_agg(pg_catalog.format('(%L, %L)', p.oid::pg_catalog.regprocedure::text,
                 pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid) || '|' || p.proowner::pg_catalog.regrole::text || '|' || coalesce(p.proacl::text, ''))),
                 ', ' order by p.proname)
            from pg_catalog.pg_proc p
           where p.oid in ('public.jsonb_erase_id_text(jsonb,text)'::pg_catalog.regprocedure,
                           'public.stored_free_text(text)'::pg_catalog.regprocedure,
                           'public.stored_free_json(jsonb,text[])'::pg_catalog.regprocedure)));
  execute pg_catalog.format('alter function public.erasure_functions_changed() owner to %I', current_user);
  revoke all on function public.erasure_functions_changed() from public;
  for r in select g.role from (values ('anon'), ('authenticated'), ('service_role')) g(role)
            where pg_catalog.to_regrole(g.role) is not null loop
    execute pg_catalog.format('revoke all on function public.erasure_functions_changed() from %I', r.role);
  end loop;
  if pg_catalog.to_regrole('app_tenant') is not null then
    grant execute on function public.erasure_functions_changed() to app_tenant;
  end if;

  insert into public.applied_migrations (filename, confidence, note, checksum)
  values (
    '078_account_erasure_one_stage.sql',
    'verified',
    'TASK-231 (batch 56e-3c-1 v2, ADR-060): user_deletions.requested_at and settled_at, purge_after due now; the manifest''s platform row names the twelve tables erased across the deployment; jobs.gdpr.retention-purge every 5 minutes (5–60); erasure_functions_missing answers no row (074''s gate and readiness line 8 retired); stored_free_text and stored_free_json (the address rule in SQL); the free-text register converted once (addresses replaced, nothing cleared).',
    'sha256:5eb9fdd9142705830d228f1173db3558568d981d92fa1c825614c98e5e58c4af'
  )
  on conflict (filename) do update set checksum = excluded.checksum, note = excluded.note;
end
$m078$;
