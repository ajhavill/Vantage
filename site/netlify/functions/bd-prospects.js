// Vantage — bd-prospects. The prospect list behind BD → Prospect List, and the
// actions that put people into (or take them out of) the outreach program.
//
// Actions (POST { token, action, ... }):
//   list   — every tenancy from prospect_pipeline plus who is enrolled
//   enroll — { tenancy_ids:[...], per_day? } start outreach for those tenancies.
//            Picks one contact per company (lease decision-maker first, among
//            those the program can actually reach) and spreads start dates so
//            `per_day` people begin each weekday, instead of a few hundred
//            first letters all falling due at once. Someone whose outreach was
//            stopped or ran to the end starts over from step 1.
//   stop   — { enrollment_id } take someone out; their waiting touches are skipped
//   warm   — { enrollment_id, reason, replied } mark warm; replied stops the sequence
//   meeting— { enrollment_id, notes } log a meeting, stop the sequence, draft the follow-up
//   brief  — { tenancy_id } everything on file, for the one-page meeting brief
//   enrich — { tenancy_ids } look up a decision-maker in Lusha (uses credits)
//
// The service key bypasses Row-Level Security, so every query filters org_id.
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.

const sb = require("./_sb");
const bd = require("./_bd");
const warm = require("./_warm");
const firmLib = require("./_firm");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };

// The n-th start slot: `perDay` people per weekday, starting today (or the next
// weekday if today is a weekend).
function startDate(today, index, perDay) {
  let d = new Date(today.getTime());
  let left = Math.floor(index / perDay);
  const weekend = (x) => x.getUTCDay() === 0 || x.getUTCDay() === 6;
  while (weekend(d)) d = bd.addDays(d, 1);
  while (left > 0) { d = bd.addDays(d, 1); if (!weekend(d)) left--; }
  return bd.iso(d);
}

async function list(orgId) {
  const cols = "tenancy_id,company_id,company,company_status,address,city,submarket,suite,classification,confidence,tier," +
    "sf_best,lease_expiration,months_to_expiry,expiry_window,est_commission,outreach_status,last_contact_date,contact_count,lease_dm";
  const [pr, er] = await Promise.all([
    sb.rest("prospect_pipeline?org_id=eq." + orgId + "&select=" + cols + "&order=est_commission.desc.nullslast,company.asc&limit=2000"),
    sb.rest("prospect_enrollments?org_id=eq." + orgId + "&select=id,tenancy_id,company_id,contact_id,status,step,next_touch_date,warm,warm_reason&limit=5000")
  ]);
  if (!pr.ok) {
    return okJSON({ ok: false, missing: pr.status === 404, rows: [], enrollments: [],
      error: pr.status === 404 ? "The prospect tables aren't in the database yet." : "Couldn't read prospects (" + pr.status + ")." });
  }
  return okJSON({ ok: true, rows: pr.data || [], enrollments: er.ok ? (er.data || []) : [], outreach_ready: er.ok });
}

