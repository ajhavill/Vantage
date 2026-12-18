// Vantage CRM — crm-campaign: the broker API for marketing email.
//
// POST {action, ...} with the signed-in user's token (Authorization: Bearer, or body.token).
//   readiness        what still stands between the firm and sending
//   check_domain     asks Resend whether the sending domain is verified (only with RESEND_API_KEY)
//   segment_preview  {filters}            -> live count + sample for a smart segment being built
//   list_preview     {list_id}            -> count + sample for a list
//   list_ids         {list_id}            -> every contact id on a list (smart lists evaluated now)
//   audience         {campaign_id} or {list_id, only_subscribed} -> who gets it, who is excluded and why
//   preview          {campaign_id} or {blocks, subject, preheader} -> {html, text}, no tracking
//   test_send        {campaign_id}        -> to the signed-in user's own address only
//   approve / unapprove / send_now / schedule {at: "YYYY-MM-DDTHH:MM" firm time} / cancel / resume
//   automation_preview {campaign_id}      -> what a nurture or lease trigger would send in the next 30 days
//
// Nothing here calls Claude. Sending refuses unless the brand kit has a sending domain,
// a From address on it and a mailing address, RESEND_API_KEY is set, and Resend says the
// domain is verified. Assistants may build lists and drafts; approving and sending is for
// brokers and admins.

const sb = require("./_sb");
const M = require("./_email-render");

const J = (o, status) => ({ statusCode: status || 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(o) });
const fail = (msg, status) => J({ ok: false, error: msg }, status || 200);
const enc = encodeURIComponent;

function tokenFrom(event, body) {
  const h = event.headers || {};
  const a = h.authorization || h.Authorization || "";
  const m = /^Bearer\s+(.+)$/i.exec(a);
  return (m && m[1] && m[1] !== "null") ? m[1] : (body && body.token) || null;
}
function sample(people, n) {
  return people.slice(0, n || 10).map((p) => ({ id: p.contact.id, name: p.contact.full_name, email: p.contact.work_email || "", company: p.company && p.company.name || "", title: p.contact.title || "" }));
}
async function getCampaign(orgId, id) {
  if (!sb.isUuid(id)) return null;
  const r = await sb.rest("crm_campaigns?id=eq." + enc(id) + "&org_id=eq." + enc(orgId) + "&select=*&limit=1");
  return r.ok && Array.isArray(r.data) ? r.data[0] || null : null;
}
async function getTemplates(orgId, ids) {
  ids = (ids || []).filter(sb.isUuid);
  if (!ids.length) return [];
  const r = await sb.rest("crm_templates?org_id=eq." + enc(orgId) + "&id=in.(" + ids.join(",") + ")&select=id,name,subject,preheader,blocks");
  const rows = r.ok && Array.isArray(r.data) ? r.data : [];
  return ids.map((id) => rows.filter((t) => t.id === id)[0]).filter(Boolean);
}
async function profileOf(id) {
  if (!sb.isUuid(id)) return null;
  const r = await sb.rest("profiles?id=eq." + enc(id) + "&select=id,full_name,email&limit=1");
  return r.ok && Array.isArray(r.data) ? r.data[0] || null : null;
}
function sampleRecipient(user, prof) {
  const name = (prof && prof.full_name) || "";
  return { first_name: name.split(" ")[0] || "there", last_name: name.split(" ").slice(1).join(" "), full_name: name, company_name: "Sample Company" };
}
function canSend(user) { return user.role !== "assistant"; }

// Domain verified in Resend (the one check that needs the network). Tests stub fetch.
async function domainVerified(settings) {
  const d = await M.resendDomain(process.env.RESEND_API_KEY, settings.sending_domain);
  if (d.status === "verified") return { ok: true };
  return { ok: false, error: d.found ? "The sending domain isn't verified in Resend yet (status: " + (d.status || "unknown") + ")." : (d.error || "The sending domain isn't set up in Resend yet.") };
}

