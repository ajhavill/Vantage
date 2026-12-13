-- Vantage — prospect-driven outreach.
--
-- Until now the cadence engine only drafted touches for HubSpot contacts whose
-- program fields were set by hand. This lets it run from Vantage's own prospect
-- records instead: a prospect contact is ENROLLED in the program, and the
-- enrollment row carries the state HubSpot used to hold (last completed step,
-- when the next touch is due, whether the person is paused).
--
-- Run AFTER prospecting.sql, bd-center.sql and bd-builder.sql. Idempotent.
--   node tools/run-sql.js supabase/prospect-outreach.sql

-- ---------------------------------------------------------------- enrollments
-- One row per contact in the program. `step` is the position of the last
-- COMPLETED step (0 = not started), the same contract the HubSpot fields used.
create table if not exists public.prospect_enrollments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  contact_id uuid not null references public.prospect_contacts(id) on delete cascade,
  company_id uuid not null references public.prospect_companies(id) on delete cascade,
  tenancy_id uuid references public.prospect_tenancies(id) on delete set null,
  program text not null default '10-step',
  status text not null default 'active'
    check (status in ('active','paused','responded','meeting','client','complete','stopped')),
  step integer not null default 0,
  next_touch_date date,
  warm boolean not null default false,          -- replied, news, or marked by hand
  warm_reason text,
  warm_at timestamptz,
  enrolled_at timestamptz not null default now(),
  completed_at timestamptz,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, contact_id)
);
create index if not exists prospect_enrollments_due_idx
  on public.prospect_enrollments(org_id, status, next_touch_date);
create index if not exists prospect_enrollments_tenancy_idx
  on public.prospect_enrollments(tenancy_id);

alter table public.prospect_enrollments enable row level security;

drop trigger if exists prospect_enrollments_stamp on public.prospect_enrollments;
create trigger prospect_enrollments_stamp before insert or update on public.prospect_enrollments
  for each row execute function public.stamp_prospect_row();

drop policy if exists prospect_enrollments_select on public.prospect_enrollments;
drop policy if exists prospect_enrollments_insert on public.prospect_enrollments;
drop policy if exists prospect_enrollments_update on public.prospect_enrollments;
drop policy if exists prospect_enrollments_delete on public.prospect_enrollments;
create policy prospect_enrollments_select on public.prospect_enrollments for select
  using (org_id = public.current_org() or public.is_platform_admin());
create policy prospect_enrollments_insert on public.prospect_enrollments for insert
  with check (org_id = public.current_org());
create policy prospect_enrollments_update on public.prospect_enrollments for update
  using (org_id = public.current_org()) with check (org_id = public.current_org());
create policy prospect_enrollments_delete on public.prospect_enrollments for delete
  using (org_id = public.current_org());

-- ---------------------------------------------------------------- bd_queue
-- A queue row is now for EITHER a HubSpot contact or a Vantage prospect.
alter table public.bd_queue alter column hs_contact_id drop not null;
alter table public.bd_queue add column if not exists prospect_contact_id uuid
  references public.prospect_contacts(id) on delete set null;
alter table public.bd_queue add column if not exists enrollment_id uuid
  references public.prospect_enrollments(id) on delete set null;
create index if not exists bd_queue_enrollment_idx on public.bd_queue(enrollment_id);
