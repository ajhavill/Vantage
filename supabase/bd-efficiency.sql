-- Vantage — BD efficiency: two-call program, print batch, warm leads, news
-- signals, meetings. Run AFTER prospecting.sql and prospect-outreach.sql.
-- Idempotent.   node tools/run-sql.js supabase/bd-efficiency.sql

-- ------------------------------------------------------------ two cold calls
-- The seeded program had four calls. Andrew's rule: two cold calls per program.
-- Drop the two "no voicemail" calls, but only where the step still carries the
-- seeded copy (an edited step is left alone), then retitle the third call.
delete from public.bd_templates
 where touch_type = 'call'
   and (body like 'CALL #2 — NO voicemail%' or body like 'CALL #4 — NO voicemail%');
update public.bd_templates
   set label = 'Call #2 — VM referencing the letter',
       body  = replace(body, 'CALL #3 —', 'CALL #2 —')
 where touch_type = 'call' and body like 'CALL #3 — VM referencing the letter%';

-- ------------------------------------------------------------ queue
-- Where a letter goes (printed on the letter and its label), frozen when the
-- touch is drafted.
alter table public.bd_queue add column if not exists mail_address text;

-- ------------------------------------------------------------ enrollments
alter table public.prospect_enrollments add column if not exists news_checked_at timestamptz;
alter table public.prospect_enrollments add column if not exists last_reply_at timestamptz;
alter table public.prospect_enrollments add column if not exists meeting_at timestamptz;

-- ------------------------------------------------------------ news signals
-- One row per news item found for a prospect company. unique(company, url)
-- makes the daily watcher idempotent.
create table if not exists public.prospect_signals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  company_id uuid not null references public.prospect_companies(id) on delete cascade,
  kind text not null default 'news',
  title text not null,
  url text not null,
  source text,
  published_at timestamptz,
  status text not null default 'new' check (status in ('new','used','dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, url)
);
create index if not exists prospect_signals_org_idx on public.prospect_signals(org_id, created_at desc);

alter table public.prospect_signals enable row level security;
drop policy if exists prospect_signals_select on public.prospect_signals;
drop policy if exists prospect_signals_insert on public.prospect_signals;
drop policy if exists prospect_signals_update on public.prospect_signals;
drop policy if exists prospect_signals_delete on public.prospect_signals;
create policy prospect_signals_select on public.prospect_signals for select
  using (org_id = public.current_org() or public.is_platform_admin());
create policy prospect_signals_insert on public.prospect_signals for insert
  with check (org_id = public.current_org());
create policy prospect_signals_update on public.prospect_signals for update
  using (org_id = public.current_org()) with check (org_id = public.current_org());
create policy prospect_signals_delete on public.prospect_signals for delete
  using (org_id = public.current_org());
