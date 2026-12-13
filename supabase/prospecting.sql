-- Vantage — prospecting foundation (prospect_* tables).
-- Run ONCE (safe to re-run) with tools/run-sql.js, AFTER schema.sql.
--
-- WHY THIS EXISTS. Until now a prospect lived in three places that could not be
-- joined: a HubSpot company record, a block of JSON inside a bd_directory_scans
-- row, and a per-building Excel workbook from the tenant-prospecting skill. None
-- of them could answer "who is a verified direct tenant, 12-18 months from
-- expiry, with a decision-maker I can reach, that I have not touched yet?"
--
-- These tables make a prospect a real, linked record that Vantage owns:
--
--   prospect_markets ─┐
--                     ├─ prospect_buildings ─┐
--   prospect_companies ──────────────────────┼─ prospect_tenancies ── prospect_verifications
--        └─ prospect_contacts                │        (a company IN a building)
--        └─ prospect_touches ────────────────┘
--
-- The tenancy is the unit of prospecting: one company in one building, with its
-- suite, square feet, lease expiration, how it was classified (direct tenant /
-- coworking member / not at this building / unclear) and how sure we are.
--
-- DESIGN CHOICES
--   * Brand-neutral and CRM-neutral. Nothing here names a brokerage, and HubSpot
--     ids are optional bridge columns, not the key. The list travels with the
--     broker and can be exported to whatever CRM a future firm requires.
--   * Market is a row, not an assumption. Sizing defaults (SF per employee, rent,
--     commission) live on prospect_markets, so Los Angeles and any later market
--     are equals. Only Los Angeles is seeded.
--   * companies.role ('tenant' | 'landlord') leaves room for landlord-side work
--     without a second set of tables.
--   * Natural keys are generated columns built by prospect_key(), so the
--     database owns de-duplication: importing the same workbook twice, or a
--     newer version of it, updates rows instead of duplicating them.
--
-- SOURCING. Some columns (sf_actual, lease_expiration, building facts) are
-- typically read from CoStar by the broker. Same firewall as market-spaces.sql:
-- these tables are org-scoped broker-internal data. Nothing here is written to
-- vantage-data.json or shown on any client surface.
--
-- RLS: org-scoped like bd_queue. Client-portal profiles carry org_id = NULL, so
-- every policy fails closed for clients.

-- ---------------------------------------------------------------- helpers
-- Normalised match key: lower-case, letters and digits only.
--   'Acme Staffing Group, LLC.' -> 'acmestaffinggroupllc'
--   '100 Example Dr (Bldg 6)'   -> '100exampledrbldg6'
create or replace function public.prospect_key(t text)
returns text language sql immutable as $$
  select regexp_replace(lower(coalesce(t, '')), '[^a-z0-9]+', '', 'g');
$$;

create or replace function public.stamp_prospect_row()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.org_id is null then
    select org_id into new.org_id from public.profiles where id = auth.uid();
  end if;
  if new.created_by is null then new.created_by := auth.uid(); end if;
  new.updated_at := now();
  return new;
end; $$;