async function enroll(orgId, body) {
  const ids = (Array.isArray(body.tenancy_ids) ? body.tenancy_ids : []).filter((x) => UUID.test(String(x))).slice(0, 500);
  if (!ids.length) return okJSON({ error: "Pick at least one prospect." });
  const perDay = Math.min(100, Math.max(1, parseInt(body.per_day, 10) || 15));

  const tr = await sb.rest("prospect_tenancies?org_id=eq." + orgId + "&id=in.(" + ids.join(",") + ")&select=id,company_id,company:prospect_companies(name,status)");
  if (!tr.ok) return okJSON({ error: "Couldn't read those prospects (" + tr.status + ")." });
  const tenancies = tr.data || [];
  const companyIds = Array.from(new Set(tenancies.map((t) => t.company_id)));
  if (!companyIds.length) return okJSON({ error: "None of those prospects were found." });

  const [cr, er, tpl] = await Promise.all([
    sb.rest("prospect_contacts?org_id=eq." + orgId + "&company_id=in.(" + companyIds.join(",") + ")&select=id,company_id,full_name,is_lease_dm,work_email,mobile_phone,direct_phone,do_not_call,do_not_mail"),
    sb.rest("prospect_enrollments?org_id=eq." + orgId + "&company_id=in.(" + companyIds.join(",") + ")&select=id,contact_id,company_id,status"),
    sb.rest("bd_templates?org_id=eq." + orgId + "&program=eq.10-step&select=id,step,touch_type,subject,body,label,day_offset")
  ]);
  if (!er.ok) return okJSON({ error: er.status === 404 ? "Outreach isn't set up in the database yet (prospect-outreach.sql)." : "Couldn't read enrollments (" + er.status + ")." });
  const steps = bd.stepsFrom(tpl.data || []);
  if (!steps.length) return okJSON({ error: "The outreach program has no steps yet. Add them in the program builder first." });
  // can the program reach this person at all (an email, a call or a letter)?
  const reachable = (c) => !!bd.nextAllowedStep(0, steps, c);
  const byCompany = {};
  (cr.data || []).forEach((c) => { (byCompany[c.company_id] = byCompany[c.company_id] || []).push(c); });
  // A company already in outreach is left alone, unless its outreach was
  // stopped or ran to the end: then it can be started again.
  const taken = {}, restart = {};
  (er.data || []).forEach((e) => {
    if (e.status === "stopped" || e.status === "complete") { if (!taken[e.company_id]) restart[e.company_id] = restart[e.company_id] || e; }
    else { taken[e.company_id] = true; delete restart[e.company_id]; }
  });

  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const rows = [], restarts = [], skipped = [];
  let slot = 0;
  // keep the caller's order: the list is ranked, so the best prospects start first
  const byId = {}; tenancies.forEach((t) => { byId[t.id] = t; });
  ids.forEach((id) => {
    const t = byId[id];
    if (!t) return;
    const name = (t.company && t.company.name) || "Unknown company";
    if (t.company && t.company.status === "do_not_contact") { skipped.push({ company: name, why: "marked do not contact" }); return; }
    if (taken[t.company_id]) { skipped.push({ company: name, why: "already in outreach" }); return; }
    const old = restart[t.company_id];
    if (old) {
      const oc = (byCompany[t.company_id] || []).filter((x) => x.id === old.contact_id)[0];
      if (!oc) { skipped.push({ company: name, why: "no contact on file" }); return; }
      if (!reachable(oc)) { skipped.push({ company: name, why: "no way to reach them (no email, no phone they can be called on, and no mail)" }); return; }
      taken[t.company_id] = true;
      restarts.push({ id: old.id, tenancy_id: t.id, next_touch_date: startDate(today, slot++, perDay) });
      return;
    }
    const people = byCompany[t.company_id] || [];
    if (!people.length) { skipped.push({ company: name, why: "no contact on file" }); return; }
    const c = bd.pickContact(people.filter(reachable));
    if (!c) { skipped.push({ company: name, why: "no way to reach them (no email, no phone they can be called on, and no mail)" }); return; }
    taken[t.company_id] = true;
    rows.push({
      org_id: orgId, contact_id: c.id, company_id: t.company_id, tenancy_id: t.id,
      status: "active", step: 0, next_touch_date: startDate(today, slot++, perDay)
    });
  });

  if (rows.length) {
    const ins = await sb.rest("prospect_enrollments?on_conflict=org_id,contact_id", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(rows)
    });
    if (!ins.ok) return okJSON({ error: "Couldn't start outreach (" + ins.status + "): " + (ins.text || "").slice(0, 160) });
    await sb.rest("prospect_tenancies?org_id=eq." + orgId + "&id=in.(" + rows.map((r) => r.tenancy_id).join(",") + ")&outreach_status=eq.not_started", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: "in_program" })
    });
  }
  // Starting over: back to step 1 with a fresh start date. enrolled_at moves to
  // now, so replies and touches from the earlier run don't count toward this one.
  let restarted = 0;
  for (const r of restarts) {
    const u = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + r.id + "&status=in.(stopped,complete)", {
      method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ status: "active", step: 0, next_touch_date: r.next_touch_date, completed_at: null, enrolled_at: new Date().toISOString(), tenancy_id: r.tenancy_id })
    });
    if (u.ok && Array.isArray(u.data) && u.data.length) {
      restarted++;
      await sb.rest("prospect_tenancies?org_id=eq." + orgId + "&id=eq." + r.tenancy_id, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: "in_program" }) });
    }
  }
  const starts = rows.map((r) => r.next_touch_date).concat(restarts.map((r) => r.next_touch_date)).sort();
  return okJSON({ ok: true, enrolled: rows.length + restarted, restarted: restarted, skipped: skipped, last_start: starts.length ? starts[starts.length - 1] : null });
}

