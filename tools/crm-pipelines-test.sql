-- @ broker adds a company and a person; owner defaults to them
set role authenticated; set app.uid='{B}';
insert into prospect_companies (name) values ('Acme Corp');
insert into prospect_contacts (company_id, full_name, work_email) select id, 'Jane Doe', ' Jane@Acme.com ' from prospect_companies where name='Acme Corp';
select c.owner_id = '{B}' as owner_ok, p.email_key from prospect_companies c join prospect_contacts p on p.company_id=c.id;
-- @ timeline touch updates last activity
set role authenticated; set app.uid='{B}';
insert into prospect_touches (company_id, contact_id, touch_type, notes) select company_id, id, 'note', 'hi' from prospect_contacts limit 1;
select last_activity_at is not null as stamped from prospect_contacts;
-- @ assistant sees the company list and team
set role authenticated; set app.uid='{S}';
select name, people from crm_company_list; 
-- @ team list
set role authenticated; set app.uid='{B}';
select count(*) from crm_team();
-- @ client sees nothing
set role authenticated; set app.uid='{C}';
select count(*) as n from crm_company_list;
-- @ !broker cannot change settings
set role authenticated; set app.uid='{B}';
do $$ begin update crm_settings set gmail_daily_cap = 99; if not found then raise exception 'no rows'; end if; end $$;
-- @ admin can change settings
set role authenticated; set app.uid='{A}';
update crm_settings set mailing_address='1 Main St' returning mailing_address;
-- @ !broker cannot promote themselves
set role authenticated; set app.uid='{B}';
select crm_set_role('{B}','org_admin');
-- @ admin makes S a broker
set role authenticated; set app.uid='{A}';
select crm_set_role('{S}','broker'); 
-- @ task + opportunity + stage stamp
set role authenticated; set app.uid='{B}';
insert into crm_tasks (title, company_id) select 'Call Jane', id from prospect_companies limit 1;
insert into crm_opportunities (pipeline, stage, title, company_id) select 'renewals','watching','Acme renewal', id from prospect_companies limit 1;
update crm_opportunities set stage='outreach';
update crm_tasks set done = true;
select t.done_at is not null as done_stamped, o.owner_id='{B}' as opp_owner from crm_tasks t, crm_opportunities o;
-- @ installed probe
set role authenticated; set app.uid='{B}';
select crm_installed();
-- @ renewal card insert ignores duplicates via on conflict (what the renewals job sends)
insert into prospect_buildings (org_id, market_id, address) select '00000000-0000-0000-0000-000000000001', id, '1 Test St' from prospect_markets limit 1;
insert into prospect_tenancies (org_id, company_id, building_id, suite, sf_actual, lease_expiration)
  select '00000000-0000-0000-0000-000000000001', c.id, b.id, '100', 8000, current_date + 400 from prospect_companies c, prospect_buildings b limit 1;
insert into crm_opportunities (org_id, pipeline, stage, title, company_id, tenancy_id, source)
  select org_id, 'renewals', 'watching', 'auto', company_id, id, 'auto' from prospect_tenancies on conflict (org_id, pipeline, tenancy_id) do nothing;
insert into crm_opportunities (org_id, pipeline, stage, title, company_id, tenancy_id, source)
  select org_id, 'renewals', 'watching', 'auto', company_id, id, 'auto' from prospect_tenancies on conflict (org_id, pipeline, tenancy_id) do nothing;
select count(*) as auto_cards from crm_opportunities where source='auto';
-- @ manual cards without a tenancy are unlimited
set role authenticated; set app.uid='{B}';
insert into crm_opportunities (pipeline, stage, title, company_id) select 'partners','identified','P1', id from prospect_companies limit 1;
insert into crm_opportunities (pipeline, stage, title, company_id) select 'partners','identified','P2', id from prospect_companies limit 1;
select count(*) from crm_opportunities where pipeline='partners';
-- @ renewal task dedup on conflict
insert into crm_tasks (org_id, title, kind, source, dedup_key) values ('00000000-0000-0000-0000-000000000001','Renewal window opened','follow_up','renewal','renewal:x') on conflict (org_id, dedup_key) do nothing;
insert into crm_tasks (org_id, title, kind, source, dedup_key) values ('00000000-0000-0000-0000-000000000001','Renewal window opened','follow_up','renewal','renewal:x') on conflict (org_id, dedup_key) do nothing;
select count(*) from crm_tasks where dedup_key='renewal:x';
-- @ !duplicate renewal card refused without on conflict
insert into crm_opportunities (org_id, pipeline, stage, title, company_id, tenancy_id, source)
  select org_id, 'renewals', 'watching', 'auto', company_id, id, 'auto' from prospect_tenancies;
-- @ broker moves a stage, logs a stage touch, completes and snoozes a task
set role authenticated; set app.uid='{B}';
update crm_opportunities set stage='engaged' where pipeline='renewals';
insert into prospect_touches (company_id, touch_type, notes, meta) select company_id, 'stage', 'Moved to Engaged on Renewals', '{"pipeline":"renewals","from":"watching","to":"engaged"}' from crm_opportunities where pipeline='renewals';
update crm_tasks set due_date = current_date + 1 where title='Call Jane';
update prospect_tenancies set outreach_status='meeting';
select (select count(*) from prospect_touches where touch_type='stage') as stage_touches, (select outreach_status from prospect_tenancies limit 1) as st;
-- @ assistant can work tasks and opportunities
set role authenticated; set app.uid='{S}';
insert into crm_tasks (title, kind, due_date) values ('Assistant task','call', current_date);
select count(*) from crm_tasks where owner_id='{S}';
