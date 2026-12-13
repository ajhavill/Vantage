// Vantage — bd-prospects. The prospect list behind BD → Prospect List, and the
// actions that put people into (or take them out of) the outreach program.
//
// Actions (POST { token, action, ... }):
//   list   — every tenancy from prospect_pipeline plus who is enrolled
//   enroll — { tenancy_ids:[...], per_day? } start outreach for those tenancies.
//            Picks one contact per company (lease decision-maker first) and
//            spreads start dates so `per_day` people begin each weekday,
//            instead of a few hundred first letters all falling due at once.
//   stop   — { enrollment_id } take someone out; their waiting touches are skipped
//
// The service key bypasses Row-Level Security, so every query filters org_id.
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.

const sb = require("./_sb");
const bd = require("./_bd");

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
    sb.rest("prospect_enrollments?org_id=eq." + orgId + "&select=id,tenancy_id,company_id,contact_id,status,step,next_touch_date,warm&limit=5000")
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

  const [cr, er] = await Promise.all([
    sb.rest("prospect_contacts?org_id=eq." + orgId + "&company_id=in.(" + companyIds.join(",") + ")&select=id,company_id,full_name,is_lease_dm,work_email,mobile_phone,direct_phone,do_not_call,do_not_mail"),
    sb.rest("prospect_enrollments?org_id=eq." + orgId + "&company_id=in.(" + companyIds.join(",") + ")&select=contact_id,company_id")
  ]);
  if (!er.ok) return okJSON({ error: er.status === 404 ? "Outreach isn't set up in the database yet (prospect-outreach.sql)." : "Couldn't read enrollments (" + er.status + ")." });
  const byCompany = {};
  (cr.data || []).forEach((c) => { (byCompany[c.company_id] = byCompany[c.company_id] || []).push(c); });
  const taken = {};
  (er.data || []).forEach((e) => { taken[e.company_id] = true; });

  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const rows = [], skipped = [];
  // keep the caller's order: the list is ranked, so the best prospects start first
  const byId = {}; tenancies.forEach((t) => { byId[t.id] = t; });
  ids.forEach((id) => {
    const t = byId[id];
    if (!t) return;
    const name = (t.company && t.company.name) || "Unknown company";
    if (t.company && t.company.status === "do_not_contact") { skipped.push({ company: name, why: "marked do not contact" }); return; }
    if (taken[t.company_id]) { skipped.push({ company: name, why: "already in outreach" }); return; }
    const c = bd.pickContact(byCompany[t.company_id]);
    if (!c) { skipped.push({ company: name, why: "no contact on file" }); return; }
    taken[t.company_id] = true;
    rows.push({
      org_id: orgId, contact_id: c.id, company_id: t.company_id, tenancy_id: t.id,
      status: "active", step: 0, next_touch_date: startDate(today, rows.length, perDay)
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
  return okJSON({ ok: true, enrolled: rows.length, skipped: skipped, last_start: rows.length ? rows[rows.length - 1].next_touch_date : null });
}

async function stop(orgId, body) {
  const id = String(body.enrollment_id || "");
  if (!UUID.test(id)) return okJSON({ error: "Missing enrollment." });
  const r = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + id, {
    method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "stopped", next_touch_date: null })
  });
  if (!r.ok) return okJSON({ error: "Couldn't stop outreach (" + r.status + ")." });
  await sb.rest("bd_queue?org_id=eq." + orgId + "&enrollment_id=eq." + id + "&status=eq.pending", {
    method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "skipped" })
  });
  return okJSON({ ok: true });
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  const user = await sb.userFromToken(body.token);
  if (!user) return { statusCode: 401, body: "unauthorized" };
  const pr = await sb.rest("profiles?id=eq." + user.id + "&select=org_id&limit=1");
  const orgId = pr.data && pr.data[0] && pr.data[0].org_id;
  if (!orgId) return { statusCode: 403, body: "no org" };

  const action = String(body.action || "list");
  if (action === "list") return list(orgId);
  if (action === "enroll") return enroll(orgId, body);
  if (action === "stop") return stop(orgId, body);
  return okJSON({ error: "Unknown action." });
};

exports._startDate = startDate; // for tools/bd-test.js
