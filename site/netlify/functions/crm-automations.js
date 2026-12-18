// schedule: */15 * * * *
//
// Vantage CRM — crm-automations (scheduled, every 15 minutes).
//   1. Scheduled campaigns whose time has come start sending.
//   2. Campaigns left mid-send (timeout, busy Resend) are picked up again.
//   3. Once each weekday morning (9 AM firm time), the approved automations queue
//      their emails and send them:
//        * Quarterly nurture: each person on the chosen list (or at companies marked
//          Nurture) gets at most one email per cadence (crm_settings.nurture_every_days),
//          rotating through the approved templates; it stops for anyone who replies,
//          enters a sequence, unsubscribes or becomes a client.
//        * Lease-date triggers: the decision maker gets the approved template N months
//          before their lease ends, once per tenancy per trigger.
//
// Exits quietly (200, "not set up") when the tables are missing, and sends nothing
// unless the brand kit is complete, RESEND_API_KEY is set and the domain is verified.
// Uses the same send pipeline and rules as campaigns (crm-campaign-send-background).

const sb = require("./_sb");
const M = require("./_email-render");
const enc = encodeURIComponent;
const quiet = (msg) => ({ statusCode: 200, body: msg });

async function runAutomation(c, settings, firmReady) {
  const orgId = c.org_id, a = c.automation || {};
  const tz = settings.timezone || "America/Los_Angeles";
  const today = M.zoneParts(new Date(), tz).date;
  if (!firmReady.ok) { await M.patchCampaign(sb, c.id, { last_error: "Not sending yet: " + firmReady.problems.join(" ") }); return 0; }
  const loaded = await M.loadPeople(sb, orgId);
  const supp = await M.loadSuppressions(sb, orgId);
  const prior = await M.fetchAll(sb, "crm_campaign_recipients?campaign_id=eq." + enc(c.id) + "&select=contact_id,tenancy_id,created_at");
  let items = [];
  if (c.kind === "nurture") {
    let people = loaded.people;
    if (c.list_id) { const lp = await M.listPeople(sb, orgId, c.list_id, loaded); people = lp ? lp.people : []; }
    else people = people.filter((p) => p.company && p.company.status === "nurture");
    const aud = M.buildAudience(people, { suppressions: supp, onlySubscribed: !!c.only_subscribed });
    const history = new Map();
    prior.forEach((r) => { if (!r.contact_id) return; if (!history.has(r.contact_id)) history.set(r.contact_id, []); history.get(r.contact_id).push(r); });
    const stops = new Set();
    const rep = await M.fetchAll(sb, "prospect_touches?org_id=eq." + enc(orgId) + "&direction=eq.inbound&touch_type=eq.email&occurred_at=gte." + enc(c.approved_at || c.created_at) + "&select=contact_id").catch(() => []);
    rep.forEach((t) => t.contact_id && stops.add(t.contact_id));
    const snapIds = (a.snapshot || []).map((x) => x.template_id);
    const plan = M.nurturePlan({ people: aud.recipients, history, everyDays: parseInt(a.every_days, 10) || settings.nurture_every_days || 91,
      templateIds: snapIds.length ? snapIds : a.template_ids, today, horizonDays: 0, stops });
    items = plan.due.map((d) => ({ contact_id: d.person.contact.id, email: d.person.contact.work_email, dedup_key: d.dedup_key, template_id: d.template_id }));
  } else {
    const fired = new Set(prior.map((r) => r.tenancy_id).filter(Boolean));
    const byCo = new Map(); loaded.people.forEach((p) => { const k = p.contact.company_id; if (!byCo.has(k)) byCo.set(k, []); byCo.get(k).push(p); });
    const plan = M.leasePlan({ tenancies: loaded.tenancies, companies: loaded.companies, contactsByCompany: byCo, monthsBefore: a.months_before,
      minSf: a.min_sf, maxSf: a.max_sf, companyRoles: a.company_roles || [], fired, today, horizonDays: 0,
      audienceOpts: { suppressions: supp, onlySubscribed: !!c.only_subscribed } });
    const tid = ((a.snapshot || [])[0] || {}).template_id || a.template_id;
    items = plan.due.map((d) => ({ contact_id: d.person.contact.id, tenancy_id: d.tenancy.id, email: d.person.contact.work_email, dedup_key: d.dedup_key, template_id: tid }));
  }
  if (!items.length) return 0;
  const n = await M.queueRecipients(sb, orgId, c.id, items);
  if (n) await M.kickSender(c.id);
  return n;
}

exports.runAutomation = runAutomation;
exports.handler = async () => {
  if (!sb.configured()) return quiet("not set up");
  const cr = await sb.rest("crm_campaigns?status=in.(scheduled,sending,approved)&select=*");
  if (!cr.ok || !Array.isArray(cr.data)) return quiet("not set up");
  const now = new Date();
  const settingsByOrg = new Map();
  const getSettings = async (orgId) => {
    if (!settingsByOrg.has(orgId)) settingsByOrg.set(orgId, await M.loadSettings(sb, orgId));
    return settingsByOrg.get(orgId);
  };
  const domainOk = new Map();
  const ready = async (orgId, s) => {
    const r = M.sendReadiness(s, process.env);
    if (!r.ok) return r;
    if (!domainOk.has(orgId)) { const d = await M.resendDomain(process.env.RESEND_API_KEY, s.sending_domain); domainOk.set(orgId, d.status === "verified"); }
    return domainOk.get(orgId) ? r : { ok: false, problems: ["The sending domain isn't verified in Resend yet."] };
  };
  const log = [];
  for (const c of cr.data) {
    try {
      const { settings } = await getSettings(c.org_id);
      const s = settings || {};
      if (c.status === "scheduled") {
        if (!c.scheduled_at || new Date(c.scheduled_at) > now) continue;
        const r = await ready(c.org_id, s);
        if (!r.ok) { await M.patchCampaign(sb, c.id, { last_error: "Couldn't send at the scheduled time: " + r.problems.join(" ") }); continue; }
        const out = await M.startCampaignSend(sb, c.org_id, c, process.env);
        log.push(c.id + " started " + out.total);
      } else if (c.status === "sending") {
        const left = await sb.rest("crm_campaign_recipients?campaign_id=eq." + enc(c.id) + "&status=eq.queued&select=id&limit=1");
        if (left.ok && Array.isArray(left.data) && left.data.length) { await M.kickSender(c.id); log.push(c.id + " resumed"); }
        else await M.kickSender(c.id);   // lets the sender mark it sent
      } else if ((c.kind === "nurture" || c.kind === "lease_trigger") && M.automationHour(now, s.timezone, 9)) {
        const n = await runAutomation(c, s, await ready(c.org_id, s));
        log.push(c.id + " queued " + n);
        // anything queued earlier but not yet sent (busy Resend) goes now too
        if (!n) {
          const left = await sb.rest("crm_campaign_recipients?campaign_id=eq." + enc(c.id) + "&status=eq.queued&select=id&limit=1");
          if (left.ok && Array.isArray(left.data) && left.data.length) await M.kickSender(c.id);
        }
      }
    } catch (e) {
      console.error("crm-automations", c.id, e);
      try { await M.patchCampaign(sb, c.id, { last_error: String(e.message || e).slice(0, 300) }); } catch (x) { /* ignore */ }
    }
  }
  return { statusCode: 200, body: log.join("\n") || "nothing due" };
};
