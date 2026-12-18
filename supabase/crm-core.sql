-- Vantage CRM — core (companies, people, timeline, pipelines, tasks, team, settings).
-- Run ONCE (safe to re-run) AFTER every file in README.md's list, then the other
-- crm-*.sql files in the order the README gives.
--
-- WHAT THIS IS. Vantage becomes the firm's one CRM. It is built ON the prospect
-- tables that already exist, so nothing is migrated and no history is lost:
--
--   prospect_companies  = CRM companies (tenants, landlords, referral partners)
--   prospect_contacts   = CRM people (every person belongs to a company)
--   prospect_tenancies  = a company's space + lease (building, suite, SF, expiry)
--   prospect_touches    = the activity timeline (email, call, letter, meeting, note,
--                         stage change, campaign, form ...)
--   prospect_enrollments/bd_queue/bd_templates = sequences (see crm-sequences.sql)
--
-- New here:
--   crm_settings        one row per firm: brand kit, mailing address, sending domain,
--                       daily Gmail cap, digest switch, renewal-window rules
--   crm_custom_fields   fields the firm adds to companies or people without code
--   crm_relationships   who knows whom (referred by, reports to, former employer ...)
--   crm_stages          stage lists for the Renewals and Referral-partner pipelines
--   crm_opportunities   a card on the Renewals or Referral-partner board
--   crm_tasks           the Today list (calls, follow-ups, LinkedIn steps, to-dos)
--
-- The Prospecting board is prospect_tenancies.outreach_status (today's statuses) and
-- the Active-deals board is the deals table, so neither has a second copy here.
--
-- ROLES. profiles.role gains 'assistant': sees and edits every company, person, task,
-- list and campaign, but never deals or commissions (deals RLS already hides them,
-- since an assistant owns none) and cannot change firm settings. org_admin = Admin.
--
-- RLS: org-scoped like the prospect tables. Client-portal logins have org_id NULL,
-- so every policy fails closed for them.

-- ---------------------------------------------------------------- roles
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role in ('broker','org_admin','platform_admin','client','assistant'));

create or replace function public.current_role_name()
returns text language sql security definer stable set search_path = public as $$
  select role from public.profiles where id = auth.uid();
$$;

-- Admin = org_admin or platform_admin. Firm settings and roles need it.
create or replace function public.crm_is_admin()
returns boolean language sql security definer stable set search_path = public as $$
  select exists(select 1 from public.profiles where id = auth.uid() and active is not false and role in ('org_admin','platform_admin'));
$$;

-- A teammate switched off on the Team page loses database access at once, not
-- just function access: every org-scoped rule goes through current_org().
-- (Defined here as well as in schema.sql so the rule survives either re-run.)
create or replace function public.current_org()
returns uuid language sql security definer stable set search_path = public as $$
  select org_id from public.profiles where id = auth.uid() and active is not false;
$$;

-- Everyone on the team (for owner pickers and the Team settings page). Brokers cannot
-- read other profiles directly (profiles RLS), so this exposes names only.
create or replace function public.crm_team()
returns table (id uuid, full_name text, email text, role text, active boolean)
language sql security definer stable set search_path = public as $$
  select p.id, p.full_name, p.email, p.role, p.active
  from public.profiles p
  where p.org_id = public.current_org() and p.role <> 'client'
  order by p.full_name nulls last, p.email;
$$;

-- An Admin changes a teammate's role (Broker / Assistant / Admin) or switches them off.
create or replace function public.crm_set_role(p_user uuid, p_role text, p_active boolean default true)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.crm_is_admin() then raise exception 'Only an admin can change roles'; end if;
  if p_role not in ('broker','assistant','org_admin') then raise exception 'Unknown role %', p_role; end if;
  if p_user = auth.uid() and (p_role <> 'org_admin' or not p_active) then
    raise exception 'You cannot remove your own admin access';
  end if;
  update public.profiles set role = p_role, active = coalesce(p_active, true)
   where id = p_user and org_id = public.current_org() and role <> 'client'
     and role <> 'platform_admin';