async function stop(orgId, body) {
  const id = String(body.enrollment_id || "");
  if (!UUID.test(id)) return okJSON({ error: "Missing enrollment." });
  const r = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + id, {
    method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify({ status: "stopped", next_touch_date: null })
  });
  if (!r.ok) return okJSON({ error: "Couldn't stop outreach (" + r.status + ")." });
  // failed emails too, so nothing for them can still be sent from Today
  await sb.rest("bd_queue?org_id=eq." + orgId + "&enrollment_id=eq." + id + "&status=in.(pending,failed)", {
    method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "skipped" })
  });
  const tid = Array.isArray(r.data) && r.data[0] && r.data[0].tenancy_id;
  if (tid) {
    await sb.rest("prospect_tenancies?org_id=eq." + orgId + "&id=eq." + tid, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: "stopped" }) });
  }
  return okJSON({ ok: true });
}

// One enrollment with the contact and company the warm logic needs.
async function enrollment(orgId, id) {
  if (!UUID.test(String(id || ""))) return null;
  const r = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + id + "&select=" + encodeURIComponent(warm.ENR_SELECT) + "&limit=1");
  return (r.data && r.data[0]) || null;
}

// Andrew marks someone warm himself (they called back, a referral, a hallway
// conversation). replied=true also stops their sequence.
async function markWarm(orgId, body) {
  const enr = await enrollment(orgId, body.enrollment_id);
  if (!enr) return okJSON({ error: "That person isn't in outreach." });
  const replied = !!body.replied;
  const out = await warm.markWarm(orgId, enr, {
    reason: String(body.reason || (replied ? "Replied" : "Marked warm")).slice(0, 200), pause: replied, source: "manual", key: (replied ? "replied:" : "warm:") + new Date().toISOString().slice(0, 10),
    touch: replied ? { type: "note", direction: "inbound", outcome: "replied", notes: String(body.reason || "") } : null
  });
  return okJSON(out.ok ? { ok: true, queued: out.queued, call: out.call } : { error: out.error });
}

// A meeting happened. The sequence stops, the meeting is logged, and a
// follow-up email is drafted for approval on Today.
async function meeting(orgId, body, userId) {
  const from = await firmLib.sender(orgId, userId);
  const enr = await enrollment(orgId, body.enrollment_id);
  if (!enr) return okJSON({ error: "That person isn't in outreach." });
  const first = (enr.contact && (enr.contact.first_name || String(enr.contact.full_name || "").split(" ")[0])) || "there";
  const co = bd.plainCompanyName(enr.company && enr.company.name) || "your company";
  const notes = String(body.notes || "").trim().slice(0, 2000);
  const out = await warm.markWarm(orgId, enr, {
    reason: "Meeting held", pause: true, status: "meeting", call: false, source: "manual", key: "meeting:" + new Date().toISOString().slice(0, 10), label: "Meeting follow-up",
    email: {
      subject: "Good meeting today — next steps for " + co,
      body: "Hi " + first + ",\n\nThank you for the time today. To recap what we covered:\n\n" +
        (notes ? notes.split(/\n+/).map((l) => "- " + l.trim()).join("\n") : "- [what they told you about the space, timing and what isn't working]") +
        "\n\nNext steps on my side:\n- A market survey of the options that fit " + co + "\n- A read on where your landlord has room to move\n\n" +
        "I'll have both to you by [day]. If anything changes on your end before then, call me directly." + (firmLib.signoff(from) ? "\n\n" + firmLib.signoff(from) : ""),
      signal_note: notes || null
    },
    touch: { type: "meeting", direction: "outbound", outcome: "meeting held", notes: notes }
  });
  if (!out.ok) return okJSON({ error: out.error });
  await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + enr.id, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ meeting_at: new Date().toISOString() }) });
  return okJSON({ ok: true, company: (enr.company && enr.company.name) || null, drafted: out.queued > 0 });
}

