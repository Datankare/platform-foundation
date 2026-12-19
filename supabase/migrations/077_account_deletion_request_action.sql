-- 077_account_deletion_request_action.sql — the audit action a member's own deletion request is
-- recorded under (platform TASK-232, batch 56e-3c-2, build review B-22)
--
-- A person who signs in through a provider (single sign-on) cannot prove their presence when they
-- delete their account, so POST /api/account/delete records their request and staff answer it
-- (docs/runbooks/accounts.md). The record needs an action of its own: under `admin_action` a
-- member's request read as an administrator's act in the Audit log and in every count of
-- administrators' actions. This adds `account_deletion_requested` to the audit_action enum; the
-- build that comes with it writes it (details: `via`).
--
-- It also adds the two-approver floor's readings (TASK-232; reviews R6-A M-2, R7-A M-1, M-2,
-- L-1–L-3, R7-B M-1, L-3, R8-A M-1, M-2, L-1, L-3, R8-B M-1, L-2, L-3; ADR-053 A13, ADR-057). In a
-- shared deployment a tenant's count includes other tenants' operators, which its own transaction
-- cannot see (row-level security); reading them on a second connection while holding the floor's
-- lock could starve the pool. So the floor reads them on its own transaction, through functions
-- that run as their owner and give away the least the floor needs — per other active tenant its
-- id and two counts; never an account, a permission or a list of staff — and only to a
-- transaction holding the floor's deployment lock (a bound on use, not a credential: any
-- app_tenant session may take that key):
--   public.erasure_floor_effective() — THE rule of what an account holds: a role, an inherited
--     role, an active entitlement of an active group, in good standing; each permission marked
--     lasting (no end date) or not. It reads only candidates — accounts holding one of the
--     floor's three permissions by any of those — never every account (review R8-A M-1).
--     Invoker's rights: under row-level security it reads the caller's own tenant.
--   public.erasure_floor_lasting() — THE rule of who counts: each candidate, whether it is a
--     lasting approver (admin_purge_user_data and the admin area, both with no end date) and a
--     lasting operator (an approver holding platform_operate with no end date). Invoker's rights.
--     The staff read (STAFF_SQL) takes both flags from it; nothing else decides (review R8-A M-2).
--   public.erasure_floor_counts() — per active tenant other than the caller's: its id, how many
--     lasting approvers it has, and how many of them are lasting operators. Owner's rights;
--     refused unless this backend holds the floor's deployment lock (exclusive).
--   public.erasure_floor_settle() — holds for share, until commit, the rows of the other active
--     tenants' lasting operators (the only accounts of theirs a tenant's count uses); no ids are
--     passed. Owner's rights, the same lock.
--   public.erasure_floor_missing() — readiness: each of the four above whose definition, owner
--     or grants are not as this migration makes them, or whose owner does not bypass row-level
--     security, by name. Every staff read asks it first and refuses while it names anything.
-- Owned by the role that pastes this and executable by it and app_tenant only: every other grant
-- is taken away, whoever holds it. search_path pg_catalog, pg_temp; every reference
-- schema-qualified. Pasted again, all five are made afresh.
--
-- ONE statement (a DO block). Apply it BEFORE the build that comes with it is deployed: that build
-- reads who approves through these functions, so without them (or with one not as this makes it) it
-- cannot (reviews R9-B L-1, R10-B Nit-2): every change the two-approver floor guards is refused,
-- members' too, nothing written: every account's own deletion (each answers 503, password and
-- single sign-on alike; a request records nothing); every role change (the Users screen, the
-- command bar, an operator's make-admin); every suspension and ban (the moderation agent's, a ban
-- carried to a new address); every reviewer's overturn that restores an earlier standing (a
-- restriction in force among them); every entitlement grant and revocation; every role, permission
-- and entitlement-group change in the catalog; every tenant suspension and deletion; every erasure
-- (an administrator's, the command bar's purge, a child's past its consent period); every
-- dual-controlled request; and readiness reports dual control unknown and the floor not ready.
-- After 076 (refused otherwise, as 064's order rule expects). Pasted again it changes nothing a
-- reader sees (`add value if not exists`; the functions made afresh; the record upserted). No row
-- is rewritten; nothing is converted — no build ever wrote a request under `admin_action` outside
-- development (the pre-check counts them; they stay as written). A value cannot be removed from a
-- Postgres enum, so supabase/optional/077_rollback.sql removes this migration's record, its five
-- functions and its index and leaves the value, which is harmless to the build before it (it never
-- writes it).
--
-- Locks: ALTER TYPE … ADD VALUE takes a brief lock on the type only; DROP and CREATE FUNCTION lock
-- the functions only; CREATE INDEX on user_entitlements (entitlement_group_id) blocks writes to
-- that table while it builds (a small table: one row per entitlement held).
--
-- An older copy of 077 (a development database only) made three other readings
-- (erasure_floor_staff, erasure_floor_tenants, erasure_floor_settle(uuid[])): dropped here, so
-- none of their wider reach outlives this one.
do $m077$
declare
  r record;
  f text;
  prints text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  -- A role that cannot see every row would read applied_migrations (forced row-level security)
  -- as empty and be told 076 is missing.
  if not (select ro.rolsuper or ro.rolbypassrls from pg_catalog.pg_roles ro where ro.rolname = current_user) then
    raise exception '077: % cannot see every row (row-level security); run it as the tables'' owner with BYPASSRLS, as postgres on Supabase', current_user;
  end if;
  if not exists (select 1 from public.applied_migrations where filename = '076_trajectory_steps_as_rows.sql') then
    raise exception '077: migration 076 is not applied; apply it first';
  end if;

  execute 'alter type public.audit_action add value if not exists ''account_deletion_requested''';
  -- Made afresh on every paste: whatever another hand changed (a body, an owner, a grant) is
  -- replaced, never carried into the fingerprints below (review R8-A L-3). An older copy's three
  -- readings go too.
  drop function if exists public.erasure_floor_staff();
  drop function if exists public.erasure_floor_tenants();
  drop function if exists public.erasure_floor_settle(uuid[]);
  drop function if exists public.erasure_floor_missing();
  drop function if exists public.erasure_floor_settle();
  drop function if exists public.erasure_floor_counts();
  drop function if exists public.erasure_floor_lasting();
  drop function if exists public.erasure_floor_effective();
  -- Who holds an entitlement group: the readings start from the groups granting the floor's
  -- permissions (review R8-A M-1). Named as the table's other indexes are (review R9-B Nit-5); an
  -- older copy of 077 (a development database only) named it user_entitlements_group_idx.
  drop index if exists public.user_entitlements_group_idx;
  create index if not exists idx_user_entitlements_group
    on public.user_entitlements (entitlement_group_id) where revoked_at is null;

  -- The floor's readings across tenants (one connection; see the header).
  execute $fn$
    create function public.erasure_floor_effective()
      returns table (id uuid, tenant_id uuid, code text, lasting boolean)
      language sql stable security invoker
      set search_path = pg_catalog, pg_temp
    as $body$
      with relevant as (
        select p.id from public.permissions p
         where p.code in ('admin_purge_user_data', 'can_access_admin', 'platform_operate')
      ), granting_roles as (
        select rp.role_id from public.role_permissions rp
         where rp.permission_id in (select r.id from relevant r)
        union
        select ri.role_id
          from public.role_inheritance ri
          join public.role_permissions rp on rp.role_id = ri.inherits_from_id
         where rp.permission_id in (select r.id from relevant r)
      ), candidates as (
        -- The granting roles as one array: their holders read through the role's index, never by
        -- a scan of every account (review R9-B M-1: `role_id in (…)` was a hash join over all).
        select u.id from public.users u
         where u.role_id = any (array(select gr.role_id from granting_roles gr))
        union
        select e.user_id
          from public.user_entitlements e
          join public.entitlement_groups g on g.id = e.entitlement_group_id and g.is_active
          join public.entitlement_permissions ep on ep.entitlement_group_id = g.id
         where ep.permission_id in (select r.id from relevant r) and e.revoked_at is null
           and (e.expires_at is null or e.expires_at > pg_catalog.now())
      )
      select u.id, u.tenant_id, perm.code, src.lasting
        from public.users u
        join lateral (
          select rp.permission_id, true as lasting
            from public.role_permissions rp
           where rp.role_id = u.role_id
          union all
          select rp.permission_id, true
            from public.role_permissions rp
            join public.role_inheritance ri on ri.inherits_from_id = rp.role_id
           where ri.role_id = u.role_id
          union all
          select ep.permission_id, e.expires_at is null
            from public.user_entitlements e
            join public.entitlement_groups g on g.id = e.entitlement_group_id
            join public.entitlement_permissions ep on ep.entitlement_group_id = g.id
           where e.user_id = u.id and e.revoked_at is null
             and (e.expires_at is null or e.expires_at > pg_catalog.now()) and g.is_active
        ) src on true
        join public.permissions perm on perm.id = src.permission_id
       -- The candidates, as one array: each read by its key, never every account (R8-A M-1).
       where u.id = any (array(select c.id from candidates c))
         and u.deleted_at is null
         and (u.account_status in ('active', 'warned')
              or (u.account_status = 'restricted' and u.restricted_until < pg_catalog.now())
              or (u.account_status = 'suspended' and u.suspended_until < pg_catalog.now()))
    $body$
  $fn$;
  execute $fn$
    create function public.erasure_floor_lasting()
      returns table (id uuid, tenant_id uuid, approver boolean, operator boolean)
      language sql stable security invoker
      set search_path = pg_catalog, pg_temp
    as $body$
      select x.id, x.tenant_id, x.approver, x.approver and x.operates
        from (select e.id, e.tenant_id,
                     pg_catalog.bool_or(e.code = 'admin_purge_user_data' and e.lasting)
                       and pg_catalog.bool_or(e.code = 'can_access_admin' and e.lasting)
                       as approver,
                     pg_catalog.bool_or(e.code = 'platform_operate' and e.lasting) as operates
                from public.erasure_floor_effective() e
               group by e.id, e.tenant_id) x
    $body$
  $fn$;
  execute $fn$
    create function public.erasure_floor_counts()
      returns table (tenant_id text, approvers integer, operators integer)
      language plpgsql stable security definer
      set search_path = pg_catalog, pg_temp
    as $body$
    #variable_conflict use_column
    declare
      k bigint := pg_catalog.hashtextextended('erasure_approvers:deployment', 0);
      me uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
    begin
      if not exists (
        select 1 from pg_catalog.pg_locks l
         where l.locktype = 'advisory' and l.granted and l.mode = 'ExclusiveLock'
           and l.pid = pg_catalog.pg_backend_pid()
           and l.database = (select d.oid from pg_catalog.pg_database d
                              where d.datname = pg_catalog.current_database())
           and l.classid = ((k >> 32) & 4294967295)::oid
           and l.objid = (k & 4294967295)::oid and l.objsubid = 1) then
        raise exception 'erasure_floor_counts: only under the floor''s deployment lock'
          using errcode = '55000';
      end if;
      if me is null then
        raise exception 'erasure_floor_counts: no tenant (app.tenant_id)' using errcode = '55000';
      end if;
      return query
        select t.id::text, (pg_catalog.count(a.id) filter (where a.approver))::integer,
               (pg_catalog.count(a.id) filter (where a.operator))::integer
          from public.tenants t
          left join public.erasure_floor_lasting() a on a.tenant_id = t.id
         where t.status = 'active' and t.id <> me
         group by t.id;
    end
    $body$
  $fn$;
  execute $fn$
    create function public.erasure_floor_settle()
      returns integer
      language plpgsql volatile security definer
      set search_path = pg_catalog, pg_temp
    as $body$
    declare
      k bigint := pg_catalog.hashtextextended('erasure_approvers:deployment', 0);
      me uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
      held integer;
    begin
      if not exists (
        select 1 from pg_catalog.pg_locks l
         where l.locktype = 'advisory' and l.granted and l.mode = 'ExclusiveLock'
           and l.pid = pg_catalog.pg_backend_pid()
           and l.database = (select d.oid from pg_catalog.pg_database d
                              where d.datname = pg_catalog.current_database())
           and l.classid = ((k >> 32) & 4294967295)::oid
           and l.objid = (k & 4294967295)::oid and l.objsubid = 1) then
        raise exception 'erasure_floor_settle: only under the floor''s deployment lock'
          using errcode = '55000';
      end if;
      if me is null then
        raise exception 'erasure_floor_settle: no tenant (app.tenant_id)' using errcode = '55000';
      end if;
      perform 1 from public.users u
       where u.id in (select a.id
                        from public.erasure_floor_lasting() a
                        join public.tenants t on t.id = a.tenant_id and t.status = 'active'
                       where a.operator and a.tenant_id <> me)
         for share of u;
      get diagnostics held = row_count;
      return held;
    end
    $body$
  $fn$;
  -- Who owns and may run them: the role pasting this (postgres) and app_tenant, no one else.
  -- Every other grant is taken away whoever holds it — PUBLIC, the Supabase roles new functions
  -- are granted to by default, and any other (review R8-A L-3).
  foreach f in array array['public.erasure_floor_effective()', 'public.erasure_floor_lasting()',
                           'public.erasure_floor_counts()', 'public.erasure_floor_settle()'] loop
    execute pg_catalog.format('alter function %s owner to %I', f, current_user);
    for r in select distinct a.grantee
               from pg_catalog.pg_proc p,
                    pg_catalog.aclexplode(
                      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
              where p.oid = pg_catalog.to_regprocedure(f) and a.grantee <> p.proowner loop
      execute pg_catalog.format('revoke all on function %s from %s', f,
        case when r.grantee = 0 then 'public' else r.grantee::pg_catalog.regrole::text end);
    end loop;
    if pg_catalog.to_regrole('app_tenant') is not null then
      execute pg_catalog.format('grant execute on function %s to app_tenant', f);
    end if;
  end loop;

  -- Readiness: the four as made here — their fingerprint (body, arguments, result, rights,
  -- volatility, settings, owner, grants), taken after the grants above and written into
  -- erasure_floor_missing(); and an owner that bypasses row-level security (one that did not would
  -- read every other tenant as empty, and the floor would count less, silently).
  select pg_catalog.string_agg(pg_catalog.format('(%L, %L)', p.oid::pg_catalog.regprocedure::text,
           pg_catalog.md5(p.prosrc || '|' || pg_catalog.pg_get_function_identity_arguments(p.oid)
             || '|' || pg_catalog.pg_get_function_result(p.oid) || '|' || p.prosecdef::text
             || '|' || p.provolatile::text || '|' || coalesce(p.proconfig::text, '')
             || '|' || p.proowner::pg_catalog.regrole::text
             || '|' || coalesce(p.proacl::text, ''))),
         ', ' order by p.proname)
    into prints
    from pg_catalog.pg_proc p
   where p.oid in ('public.erasure_floor_effective()'::pg_catalog.regprocedure,
                   'public.erasure_floor_lasting()'::pg_catalog.regprocedure,
                   'public.erasure_floor_counts()'::pg_catalog.regprocedure,
                   'public.erasure_floor_settle()'::pg_catalog.regprocedure);
  execute pg_catalog.format($ddl$
    create function public.erasure_floor_missing()
      returns setof text
      language sql stable security definer
      set search_path = pg_catalog, pg_temp
    as $g$
      select w.f || ': ' || case
               when p.oid is null then 'missing'
               when not (o.rolsuper or o.rolbypassrls)
                 then 'its owner does not bypass row-level security'
               else 'not as migration 077 makes it (definition, owner or grants)' end
        from (values %s) w(f, h)
        left join pg_catalog.pg_proc p on p.oid = pg_catalog.to_regprocedure(w.f)
        left join pg_catalog.pg_roles o on o.oid = p.proowner
       where p.oid is null or not (o.rolsuper or o.rolbypassrls)
          or pg_catalog.md5(p.prosrc || '|' || pg_catalog.pg_get_function_identity_arguments(p.oid)
               || '|' || pg_catalog.pg_get_function_result(p.oid) || '|' || p.prosecdef::text
               || '|' || p.provolatile::text || '|' || coalesce(p.proconfig::text, '')
               || '|' || p.proowner::pg_catalog.regrole::text
               || '|' || coalesce(p.proacl::text, '')) <> w.h
    $g$
  $ddl$, prints);
  -- The same owner and grants for it.
  f := 'public.erasure_floor_missing()';
  execute pg_catalog.format('alter function %s owner to %I', f, current_user);
  for r in select distinct a.grantee
             from pg_catalog.pg_proc p,
                  pg_catalog.aclexplode(
                    coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
            where p.oid = pg_catalog.to_regprocedure(f) and a.grantee <> p.proowner loop
    execute pg_catalog.format('revoke all on function %s from %s', f,
      case when r.grantee = 0 then 'public' else r.grantee::pg_catalog.regrole::text end);
  end loop;
  if pg_catalog.to_regrole('app_tenant') is not null then
    execute pg_catalog.format('grant execute on function %s to app_tenant', f);
  end if;

  insert into public.applied_migrations (filename, confidence, note, checksum)
  values (
    '077_account_deletion_request_action.sql',
    'verified',
    'TASK-232 (batch 56e-3c-2, review B-22): audit_action gains account_deletion_requested — a member''s own request that their account be deleted (single sign-on), answered by staff; no row converted. The two-approver floor''s five readings: erasure_floor_effective and erasure_floor_lasting (the one counting rule, invoker''s rights, candidates only), erasure_floor_counts and erasure_floor_settle (across tenants: owner''s rights, counts only, under the floor''s deployment lock), erasure_floor_missing (readiness; every staff read asks it first); run by their owner and app_tenant only; the index idx_user_entitlements_group (reviews R6-A M-2, R7-A M-1, M-2, R8-A M-1, R9-B Nit-5).',
    'sha256:9aff50c01375eab3974826cf530461d3b48dd765ca1ac9080bb21dc3006ba928'
  )
  on conflict (filename) do update set checksum = excluded.checksum;
end
$m077$;
