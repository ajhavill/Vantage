-- Vantage CRM — marketing email (lists, segments, templates, campaigns, nurture,
-- lease-date triggers, tracking, unsubscribes). Run after crm-core.sql and
-- crm-sequences.sql (see README.md). Safe to re-run.
--
--   crm_lists                 static lists and smart segments (filters jsonb)
--   crm_list_members          who is on a static list
--   crm_templates             saved block layouts ("Save as template")
--   crm_campaigns             newsletters, one-off campaigns, and the two automations
--                             (kind 'nurture' and 'lease_trigger': status 'approved' = on)
--   crm_campaign_recipients   one row per email that will go / went out, with its
--                             private token (unsubscribe, open pixel, click links)
--   crm_email_events          raw open / click / bounce / complaint / unsubscribe log
--   crm_suppressions          addresses the firm never sends marketing to again
--
-- Sending is done ONLY by Netlify functions with the service key, through the
-- security-definer functions at the bottom (claim, mark, track, unsubscribe,
-- bounce). A signed-in user cannot approve or send through the database: the
-- guard trigger keeps status, approval and the sent snapshot out of browser
-- reach, and only drafts can be edited.
--
-- RLS: org-scoped like crm-core.sql. Assistants may use everything here (the
-- functions decide who may approve and send). Clients (org_id NULL) see nothing.

