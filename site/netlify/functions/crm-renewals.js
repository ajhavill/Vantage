// schedule: @daily
// Vantage CRM — crm-renewals (Netlify SCHEDULED function, daily).
//
// Drops known tenants into the Renewals pipeline when their lease enters the
// firm's renewal window. The window depends on size (crm_settings.renewal_rules,
// default: 36 months before expiry for 20,000+ SF, 24 for 5,000-20,000, 18 below).
//
// For every firm with a crm_settings row:
//   * tenancies with a lease ending in the future, inside the window, that are not
//     "not at this building", whose company is not do-not-contact
//   * get ONE card on the Renewals board (first open stage, source 'auto'), and the
//     company's owner gets a follow-up task on Today.
// The unique (org_id, pipeline, tenancy_id) index makes it safe to run any number
// of times: an existing card is never moved, changed or deleted.
//
// Inert until the CRM SQL is run: missing tables -> 200 {ok:true, skipped}.
// Sends nothing, calls no outside service. Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.

const sb = require("./_sb");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DEFAULT_RULES = [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }];

function iso(d) { return d.toISOString().slice(0, 10); }
function toDate(s) { const d = new Date(String(s).slice(0, 10) + "T00:00:00Z"); return isNaN(d) ? null : d; }
// add calendar months in UTC, clamping to the month's last day (Jan 31 + 1 -> Feb 28)
function addMonths(d, n) {
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + n, day = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last)));
}
function monYear(s) { const d = toDate(s); return d ? MONTHS[d.getUTCMonth()] + " " + d.getUTCFullYear() : ""; }
function longDate(s) { const d = toDate(s); return d ? MONTHS[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + d.getUTCFullYear() : ""; }

// Clean, sorted (largest min_sf first) rules; falls back to the defaults.
function cleanRules(rules) {
  const r = (Array.isArray(rules) ? rules : [])
    .map((x) => ({ min_sf: Number(x && x.min_sf), months: Number(x && x.months) }))
    .filter((x) => isFinite(x.min_sf) && x.min_sf >= 0 && isFinite(x.months) && x.months > 0)
    .sort((a, b) => b.min_sf - a.min_sf);
  return r.length ? r : DEFAULT_RULES.slice();
}
// months of runway for a tenancy of this size: the first rule whose min_sf <= sf;
// unknown size -> the smallest bracket's rule
function monthsFor(sf, rules) {
  if (sf == null || !isFinite(sf) || sf <= 0) return rules[rules.length - 1].months;
  const hit = rules.find((x) => x.min_sf <= sf);
  return (hit || rules[rules.length - 1]).months;
}

// PURE. Which tenancies enter the Renewals pipeline today, and what their cards say.
//   tenancies: [{id, org_id, company_id, sf_actual, sf_estimated, lease_expiration,
//                market_rent_psf, classification, company:{name,status,owner_id},
//                building:{market_id}}]
//   rules:     crm_settings.renewal_rules
//   today:     Date or 'YYYY-MM-DD'
//   markets:   [{id, market_rent_psf, lease_term_years, commission_pct}]
// Returns [{tenancy_id, company_id, title, lease_expiration, sf, owner_id, est_value, months}]
exports._plan = function (tenancies, rules, today, markets) {
  const t0 = today instanceof Date ? new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) : toDate(today);
  const rs = cleanRules(rules);
  const mk = {}; (markets || []).forEach((m) => { if (m && m.id) mk[m.id] = m; });
  const out = [];
  (tenancies || []).forEach((t) => {
    if (!t || !t.id || !t.company_id) return;
    if (t.classification === "not_at_building") return;
    const co = t.company || {};
    if (co.status === "do_not_contact") return;
    const exp = toDate(t.lease_expiration);
    if (!exp || exp <= t0) return;                         // past or no date
    const sfRaw = t.sf_actual != null ? Number(t.sf_actual) : (t.sf_estimated != null ? Number(t.sf_estimated) : null);
    const sf = sfRaw != null && isFinite(sfRaw) && sfRaw > 0 ? Math.round(sfRaw) : null;
    const months = monthsFor(sf, rs);
    if (exp > addMonths(t0, months)) return;               // not inside the window yet
    const m = mk[t.building && t.building.market_id] || {};
    const rent = t.market_rent_psf != null ? Number(t.market_rent_psf) : (m.market_rent_psf != null ? Number(m.market_rent_psf) : null);
    const term = m.lease_term_years != null ? Number(m.lease_term_years) : 5;
    const pct = m.commission_pct != null ? Number(m.commission_pct) : 4;
    const est = sf && rent && isFinite(rent) ? Math.round(sf * rent * term * pct / 100) : null;
    const name = String(co.name || "Tenant").trim();
    out.push({
      tenancy_id: t.id,
      company_id: t.company_id,
      company_name: name,
      title: name + " renewal (" + monYear(t.lease_expiration) + ")",
      lease_expiration: iso(exp),
      sf: sf,
      owner_id: co.owner_id || null,
      est_value: est,
      months: months
    });
  });
  return out;
};

