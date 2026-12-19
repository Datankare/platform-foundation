-- supabase/optional/077_rollback.sql — undo 077's record when its release cannot be deployed
-- (platform TASK-232). ONE statement. Postgres cannot remove a value from an enum, so the value
-- `account_deletion_requested` stays in audit_action: the build before 077 never writes it, and
-- the records written with it (if any) stay as written — an audit record is never rewritten.
-- What this removes is 077's record, the five functions it added (the two-approver floor's
-- readings) and their index, so that the migration-order rule (064) treats 077 as not applied:
-- an earlier migration that must be pasted again (076, by its own documented step) is not
-- refused, and 077 is pasted again with the release. Not part of the replay (supabase/optional).
-- Pasted when 077 is not recorded, it changes nothing.
do $r077$
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  if not (select ro.rolsuper or ro.rolbypassrls from pg_catalog.pg_roles ro where ro.rolname = current_user) then
    raise exception '077 rollback: % cannot see every row; run it as postgres', current_user;
  end if;
  delete from public.applied_migrations where filename = '077_account_deletion_request_action.sql';
  -- The floor's readings 077 added go with it: the build before 077 never calls them.
  drop function if exists public.erasure_floor_missing();
  drop function if exists public.erasure_floor_settle();
  drop function if exists public.erasure_floor_counts();
  drop function if exists public.erasure_floor_lasting();
  drop function if exists public.erasure_floor_effective();
  drop index if exists public.idx_user_entitlements_group;
  drop index if exists public.user_entitlements_group_idx;
end
$r077$;
