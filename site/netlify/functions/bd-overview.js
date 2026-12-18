// Vantage — bd-overview. One POST = everything the BD Command Center renders:
//   * queue    — pending touches (the morning queue) + recent activity
//   * funnel   — live HubSpot contact counts per marketing_program_status option
//   * health   — last run of each automation job (bd_job_runs) + data-freshness
//                probes (market_spaces ingest, tenant_companies sync)
//   * config   — which integrations are wired (HubSpot / Resend / Anthropic),
//                so the system map can show honest green/amber/gray states
//
// Read-only aggregation; auth is a broker Supabase token (same pattern as the
// deal-* functions). HubSpot funnel counts are best-effort — if the token is
// missing or a search fails, the UI shows the section as "not connected".
//
// Once the Vantage CRM is installed (rpc crm_installed answers), HubSpot is
// retired here: no HubSpot call is made, funnel comes back {retired:true}, and
// config.crm is true so the BD screens point at the CRM instead.
//
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY; optional HUBSPOT_PRIVATE_APP_TOKEN,
// RESEND_API_KEY, ANTHROPIC_API_KEY (reported in config flags only).

const sb = require("./_sb");
const hub = require("./_hubspot");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });

// Read every row of a PostgREST query, a page at a time: the server caps one
// response at max-rows (1000 by default) whatever `limit` asks for, and says
// nothing about the rest. `path` must carry an order so pages don't overlap.
async function readAll(path) {
  const all = [];
  for (let page = 0; page < 100; page++) {
    const r = await sb.rest(path + "&limit=1000&offset=" + (page * 1000));
    if (!r.ok) return { ok: false, status: r.status, data: all };
    const got = Array.isArray(r.data) ? r.data : [];
    all.push.apply(all, got);
    if (got.length < 1000) break;
  }
  return { ok: true, data: all };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// One HubSpot count. Its search API allows a few requests a second: the
// searches are spaced out, and a rate-limited one is retried once. null = the
// count couldn't be read (never shown as a real 0).
async function hsCount(filter) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await pause(attempt ? 1100 : 250);
    const r = await hub.hs("/crm/v3/objects/contacts/search", {
      method: "POST",
      body: JSON.stringify({ filterGroups: [{ filters: [filter] }], limit: 1, properties: ["email"] })
    });
    if (r.ok && r.data && typeof r.data.total === "number") return r.data.total;
    if (r.status !== 429) return null;
  }
  return null;
}

async function hubspotFunnel() {
  if (!hub.configured()) return { connected: false, options: [] };
  const def = await hub.hs("/crm/v3/properties/contacts/marketing_program_status");
  if (!def.ok || !def.data || !Array.isArray(def.data.options)) return { connected: true, options: [], error: "status property unreadable" };

  const options = [];
  let missed = 0;
  for (const o of def.data.options) {
    const count = await hsCount({ propertyName: "marketing_program_status", operator: "EQ", value: o.value });
    if (count == null) missed++;
    options.push({ value: o.value, label: o.label, count: count });
  }
  // due now (today or overdue)
  const dueNow = await hsCount({ propertyName: "next_touch_date", operator: "LTE", value: String(Date.now()) });
  if (dueNow == null) missed++;
  const out = { connected: true, options: options, dueNow: dueNow };
  if (missed) out.error = missed + " HubSpot count" + (missed === 1 ? "" : "s") + " couldn't be read — the numbers shown are incomplete";
  return out;
}

