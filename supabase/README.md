# Database scripts

There is no migration tool. Each file is run by hand in the Supabase SQL editor
(or with `tools/run-sql.js`). This is the order that installs cleanly on an empty
database, verified on a test Postgres on 2026-12-13.

1. `schema.sql`
2. `dealflow.sql`
3. `dealflow-ai.sql`
4. `deal-detail.sql`
5. `deal-tasks.sql`
6. `RUN-deal-dashboard.sql`
7. `deal-client-link.sql`
8. `deal-events.sql`
9. `deal-emails.sql`
10. `deal-storage.sql`
11. `deal-surveys.sql`
12. `deal-tours.sql`
13. `proposal-details.sql`
14. `proposal-finalize.sql`
15. `client-portal.sql`
16. `market-spaces.sql`
17. `deal-requirements.sql`
18. `report-import-jobs.sql`
19. `brochure-filing.sql`
20. `building-media.sql`
21. `market-reports.sql`
22. `comps.sql`
23. `tenant-intel.sql`
24. `cron-runs.sql`
25. `bd-center.sql`
26. `bd-alert-feeds.sql`
27. `bd-sections.sql`
28. `bd-newsletter.sql`
29. `bd-builder.sql`
30. `bd-assets.sql`
31. `bd-directory.sql`
32. `bd-prospects.sql`
33. `prospecting.sql`
34. `prospect-outreach.sql`
35. `bd-efficiency.sql`
36. `security-hardening.sql`
37. `crm-core.sql`
38. `crm-sequences.sql`
39. `crm-marketing.sql`
40. `crm-forms.sql`
41. `firm-profile.sql` (firm name, website, market and your own sign-off, edited in CRM → Settings)

## Things to know

- **Keep a note of what has been run on the live database.** Nothing records it.
- `bd-efficiency.sql` deletes two call steps from the outreach program. Run it
  once, before anyone is mid-sequence: progress is stored as a position in the
  step list, so removing steps later shifts everyone.
- `bd-assets.sql` re-adds any starter asset you deleted or renamed if run again.
- Supabase sign-ups must stay **disabled** (Authentication > Sign In / Providers).
  A new login that was not invited as a client is treated as a broker of the firm.
- Client survey links and their view history are stored in Netlify Blobs, not in
  this database, so a database backup does not include them.