function missingTable(r) {
  if (!r) return false;
  if (r.status === 404) return true;
  return /does not exist|PGRST205|42P01|schema cache/i.test(String(r.text || ""));
}

// Insert rows with "do nothing" on the given unique columns; return the rows that were
// actually created. Falls back to one row at a time (409 = already there) if the
// bulk insert is refused, e.g. the plain unique index hasn't been created yet.
async function insertNew(table, onConflict, rows) {
  if (!rows.length) return [];
  const created = [];
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const r = await sb.rest(table + "?on_conflict=" + onConflict, {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(chunk)
    });
    if (r.ok) { (Array.isArray(r.data) ? r.data : []).forEach((x) => created.push(x)); continue; }
    for (const row of chunk) {
      const one = await sb.rest(table, {
        method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(row)
      });
      if (one.ok && Array.isArray(one.data) && one.data[0]) created.push(one.data[0]);
      else if (one.status !== 409) throw new Error(table + " insert failed (" + one.status + "): " + String(one.text || "").slice(0, 160));
    }
  }
  return created;
}

// Scheduled runs (Netlify's scheduler posts {next_run}) or a signed-in teammate
// pressing a button ({run:"now", token}). Anyone else is refused.
async function allowed(event) {
  let body = {};
  if (event && event.body) { try { body = JSON.parse(event.body); } catch (e) { body = {}; } }
  if (body.next_run) return "scheduled";
  if (body.run === "now") return (await sb.brokerFromToken(body.token)) ? "manual" : null;
  return null;
}

