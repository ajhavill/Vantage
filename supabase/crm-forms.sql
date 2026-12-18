-- Vantage CRM — forms, landing pages, morning digest log.
-- Run AFTER crm-core.sql (and crm-sequences.sql / crm-marketing.sql; see README.md).
-- Safe to run twice.
--
--   crm_forms             a newsletter signup, landing page or inquiry form. Nothing is
--                         public until a teammate publishes it. The public page
--                         (f.html?s=<slug>) and the embed script read it through the
--                         crm-form function with the service key: published forms only,
--                         and only the fields a visitor needs to see.
--   crm_form_submissions  one row per accepted submission, linked to the person and
--                         company it created or matched. Written only by the function.
--   crm_digest_log        one row per teammate per day the morning digest went out, so a
--                         re-run never sends twice. Functions only (RLS on, no policies).
--
-- RLS: org-scoped like crm-core.sql. Client-portal logins have org_id NULL, so every
-- policy fails closed for them.

-- ---------------------------------------------------------------- forms
create table if not exists public.crm_forms (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{2,60}$'),
  name text not null,
  kind text not null default 'newsletter' check (kind in ('newsletter','landing','inquiry')),
  status text not null default 'draft' check (status in ('draft','published')),
  -- [{key, label, type text|email|phone|textarea|select|checkbox, required, options[], maps_to}]
  -- maps_to: full_name | first_name | last_name | work_email | company | title | phone |
  --          linkedin_url | notes | custom:<key> | '' (kept on the submission only)
  fields jsonb not null default '[]'::jsonb,
  consent_text text,               -- the marketing opt-in wording beside the tick box
  success_message text,
  redirect_url text,               -- e.g. the market report PDF for a landing page
  submit_label text,
  landing jsonb not null default '{}'::jsonb,   -- {headline, body, image, bullets[]}
  owner_id uuid references public.profiles(id) on delete set null,   -- who gets the lead
  add_to_list_id uuid,             -- a marketing list (crm-marketing.sql); no FK on purpose
  notify boolean not null default true,         -- email the owner on each submission
  submissions_count integer not null default 0,
  last_submission_at timestamptz,
  published_at timestamptz,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_forms_org_idx on public.crm_forms(org_id, status);

create or replace function public.crm_form_owner_stamp()
returns trigger language plpgsql as $$
begin
  if new.owner_id is null then new.owner_id := auth.uid(); end if;
  if new.status = 'published' and (tg_op = 'INSERT' or old.status is distinct from 'published') then
    new.published_at := now();
  end if;
  return new;
end; $$;
drop trigger if exists crm_forms_owner on public.crm_forms;
create trigger crm_forms_owner before insert or update on public.crm_forms
  for each row execute function public.crm_form_owner_stamp();

-- ---------------------------------------------------------------- submissions
create table if not exists public.crm_form_submissions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  form_id uuid not null references public.crm_forms(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  contact_id uuid references public.prospect_contacts(id) on delete set null,
  company_id uuid references public.prospect_companies(id) on delete set null,
  consent boolean not null default false,
  ip_hash text,                    -- salted hash, never the address itself
  user_agent text,
  created_at timestamptz not null default now()
);
create index if not exists crm_form_submissions_form_idx on public.crm_form_submissions(form_id, created_at desc);
create index if not exists crm_form_submissions_ip_idx on public.crm_form_submissions(ip_hash, created_at desc);

-- keep the form's counter and "last submission" in step, whoever inserts
create or replace function public.crm_form_submission_count()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.crm_forms
     set submissions_count = submissions_count + 1,
         last_submission_at = greatest(coalesce(last_submission_at, new.created_at), new.created_at)
   where id = new.form_id;
  return null;
end; $$;
drop trigger if exists crm_form_submissions_count on public.crm_form_submissions;
create trigger crm_form_submissions_count after insert on public.crm_form_submissions
  for each row execute function public.crm_form_submission_count();

-- ---------------------------------------------------------------- digest log
create table if not exists public.crm_digest_log (
  user_id uuid not null references public.profiles(id) on delete cascade,
  digest_date date not null,
  org_id uuid references public.orgs(id) on delete cascade,
  status text not null default 'claimed' check (status in ('claimed','sent','empty')),
  sent_at timestamptz not null default now(),
  primary key (user_id, digest_date)
);
alter table public.crm_digest_log enable row level security;
-- (no policies: only the digest function, with the service key, reads or writes it)

-- ---------------------------------------------------------------- RLS
alter table public.crm_forms enable row level security;
drop trigger if exists crm_forms_stamp on public.crm_forms;
create trigger crm_forms_stamp before insert or update on public.crm_forms
  for each row execute function public.stamp_prospect_row();
drop policy if exists crm_forms_select on public.crm_forms;
drop policy if exists crm_forms_insert on public.crm_forms;
drop policy if exists crm_forms_update on public.crm_forms;
drop policy if exists crm_forms_delete on public.crm_forms;
create policy crm_forms_select on public.crm_forms for select
  using (org_id = public.current_org() or public.is_platform_admin());
create policy crm_forms_insert on public.crm_forms for insert
  with check (org_id = public.current_org());
create policy crm_forms_update on public.crm_forms for update
  using (org_id = public.current_org()) with check (org_id = public.current_org());
create policy crm_forms_delete on public.crm_forms for delete
  using (org_id = public.current_org());

alter table public.crm_form_submissions enable row level security;
drop policy if exists crm_form_submissions_select on public.crm_form_submissions;
drop policy if exists crm_form_submissions_delete on public.crm_form_submissions;
create policy crm_form_submissions_select on public.crm_form_submissions for select
  using (org_id = public.current_org() or public.is_platform_admin());
-- teammates may clear out spam; nobody but the function adds rows
create policy crm_form_submissions_delete on public.crm_form_submissions for delete
  using (org_id = public.current_org());