// Everything on file about one tenancy, for the one-page meeting brief.
async function brief(orgId, body) {
  const id = String(body.tenancy_id || "");
  if (!UUID.test(id)) return okJSON({ error: "Missing prospect." });
  const pr = await sb.rest("prospect_pipeline?org_id=eq." + orgId + "&tenancy_id=eq." + id + "&select=*&limit=1");
  const p = pr.data && pr.data[0];
  if (!p) return okJSON({ error: "Prospect not found." });
  const [cr, tr, sr, nr, br] = await Promise.all([
    sb.rest("prospect_contacts?org_id=eq." + orgId + "&company_id=eq." + p.company_id + "&select=full_name,title,is_lease_dm,work_email,mobile_phone,direct_phone,linkedin_url,alma_mater,do_not_call&order=is_lease_dm.desc,created_at.asc"),
    sb.rest("prospect_touches?org_id=eq." + orgId + "&company_id=eq." + p.company_id + "&select=touch_type,direction,occurred_at,outcome,notes&order=occurred_at.desc&limit=25"),
    sb.rest("prospect_signals?org_id=eq." + orgId + "&company_id=eq." + p.company_id + "&select=title,url,source,published_at&order=published_at.desc&limit=8"),
    sb.rest("prospect_pipeline?org_id=eq." + orgId + "&building_id=eq." + p.building_id + "&tenancy_id=neq." + id + "&select=company,suite,sf_best,lease_expiration,classification&order=sf_best.desc.nullslast&limit=12"),
    sb.rest("prospect_buildings?org_id=eq." + orgId + "&id=eq." + p.building_id + "&select=address,city,state,zip,submarket,building_class,rba_sf,year_built,floors,pct_leased,vacant_sf,asking_rent,true_owner,recorded_owner,landlord_rep&limit=1")
  ]);
  return okJSON({ ok: true, prospect: p, building: (br.data && br.data[0]) || null, contacts: cr.data || [], touches: tr.data || [],
    signals: sr.ok ? (sr.data || []) : [], neighbors: nr.data || [] });
}

/* ---- contact lookup (Lusha) ----
 * For companies with nobody on file: search Lusha for people at the company,
 * keep the best-ranked decision-maker (see _bd.titleRank), reveal their email
 * and phone, and save them as a prospect contact. Lusha charges credits per
 * search result and per revealed field, so this runs only when asked, for at
 * most 10 companies per call, one person per company.
 * Env: LUSHA_API_KEY (Netlify only). API: docs.lusha.com, v3. */