async function automationConfigProblems(orgId, c) {
  const a = c.automation || {};
  const p = [];
  if (c.kind === "nurture") {
    if (!c.list_id && a.company_status !== "nurture") p.push("Pick a list, or choose companies marked Nurture.");
    if (!Array.isArray(a.template_ids) || !a.template_ids.length) p.push("Pick at least one template to rotate.");
  } else if (c.kind === "lease_trigger") {
    const n = parseInt(a.months_before, 10);
    if (!(n >= 1 && n <= 60)) p.push("Choose how many months before the lease ends (1 to 60).");
    if (!sb.isUuid(a.template_id)) p.push("Pick the template to send.");
  }
  const ids = c.kind === "nurture" ? (a.template_ids || []) : [a.template_id];
  const tpls = await getTemplates(orgId, ids);
  if (tpls.length !== ids.filter(sb.isUuid).length) p.push("One of the chosen templates no longer exists.");
  tpls.forEach((t) => {
    M.blockProblems(t.blocks).forEach((x) => p.push('Template "' + t.name + '": ' + x));
    if (!String(t.subject || "").trim()) p.push('Template "' + t.name + '" needs a subject line.');
  });
  return { problems: p, templates: tpls };
}

// Who an automation would email between today and today + horizon days.
async function automationPlan(orgId, c, horizon, settings) {
  const a = c.automation || {};
  const today = M.zoneParts(new Date(), (settings && settings.timezone) || "America/Los_Angeles").date;
  const loaded = await M.loadPeople(sb, orgId);
  const supp = await M.loadSuppressions(sb, orgId);
  const prior = await M.fetchAll(sb, "crm_campaign_recipients?campaign_id=eq." + enc(c.id) + "&select=contact_id,tenancy_id,created_at,status").catch(() => []);
  if (c.kind === "nurture") {
    let people = loaded.people;
    if (c.list_id) { const lp = await M.listPeople(sb, orgId, c.list_id, loaded); people = lp ? lp.people : []; }
    else people = people.filter((p) => p.company && p.company.status === "nurture");
    const aud = M.buildAudience(people, { suppressions: supp, onlySubscribed: !!c.only_subscribed });
    const history = new Map();
    prior.forEach((r) => { if (!r.contact_id) return; if (!history.has(r.contact_id)) history.set(r.contact_id, []); history.get(r.contact_id).push(r); });
    const since = c.approved_at || c.created_at;
    const stops = new Set();
    if (since) {
      const rep = await M.fetchAll(sb, "prospect_touches?org_id=eq." + enc(orgId) + "&direction=eq.inbound&touch_type=eq.email&occurred_at=gte." + enc(since) + "&select=contact_id").catch(() => []);
      rep.forEach((t) => t.contact_id && stops.add(t.contact_id));
    }
    const every = parseInt(a.every_days, 10) || (settings && settings.nurture_every_days) || 91;
    const plan = M.nurturePlan({ people: aud.recipients, history, everyDays: every, templateIds: a.template_ids || [], today, horizonDays: horizon, stops });
    Object.keys(aud.excluded).forEach((k) => { plan.skipped[M.EXCLUDE_LABELS[k]] = aud.excluded[k]; });
    return { today, plan };
  }
  const fired = new Set(prior.map((r) => r.tenancy_id).filter(Boolean));
  const byCo = new Map(); loaded.people.forEach((p) => { const k = p.contact.company_id; if (!byCo.has(k)) byCo.set(k, []); byCo.get(k).push(p); });
  const plan = M.leasePlan({ tenancies: loaded.tenancies, companies: loaded.companies, contactsByCompany: byCo, monthsBefore: a.months_before,
    minSf: a.min_sf, maxSf: a.max_sf, companyRoles: a.company_roles || [], fired, today, horizonDays: horizon,
    audienceOpts: { suppressions: supp, onlySubscribed: !!c.only_subscribed } });
  return { today, plan };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return fail("Use POST.", 405);
  if (!sb.configured()) return fail("The CRM isn't connected to its database.", 503);
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return fail("Bad request.", 400); }
  const user = await sb.brokerFromToken(tokenFrom(event, body));
  if (!user) return fail("Please sign in again.", 401);
  const orgId = user.org_id;
  const action = String(body.action || "");

  try {
    const { settings, firmName } = await M.loadSettings(sb, orgId);
    const s = settings || {};

    if (action === "readiness") {
      const r = M.sendReadiness(s, process.env);
      return J({ ok: true, ready: r.ok, problems: r.problems, has_key: !!process.env.RESEND_API_KEY });
    }
    if (action === "check_domain") {
      if (!process.env.RESEND_API_KEY) return J({ ok: true, status: null, message: "Email sending isn't switched on yet (RESEND_API_KEY isn't set)." });
      if (!s.sending_domain) return J({ ok: true, status: null, message: "Add the sending domain first." });
      const d = await M.resendDomain(process.env.RESEND_API_KEY, s.sending_domain);
      return J({ ok: true, status: d.status, message: d.status === "verified" ? "Verified in Resend." : (d.error || "Resend says: " + (d.status || "not verified yet")) });
    }

    if (action === "segment_preview") {
      const loaded = await M.loadPeople(sb, orgId);
      const filters = M.normalizeFilters(body.filters);
      const people = loaded.people.filter((p) => M.matchPerson(p, filters));
      const aud = M.buildAudience(people, { suppressions: await M.loadSuppressions(sb, orgId) });
      return J({ ok: true, count: people.length, emailable: aud.recipients.length, sample: sample(people, 10), filters });
    }
    if (action === "list_preview" || action === "list_ids") {
      if (!sb.isUuid(body.list_id)) return fail("That list wasn't found.");
      const lp = await M.listPeople(sb, orgId, body.list_id);
      if (!lp) return fail("That list wasn't found.");
      if (action === "list_ids") return J({ ok: true, ids: lp.people.map((p) => p.contact.id) });
      const aud = M.buildAudience(lp.people, { suppressions: await M.loadSuppressions(sb, orgId) });
      return J({ ok: true, count: lp.people.length, emailable: aud.recipients.length, sample: sample(lp.people, 25) });
    }
    if (action === "audience") {
      let listId = body.list_id, only = !!body.only_subscribed;
      if (body.campaign_id) { const c = await getCampaign(orgId, body.campaign_id); if (!c) return fail("That campaign wasn't found."); listId = c.list_id; only = !!c.only_subscribed; }
      if (!sb.isUuid(listId)) return J({ ok: true, count: 0, total: 0, excluded: {}, excludedPeople: [], labels: M.EXCLUDE_LABELS });
      const lp = await M.listPeople(sb, orgId, listId);
      if (!lp) return fail("That list wasn't found.");
      const aud = M.buildAudience(lp.people, { onlySubscribed: only, suppressions: await M.loadSuppressions(sb, orgId) });
      return J({ ok: true, count: aud.recipients.length, total: lp.people.length, excluded: aud.excluded, excludedPeople: aud.excludedPeople, sample: sample(aud.recipients, 10), labels: M.EXCLUDE_LABELS });
    }

    if (action === "preview") {
      let c = { blocks: body.blocks, subject: body.subject, preheader: body.preheader };
      if (body.campaign_id) { c = await getCampaign(orgId, body.campaign_id); if (!c) return fail("That campaign wasn't found."); }
      // the brand kit page previews unsaved colours / address (preview only, never stored or sent)
      const brand = body.brand && typeof body.brand === "object" ? Object.assign({}, s.brand, body.brand) : s.brand;
      const address = typeof body.mailing_address === "string" ? body.mailing_address : s.mailing_address;
      const r = M.renderEmail({ blocks: c.blocks, subject: c.subject, preheader: c.preheader, brand, firmName, mailingAddress: address || "[Mailing address goes here]",
        site: M.siteUrl(), recipient: sampleRecipient(user, await profileOf(user.id)), links: null });
      return J({ ok: true, html: r.html, text: r.text });
    }

    if (action === "test_send") {
      const c = await getCampaign(orgId, body.campaign_id);
      if (!c) return fail("That campaign wasn't found.");
      const rd = M.sendReadiness(s, process.env);
      if (!rd.ok) return fail("Can't send yet: " + rd.problems.join(" "));
      const dv = await domainVerified(s); if (!dv.ok) return fail(dv.error);
      let blocks = c.blocks, subject = c.subject, preheader = c.preheader;
      if (c.kind === "nurture" || c.kind === "lease_trigger") {
        const a = c.automation || {};
        const t = (await getTemplates(orgId, c.kind === "nurture" ? (a.template_ids || []).slice(0, 1) : [a.template_id]))[0];
        if (!t) return fail("Pick a template first.");
        blocks = t.blocks; subject = t.subject; preheader = t.preheader;
      }
      if (!String(subject || "").trim()) return fail("Add a subject line first.");
      // only ever to the signed-in user's own login address
      const to = user.email;
      if (!M.validEmail(to)) return fail("Your login has no email address to send the test to.");
      const prof = await profileOf(user.id);
      const links = M.makeLinks(M.siteUrl(), "test-" + M.newToken().slice(0, 20), M.linkSecret());
      const msg = M.buildMessage({ settings: s, firmName, site: M.siteUrl(), to, subject: "[Test] " + subject, preheader, blocks, recipient: sampleRecipient(user, prof), links, replyTo: user.email, token: "test" });
      const r = await M.resendSend(process.env.RESEND_API_KEY, msg);
      if (!r.ok) return fail("Resend didn't take the test: " + (r.error || r.status));
      return J({ ok: true, message: "Test sent to " + to + "." });
    }

    // ---------------- status changes ----------------
    const c = await getCampaign(orgId, body.campaign_id);
    if (!c) return fail("That campaign wasn't found.");
    const isAuto = c.kind === "nurture" || c.kind === "lease_trigger";
    if (["approve", "unapprove", "send_now", "schedule", "cancel", "resume"].indexOf(action) >= 0 && !canSend(user)) {
      return fail("Only a broker or admin can approve or send marketing email.");
    }

    if (action === "automation_preview") {
      if (!isAuto) return fail("That isn't an automation.");
      const { today, plan } = await automationPlan(orgId, c, 30, s);
      const tpls = await getTemplates(orgId, c.kind === "nurture" ? (c.automation || {}).template_ids : [(c.automation || {}).template_id]);
      const tname = (id) => (tpls.filter((t) => t.id === id)[0] || {}).name || "";
      return J({ ok: true, today, count: plan.due.length, skipped: plan.skipped, rows: plan.due.slice(0, 200).map((d) => ({
        date: d.due, name: d.person.contact.full_name, email: d.person.contact.work_email, company: d.person.company && d.person.company.name,
        template: tname(d.template_id || (c.automation || {}).template_id)
      })) });
    }

    if (action === "approve") {
      if (c.status !== "draft") return fail("Only a draft can be approved.");
      const problems = [];
      let html = null;
      const patch = { status: "approved", approved_by: user.id, approved_at: new Date().toISOString(), last_error: null };
      if (isAuto) {
        const r = await automationConfigProblems(orgId, c);
        problems.push.apply(problems, r.problems);
        // approving an automation approves the templates as they are now
        patch.automation = Object.assign({}, c.automation, { snapshot: r.templates.map((t) => ({ template_id: t.id, name: t.name, subject: t.subject, preheader: t.preheader, blocks: M.cleanBlocks(t.blocks) })) });
        if (r.templates[0]) html = M.renderEmail({ blocks: r.templates[0].blocks, subject: r.templates[0].subject, preheader: r.templates[0].preheader, brand: s.brand, firmName, mailingAddress: s.mailing_address || "", site: M.siteUrl(), recipient: sampleRecipient(user, null), links: null }).html;
      } else {
        if (!String(c.subject || "").trim()) problems.push("Add a subject line.");
        if (!c.list_id) problems.push("Pick who this goes to (a list).");
        M.blockProblems(c.blocks).forEach((x) => problems.push(x));
        patch.blocks = M.cleanBlocks(c.blocks);
        html = M.renderEmail({ blocks: c.blocks, subject: c.subject, preheader: c.preheader, brand: s.brand, firmName, mailingAddress: s.mailing_address || "", site: M.siteUrl(), recipient: sampleRecipient(user, null), links: null }).html;
      }
      if (problems.length) return fail("Not ready to approve: " + problems.join(" "));
      patch.html = html;
      await M.patchCampaign(sb, c.id, patch);
      return J({ ok: true, message: isAuto ? "Approved. It runs on weekday mornings once sending is set up." : "Approved. Send it now or schedule it." });
    }
    if (action === "unapprove") {
      if (["approved", "paused", "scheduled"].indexOf(c.status) < 0) return fail("Only an approved, scheduled or paused campaign can go back to draft.");
      if (!isAuto) {
        const r = await sb.rest("crm_campaign_recipients?campaign_id=eq." + enc(c.id) + "&select=id&limit=1");
        if (r.ok && Array.isArray(r.data) && r.data.length) return fail("Some of this campaign has already gone out, so it can't be edited. Duplicate it instead.");
      }
      await M.patchCampaign(sb, c.id, { status: "draft", approved_by: null, approved_at: null, html: null, scheduled_at: null });
      return J({ ok: true, message: "Back to draft." });
    }
    if (action === "send_now" || action === "schedule") {
      if (isAuto) return fail("Automations send on their own once approved.");
      if (c.status !== "approved") return fail("Approve the campaign first.");
      const rd = M.sendReadiness(s, process.env);
      if (!rd.ok) return fail("Can't send yet: " + rd.problems.join(" "));
      const dv = await domainVerified(s); if (!dv.ok) return fail(dv.error);
      if (action === "schedule") {
        const when = M.zonedToUtc(body.at, s.timezone || "America/Los_Angeles");
        if (!when || isNaN(when)) return fail("Pick a date and time.");
        if (when.getTime() < Date.now() + 5 * 60000) return fail("Pick a time at least 5 minutes from now.");
        await M.patchCampaign(sb, c.id, { status: "scheduled", scheduled_at: when.toISOString() });
        return J({ ok: true, message: "Scheduled.", scheduled_at: when.toISOString() });
      }
      const r = await M.startCampaignSend(sb, orgId, c, process.env);
      return J({ ok: true, message: "Sending to " + r.total + " people." + (r.kicked ? "" : " It will start within 15 minutes."), queued: r.queued, excluded: r.excluded });
    }
    if (action === "cancel") {
      if (c.status === "scheduled") { await M.patchCampaign(sb, c.id, { status: "approved", scheduled_at: null }); return J({ ok: true, message: "Schedule cancelled. It's still approved." }); }
      if (c.status === "sending") { await M.patchCampaign(sb, c.id, { status: "paused" }); return J({ ok: true, message: "Paused. Nobody else will get it until you resume." }); }
      if (isAuto && c.status === "approved") { await M.patchCampaign(sb, c.id, { status: "paused" }); return J({ ok: true, message: "Switched off." }); }
      return fail("There's nothing to cancel.");
    }
    if (action === "resume") {
      if (c.status !== "paused") return fail("Only a paused campaign can be resumed.");
      if (isAuto) { await M.patchCampaign(sb, c.id, { status: "approved" }); return J({ ok: true, message: "Switched back on." }); }
      const rd = M.sendReadiness(s, process.env);
      if (!rd.ok) return fail("Can't send yet: " + rd.problems.join(" "));
      await M.patchCampaign(sb, c.id, { status: "sending" });
      const kicked = await M.kickSender(c.id, process.env);
      return J({ ok: true, message: "Resumed." + (kicked ? "" : " It will continue within 15 minutes.") });
    }
    return fail("Unknown action.");
  } catch (e) {
    if (e && (e.status === 404 || /does not exist|relation|schema cache/i.test(e.message || ""))) return fail("Marketing isn't installed yet: run supabase/crm-marketing.sql.");
    console.error("crm-campaign", action, e);
    return fail((e && e.message) || "Something went wrong.");
  }
};