async function runOrg(settings, todayIso) {
  const org = settings.org_id;
  const rules = cleanRules(settings.renewal_rules);
  const maxMonths = Math.max.apply(null, rules.map((r) => r.months));
  const horizon = iso(addMonths(toDate(todayIso), maxMonths));

  const st = await sb.rest("crm_stages?org_id=eq." + org + "&pipeline=eq.renewals&outcome=is.null&select=key&order=sort_order.asc&limit=1");
  if (!st.ok) throw new Error("stage read failed (" + st.status + ")");
  const stage = st.data && st.data[0] && st.data[0].key;
  if (!stage) return { org: org, skipped: "no open Renewals stage" };

  const sel = "id,org_id,company_id,sf_actual,sf_estimated,lease_expiration,market_rent_psf,classification," +
    "company:prospect_companies(name,status,owner_id),building:prospect_buildings(market_id)";
  const tenancies = [];
  for (let off = 0; off < 20000; off += 1000) {
    const tr = await sb.rest("prospect_tenancies?org_id=eq." + org + "&lease_expiration=gt." + todayIso + "&lease_expiration=lte." + horizon +
      "&classification=neq.not_at_building&select=" + encodeURIComponent(sel) + "&order=lease_expiration.asc&limit=1000&offset=" + off);
    if (!tr.ok) throw new Error("tenancy read failed (" + tr.status + ")");
    const page = Array.isArray(tr.data) ? tr.data : [];
    page.forEach((x) => tenancies.push(x));
    if (page.length < 1000) break;
  }
  const mr = await sb.rest("prospect_markets?org_id=eq." + org + "&select=id,market_rent_psf,lease_term_years,commission_pct");
  const plan = exports._plan(tenancies, rules, todayIso, mr.ok ? mr.data : []);
  if (!plan.length) return { org: org, candidates: 0, created: 0, tasks: 0 };

  // a card with nobody's name on it goes to the firm's first admin
  let fallbackOwner = null;
  if (plan.some((p) => !p.owner_id)) {
    const ar = await sb.rest("profiles?org_id=eq." + org + "&role=in.(org_admin,platform_admin)&active=eq.true&select=id&order=created_at.asc&limit=1");
    fallbackOwner = (ar.ok && ar.data && ar.data[0] && ar.data[0].id) || null;
  }
  const byTenancy = {};
  const cards = plan.map((p) => {
    byTenancy[p.tenancy_id] = p;
    return {
      org_id: org, pipeline: "renewals", stage: stage, source: "auto",
      title: p.title, tenancy_id: p.tenancy_id, company_id: p.company_id,
      lease_expiration: p.lease_expiration, sf: p.sf, owner_id: p.owner_id || fallbackOwner, est_value: p.est_value
    };
  });
  const created = await insertNew("crm_opportunities", "org_id,pipeline,tenancy_id", cards);

  const tasks = created.filter((c) => c.tenancy_id && byTenancy[c.tenancy_id]).map((c) => {
    const p = byTenancy[c.tenancy_id];
    return {
      org_id: org, owner_id: c.owner_id || fallbackOwner,
      title: "Renewal window opened: " + p.company_name + " (lease ends " + longDate(p.lease_expiration) + ")",
      kind: "follow_up", priority: "normal", due_date: todayIso,
      company_id: c.company_id, opportunity_id: c.id, source: "renewal", dedup_key: "renewal:" + c.tenancy_id
    };
  });
  const newTasks = await insertNew("crm_tasks", "org_id,dedup_key", tasks);
  return { org: org, candidates: plan.length, created: created.length, tasks: newTasks.length };
}

exports.handler = async (event) => {
  const who = await allowed(event);
  if (!who) return { statusCode: 401, body: "unauthorized" };
  if (!sb.configured()) return okJSON({ ok: true, skipped: "not set up" });

  const sr = await sb.rest("crm_settings?select=org_id,renewal_rules");
  if (!sr.ok) {
    if (missingTable(sr)) return okJSON({ ok: true, skipped: "CRM not installed" });
    return okJSON({ ok: false, error: "settings read failed (" + sr.status + ")" });
  }
  const todayIso = iso(new Date());
  const results = [];
  for (const s of (sr.data || [])) {
    try { results.push(await runOrg(s, todayIso)); }
    catch (e) {
      if (/\(404\)/.test(String(e.message))) return okJSON({ ok: true, skipped: "CRM not installed" });
      results.push({ org: s.org_id, error: String(e.message || e) });
    }
    const r = results[results.length - 1];
    try {
      await sb.rest("bd_job_runs", { method: "POST", headers: JSON_MIN,
        body: JSON.stringify({ org_id: s.org_id, job: "crm-renewals", ok: !r.error, note: r.error || r.skipped || null,
          counts: { candidates: r.candidates || 0, created: r.created || 0, tasks: r.tasks || 0 } }) });
    } catch (e) { /* best-effort */ }
  }
  // heartbeat: when the job last ran (cron_runs is service-key only)
  try {
    await sb.rest("cron_runs?on_conflict=name", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ name: "crm-renewals", last_run: new Date().toISOString() })
    });
  } catch (e) { /* best-effort */ }
  return okJSON({ ok: results.every((r) => !r.error), by: who, results: results });
};

exports._helpers = { addMonths: addMonths, cleanRules: cleanRules, monthsFor: monthsFor, monYear: monYear };
