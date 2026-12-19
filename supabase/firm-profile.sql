-- Vantage: firm profile + your own details, in one editable place.
-- Run AFTER crm-core.sql. Idempotent.   node tools/run-sql.js supabase/firm-profile.sql
--
-- WHY. The firm name, website and the broker's own name used to be typed into
-- pages, emails and AI instructions all over the code. The firm, its website and
-- even its market can change, so they now live here and every surface reads them:
--   orgs.name                 = the firm's name (already the source for marketing emails)
--   crm_settings.firm_website / firm_phone / firm_market
--   profiles.title / phone    = each person's own sign-off details (full_name already exists)
-- Edited in CRM -> Settings -> Firm profile (admins) and Your details (everyone).

alter table public.crm_settings add column if not exists firm_website text;
alter table public.crm_settings add column if not exists firm_phone text;
alter table public.crm_settings add column if not exists firm_market text;

alter table public.profiles add column if not exists title text;
alter table public.profiles add column if not exists phone text;

-- The firm's name sits on orgs, which only a platform admin may write directly.
-- This lets a firm admin change the firm profile, and nothing else on orgs.
create or replace function public.crm_set_firm_profile(p_name text, p_website text, p_phone text, p_market text)
returns void language plpgsql security definer set search_path = public as $$
declare o uuid := public.current_org();
begin
  if o is null or not public.crm_is_admin() then
    raise exception 'Only an admin can change the firm profile.';
  end if;
  if coalesce(btrim(p_name), '') = '' then
    raise exception 'The firm needs a name.';
  end if;
  update public.orgs set name = left(btrim(p_name), 120) where id = o;
  insert into public.crm_settings (org_id) values (o) on conflict (org_id) do nothing;
  update public.crm_settings
     set firm_website = nullif(left(btrim(coalesce(p_website, '')), 200), ''),
         firm_phone   = nullif(left(btrim(coalesce(p_phone, '')), 40), ''),
         firm_market  = nullif(left(btrim(coalesce(p_market, '')), 80), ''),
         updated_by   = auth.uid(),
         updated_at   = now()
   where org_id = o;
end $$;
revoke all on function public.crm_set_firm_profile(text, text, text, text) from public, anon;
grant execute on function public.crm_set_firm_profile(text, text, text, text) to authenticated;

-- Keep today's market wording until someone changes it.
update public.crm_settings set firm_market = 'Greater Los Angeles' where firm_market is null;

-- Starter emails signed "Andrew Havill" now sign with whoever sends them:
-- {{my_name}} (and {{my_title}}, {{my_phone}}, {{firm}}, {{firm_website}}) are
-- merge fields filled from Your details and Firm profile. Only the exact old
-- sign-off line changes, so edited copy is left alone.
update public.bd_templates
   set body = replace(body, chr(10) || 'Andrew Havill', chr(10) || '{{my_name}}')
 where touch_type = 'email' and body like '%' || chr(10) || 'Andrew Havill%';
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'bd_assets' and column_name = 'body') then
    execute $q$update public.bd_assets set body = replace(body, chr(10) || 'Andrew Havill', chr(10) || '{{my_name}}')
             where body like '%' || chr(10) || 'Andrew Havill%'$q$;
  end if;
end $$;

-- The call-1 voicemail script introduces the caller by name and firm.
update public.bd_templates
   set body = replace(body, 'this is Andrew Havill at Havill & Co.', 'this is {{my_name}}{{firm_at}}.')
 where touch_type = 'call' and body like '%this is Andrew Havill at Havill & Co.%';
