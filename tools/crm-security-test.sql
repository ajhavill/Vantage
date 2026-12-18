-- @ !broker cannot take a Gmail send slot
set role authenticated; set app.uid='{B}';
select crm_take_send(gen_random_uuid(), current_date, 50);
-- @ !broker cannot bump the Gmail count
set role authenticated; set app.uid='{B}';
select crm_count_send(gen_random_uuid(), current_date);
-- @ !broker cannot hand a Gmail slot back
set role authenticated; set app.uid='{B}';
select crm_return_send(gen_random_uuid(), current_date);
-- @ !anon cannot take a Gmail send slot
set role anon;
select crm_take_send(gen_random_uuid(), current_date, 50);
-- @ !broker cannot record a mail event
set role authenticated; set app.uid='{B}';
select crm_mail_event('rs-x', 'complaint', '{}'::jsonb);
-- @ seed a person in a sequence with a waiting email, and a campaign send to them
set role authenticated; set app.uid='{B}';
insert into prospect_companies (name) values ('Spam Co');
insert into prospect_contacts (company_id, full_name, work_email) select id, 'Sam Spam', 'Sam@SpamCo.test' from prospect_companies where name='Spam Co';
reset role; set app.uid='';
insert into prospect_enrollments (org_id, contact_id, company_id, program, status, step, next_touch_date)
  select org_id, id, company_id, 'seqA', 'active', 1, current_date from prospect_contacts where email_key='sam@spamco.test';
insert into bd_queue (org_id, prospect_contact_id, enrollment_id, contact_name, email, touch_type, source, step, due_date, subject, body, status, dedup_key)
  select e.org_id, e.contact_id, e.id, 'Sam Spam', 'sam@spamco.test', 'email', 'cadence', 2, current_date, 'Hi', 'Hi Sam', 'pending', 'sec-test-1'
    from prospect_enrollments e join prospect_contacts c on c.id = e.contact_id where c.email_key='sam@spamco.test';
insert into bd_queue (org_id, prospect_contact_id, enrollment_id, contact_name, email, touch_type, source, step, due_date, body, status, dedup_key)
  select e.org_id, e.contact_id, e.id, 'Sam Spam', 'sam@spamco.test', 'call', 'cadence', 3, current_date, 'Ring', 'pending', 'sec-test-2'
    from prospect_enrollments e join prospect_contacts c on c.id = e.contact_id where c.email_key='sam@spamco.test';
insert into crm_campaigns (org_id, name, status) select org_id, 'Dec letter', 'sent' from prospect_contacts where email_key='sam@spamco.test';
insert into crm_campaign_recipients (org_id, campaign_id, contact_id, email, dedup_key, status, resend_id)
  select c.org_id, k.id, c.id, c.work_email, 'r1', 'sent', 'rs-spam-1' from prospect_contacts c, crm_campaigns k where c.email_key='sam@spamco.test' and k.name='Dec letter';
select count(*) as seeded from bd_queue where dedup_key like 'sec-test-%';
-- @ a complaint stops their sequence and skips the waiting email (not the call)
reset role; set app.uid='';
select crm_mail_event('rs-spam-1', 'complaint', '{}'::jsonb) as handled;
do $$ begin
  if (select status from prospect_enrollments e join prospect_contacts c on c.id = e.contact_id where c.email_key='sam@spamco.test') <> 'stopped' then raise exception 'enrollment not stopped'; end if;
  if (select status from bd_queue where dedup_key='sec-test-1') <> 'skipped' then raise exception 'email not skipped'; end if;
  if (select status from bd_queue where dedup_key='sec-test-2') <> 'pending' then raise exception 'call should stay'; end if;
  if (select marketing_status from prospect_contacts where email_key='sam@spamco.test') <> 'complained' then raise exception 'not complained'; end if;
  if not exists (select 1 from crm_suppressions where email_key='sam@spamco.test' and reason='complained') then raise exception 'not suppressed'; end if;
end $$;
select e.status as enrollment, q.status as email from prospect_enrollments e join bd_queue q on q.enrollment_id = e.id where q.dedup_key='sec-test-1';
-- @ changing only a step's attached asset sends an approved sequence back to draft
reset role; set app.uid='';
insert into bd_assets (org_id, name, file_path) select org_id, 'Brochure', 'x/brochure.pdf' from prospect_contacts where email_key='sam@spamco.test';
insert into bd_templates (org_id, program, step, day_offset, touch_type, label, body) select org_id, 'seqAsset', 1, 1, 'mail', 'Letter', 'Hello' from prospect_contacts where email_key='sam@spamco.test';
insert into crm_sequences (org_id, program, name, status) select org_id, 'seqAsset', 'Asset seq', 'approved' from prospect_contacts where email_key='sam@spamco.test' on conflict (org_id, program) do update set status = 'approved';
update crm_sequences set status = 'approved' where program = 'seqAsset';
update bd_templates set asset_id = (select id from bd_assets where name='Brochure') where program = 'seqAsset';
do $$ begin if (select status from crm_sequences where program='seqAsset') <> 'draft' then raise exception 'asset change did not send it back to draft'; end if; end $$;
select status from crm_sequences where program='seqAsset';
-- @ campaign stats count delivered emails
reset role; set app.uid='';
select crm_mail_event('rs-spam-1', 'delivered', '{}'::jsonb);
do $$ begin if ((select stats from crm_campaigns where name='Dec letter') ->> 'delivered')::int <> 1 then raise exception 'delivered not counted'; end if; end $$;
select stats ->> 'delivered' as delivered from crm_campaigns where name='Dec letter';