-- ---------------------------------------------------------------- lists
create table if not exists public.crm_lists (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null,
  kind text not null default 'static' check (kind in ('static','smart')),
  filters jsonb not null default '{"match":"all","rules":[]}'::jsonb,   -- smart segments only
  description text,
  owner_id uuid references public.profiles(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_lists_org_idx on public.crm_lists(org_id, name);

create table if not exists public.crm_list_members (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  list_id uuid not null references public.crm_lists(id) on delete cascade,
  contact_id uuid not null references public.prospect_contacts(id) on delete cascade,
  added_at timestamptz not null default now(),
  created_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (list_id, contact_id)
);
create index if not exists crm_list_members_contact_idx on public.crm_list_members(contact_id);

-- ---------------------------------------------------------------- templates
create table if not exists public.crm_templates (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null,
  subject text,
  preheader text,
  blocks jsonb not null default '[]'::jsonb,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- campaigns
create table if not exists public.crm_campaigns (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null,
  kind text not null default 'one_off' check (kind in ('newsletter','one_off','nurture','lease_trigger')),
  status text not null default 'draft'
    check (status in ('draft','approved','scheduled','sending','sent','paused','cancelled')),
  list_id uuid references public.crm_lists(id) on delete set null,
  only_subscribed boolean not null default false,   -- "Only people who signed up"
  subject text,
  preheader text,
  blocks jsonb not null default '[]'::jsonb,
  html text,                       -- what was approved (sample render), kept for the record
  approved_by uuid references public.profiles(id) on delete set null,
  approved_at timestamptz,
  scheduled_at timestamptz,
  sent_at timestamptz,
  stats jsonb not null default '{}'::jsonb,
  -- automations: nurture {list_id|company_status, template_ids[], every_days, snapshot[]}
  --              lease_trigger {months_before, template_id, min_sf, max_sf, company_roles[], snapshot[]}
  automation jsonb not null default '{}'::jsonb,
  sender_id uuid references public.profiles(id) on delete set null,   -- whose signature
  ai_status text not null default 'idle' check (ai_status in ('idle','working','done','error')),
  ai_error text,
  ai_at timestamptz,
  last_error text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_campaigns_org_idx on public.crm_campaigns(org_id, created_at desc);
create index if not exists crm_campaigns_due_idx on public.crm_campaigns(status, scheduled_at);

create table if not exists public.crm_campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  campaign_id uuid not null references public.crm_campaigns(id) on delete cascade,
  contact_id uuid references public.prospect_contacts(id) on delete set null,
  tenancy_id uuid references public.prospect_tenancies(id) on delete set null,
  template_id uuid,                 -- automations: which template this one used
  email text not null,
  -- private per-recipient token (the functions set a 32-byte random one; this is a fallback)
  token text not null unique default (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')),
  -- one email per person per campaign; lease triggers: one per tenancy; nurture: one per round
  dedup_key text not null,
  status text not null default 'queued' check (status in ('queued','sending','sent','failed','skipped')),
  claimed_at timestamptz,
  resend_id text,
  sent_at timestamptz,
  opened_at timestamptz,
  open_count integer not null default 0,
  clicked_at timestamptz,
  click_count integer not null default 0,
  bounced_at timestamptz,
  complained_at timestamptz,
  unsubscribed_at timestamptz,
  error text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, dedup_key)
);
create index if not exists crm_campaign_recipients_queue_idx on public.crm_campaign_recipients(campaign_id, status);
create index if not exists crm_campaign_recipients_contact_idx on public.crm_campaign_recipients(contact_id, created_at desc);
create index if not exists crm_campaign_recipients_resend_idx on public.crm_campaign_recipients(resend_id) where resend_id is not null;

create table if not exists public.crm_email_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  campaign_id uuid references public.crm_campaigns(id) on delete cascade,
  recipient_id uuid references public.crm_campaign_recipients(id) on delete cascade,
  kind text not null check (kind in ('open','click','bounce','complaint','unsubscribe','delivered')),
  url text,
  meta jsonb not null default '{}'::jsonb,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crm_email_events_campaign_idx on public.crm_email_events(campaign_id, kind, created_at desc);

create table if not exists public.crm_suppressions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  email_key text not null check (email_key = lower(trim(email_key)) and email_key <> ''),
  reason text not null default 'manual' check (reason in ('unsubscribed','bounced','complained','manual')),
  note text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, email_key)
);

-- ---------------------------------------------------------------- guard
-- A signed-in user (auth.uid() set) may write drafts only. Status, approval, the
-- approved snapshot, schedule and stats change only through the functions, which
-- use the service key (auth.uid() is null there).
create or replace function public.crm_campaign_guard()
returns trigger language plpgsql as $$
begin
  if auth.uid() is null then return new; end if;
  if tg_op = 'INSERT' then
    new.status := 'draft'; new.html := null; new.approved_by := null; new.approved_at := null;
    new.scheduled_at := null; new.sent_at := null; new.stats := '{}'::jsonb;
    new.ai_status := 'idle'; new.ai_error := null; new.last_error := null;
    return new;
  end if;
  if new.status is distinct from old.status or new.html is distinct from old.html
     or new.approved_by is distinct from old.approved_by or new.approved_at is distinct from old.approved_at
     or new.scheduled_at is distinct from old.scheduled_at or new.sent_at is distinct from old.sent_at
     or new.stats is distinct from old.stats or new.last_error is distinct from old.last_error then
    raise exception 'Use the Approve, Send and Schedule buttons to change a campaign''s status';
  end if;
  if old.status <> 'draft' and (
       new.subject is distinct from old.subject or new.preheader is distinct from old.preheader
    or new.blocks is distinct from old.blocks or new.list_id is distinct from old.list_id
    or new.only_subscribed is distinct from old.only_subscribed or new.automation is distinct from old.automation
    or new.kind is distinct from old.kind or new.sender_id is distinct from old.sender_id) then
    raise exception 'This campaign is approved or sent and can''t be edited. Move it back to draft first.';
  end if;
  return new;
end; $$;
drop trigger if exists crm_campaigns_guard on public.crm_campaigns;
create trigger crm_campaigns_guard before insert or update on public.crm_campaigns
  for each row execute function public.crm_campaign_guard();

-- ---------------------------------------------------------------- RLS + stamps
do $$
declare t text;
begin
  foreach t in array array['crm_lists','crm_list_members','crm_templates','crm_campaigns',
                           'crm_campaign_recipients','crm_email_events','crm_suppressions']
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
  end loop;
  -- browser-editable tables
  foreach t in array array['crm_lists','crm_list_members','crm_templates','crm_campaigns']
  loop
    execute format('create policy %I on public.%I for insert
                    with check (org_id = public.current_org())', t || '_insert', t);
    execute format('create policy %I on public.%I for update
                    using (org_id = public.current_org()) with check (org_id = public.current_org())', t || '_update', t);
    execute format('create policy %I on public.%I for delete
                    using (org_id = public.current_org())', t || '_delete', t);
  end loop;
end $$;
-- only drafts and cancelled campaigns can be deleted: sent ones are the record
drop policy if exists crm_campaigns_delete on public.crm_campaigns;
create policy crm_campaigns_delete on public.crm_campaigns for delete
  using (org_id = public.current_org() and status in ('draft','cancelled'));
-- recipients and events are written only by the functions (service key): read-only here.
-- suppressions: anyone on the team may add one by hand; only an admin may lift one.
create policy crm_suppressions_insert on public.crm_suppressions for insert
  with check (org_id = public.current_org());
create policy crm_suppressions_delete on public.crm_suppressions for delete
  using (org_id = public.current_org() and public.crm_is_admin());

-- ---------------------------------------------------------------- storage (brand kit)
-- PUBLIC bucket: logos and email images must load in anyone's inbox.
-- Path convention: crm-brand/<org_id>/<file>. Public read via the object URL;
-- the firm's team writes only inside its own folder.
insert into storage.buckets (id, name, public)
values ('crm-brand', 'crm-brand', true)
on conflict (id) do nothing;

drop policy if exists crm_brand_objects_rw on storage.objects;
create policy crm_brand_objects_rw on storage.objects
  for all to authenticated
  using (bucket_id = 'crm-brand' and (storage.foldername(name))[1] = public.current_org()::text)
  with check (bucket_id = 'crm-brand' and (storage.foldername(name))[1] = public.current_org()::text);

-- ---------------------------------------------------------------- server-only functions
-- All security definer, callable only with the service key (execute revoked from
-- everyone else at the bottom).

-- Stats for one campaign, recomputed from its recipients and written back.
create or replace function public.crm_campaign_stats(p_campaign uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare s jsonb;
begin
  select jsonb_build_object(
    'recipients', count(*),
    'queued', count(*) filter (where r.status in ('queued','sending')),
    'sent', count(*) filter (where r.status = 'sent'),
    'failed', count(*) filter (where r.status = 'failed'),
    'delivered', count(*) filter (where exists (
        select 1 from public.crm_email_events ev where ev.recipient_id = r.id and ev.kind = 'delivered')),
    'opens', count(*) filter (where r.opened_at is not null),
    'clicks', count(*) filter (where r.clicked_at is not null),
    'unsubscribes', count(*) filter (where r.unsubscribed_at is not null),
    'bounces', count(*) filter (where r.bounced_at is not null),
    'complaints', count(*) filter (where r.complained_at is not null),
    'replies', count(*) filter (where r.sent_at is not null and exists (
        select 1 from public.prospect_touches t
         where t.contact_id = r.contact_id and t.direction = 'inbound' and t.touch_type = 'email'
           and t.occurred_at > r.sent_at and t.occurred_at < r.sent_at + interval '30 days')),
    'updated_at', now())
  into s
  from public.crm_campaign_recipients r where r.campaign_id = p_campaign;
  update public.crm_campaigns set stats = coalesce(stats, '{}'::jsonb) || s where id = p_campaign;
  return s;
end; $$;

-- Claim up to p_limit queued recipients of a campaign for sending. A row moves
-- queued -> sending exactly once (skip locked), so two runs never take the same
-- row. Rows left in 'sending' for 30+ minutes were interrupted mid-send: they are
-- marked failed, never re-sent, because the email may already have gone.
create or replace function public.crm_claim_recipients(p_campaign uuid, p_limit integer)
returns setof public.crm_campaign_recipients language plpgsql security definer set search_path = public as $$
begin
  update public.crm_campaign_recipients
     set status = 'failed', error = 'Interrupted while sending; not retried so nobody gets it twice'
   where campaign_id = p_campaign and status = 'sending' and claimed_at < now() - interval '30 minutes';
  return query
  update public.crm_campaign_recipients r set status = 'sending', claimed_at = now()
   where r.id in (select q.id from public.crm_campaign_recipients q
                   where q.campaign_id = p_campaign and q.status = 'queued'
                   order by q.created_at, q.id
                   limit greatest(1, least(coalesce(p_limit, 100), 100))
                   for update skip locked)
     and r.status = 'queued'
  returning r.*;
end; $$;

-- Record the outcome of a batch: [{id, ok, resend_id, error}]. Sent rows get a
-- 'campaign' entry on the person's timeline (once, by dedup key).
create or replace function public.crm_mark_results(p_campaign uuid, p_rows jsonb)
returns integer language plpgsql security definer set search_path = public as $$
declare x jsonb; n integer := 0; c record; r record;
begin
  select id, org_id, name, subject, kind into c from public.crm_campaigns where id = p_campaign;
  if c.id is null then return 0; end if;
  for x in select * from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) loop
    r := null;
    if coalesce((x->>'ok')::boolean, false) then
      update public.crm_campaign_recipients set status = 'sent', sent_at = now(), resend_id = x->>'resend_id', error = null
       where id = (x->>'id')::uuid and campaign_id = p_campaign and status = 'sending'
      returning * into r;
      if r.id is not null then
        n := n + 1;
        if r.contact_id is not null then
          insert into public.prospect_touches (org_id, company_id, contact_id, tenancy_id, touch_type, direction, occurred_at,
                                               subject, notes, source, meta, dedup_key)
          select r.org_id, pc.company_id, r.contact_id, r.tenancy_id, 'campaign', 'outbound', now(),
                 coalesce(x->>'subject', c.subject), 'Marketing email: ' || c.name, 'campaign',
                 jsonb_build_object('campaign_id', c.id, 'recipient_id', r.id, 'kind', c.kind),
                 'campaign:' || c.id || ':' || r.contact_id ||
                   case when r.dedup_key = r.contact_id::text then '' else ':' || r.dedup_key end
            from public.prospect_contacts pc where pc.id = r.contact_id
          on conflict (org_id, dedup_key) where dedup_key is not null do nothing;
        end if;
      end if;
    elsif coalesce((x->>'requeue')::boolean, false) then
      -- Resend refused the whole batch before accepting anything (rate limit): try again later
      update public.crm_campaign_recipients set status = 'queued', claimed_at = null, error = left(x->>'error', 500)
       where id = (x->>'id')::uuid and campaign_id = p_campaign and status = 'sending';
    elsif coalesce((x->>'skip')::boolean, false) then
      -- opted out between queueing and sending
      update public.crm_campaign_recipients set status = 'skipped', error = left(coalesce(x->>'error', 'Skipped'), 500)
       where id = (x->>'id')::uuid and campaign_id = p_campaign and status = 'sending';
    else
      update public.crm_campaign_recipients set status = 'failed', error = left(coalesce(x->>'error', 'Not sent'), 500)
       where id = (x->>'id')::uuid and campaign_id = p_campaign and status = 'sending';
    end if;
  end loop;
  perform public.crm_campaign_stats(p_campaign);
  return n;
end; $$;

-- Open pixel / click from crm-t. Returns true when the token was known.
create or replace function public.crm_track(p_token text, p_kind text, p_url text default null)
returns boolean language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if p_kind not in ('open','click') or coalesce(p_token, '') = '' then return false; end if;
  select * into r from public.crm_campaign_recipients where token = p_token;
  if r.id is null then return false; end if;
  if p_kind = 'open' then
    update public.crm_campaign_recipients set opened_at = coalesce(opened_at, now()), open_count = open_count + 1 where id = r.id;
  else
    -- a click proves an open too (images are often blocked)
    update public.crm_campaign_recipients set clicked_at = coalesce(clicked_at, now()), click_count = click_count + 1,
           opened_at = coalesce(opened_at, now()) where id = r.id;
  end if;
  insert into public.crm_email_events (org_id, campaign_id, recipient_id, kind, url)
  values (r.org_id, r.campaign_id, r.id, p_kind, left(p_url, 2000));
  if (p_kind = 'open' and r.opened_at is null) or (p_kind = 'click' and r.clicked_at is null) then
    perform public.crm_campaign_stats(r.campaign_id);
  end if;
  return true;
end; $$;

-- One-click / page unsubscribe. Marks the person unsubscribed from marketing (a
-- broker's one-to-one email is not blocked), suppresses the address, logs it.
-- Returns the firm's name for the confirmation page, or null for an unknown token.
create or replace function public.crm_unsubscribe(p_token text)
returns text language plpgsql security definer set search_path = public as $$
declare r record; firm text; pc record;
begin
  if coalesce(p_token, '') = '' then return null; end if;
  select * into r from public.crm_campaign_recipients where token = p_token;
  if r.id is null then return null; end if;
  select name into firm from public.orgs where id = r.org_id;
  update public.crm_campaign_recipients set unsubscribed_at = coalesce(unsubscribed_at, now()) where id = r.id;
  insert into public.crm_suppressions (org_id, email_key, reason, note)
  values (r.org_id, lower(trim(r.email)), 'unsubscribed', 'Unsubscribe link')
  on conflict (org_id, email_key) do nothing;
  if r.contact_id is not null then
    update public.prospect_contacts set marketing_status = 'unsubscribed', unsubscribed_at = coalesce(unsubscribed_at, now())
     where id = r.contact_id and marketing_status <> 'unsubscribed'
    returning id, company_id into pc;
    if pc.id is not null then
      insert into public.prospect_touches (org_id, company_id, contact_id, touch_type, direction, occurred_at, notes, source, meta, dedup_key)
      values (r.org_id, pc.company_id, r.contact_id, 'system', 'inbound', now(),
              'Unsubscribed from marketing email', 'campaign',
              jsonb_build_object('campaign_id', r.campaign_id), 'unsub:' || r.contact_id || ':' || r.campaign_id)
      on conflict (org_id, dedup_key) where dedup_key is not null do nothing;
    end if;
  end if;
  if not exists (select 1 from public.crm_email_events where recipient_id = r.id and kind = 'unsubscribe') then
    insert into public.crm_email_events (org_id, campaign_id, recipient_id, kind) values (r.org_id, r.campaign_id, r.id, 'unsubscribe');
  end if;
  perform public.crm_campaign_stats(r.campaign_id);
  return coalesce(firm, 'the sender');
end; $$;

-- Bounce / complaint from the Resend webhook, matched on Resend's email id.
-- A complaint also stops the person's sequences and skips their waiting emails.
create or replace function public.crm_mail_event(p_resend_id text, p_kind text, p_meta jsonb default '{}'::jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if p_kind not in ('bounce','complaint','delivered') or coalesce(p_resend_id, '') = '' then return false; end if;
  select * into r from public.crm_campaign_recipients where resend_id = p_resend_id limit 1;
  if r.id is null then return false; end if;
  insert into public.crm_email_events (org_id, campaign_id, recipient_id, kind, meta)
  values (r.org_id, r.campaign_id, r.id, p_kind, coalesce(p_meta, '{}'::jsonb));
  if p_kind = 'delivered' then perform public.crm_campaign_stats(r.campaign_id); return true; end if;
  if p_kind = 'bounce' then
    update public.crm_campaign_recipients set bounced_at = coalesce(bounced_at, now()) where id = r.id;
    insert into public.crm_suppressions (org_id, email_key, reason, note)
    values (r.org_id, lower(trim(r.email)), 'bounced', 'Bounced')
    on conflict (org_id, email_key) do nothing;
    if r.contact_id is not null then
      update public.prospect_contacts set email_status = 'bounced',
             marketing_status = case when marketing_status in ('unsubscribed','complained') then marketing_status else 'bounced' end
       where id = r.contact_id;
    end if;
  else
    update public.crm_campaign_recipients set complained_at = coalesce(complained_at, now()) where id = r.id;
    insert into public.crm_suppressions (org_id, email_key, reason, note)
    values (r.org_id, lower(trim(r.email)), 'complained', 'Marked as spam')
    on conflict (org_id, email_key) do update set reason = 'complained';
    if r.contact_id is not null then
      update public.prospect_contacts set marketing_status = 'complained' where id = r.contact_id;
    end if;
    -- a spam complaint ends every sequence for that person (by record or by
    -- address) and nothing already drafted for them goes out
    update public.prospect_enrollments set status = 'stopped', next_touch_date = null, updated_at = now()
     where org_id = r.org_id and status in ('active','paused')
       and contact_id in (select pc.id from public.prospect_contacts pc
                           where pc.org_id = r.org_id and (pc.id = r.contact_id or pc.email_key = lower(trim(r.email))));
    update public.bd_queue set status = 'skipped', error = 'They marked our email as spam', updated_at = now()
     where org_id = r.org_id and status in ('pending','failed') and touch_type = 'email'
       and (lower(trim(coalesce(email, ''))) = lower(trim(r.email))
            or prospect_contact_id in (select pc.id from public.prospect_contacts pc
                                        where pc.org_id = r.org_id and (pc.id = r.contact_id or pc.email_key = lower(trim(r.email)))));
  end if;
  perform public.crm_campaign_stats(r.campaign_id);
  return true;
end; $$;

revoke execute on function public.crm_campaign_stats(uuid) from public, anon, authenticated;
revoke execute on function public.crm_claim_recipients(uuid, integer) from public, anon, authenticated;
revoke execute on function public.crm_mark_results(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.crm_track(text, text, text) from public, anon, authenticated;
revoke execute on function public.crm_unsubscribe(text) from public, anon, authenticated;
revoke execute on function public.crm_mail_event(text, text, jsonb) from public, anon, authenticated;
grant execute on function public.crm_campaign_stats(uuid) to service_role;
grant execute on function public.crm_claim_recipients(uuid, integer) to service_role;
grant execute on function public.crm_mark_results(uuid, jsonb) to service_role;
grant execute on function public.crm_track(text, text, text) to service_role;
grant execute on function public.crm_unsubscribe(text) to service_role;
grant execute on function public.crm_mail_event(text, text, jsonb) to service_role;
