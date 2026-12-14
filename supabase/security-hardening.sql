-- Security hardening (run once in the Supabase SQL editor; safe to re-run).
--
-- Invited clients have real logins (role 'client', no org). Two rules treated
-- "any signed-in user" as "a broker":
--   1) the building-media storage bucket let any login upload, replace or delete
--      the floor plans and brochures shown in client surveys;
--   2) owner-scoped tables (deals, packages, intakes, tasks, emails, ...) let any
--      login insert rows it owns, which is the first step to running paid AI
--      jobs against a deal a client created for themselves.
-- Client pages never write to the database directly (they go through server
-- functions), so closing both changes nothing a client is meant to do.

-- 1) building-media: anyone signed in may read; only a broker (someone with an
--    org) may write.
drop policy if exists building_media_objects_rw on storage.objects;
drop policy if exists building_media_objects_read on storage.objects;
drop policy if exists building_media_objects_insert on storage.objects;
drop policy if exists building_media_objects_update on storage.objects;
drop policy if exists building_media_objects_delete on storage.objects;
create policy building_media_objects_read on storage.objects
  for select to authenticated using (bucket_id = 'building-media');
create policy building_media_objects_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'building-media' and public.current_org() is not null);
create policy building_media_objects_update on storage.objects
  for update to authenticated
  using (bucket_id = 'building-media' and public.current_org() is not null)
  with check (bucket_id = 'building-media' and public.current_org() is not null);
create policy building_media_objects_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'building-media' and public.current_org() is not null);

-- 2) No client writes on any owner-scoped table. A RESTRICTIVE policy is ANDed
--    with the table's existing rules, so brokers are unaffected.
do $$
declare t text;
begin
  for t in
    select c.table_name from information_schema.columns c
    join pg_class k on k.relname = c.table_name and k.relnamespace = 'public'::regnamespace and k.relkind = 'r' and k.relrowsecurity
    where c.table_schema = 'public' and c.column_name = 'owner_id'
  loop
    execute format('drop policy if exists %I on public.%I', t || '_no_client_insert', t);
    execute format('create policy %I on public.%I as restrictive for insert to authenticated with check (not public.is_client())', t || '_no_client_insert', t);
  end loop;
end $$;

-- 3) Job history is per firm: a broker sees only their own org's runs.
drop policy if exists bd_job_runs_select on public.bd_job_runs;
create policy bd_job_runs_select on public.bd_job_runs for select using (
  org_id = public.current_org() or public.is_platform_admin()
);

-- 4) "+ Add step" in the program builder: the screen doesn't send org_id and
--    the column has no default, so the insert was refused. Stamp it, and keep
--    updated_at current.
create or replace function public.stamp_bd_template()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.org_id is null then
    select org_id into new.org_id from public.profiles where id = auth.uid();
  end if;
  new.updated_at := now();
  return new;
end; $$;
drop trigger if exists bd_templates_stamp on public.bd_templates;
create trigger bd_templates_stamp before insert or update on public.bd_templates
  for each row execute function public.stamp_bd_template();