end; $$;

-- ---------------------------------------------------------------- settings
create table if not exists public.crm_settings (
  org_id uuid primary key references public.orgs(id) on delete cascade,
  -- email brand kit (placeholder until the firm uploads its own)
  brand jsonb not null default '{"logo_url":null,"primary":"#1F2937","accent":"#B08D57","background":"#F7F5F0","font_heading":"Georgia, serif","font_body":"Helvetica, Arial, sans-serif","footer_note":null}'::jsonb,
  mailing_address text,          -- required on every marketing email (CAN-SPAM)
  sending_domain text,           -- e.g. news.havillco.com, verified in Resend
  from_name text,                -- marketing From name
  from_email text,               -- marketing From address on the sending domain
  reply_to text,
  gmail_daily_cap integer not null default 50 check (gmail_daily_cap between 1 and 500),
  digest_enabled boolean not null default false,
  digest_hour integer not null default 6 check (digest_hour between 0 and 23),
  timezone text not null default 'America/Los_Angeles',
  -- a known tenant enters the Renewals pipeline this many months before expiry
  renewal_rules jsonb not null default '[{"min_sf":20000,"months":36},{"min_sf":5000,"months":24},{"min_sf":0,"months":18}]'::jsonb,
  nurture_every_days integer not null default 91,
  updated_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
insert into public.crm_settings (org_id) values ('00000000-0000-0000-0000-000000000001')
on conflict (org_id) do nothing;

alter table public.crm_settings enable row level security;
drop policy if exists crm_settings_select on public.crm_settings;
drop policy if exists crm_settings_update on public.crm_settings;
drop policy if exists crm_settings_insert on public.crm_settings;
create policy crm_settings_select on public.crm_settings for select
  using (org_id = public.current_org() or public.is_platform_admin());
create policy crm_settings_insert on public.crm_settings for insert
  with check (org_id = public.current_org() and public.crm_is_admin());
create policy crm_settings_update on public.crm_settings for update
  using (org_id = public.current_org() and public.crm_is_admin())
  with check (org_id = public.current_org() and public.crm_is_admin());

-- ---------------------------------------------------------------- companies
alter table public.prospect_companies drop constraint if exists prospect_companies_role_check;
alter table public.prospect_companies add constraint prospect_companies_role_check
  check (role in ('tenant','landlord','partner','other'));
alter table public.prospect_companies add column if not exists owner_id uuid references public.profiles(id) on delete set null;
alter table public.prospect_companies add column if not exists partner_type text;
alter table public.prospect_companies drop constraint if exists prospect_companies_partner_type_check;
alter table public.prospect_companies add constraint prospect_companies_partner_type_check
  check (partner_type is null or partner_type in ('broker','lawyer','cpa','lender','vc','vendor','other'));
alter table public.prospect_companies add column if not exists website text;
alter table public.prospect_companies add column if not exists hiring_note text;    -- growth signal
alter table public.prospect_companies add column if not exists funding_note text;   -- growth signal
alter table public.prospect_companies add column if not exists tags text[] not null default '{}';
alter table public.prospect_companies add column if not exists custom jsonb not null default '{}'::jsonb;
alter table public.prospect_companies add column if not exists last_activity_at timestamptz;
create index if not exists prospect_companies_owner_idx on public.prospect_companies(org_id, owner_id);

-- ---------------------------------------------------------------- people
alter table public.prospect_contacts add column if not exists owner_id uuid references public.profiles(id) on delete set null;
alter table public.prospect_contacts add column if not exists contact_role text;
alter table public.prospect_contacts drop constraint if exists prospect_contacts_contact_role_check;
alter table public.prospect_contacts add constraint prospect_contacts_contact_role_check
  check (contact_role is null or contact_role in ('decision_maker','influencer','champion','gatekeeper','referral_source','other'));
-- marketing consent, separate from one-to-one email: opting out of marketing never
-- blocks a personal email from the broker
alter table public.prospect_contacts add column if not exists marketing_status text not null default 'none';
alter table public.prospect_contacts drop constraint if exists prospect_contacts_marketing_status_check;
alter table public.prospect_contacts add constraint prospect_contacts_marketing_status_check
  check (marketing_status in ('none','subscribed','unsubscribed','bounced','complained'));
alter table public.prospect_contacts add column if not exists consent_source text;  -- 'form:newsletter', 'csv:file.csv', 'existing client' ...
alter table public.prospect_contacts add column if not exists consent_at timestamptz;
alter table public.prospect_contacts add column if not exists unsubscribed_at timestamptz;
alter table public.prospect_contacts add column if not exists email_status text not null default 'unknown';
alter table public.prospect_contacts drop constraint if exists prospect_contacts_email_status_check;
alter table public.prospect_contacts add constraint prospect_contacts_email_status_check
  check (email_status in ('unknown','valid','bounced'));
alter table public.prospect_contacts add column if not exists tags text[] not null default '{}';
alter table public.prospect_contacts add column if not exists custom jsonb not null default '{}'::jsonb;
alter table public.prospect_contacts add column if not exists last_activity_at timestamptz;
alter table public.prospect_contacts add column if not exists email_key text
  generated always as (lower(nullif(trim(work_email), ''))) stored;
create index if not exists prospect_contacts_email_idx on public.prospect_contacts(org_id, email_key);
create index if not exists prospect_contacts_owner_idx on public.prospect_contacts(org_id, owner_id);

-- owner backfill: whoever created the row, else the firm's first admin
update public.prospect_companies c set owner_id = coalesce(c.created_by,
  (select p.id from public.profiles p where p.org_id = c.org_id and p.role in ('org_admin','platform_admin') order by p.created_at limit 1))
 where c.owner_id is null;
update public.prospect_contacts c set owner_id = coalesce(c.owner_id, co.owner_id)
  from public.prospect_companies co where co.id = c.company_id and c.owner_id is null;

-- a new row with no owner belongs to whoever made it
create or replace function public.crm_default_owner()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.owner_id is null then new.owner_id := auth.uid(); end if;
  return new;
end; $$;
drop trigger if exists prospect_companies_owner on public.prospect_companies;
create trigger prospect_companies_owner before insert on public.prospect_companies
  for each row execute function public.crm_default_owner();
drop trigger if exists prospect_contacts_owner on public.prospect_contacts;
create trigger prospect_contacts_owner before insert on public.prospect_contacts
  for each row execute function public.crm_default_owner();

-- ---------------------------------------------------------------- timeline
alter table public.prospect_touches drop constraint if exists prospect_touches_touch_type_check;
alter table public.prospect_touches add constraint prospect_touches_touch_type_check
  check (touch_type in ('mail','call','email','linkedin','meeting','note','stage','task','campaign','form','system'));
alter table public.prospect_touches add column if not exists subject text;
alter table public.prospect_touches add column if not exists body text;
alter table public.prospect_touches add column if not exists email_id uuid references public.emails(id) on delete set null;
alter table public.prospect_touches add column if not exists meta jsonb not null default '{}'::jsonb;
alter table public.prospect_touches add column if not exists source text;   -- 'gmail','calendar','sequence','campaign','manual' ...
alter table public.prospect_touches add column if not exists dedup_key text;
create unique index if not exists prospect_touches_dedup_uidx
  on public.prospect_touches(org_id, dedup_key) where dedup_key is not null;
create index if not exists prospect_touches_contact_idx
  on public.prospect_touches(contact_id, occurred_at desc);

create or replace function public.crm_touch_activity()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.prospect_companies set last_activity_at = greatest(coalesce(last_activity_at, new.occurred_at), new.occurred_at)
   where id = new.company_id;
  if new.contact_id is not null then
    update public.prospect_contacts set last_activity_at = greatest(coalesce(last_activity_at, new.occurred_at), new.occurred_at)
     where id = new.contact_id;
  end if;
  return null;
end; $$;
drop trigger if exists prospect_touches_activity on public.prospect_touches;
create trigger prospect_touches_activity after insert on public.prospect_touches
  for each row execute function public.crm_touch_activity();

-- ---------------------------------------------------------------- custom fields
create table if not exists public.crm_custom_fields (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  entity text not null check (entity in ('company','contact')),
  key text not null check (key ~ '^[a-z][a-z0-9_]{0,40}$'),
  label text not null,
  field_type text not null default 'text' check (field_type in ('text','number','date','select','boolean','url')),
  options jsonb not null default '[]'::jsonb,   -- for 'select'
  sort_order integer not null default 0,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, entity, key)
);

