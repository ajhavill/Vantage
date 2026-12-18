# Vantage CRM — build brief

Vantage becomes Havill & Co.'s one CRM + email + marketing platform. HubSpot is
retired (it was never really used: nothing is imported from it). This file is the
contract every part of the CRM is built against. Andrew's decisions are final and
are listed at the bottom; do not re-ask them.

## Shape

- Page: `site/public/crm.html` (its own page, like `deals.html`). Shell + router +
  shared helpers in `site/public/assets/crm/core.js`, shared styles in
  `assets/crm/crm.css`. Each area is one file in `assets/crm/` that calls
  `CRM.register(name, {tab, order, parent, visible, render(el, args)})`.
  Routes are hashes: `#company/<id>` renders module `company` with args `[id]`.
  A module with no `tab` but `parent: "companies"` keeps the Companies tab lit.
- Read `core.js` before writing a module: it has `CRM.sb` (supabase-js, signed-in
  user, RLS applies), `CRM.q(promise)` (throws on error), `CRM.api(fn, body)`
  (Netlify function with the user's token), `CRM.me` ({id, role, org_id}),
  `CRM.team`, `CRM.teamName(id)`, `CRM.ownerOptions()`, `CRM.settings`,
  `CRM.isAdmin()`, `CRM.canSeeMoney()`, `CRM.modal`, `CRM.confirm`, `CRM.toast`,
  `CRM.table`, `CRM.seg`, `CRM.badge`, `CRM.empty`, `CRM.formData`, `CRM.logTouch`,
  `CRM.on/emit`, date + money formatters, `CRM.esc`, `CRM.safeUrl`.
  Escape every value you put in HTML with `CRM.esc` (or `CRM.safeUrl` for hrefs).
  Use the `crm-` classes in `crm.css`; module-only CSS goes in a `<style>` the
  module injects once, with its own prefix.
- Server: Netlify functions in `site/netlify/functions` (CommonJS, Node 22,
  plain fetch, `require("./_sb")` for Supabase REST with the service key,
  `sb.brokerFromToken(token)` for broker-only endpoints — it returns null for
  clients and switched-off users and adds `.org_id` and `.role`). Files starting
  `_` are shared helpers. Background functions end in `-background`.
- Scheduled functions: do NOT edit `site/netlify.toml`. Put the wanted schedule
  in a comment at the top of the function (`// schedule: @hourly`) and list it in
  your report; the integrator adds them.
- Database: no migration tool. SQL files run by hand, in `supabase/README.md`
  order. CRM files: `crm-core.sql` (done), `crm-sequences.sql`,
  `crm-marketing.sql`, `crm-forms.sql`. Every file must be safe to run twice
  (`if not exists`, `drop policy if exists`, `on conflict do nothing`).
  Follow the RLS pattern in `crm-core.sql` (org-scoped, `stamp_prospect_row`).
  Secrets (OAuth tokens) go in a table with RLS on and NO policies, read only by
  functions with the service key.

## Data model (crm-core.sql — read it)

- Companies = `prospect_companies` (+ owner_id, role tenant/landlord/partner/other,
  partner_type, website, hiring_note, funding_note, tags, custom, last_activity_at).
- People = `prospect_contacts` (company_id is required; + owner_id, contact_role,
  marketing_status none/subscribed/unsubscribed/bounced/complained, consent_source,
  consent_at, unsubscribed_at, email_status, tags, custom, email_key = lower(work_email)).
- Space + lease = `prospect_tenancies` (+ `prospect_buildings`).
- Timeline = `prospect_touches` (touch_type mail/call/email/linkedin/meeting/note/
  stage/task/campaign/form/system; + subject, body, email_id, meta, source,
  dedup_key unique per org). Inserting one bumps last_activity_at.
- Growth signals = `prospect_signals` (news), plus hiring_note / funding_note.
- `crm_custom_fields`, `crm_relationships`, `crm_stages` (renewals, partners),
  `crm_opportunities` (cards on the Renewals and Referral-partner boards),
  `crm_tasks` (Today list), `crm_settings` (one row per firm), views
  `crm_company_list` and `crm_contact_list`, rpc `crm_team()`,
  `crm_set_role(user, role, active)`, `crm_installed()`.
- Prospecting board = `prospect_tenancies.outreach_status`: not_started,
  in_program, responded, meeting, client, program_complete, stopped.
  Active-deals board = `deals.stage` (needs, touring, evaluating, proposals,
  negotiation, executed, dead) — read-only here, cards link to `deals.html?deal=<id>`.
- Sequences = the existing outreach program machinery: `bd_templates` rows (a
  program = rows sharing `program`), `prospect_enrollments` (one per contact),
  `bd_queue` (drafted touches), engines `bd-cadence.js` / `bd-queue-act.js` /
  `bd-replies.js` / `_bd.js` / `_warm.js`. Build on them; don't fork them.

## Roles

Admin (`org_admin`/`platform_admin`): everything incl. firm settings and roles.
Broker: all companies and people, own deals and commissions. Assistant
(`assistant`): companies, people, tasks, lists, campaigns; never deals,
commissions or pipeline money (`CRM.canSeeMoney()` is false). Every company and
person has an owning broker; only the owner (or an admin) may enroll them in a
sequence.

## Hard rules for tonight's build

1. Nothing may email anyone, call Claude/Anthropic, Resend, Google, Lusha or
   HubSpot during the build or in tests. Stub `fetch` in tests. Never touch the
   live Supabase project or the live site; never print or commit secrets.
2. Everything new is inert until Andrew acts in the morning: tables don't exist
   until he runs the SQL, Gmail isn't connected, the sending domain and mailing
   address are empty, sequences aren't approved, the digest is off. Every
   scheduled function must exit quietly (200, "not set up") when its tables are
   missing or its switch is off. Bulk email must refuse to send without a
   verified sending domain, a mailing address and an unsubscribe link.
3. Existing screens keep working exactly as today until the CRM is installed:
   anything you change in an existing file needs a fallback to the old behavior.
4. CoStar-sourced data (prospect_buildings/tenancies lease facts, market_spaces,
   asking rents) is internal only: never put it in an email, newsletter, landing
   page or any public page.
5. Rent: proposal rounds and lease abstracts are $/SF per MONTH; comps and market
   asking rates are per YEAR. Label units.
6. Plain-English UI copy, short. No jargon like "RLS", "upsert", "payload" on screen.
7. Commit only your own files, staged by explicit path (`git add path`), on your
   own branch. Never `git add -A`/`.`, never push, never touch `main`.
8. Test: `node --check` every JS file you touch; parse-check inline scripts;
   add `tools/crm-<area>.test.js` for logic (plain node, no deps, exit 1 on
   failure); test SQL with the local Postgres harness:
   `node /private/tmp/claude-501/s/130025629653/scratchpad/crmdb/check.mjs <your worktree> <test.sql>`
   (see `core-test.sql` beside it for the format: sections start `-- @ name`,
   `-- @ !name` must fail; `{A}` admin, `{B}` broker, `{S}` assistant, `{C}` client).
   Run all `tools/*test*.js` before you finish.

## Andrew's decisions (Dec 18 2026)

Replace HubSpot (start from scratch, no import). One-to-one + sequence email from
each broker's Google Workspace Gmail (internal OAuth app), untracked; newsletters
and campaigns through Resend on a separate sending domain, open/click tracked,
unsubscribe + mailing address in every one. Approve a sequence or campaign once,
then it runs on schedule and stops on reply; one-off emails need a click. Gmail
cap 50 sequence emails per broker per day; the rest roll to the next business
day. Two-way Gmail sync onto timelines; Google Calendar sync logs meetings with
known contacts (no booking link). Reply: stop the sequence, log it, Claude
summarises + suggests the next step, task on Today. Sequence channels: email,
call, printed mail, LinkedIn reminder tasks (no SMS). Pipelines: Prospecting,
Active deals, Renewals, Referral partners (brokers, lawyers/CPAs, lenders/VCs,
vendors). Renewals entry: 36 months before expiry for 20,000+ SF, 24 for
5,000-20,000, 18 below. Lists: smart segments AND static lists; first list from
Vantage prospects, deal clients and CSV import with column mapping + consent.
Marketing: monthly data-led newsletter drafted by Claude, one-off campaigns,
quarterly nurture, lease-date triggers. Block editor + saved templates + Claude
first draft; separate email brand kit (placeholder now, upload in settings).
Lead capture: newsletter signup form, landing pages, inbound inquiry form.
Reports: outreach activity, pipeline + forecast, campaign results, lease
expirations. Weekday morning digest email (off until switched on). Desktop +
phone-friendly Today. Lusha lookup on click per person. Company fields: space +
lease, growth signals, custom fields. Just Havill & Co. (not licensed out),
under 2,000 marketing contacts.