-- ---------------------------------------------------------------- markets
create table if not exists public.prospect_markets (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  slug text not null,                          -- 'los-angeles'
  name text not null,                          -- 'Greater Los Angeles'
  -- sizing defaults, overridable per tenancy
  sqft_per_employee_low  integer not null default 200,
  sqft_per_employee_high integer not null default 250,
  uv_psf_low  numeric not null default 100,    -- "unique value" $/SF/yr, low
  uv_psf_high numeric not null default 125,
  market_rent_psf  numeric,                    -- $/SF/yr, used when a tenancy has none
  commission_pct   numeric not null default 4,
  lease_term_years numeric not null default 5,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists prospect_markets_slug_uidx on public.prospect_markets(org_id, slug);

insert into public.prospect_markets (org_id, slug, name, market_rent_psf)
values ('00000000-0000-0000-0000-000000000001', 'los-angeles', 'Greater Los Angeles', 42)
on conflict (org_id, slug) do nothing;

-- ---------------------------------------------------------------- buildings
create table if not exists public.prospect_buildings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  market_id uuid not null references public.prospect_markets(id) on delete restrict,
  address text not null,                       -- street only: '100 Main St'
  address_key text generated always as (public.prospect_key(address)) stored,
  city text, state text, zip text,
  name text,                                   -- 'Lantana Center'
  campus text,                                 -- 'Harbor Park'
  submarket text,
  catalog_building_id text,                    -- id in vantage-data.json, when matched
  building_class text,
  rba_sf integer,
  year_built text,                             -- free text: 'c. 1980s', '2014 / 2021'
  floors text,
  pct_leased text,
  vacant_sf text,
  asking_rent text,
  recorded_owner text,
  true_owner text,
  owner_mailing text,
  landlord_rep text,
  last_sale_date text,
  last_sale_price text,
  costar_property_id text,
  costar_url text,
  notes text,
  source_file text,                            -- workbook this row was imported from
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists prospect_buildings_addr_uidx
  on public.prospect_buildings(org_id, market_id, address_key);

-- ---------------------------------------------------------------- companies
create table if not exists public.prospect_companies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null,
  name_key text generated always as (public.prospect_key(name)) stored,
  role text not null default 'tenant' check (role in ('tenant','landlord')),
  status text not null default 'prospect'
    check (status in ('prospect','active_client','past_client','nurture','do_not_contact')),
  domain text,
  industry text,
  founded text,
  hq_address text,
  hq_location text,                            -- 'Dallas, TX / USA'
  employees_total integer,
  corporate_phone text,
  linkedin_url text,
  existing_tenant_rep text,                    -- incumbent broker, when known
  hs_company_id text,                          -- optional bridge to HubSpot / the deals spine
  notes text,
  source_file text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists prospect_companies_name_uidx on public.prospect_companies(org_id, name_key);

-- ---------------------------------------------------------------- tenancies
create table if not exists public.prospect_tenancies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  company_id  uuid not null references public.prospect_companies(id) on delete cascade,
  building_id uuid not null references public.prospect_buildings(id) on delete cascade,
  suite text,
  suite_key text generated always as (public.prospect_key(suite)) stored,
  floor text,

  -- verification: every entry starts 'unclear' until multi-source verified
  classification text not null default 'unclear'
    check (classification in ('direct_tenant','coworking_member','not_at_building','unclear')),
  confidence text check (confidence in ('high','medium','low')),
  verified_on date,
  verification_status text,                    -- the workbook's own wording, verbatim
  actual_address text,                         -- where they really are, for not_at_building

  -- size and timing
  sf_actual    integer,                        -- leased SF from a lease source
  sf_estimated integer,                        -- headcount x SF per employee
  local_employees integer,                     -- headcount in this market
  lease_expiration date,
  lease_expiration_note text,                  -- raw text when it is not a clean date
  market_rent_psf numeric,                     -- $/SF/yr for this building; falls back to the market's

  -- value
  uv_low numeric, uv_high numeric,             -- "unique value" range, $ per year
  uv_confirmed numeric,                        -- the broker's confirmed figure

  -- ranking and angle
  tier text,                                   -- 'A', 'A-special', 'B', 'C', 'A1' ... free text for now
  priority_rank integer,
  flag text,                                   -- 'OK', 'DM Outside LA', ...
  dm_location_summary text,
  trigger_event text,
  pitch_angle text,
  warm_intro_path text,

  -- outreach state. Set on first import only; never overwritten by a re-import.
  outreach_status text not null default 'not_started',
  last_contact_date date,
  next_action text,
  next_action_due date,

  notes text,
  source_file text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists prospect_tenancies_uidx
  on public.prospect_tenancies(org_id, company_id, building_id, suite_key);
create index if not exists prospect_tenancies_expiry_idx
  on public.prospect_tenancies(org_id, lease_expiration) where lease_expiration is not null;
create index if not exists prospect_tenancies_building_idx on public.prospect_tenancies(building_id);

-- ---------------------------------------------------------------- contacts
create table if not exists public.prospect_contacts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  company_id uuid not null references public.prospect_companies(id) on delete cascade,
  full_name text not null,
  name_key text generated always as (public.prospect_key(full_name)) stored,
  first_name text, last_name text,
  title text,
  is_lease_dm boolean not null default false,  -- the person who signs or drives the lease
  department text, seniority text,
  work_email text, email_confidence text, personal_email text,
  mobile_phone text, direct_phone text, phone_note text,
  linkedin_url text,
  location text,                               -- where the person sits
  alma_mater text,
  do_not_call boolean not null default false,
  do_not_mail boolean not null default false,
  -- mailing address for letters (can differ from the leased premises)
  mail_street text, mail_suite text, mail_city text, mail_state text, mail_zip text,
  ext_ref text,                                -- workbook contact id, e.g. 'EPC-001'
  hs_contact_id text,                          -- optional bridge to HubSpot
  source text,
  notes text,
  source_file text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists prospect_contacts_uidx
  on public.prospect_contacts(org_id, company_id, name_key);

-- ---------------------------------------------------------------- verification log
-- Append-only audit trail: what was checked, against which sources, and when.
create table if not exists public.prospect_verifications (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  tenancy_id uuid references public.prospect_tenancies(id) on delete set null,
  company_name text not null,
  building_address text,
  suite text,
  classification text,                         -- verbatim from the log
  confidence text,
  verified_on date,
  sources jsonb not null default '[]'::jsonb,  -- ["CoStar Tenant tab", "example.com/contact", ...]
  key_finding text,
  notes text,
  dedup_key text not null,                     -- re-importing a workbook adds nothing twice
  source_file text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists prospect_verifications_dedup_uidx
  on public.prospect_verifications(org_id, dedup_key);
create index if not exists prospect_verifications_tenancy_idx on public.prospect_verifications(tenancy_id);

-- ---------------------------------------------------------------- touches
-- One row per thing that happened with a prospect: a letter, a call, an email,
-- a meeting, a note. Empty until outreach starts; the outreach engine will
-- write here once it reads from these tables instead of HubSpot.
create table if not exists public.prospect_touches (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  company_id uuid not null references public.prospect_companies(id) on delete cascade,
  tenancy_id uuid references public.prospect_tenancies(id) on delete set null,
  contact_id uuid references public.prospect_contacts(id) on delete set null,
  touch_type text not null check (touch_type in ('mail','call','email','linkedin','meeting','note')),
  direction text not null default 'outbound' check (direction in ('outbound','inbound')),
  occurred_at timestamptz not null default now(),
  outcome text,                                -- 'left voicemail', 'replied', 'meeting booked' ...
  notes text,
  bd_queue_id uuid references public.bd_queue(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists prospect_touches_company_idx
  on public.prospect_touches(org_id, company_id, occurred_at desc);

-- ---------------------------------------------------------------- RLS + stamps
do $$
declare t text;
begin
  foreach t in array array['prospect_markets','prospect_buildings','prospect_companies',
                           'prospect_tenancies','prospect_contacts','prospect_verifications',
                           'prospect_touches']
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

-- ---------------------------------------------------------------- the working list
-- One row per tenancy with everything needed to decide who to call: best SF,
-- months to expiry, the outreach window, estimated commission, and whether a
-- lease decision-maker is on file. security_invoker keeps RLS in force.
--
-- expiry_window:  expired | act_now (<12 mo) | prime (12-18) | warm_up (18-36) | later | unknown
-- est_commission: SF x rent x lease term x commission %  (e.g. 5,000 x $42 x 5 x 4%)
create or replace view public.prospect_pipeline with (security_invoker = true) as
select
  t.id            as tenancy_id,
  t.org_id,
  m.slug          as market,
  c.id            as company_id,
  c.name          as company,
  c.role,
  c.status        as company_status,
  c.domain,
  c.industry,
  c.existing_tenant_rep,
  b.id            as building_id,
  b.address,
  b.city,
  b.campus,
  b.submarket,
  t.suite,
  t.classification,
  t.confidence,
  t.verified_on,
  t.tier,
  t.priority_rank,
  x.sf_best,
  t.sf_actual,
  t.sf_estimated,
  t.lease_expiration,
  x.months_to_expiry,
  case
    when x.months_to_expiry is null then 'unknown'
    when x.months_to_expiry < 0  then 'expired'
    when x.months_to_expiry < 12 then 'act_now'
    when x.months_to_expiry <= 18 then 'prime'
    when x.months_to_expiry <= 36 then 'warm_up'
    else 'later'
  end             as expiry_window,
  x.rent_psf,
  round(x.sf_best * x.rent_psf * m.lease_term_years * m.commission_pct / 100) as est_commission,
  t.uv_low, t.uv_high, t.uv_confirmed,
  t.flag,
  t.pitch_angle,
  t.warm_intro_path,
  t.outreach_status,
  t.last_contact_date,
  t.next_action,
  t.next_action_due,
  (select count(*) from public.prospect_contacts pc where pc.company_id = c.id) as contact_count,
  (select pc.full_name from public.prospect_contacts pc
     where pc.company_id = c.id and pc.is_lease_dm
     order by pc.do_not_call, pc.created_at limit 1)                           as lease_dm
from public.prospect_tenancies t
join public.prospect_companies c on c.id = t.company_id
join public.prospect_buildings b on b.id = t.building_id
join public.prospect_markets   m on m.id = b.market_id
cross join lateral (
  select
    coalesce(t.sf_actual, t.sf_estimated)          as sf_best,
    coalesce(t.market_rent_psf, m.market_rent_psf) as rent_psf,
    case when t.lease_expiration is null then null
         else ((extract(year  from age(t.lease_expiration, current_date)) * 12
              + extract(month from age(t.lease_expiration, current_date))))::int
    end                                            as months_to_expiry
) x;
