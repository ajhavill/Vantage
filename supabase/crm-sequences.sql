-- Vantage CRM — sequences, connected Gmail + Calendar, send caps.
-- Run AFTER crm-core.sql (see README.md). Safe to run twice.
--
-- WHAT THIS IS. A sequence is the existing outreach program machinery:
--   bd_templates rows sharing `program`  = the steps
--   prospect_enrollments                 = who is in it (one row per person)
--   bd_queue                             = drafted touches (Today)
-- This file adds what the CRM needs on top:
--   crm_sequences        one row per program: name, approval state. Approve once
--                        and its emails go out on their own (crm-autosend), from
--                        the person's owner's Gmail, weekdays 8-6, up to the
--                        firm's daily cap. Any step change sends it back to draft.
--   crm_mailboxes        each teammate's connected Google account (address, sync
--                        state). Written only by server functions.
--   crm_mailbox_secrets  the encrypted Google refresh token. RLS on and NO
--                        policies: only server functions (service key) read it.
--   crm_send_counts      Gmail sends per mailbox per day, for the daily cap.
--   crm_sequence_counts  view: people per program and status, for the list.
--
-- Nothing here sends anything. Until a sequence is approved and a Gmail account
-- is connected, every new function exits quietly.

-- ---------------------------------------------------------------- LinkedIn steps
-- A sequence step can be a LinkedIn reminder (never automatic: it lands on Today).
alter table public.bd_templates drop constraint if exists bd_templates_touch_type_check;
alter table public.bd_templates add constraint bd_templates_touch_type_check
  check (touch_type in ('email','call','mail','linkedin'));
alter table public.bd_queue drop constraint if exists bd_queue_touch_type_check;
alter table public.bd_queue add constraint bd_queue_touch_type_check
  check (touch_type in ('email','call','mail','linkedin'));
create index if not exists bd_templates_program_idx on public.bd_templates(org_id, program);
create index if not exists prospect_enrollments_program_idx on public.prospect_enrollments(org_id, program, status);

-- ---------------------------------------------------------------- sequences
create table if not exists public.crm_sequences (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  program text not null check (program ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$'),  -- = bd_templates.program
  name text not null,
  description text,
  status text not null default 'draft' check (status in ('draft','approved','paused')),
  approved_by uuid references public.profiles(id) on delete set null,
  approved_at timestamptz,
  approved_hash text,             -- fingerprint of the steps when approved (see _bd.stepsHash)
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, program)
);

-- Approving is done by a server function (it checks who may approve and
-- fingerprints the steps). From the browser a sequence can be created, renamed,
-- paused or set back to draft, never approved, and its approval stamp can't be
-- edited.
create or replace function public.crm_sequences_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;   -- server functions (service key)
  if tg_op = 'INSERT' then
    if new.status = 'approved' then raise exception 'A sequence is approved with the Approve button'; end if;
    new.approved_by := null; new.approved_at := null; new.approved_hash := null;
    new.created_by := auth.uid();
  else
    if new.status = 'approved' and old.status <> 'approved' then
      raise exception 'A sequence is approved with the Approve button';
    end if;
    new.approved_by := old.approved_by; new.approved_at := old.approved_at; new.approved_hash := old.approved_hash;
    new.created_by := old.created_by; new.program := old.program; new.org_id := old.org_id;
  end if;
  return new;
end; $$;
drop trigger if exists crm_sequences_guard on public.crm_sequences;
create trigger crm_sequences_guard before insert or update on public.crm_sequences
  for each row execute function public.crm_sequences_guard();

-- the program every firm already has (inserted with no signed-in user, so the
-- guard above lets it through as written)
insert into public.crm_sequences (org_id, program, name, description, status)
select o.id, '10-step', 'Cold outreach (10-step)', 'The original letter, call and email program.', 'draft'
from public.orgs o
where exists (select 1 from public.bd_templates t where t.org_id = o.id and t.program = '10-step')
on conflict (org_id, program) do nothing;

-- Any change to an approved sequence's steps sends it back to draft: it keeps
-- running only after someone approves the new version.
create or replace function public.crm_steps_changed()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE'
     and new.program is not distinct from old.program
     and new.day_offset is not distinct from old.day_offset
     and new.touch_type is not distinct from old.touch_type
     and new.label is not distinct from old.label
     and new.subject is not distinct from old.subject
     and new.body is not distinct from old.body
     and new.attachment_path is not distinct from old.attachment_path
     -- the attached collateral is part of the approved fingerprint (_bd.stepsHash);
     -- read through jsonb so this still works where bd-assets.sql isn't installed
     and (to_jsonb(new) -> 'asset_id') is not distinct from (to_jsonb(old) -> 'asset_id') then
    return null;
  end if;
  if tg_op in ('UPDATE','DELETE') then
    update public.crm_sequences set status = 'draft'
     where org_id = old.org_id and program = old.program and status = 'approved';
  end if;
  if tg_op in ('UPDATE','INSERT') then
    update public.crm_sequences set status = 'draft'
     where org_id = new.org_id and program = new.program and status = 'approved';
  end if;
  return null;
end; $$;
drop trigger if exists bd_templates_seq_draft on public.bd_templates;
create trigger bd_templates_seq_draft after insert or update or delete on public.bd_templates
  for each row execute function public.crm_steps_changed();