-- ---------------------------------------------------------------- relationships
create table if not exists public.crm_relationships (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  contact_id uuid not null references public.prospect_contacts(id) on delete cascade,
  kind text not null check (kind in ('referred_by','reports_to','works_with','knows','former_employer','advisor','other')),
  other_contact_id uuid references public.prospect_contacts(id) on delete cascade,
  other_company_id uuid references public.prospect_companies(id) on delete cascade,
  note text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (other_contact_id is not null or other_company_id is not null)
);
create index if not exists crm_relationships_contact_idx on public.crm_relationships(contact_id);
create index if not exists crm_relationships_other_idx on public.crm_relationships(other_contact_id);

-- ---------------------------------------------------------------- pipelines
create table if not exists public.crm_stages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  pipeline text not null check (pipeline in ('renewals','partners')),
  key text not null,
  label text not null,
  sort_order integer not null default 0,
  outcome text check (outcome in ('won','lost')),   -- null = open stage
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, pipeline, key)
);
insert into public.crm_stages (org_id, pipeline, key, label, sort_order, outcome) values
  ('00000000-0000-0000-0000-000000000001','renewals','watching','Watching',1,null),
  ('00000000-0000-0000-0000-000000000001','renewals','outreach','Outreach',2,null),
  ('00000000-0000-0000-0000-000000000001','renewals','engaged','Engaged',3,null),
  ('00000000-0000-0000-0000-000000000001','renewals','decision','Decision: renew or move',4,null),
  ('00000000-0000-0000-0000-000000000001','renewals','won','Won',5,'won'),
  ('00000000-0000-0000-0000-000000000001','renewals','lost','Lost',6,'lost'),
  ('00000000-0000-0000-0000-000000000001','partners','identified','Identified',1,null),
  ('00000000-0000-0000-0000-000000000001','partners','introduced','Introduced',2,null),
  ('00000000-0000-0000-0000-000000000001','partners','nurturing','Nurturing',3,null),
  ('00000000-0000-0000-0000-000000000001','partners','referring','Active referrer',4,'won'),
  ('00000000-0000-0000-0000-000000000001','partners','inactive','Inactive',5,'lost')