// The CRM tables exist once crm-core.sql has run.
async function crmInstalled() {
  try {
    const r = await sb.rest("rpc/crm_installed", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return !!(r.ok && r.data);
  } catch (e) { return false; }
}

// Who is in the outreach program on Vantage's own prospect roster, by status.
// enabled=false means the outreach table isn't in this database yet.
const ENROLL_LABELS = [["active", "In outreach"], ["responded", "Responded"], ["meeting", "Meeting set"],
  ["client", "Client"], ["paused", "Paused"], ["complete", "Finished, no reply"], ["stopped", "Stopped"]];
// dueNow counts people due a touch that isn't drafted yet: someone whose touch
// is already waiting on Today is counted there, not twice.
async function prospectProgram(orgId, drafted) {
  const r = await readAll("prospect_enrollments?org_id=eq." + orgId + "&select=id,status,next_touch_date,warm&order=id.asc");
  if (!r.ok) return { enabled: false, total: 0, dueNow: 0, warm: 0, options: [] };
  const rows = r.data || [];
  const today = new Date().toISOString().slice(0, 10);
  const by = {};
  rows.forEach((e) => { by[e.status] = (by[e.status] || 0) + 1; });
  return {
    enabled: true,
    total: rows.length,
    dueNow: rows.filter((e) => e.status === "active" && e.next_touch_date && String(e.next_touch_date).slice(0, 10) <= today && !drafted[e.id]).length,
    warm: rows.filter((e) => e.warm).length,
    options: ENROLL_LABELS.map(([value, label]) => ({ value: value, label: label, count: by[value] || 0 }))
  };
}

// Latest row per job from bd_job_runs.
async function jobHealth(orgId) {
  const r = await sb.rest("bd_job_runs?org_id=eq." + orgId + "&select=job,ok,note,counts,ran_at&order=ran_at.desc&limit=300");
  const latest = {};
  (r.data || []).forEach((row) => { if (!latest[row.job]) latest[row.job] = row; });
  return latest;
}

// Freshness probes on sibling systems (best-effort; tables may not exist yet).
async function probe(path, field) {
  try {
    const r = await sb.rest(path);
    const v = r.ok && r.data && r.data[0] && r.data[0][field];
    return v || null;
  } catch (e) { return null; }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }

  // brokerFromToken refuses client logins and deactivated brokers
  const user = await sb.brokerFromToken(body.token);
  if (!user) return { statusCode: 401, body: "unauthorized" };
  const orgId = user.org_id;

  // Everything waiting on Today, lightly: the list below is capped at 100 rows,
  // but the counts must cover all of it.
  const openR = await readAll("bd_queue?org_id=eq." + orgId + "&status=in.(pending,failed)&select=id,enrollment_id,source,due_date&order=id.asc");
  const open = openR.data || [];
  const drafted = {}, byDue = {};
  open.forEach((x) => {
    if (x.enrollment_id && x.source === "cadence") drafted[x.enrollment_id] = true;
    const k = String(x.due_date || "").slice(0, 10); byDue[k] = (byDue[k] || 0) + 1;
  });

  const crm = await crmInstalled();
  const [queueR, actR, runs, funnel, spacesFresh, companiesFresh, prospects] = await Promise.all([
    sb.rest("bd_queue?org_id=eq." + orgId + "&status=in.(pending,failed)&select=*&order=due_date.asc,created_at.asc&limit=100"),
    sb.rest("bd_queue?org_id=eq." + orgId + "&status=in.(sent,done,skipped)&select=id,contact_name,company_name,touch_type,step,step_label,status,sent_at,due_date,source&order=updated_at.desc&limit=20"),
    jobHealth(orgId),
    crm ? Promise.resolve({ connected: false, retired: true, options: [] })
      : hubspotFunnel().catch(() => ({ connected: hub.configured(), options: [], error: "funnel failed" })),
    probe("market_spaces?select=created_at&order=created_at.desc&limit=1", "created_at"),
    probe("tenant_companies?select=updated_at&order=updated_at.desc&limit=1", "updated_at"),
    prospectProgram(orgId, drafted).catch(() => ({ enabled: false, total: 0, dueNow: 0, warm: 0, options: [] }))
  ]);

  return okJSON({
    queue: queueR.data || [],
    queue_total: openR.ok ? open.length : (queueR.data || []).length,
    queue_by_due: openR.ok ? byDue : null,
    activity: actR.data || [],
    runs: runs,
    funnel: funnel,
    prospects: prospects,
    freshness: { market_spaces: spacesFresh, tenant_companies: companiesFresh },
    config: {
      hubspot: !crm && hub.configured(),
      crm: crm,
      resend: !!process.env.RESEND_API_KEY,
      from: process.env.RESEND_FROM || process.env.EMAIL_FROM || null,
      anthropic: !!process.env.ANTHROPIC_API_KEY,
      gmail: !!(process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN),
      lusha: !!process.env.LUSHA_API_KEY
    }
  });
};