-- ---------------------------------------------------------------- mailboxes
create table if not exists public.crm_mailboxes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  owner_id uuid not null unique references public.profiles(id) on delete cascade,
  provider text not null default 'google' check (provider in ('google')),
  address text,
  status text not null default 'connected' check (status in ('connected','error','disconnected')),
  scopes text,
  gmail_history_id text,          -- where the next Gmail sync starts
  calendar_synced_at timestamptz,
  last_sync_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_mailboxes_org_idx on public.crm_mailboxes(org_id, status);

create table if not exists public.crm_mailbox_secrets (
  mailbox_id uuid primary key references public.crm_mailboxes(id) on delete cascade,
  refresh_token_enc text not null,   -- AES-256-GCM, key in the CRM_TOKEN_KEY env var
  updated_at timestamptz not null default now()
);

create table if not exists public.crm_send_counts (
  mailbox_id uuid not null references public.crm_mailboxes(id) on delete cascade,
  day date not null,
  sent integer not null default 0,
  primary key (mailbox_id, day)
);

alter table public.crm_mailboxes enable row level security;
alter table public.crm_mailbox_secrets enable row level security;
alter table public.crm_send_counts enable row level security;
-- secrets: no policies at all, and no table rights for signed-in users either
revoke all on public.crm_mailbox_secrets from anon, authenticated;

drop policy if exists crm_mailboxes_select on public.crm_mailboxes;
create policy crm_mailboxes_select on public.crm_mailboxes for select
  using (owner_id = auth.uid() or (org_id = public.current_org() and public.crm_is_admin()));
drop policy if exists crm_send_counts_select on public.crm_send_counts;
create policy crm_send_counts_select on public.crm_send_counts for select
  using (exists (select 1 from public.crm_mailboxes m where m.id = mailbox_id
                 and (m.owner_id = auth.uid() or (m.org_id = public.current_org() and public.crm_is_admin()))));

-- Take one send from today's allowance in one statement, so two runs can't both
-- take the last one. true = go ahead and send; false = the cap is reached.
create or replace function public.crm_take_send(p_mailbox uuid, p_day date, p_cap integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  insert into public.crm_send_counts as c (mailbox_id, day, sent) values (p_mailbox, p_day, 1)
  on conflict (mailbox_id, day) do update set sent = c.sent + 1 where c.sent < p_cap
  returning c.sent into n;
  return n is not null and n <= p_cap;
end; $$;
-- count a send that doesn't need the allowance (a one-off email a person clicked Send on)
create or replace function public.crm_count_send(p_mailbox uuid, p_day date)
returns void language sql security definer set search_path = public as $$
  insert into public.crm_send_counts as c (mailbox_id, day, sent) values (p_mailbox, p_day, 1)
  on conflict (mailbox_id, day) do update set sent = c.sent + 1;
$$;
-- give a send back when it didn't go out
create or replace function public.crm_return_send(p_mailbox uuid, p_day date)
returns void language sql security definer set search_path = public as $$
  update public.crm_send_counts set sent = greatest(sent - 1, 0) where mailbox_id = p_mailbox and day = p_day;
$$;
-- Server-only: Supabase grants execute on new functions to anon and
-- authenticated by default, so revoke from them by name (not just public).
-- (crm_sequences_guard / crm_steps_changed are trigger functions: they can't be
-- called directly.)
revoke all on function public.crm_take_send(uuid, date, integer) from public, anon, authenticated;
revoke all on function public.crm_count_send(uuid, date) from public, anon, authenticated;
revoke all on function public.crm_return_send(uuid, date) from public, anon, authenticated;
grant execute on function public.crm_take_send(uuid, date, integer) to service_role;
grant execute on function public.crm_count_send(uuid, date) to service_role;
grant execute on function public.crm_return_send(uuid, date) to service_role;

-- ---------------------------------------------------------------- RLS + stamps
alter table public.crm_sequences enable row level security;
drop trigger if exists crm_sequences_stamp on public.crm_sequences;
create trigger crm_sequences_stamp before insert or update on public.crm_sequences
  for each row execute function public.stamp_prospect_row();
drop policy if exists crm_sequences_select on public.crm_sequences;
drop policy if exists crm_sequences_insert on public.crm_sequences;
drop policy if exists crm_sequences_update on public.crm_sequences;
drop policy if exists crm_sequences_delete on public.crm_sequences;
create policy crm_sequences_select on public.crm_sequences for select
  using (org_id = public.current_org() or public.is_platform_admin());
create policy crm_sequences_insert on public.crm_sequences for insert
  with check (org_id = public.current_org());
create policy crm_sequences_update on public.crm_sequences for update
  using (org_id = public.current_org()) with check (org_id = public.current_org());
create policy crm_sequences_delete on public.crm_sequences for delete
  using (org_id = public.current_org() and public.crm_is_admin());

-- ---------------------------------------------------------------- counts view
-- People per program and status (security_invoker keeps the enrollments' RLS).
create or replace view public.crm_sequence_counts with (security_invoker = true) as
select e.org_id, e.program, e.status, count(*)::integer as people
from public.prospect_enrollments e
group by e.org_id, e.program, e.status;
grant select on public.crm_sequence_counts to authenticated;
