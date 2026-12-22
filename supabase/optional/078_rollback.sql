-- supabase/optional/078_rollback.sql — undo 078 when its release cannot be deployed (platform
-- TASK-231, ADR-060). ONE statement. It removes 078's record, the columns user_deletions.requested_at,
-- settled_at and close_pending with their index, and the functions stored_free_text,
-- stored_free_json and erasure_functions_changed (the build before 078 reads and calls none of
-- them); it refuses while an erasure's close is pending (close_pending: an account asked to be
-- erased and not yet closed — the build before 078 would purge it unclosed; let the tick close it,
-- or ask the owner); purge_after's default goes back to 30 days; the
-- interval of jobs.gdpr.retention-purge goes back to its old seed (1440 minutes, bounds 60–1440;
-- a value of 5 back to 1440); the manifest's platform row loses the twelve tables 078 added.
-- What it does not undo: public.erasure_functions_missing() keeps answering no row — the build
-- before 078 reads that as its gate's "go on", and its erasure calls jsonb_erase_address_text,
-- which 078 never removed; the erasures 078 made due stay due (that build purges them at its next
-- run); and the one-time conversion — an address replaced by '[address]' is gone (pre-launch: test
-- data). Not part of the replay (supabase/optional). Pasted when 078 is not recorded, it changes
-- nothing.
do $r078$
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  if not (select ro.rolsuper or ro.rolbypassrls from pg_catalog.pg_roles ro where ro.rolname = current_user) then
    raise exception '078 rollback: % cannot see every row; run it as postgres', current_user;
  end if;
  if not exists (select 1 from public.applied_migrations where filename = '078_account_erasure_one_stage.sql') then
    return;
  end if;
  if exists (select 1 from pg_catalog.pg_attribute a
              where a.attrelid = 'public.user_deletions'::pg_catalog.regclass
                and a.attname = 'close_pending' and not a.attisdropped) then
    if exists (select 1 from public.user_deletions where close_pending) then
      raise exception '078 rollback: an erasure''s close is pending (user_deletions.close_pending); the build before 078 would purge an account never closed — let the tick close it, then paste this again';
    end if;
  end if;
  delete from public.applied_migrations where filename = '078_account_erasure_one_stage.sql';
  drop function if exists public.erasure_functions_changed();
  drop index if exists public.user_deletions_unsettled_idx;
  alter table public.user_deletions drop column if exists settled_at;
  alter table public.user_deletions drop column if exists requested_at;
  alter table public.user_deletions drop column if exists close_pending;
  alter table public.user_deletions alter column purge_after set default pg_catalog.now() + interval '30 days';
  drop function if exists public.stored_free_json(jsonb, text[]);
  drop function if exists public.stored_free_text(text);
  update public.platform_config
     set value = case when value = '5'::jsonb then '1440'::jsonb
                      else pg_catalog.to_jsonb(least(1440, greatest(60,
                             pg_catalog.floor(coalesce((value #>> '{}')::numeric, 1440))::int))) end,
         default_value = '1440', min_value = '60', max_value = '1440',
         description = 'Minutes between GDPR retention purges.'
   where key = 'jobs.gdpr.retention-purge.interval_minutes';
  update public.deletion_manifest
     set table_names = array(select t from pg_catalog.unnest(table_names) with ordinality u(t, o)
                              where t <> all (array['config_pending_approvals', 'platform_config_history',
                                'platform_config', 'tenant_config_overrides', 'role_permissions',
                                'entitlement_groups', 'agent_approval_policy',
                                'tenant_lifecycle_requests', 'tenants', 'roles', 'effect_ledger', 'jobs']::text[])
                              order by o)
   where module_name = 'platform';
end
$r078$;