on conflict (org_id, pipeline, key) do nothing;

create table if not exists public.crm_opportunities (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  pipeline text not null check (pipeline in ('renewals','partners')),
  stage text not null,
  title text not null,
  company_id uuid not null references public.prospect_companies(id) on delete cascade,
  contact_id uuid references public.prospect_contacts(id) on delete set null,
  tenancy_id uuid references public.prospect_tenancies(id) on delete set null,
  deal_id uuid references public.deals(id) on delete set null,
  owner_id uuid references public.profiles(id) on delete set null,
  est_value numeric,                 -- estimated commission, $
  expected_close date,
  lease_expiration date,             -- renewals: copied from the tenancy when it entered
  sf integer,
  source text not null default 'manual' check (source in ('manual','auto')),
  entered_stage_at timestamptz not null default now(),
  closed_at timestamptz,
  lost_reason text,
  notes text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_opportunities_board_idx on public.crm_opportunities(org_id, pipeline, stage);
create index if not exists crm_opportunities_company_idx on public.crm_opportunities(company_id);
-- the renewals job adds a tenancy once, however often it runs
create unique index if not exists crm_opportunities_renewal_uidx
  on public.crm_opportunities(org_id, pipeline, tenancy_id) where tenancy_id is not null;

create or replace function public.crm_opp_stage_stamp()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.stage is distinct from old.stage then
    new.entered_stage_at := now();
  end if;
  if new.owner_id is null then new.owner_id := auth.uid(); end if;
  return new;
end; $$;
drop trigger if exists crm_opportunities_stage on public.crm_opportunities;
create trigger crm_opportunities_stage before insert or update on public.crm_opportunities
  for each row execute function public.crm_opp_stage_stamp();

-- ---------------------------------------------------------------- tasks
create table if not exists public.crm_tasks (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  owner_id uuid references public.profiles(id) on delete set null,   -- whose Today list
  title text not null,
  kind text not null default 'todo' check (kind in ('todo','call','email','linkedin','mail','meeting','follow_up')),
  priority text not null default 'normal' check (priority in ('low','normal','high')),
  due_date date,
  done boolean not null default false,
  done_at timestamptz,
  company_id uuid references public.prospect_companies(id) on delete cascade,
  contact_id uuid references public.prospect_contacts(id) on delete cascade,
  opportunity_id uuid references public.crm_opportunities(id) on delete cascade,
  deal_id uuid references public.deals(id) on delete cascade,
  source text not null default 'manual' check (source in ('manual','reply','sequence','renewal','form','calendar','system')),
  notes text,
  dedup_key text,                     -- automated tasks are created once
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_tasks_today_idx on public.crm_tasks(org_id, owner_id, done, due_date);
create index if not exists crm_tasks_company_idx on public.crm_tasks(company_id);
create index if not exists crm_tasks_contact_idx on public.crm_tasks(contact_id);
create unique index if not exists crm_tasks_dedup_uidx on public.crm_tasks(org_id, dedup_key) where dedup_key is not null;

create or replace function public.crm_task_stamp()
returns trigger language plpgsql as $$
begin
  if new.owner_id is null then new.owner_id := auth.uid(); end if;
  if new.done and (tg_op = 'INSERT' or not old.done) then new.done_at := now(); end if;
  if not new.done then new.done_at := null; end if;
  return new;
end; $$;
drop trigger if exists crm_tasks_done on public.crm_tasks;
create trigger crm_tasks_done before insert or update on public.crm_tasks
  for each row execute function public.crm_task_stamp();

-- ---------------------------------------------------------------- RLS + stamps
do $$
declare t text;
begin
  foreach t in array array['crm_custom_fields','crm_relationships','crm_stages','crm_opportunities','crm_tasks']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists %I on public.%I', t || '_stamp', t);
    execute format('create trigger %I before insert or update on public.%I
                    for each row execute function public.stamp_prospect_row()', t || '_stamp', t);
    execute format('drop policy if exists %I on public.%I', t || '_select', t);
    execute format('drop policy if exists %I on public.%I', t || '_insert', t);
    execute format('drop policy if exists %I on public.%I', t || '_update', t);
    execute format('drop policy if exists %I on public.%I', t || '_delete', t);
    execute format('create policy %I on public.%I for select
                    using (org_id = public.current_org() or public.is_platform_admin())', t || '_select', t);
    execute format('create policy %I on public.%I for insert
                    with check (org_id = public.current_org())', t || '_insert', t);
    execute format('create policy %I on public.%I for update
                    using (org_id = public.current_org()) with check (org_id = public.current_org())', t || '_update', t);
    execute format('create policy %I on public.%I for delete
                    using (org_id = public.current_org())', t || '_delete', t);
  end loop;
end $$;
-- stage lists and custom fields are firm settings: admins only change them
drop policy if exists crm_stages_insert on public.crm_stages;
drop policy if exists crm_stages_update on public.crm_stages;
drop policy if exists crm_stages_delete on public.crm_stages;
create policy crm_stages_insert on public.crm_stages for insert with check (org_id = public.current_org() and public.crm_is_admin());
create policy crm_stages_update on public.crm_stages for update using (org_id = public.current_org() and public.crm_is_admin()) with check (org_id = public.current_org());
create policy crm_stages_delete on public.crm_stages for delete using (org_id = public.current_org() and public.crm_is_admin());
drop policy if exists crm_custom_fields_insert on public.crm_custom_fields;
drop policy if exists crm_custom_fields_update on public.crm_custom_fields;
drop policy if exists crm_custom_fields_delete on public.crm_custom_fields;
create policy crm_custom_fields_insert on public.crm_custom_fields for insert with check (org_id = public.current_org() and public.crm_is_admin());
create policy crm_custom_fields_update on public.crm_custom_fields for update using (org_id = public.current_org() and public.crm_is_admin()) with check (org_id = public.current_org());
create policy crm_custom_fields_delete on public.crm_custom_fields for delete using (org_id = public.current_org() and public.crm_is_admin());

-- ---------------------------------------------------------------- list views
-- One row per company with what the Companies list shows. security_invoker keeps RLS.
create or replace view public.crm_company_list with (security_invoker = true) as
select
  c.id, c.org_id, c.name, c.role, c.status, c.partner_type, c.industry, c.domain, c.website,
  c.employees_total, c.owner_id, c.tags, c.custom, c.last_activity_at, c.created_at,
  t.building_address, t.suite, t.sf, t.lease_expiration,
  (select count(*) from public.prospect_contacts pc where pc.company_id = c.id) as people,
  (select count(*) from public.crm_tasks k where k.company_id = c.id and not k.done) as open_tasks,
  (select min(k.due_date) from public.crm_tasks k where k.company_id = c.id and not k.done) as next_task_due,
  (select count(*) from public.prospect_signals s where s.company_id = c.id and s.status = 'new') as new_signals
from public.prospect_companies c
left join lateral (
  select b.address as building_address, pt.suite,
         coalesce(pt.sf_actual, pt.sf_estimated) as sf, pt.lease_expiration
  from public.prospect_tenancies pt
  join public.prospect_buildings b on b.id = pt.building_id
  where pt.company_id = c.id and pt.classification <> 'not_at_building'
  order by (pt.lease_expiration is null), pt.lease_expiration, coalesce(pt.sf_actual, pt.sf_estimated) desc nulls last
  limit 1
) t on true;

create or replace view public.crm_contact_list with (security_invoker = true) as
select
  p.id, p.org_id, p.company_id, co.name as company_name, co.role as company_role,
  p.full_name, p.first_name, p.last_name, p.title, p.is_lease_dm, p.contact_role,
  p.work_email, p.email_key, p.mobile_phone, p.direct_phone, p.linkedin_url, p.location,
  p.owner_id, p.marketing_status, p.email_status, p.tags, p.custom,
  p.do_not_call, p.do_not_mail, p.last_activity_at, p.created_at,
  e.status as sequence_status, e.program as sequence, e.next_touch_date
from public.prospect_contacts p
join public.prospect_companies co on co.id = p.company_id
left join public.prospect_enrollments e on e.contact_id = p.id;

-- The CRM page checks this to decide whether the CRM is installed.
create or replace function public.crm_installed()
returns text language sql stable as $$ select 'crm-core-1'::text $$;
grant execute on function public.crm_installed() to authenticated;
grant execute on function public.crm_team() to authenticated;
grant execute on function public.crm_set_role(uuid, text, boolean) to authenticated;

-- ---------------------------------------------------------------- pipelines + tasks: plain unique indexes (added by the pipelines build)
-- The dedup indexes above are PARTIAL ("where ... is not null"). Postgres cannot use a
-- partial index for "insert ... on conflict (cols) do nothing" unless the statement
-- repeats the WHERE clause, and the Supabase REST API (Prefer: resolution=ignore-duplicates
-- with on_conflict=...) never does, so those inserts would fail. These plain indexes cover
-- the same columns. NULLs never collide in a unique index, so rows without a tenancy or
-- dedup key are still unlimited, exactly as before.
create unique index if not exists crm_opportunities_tenancy_uidx
  on public.crm_opportunities(org_id, pipeline, tenancy_id);
create unique index if not exists crm_tasks_dedup_key_uidx
  on public.crm_tasks(org_id, dedup_key);
create unique index if not exists prospect_touches_dedup_key_uidx
  on public.prospect_touches(org_id, dedup_key);