async function lusha(path, payload) {
  const res = await fetch("https://api.lusha.com/v3/" + path, {
    method: "POST", headers: { api_key: process.env.LUSHA_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify(payload)
  });
  const j = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data: j };
}
function lushaError(r) {
  if (r.status === 401) return "Lusha rejected the API key.";
  if (r.status === 402) return "Lusha is out of credits.";
  if (r.status === 403) return "Lusha says this account can't use its API (v3 not enabled).";
  if (r.status === 429) return "Lusha's rate limit was hit — try again in a minute.";
  return "Lusha error " + r.status + ": " + String((r.data && r.data.message) || "").slice(0, 120);
}
async function enrich(orgId, body) {
  if (!process.env.LUSHA_API_KEY) return okJSON({ error: "Contact lookup isn't connected yet (LUSHA_API_KEY)." });
  const ids = (Array.isArray(body.tenancy_ids) ? body.tenancy_ids : []).filter((x) => UUID.test(String(x))).slice(0, 10);
  if (!ids.length) return okJSON({ error: "Pick at least one company." });
  const tr = await sb.rest("prospect_tenancies?org_id=eq." + orgId + "&id=in.(" + ids.join(",") + ")&select=id,company_id,company:prospect_companies(name,domain,status)");
  const seen = {}, found = [], missed = [];
  let credits = 0;
  // never spend credits on a company that already has someone on file
  const cids = Array.from(new Set((tr.data || []).map((t) => t.company_id)));
  const have = {};
  if (cids.length) {
    const hr = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&company_id=in.(" + cids.join(",") + ")&select=company_id");
    (hr.data || []).forEach((x) => { have[x.company_id] = true; });
  }
  for (const t of (tr.data || [])) {
    if (seen[t.company_id]) continue; seen[t.company_id] = true;
    const name = (t.company && t.company.name) || "";
    if (t.company && t.company.status === "do_not_contact") { missed.push({ company: name, why: "marked do not contact" }); continue; }
    if (have[t.company_id]) { missed.push({ company: name, why: "already has a contact" }); continue; }
    const domain = t.company && t.company.domain;
    const s = await lusha("contacts/prospecting", {
      pagination: { page: 0, size: 25 },
      filters: { companies: { include: domain ? { domains: [domain] } : { names: [name] } } },
      options: { excludeDnc: false }
    });
    if (!s.ok) return okJSON({ error: lushaError(s), found: found, missed: missed, credits: credits });
    credits += (s.data.billing && s.data.billing.creditsCharged) || 0;
    // without a domain, a name search can return another company: keep only exact-name matches
    const want = bd.plainCompanyName(name).toLowerCase();
    const people = (s.data.results || []).filter((x) => x && x.id && !x.error &&
      (domain || bd.plainCompanyName(x.company && x.company.name).toLowerCase() === want));
    people.sort((a, b) => bd.titleRank(b.jobTitle && b.jobTitle.title) - bd.titleRank(a.jobTitle && a.jobTitle.title));
    const best = people[0];
    if (!best || bd.titleRank(best.jobTitle && best.jobTitle.title) < 2) { missed.push({ company: name, why: people.length ? "no decision-maker found" : "no match in Lusha" }); continue; }
    const e = await lusha("contacts/enrich", { ids: [String(best.id)], reveal: ["emails", "phones"] });
    if (!e.ok) return okJSON({ error: lushaError(e), found: found, missed: missed, credits: credits });
    credits += (e.data.billing && e.data.billing.creditsCharged) || 0;
    const c = (e.data.results || [])[0] || {};
    const emails = c.emails || [], phones = c.phones || [];
    const work = emails.filter((x) => x.type === "work")[0] || emails[0];
    // a number on the do-not-call registry is never saved as one to dial
    const callable = phones.filter((x) => x && x.doNotCall !== true);
    const mobile = callable.filter((x) => x.type === "mobile")[0];
    const direct = callable.filter((x) => x.type === "direct" || x.type === "work")[0];
    const full = c.fullName || ((c.firstName || best.firstName || "") + " " + (c.lastName || best.lastName || "")).trim();
    if (!full) { missed.push({ company: name, why: "Lusha returned no name" }); continue; }
    const title = (c.jobTitle && c.jobTitle.title) || (best.jobTitle && best.jobTitle.title) || null;
    const ins = await sb.rest("prospect_contacts", {
      method: "POST", headers: JSON_MIN,
      body: JSON.stringify({
        org_id: orgId, company_id: t.company_id, full_name: full, first_name: c.firstName || best.firstName || null, last_name: c.lastName || best.lastName || null,
        title: title, is_lease_dm: bd.titleRank(title) >= 4, seniority: (c.jobTitle && c.jobTitle.seniority) || null,
        work_email: (work && work.email) || null, email_confidence: (work && work.confidence) || null,
        mobile_phone: (mobile && mobile.number) || null, direct_phone: (direct && direct.number) || null,
        do_not_call: phones.length > 0 && !callable.length,
        linkedin_url: (c.socialLinks && c.socialLinks.linkedin) || null, source: "lusha", ext_ref: "lusha:" + best.id
      })
    });
    if (!ins.ok) { missed.push({ company: name, why: "couldn't save (" + ins.status + ")" }); continue; }
    found.push({ company: name, contact: full, title: title, email: !!(work && work.email), phone: !!(mobile || direct) });
  }
  return okJSON({ ok: true, found: found, missed: missed, credits: credits });
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  // brokerFromToken refuses client logins and deactivated brokers
  const user = await sb.brokerFromToken(body.token);
  if (!user) return { statusCode: 401, body: "unauthorized" };
  const orgId = user.org_id;

  const action = String(body.action || "list");
  if (action === "list") return list(orgId);
  if (action === "enroll") return enroll(orgId, body);
  if (action === "stop") return stop(orgId, body);
  if (action === "warm") return markWarm(orgId, body);
  if (action === "meeting") return meeting(orgId, body, user.id);
  if (action === "brief") return brief(orgId, body);
  if (action === "enrich") return enrich(orgId, body);
  return okJSON({ error: "Unknown action." });
};

exports._startDate = startDate; // for tools/bd-test.js
