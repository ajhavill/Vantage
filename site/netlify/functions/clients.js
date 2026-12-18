// Vantage — clients (Netlify Function, called by the logged-in broker).
//
// Owns the client roster behind the Clients hub (deals.html?view=clients) and the
// "link this deal to a client company" pickers. Two sources, decided per request:
//
//   1. The Vantage CRM (once supabase/crm-core.sql has run, i.e. rpc crm_installed
//      answers). The roster is the firm's own companies (prospect_companies). Each
//      company comes back with
//        id     = its CLIENT KEY — what deals / intakes / packages / client_access /
//                 portal_package_links store in their hs_company_id column. The key
//                 is prospect_companies.hs_company_id when that is set (a company
//                 that was bridged to HubSpot keeps every existing link working),
//                 otherwise the company's own uuid. HubSpot ids are numeric, so the
//                 two can never collide. See clientKey().
//        crm_id = the prospect_companies uuid, for links to crm.html#company/<crm_id>
//        client = true for status active_client / past_client
//      "create" adds a company to the CRM (status active_client).
//
//   2. HubSpot (retired; only before the CRM is installed, and only when
//      HUBSPOT_PRIVATE_APP_TOKEN is set for the firm that owns the portal). This is
//      the original behaviour, unchanged.
//
// Neither connected -> list returns {configured:false, companies:[]} so the UI can
// still show clients inferred from deals, questionnaires, packages and comps.

const { configured, rest, brokerFromToken } = require("./_sb");
const { configured: hsConfigured, hs } = require("./_hubspot");

const json = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });

const HS_PROPS = ["name", "industry", "domain", "city", "state", "numberofemployees"];

function shape(c) {
  const p = (c && c.properties) || {};
  return {
    id: c.id,
    name: p.name || "(unnamed company)",
    industry: p.industry || null,
    domain: p.domain || null,
    city: p.city || null,
    state: p.state || null,
    employees: p.numberofemployees ? Number(p.numberofemployees) : null
  };
}

// Page through every company (hard cap 2,000) so the roster is complete.
async function listCompanies() {
  const out = [];
  let after = undefined;
  const props = HS_PROPS.map(encodeURIComponent).join(",");
  for (let page = 0; page < 20; page++) {
    const qs = "?limit=100&archived=false&properties=" + props + (after ? "&after=" + encodeURIComponent(after) : "");
    const r = await hs("/crm/v3/objects/companies" + qs);
    if (!r.ok) return { error: r.text || String(r.status) };
    const results = (r.data && r.data.results) || [];
    for (const c of results) out.push(shape(c));
    after = r.data && r.data.paging && r.data.paging.next && r.data.paging.next.after;
    if (!after) break;
  }
  // still more pages past the cap -> say so, so the UI doesn't treat it as complete
  return { companies: out, truncated: !!after };
}

// The HubSpot token is one firm's portal. Only that firm's brokers may read or
// write it (same rule as comps-hubspot-webhook: VANTAGE_HUBSPOT_ORG_ID, or the
// only org on a single-firm instance).
async function hubspotOrg() {
  if (process.env.VANTAGE_HUBSPOT_ORG_ID) return process.env.VANTAGE_HUBSPOT_ORG_ID;
  const r = await rest("orgs?select=id&limit=2");
  if (r.ok && Array.isArray(r.data) && r.data.length === 1) return r.data[0].id;
  return null;
}

/* ---------------------------------------------------------------- CRM source */

// The CRM tables exist once crm-core.sql has run; its rpc answers 'crm-core-1'.
async function crmInstalled() {
  try {
    const r = await rest("rpc/crm_installed", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return !!(r.ok && r.data);
  } catch (e) { return false; }
}

// PURE: the key every client-spine table stores in hs_company_id for this company.
function clientKey(row) {
  const hs = row && row.hs_company_id != null ? String(row.hs_company_id).trim() : "";
  return hs || String((row && row.id) || "");
}

// same normalisation as public.prospect_key() (prospecting.sql) -> name_key column
function nameKey(name) { return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }

const CLIENT_STATUSES = ["active_client", "past_client"];

// PURE: prospect_companies row -> the roster shape the pages already render.
function shapeCrm(row) {
  const loc = String(row.hq_location || "").split("/")[0].trim();   // 'Dallas, TX / USA' -> 'Dallas, TX'
  return {
    id: clientKey(row),
    crm_id: row.id,
    name: row.name || "(unnamed company)",
    industry: row.industry || null,
    domain: row.domain || null,
    city: loc || null,
    state: null,
    employees: row.employees_total != null ? Number(row.employees_total) : null,
    status: row.status || null,
    client: CLIENT_STATUSES.indexOf(row.status) >= 0
  };
}

const CRM_COLS = "id,name,industry,domain,hq_location,employees_total,status,hs_company_id";
const CRM_CAP = 5000;

// Every company in the firm, a page at a time (PostgREST caps one answer at 1000).
// Do-not-contact companies are left out of the picker.
async function listCrmCompanies(orgId) {
  const out = [];
  for (let off = 0; off < CRM_CAP; off += 1000) {
    const r = await rest("prospect_companies?org_id=eq." + encodeURIComponent(orgId) +
      "&status=neq.do_not_contact&select=" + CRM_COLS + "&order=name.asc,id.asc&limit=1000&offset=" + off);
    if (!r.ok) return { error: r.text || String(r.status) };
    const rows = Array.isArray(r.data) ? r.data : [];
    rows.forEach((row) => out.push(shapeCrm(row)));
    if (rows.length < 1000) return { companies: out, truncated: false };
  }
  return { companies: out, truncated: true };
}

async function createCrmCompany(user, client) {
  const name = String(client.name || "").trim().slice(0, 200);
  const key = nameKey(name);
  const org = encodeURIComponent(user.org_id);
  // Already in the CRM under this name? Hand it back (and mark a plain prospect as a client).
  if (key) {
    const f = await rest("prospect_companies?org_id=eq." + org + "&name_key=eq." + encodeURIComponent(key) + "&select=" + CRM_COLS + "&limit=1");
    const hit = f.ok && Array.isArray(f.data) && f.data[0];
    if (hit) {
      if (hit.status === "prospect" || hit.status === "nurture") {
        const u = await rest("prospect_companies?id=eq." + encodeURIComponent(hit.id), {
          method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ status: "active_client" })
        });
        if (u.ok) hit.status = "active_client";
      }
      return { company: shapeCrm(hit), existing: true };
    }
  }
  const row = { org_id: user.org_id, name: name, status: "active_client", role: "tenant", created_by: user.id, owner_id: user.id };
  if (client.industry) row.industry = String(client.industry).slice(0, 100);
  if (client.domain) row.domain = String(client.domain).slice(0, 200);
  const r = await rest("prospect_companies?select=" + CRM_COLS, {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify(row)
  });
  const made = r.ok && Array.isArray(r.data) && r.data[0];
  if (!made) return { error: "Could not add the company to the CRM: " + (r.text || r.status) };
  return { company: shapeCrm(made) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Use POST." });
  if (!configured()) return json(500, { error: "Server is missing Supabase config." });

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "Malformed request body." }); }

  const token = String(body.token || "");
  if (!token) return json(401, { error: "Not signed in." });
  const user = await brokerFromToken(token);
  if (!user) return json(401, { error: "Your session has expired — please sign in again." });

  try {
    // The CRM, once installed, is the roster — HubSpot is never asked again.
    if (await crmInstalled()) {
      if (body.action === "list") {
        const r = await listCrmCompanies(user.org_id);
        if (r.error) return json(502, { error: "Could not read your companies: " + r.error });
        return json(200, { configured: true, source: "crm", companies: r.companies, truncated: r.truncated });
      }
      if (body.action === "create") {
        const name = String((body.client && body.client.name) || "").trim();
        if (!name) return json(400, { error: "A client name is required." });
        const r = await createCrmCompany(user, body.client);
        if (r.error) return json(502, { error: r.error });
        return json(200, { configured: true, source: "crm", company: r.company, existing: !!r.existing });
      }
      return json(400, { error: "Unknown action. Use 'list' or 'create'." });
    }

    // ---- before the CRM: the original HubSpot behaviour ----
    // HubSpot counts as connected only for the firm that owns the portal
    const hsOk = hsConfigured() && (await hubspotOrg()) === user.org_id;

    if (body.action === "list") {
      if (!hsOk) return json(200, { configured: false, companies: [] });
      const r = await listCompanies();
      if (r.error) return json(502, { error: "HubSpot read failed: " + r.error });
      return json(200, { configured: true, companies: r.companies, truncated: r.truncated });
    }

    if (body.action === "create") {
      const name = String((body.client && body.client.name) || "").trim();
      if (!name) return json(400, { error: "A client name is required." });
      if (!hsOk) return json(200, { configured: false }); // UI keeps a local draft instead
      const props = { name: name.slice(0, 200) };
      // Already in HubSpot under this name? Hand that company back instead of a duplicate.
      const found = await hs("/crm/v3/objects/companies/search", { method: "POST", body: JSON.stringify({
        filterGroups: [{ filters: [{ propertyName: "name", operator: "EQ", value: props.name }] }],
        properties: HS_PROPS, limit: 1
      }) });
      const hit = found.ok && found.data && Array.isArray(found.data.results) && found.data.results[0];
      if (hit) return json(200, { configured: true, company: shape(hit), existing: true });
      if (body.client.industry) props.industry = String(body.client.industry).slice(0, 100);
      if (body.client.domain) props.domain = String(body.client.domain).slice(0, 200);
      const r = await hs("/crm/v3/objects/companies", { method: "POST", body: JSON.stringify({ properties: props }) });
      if (!r.ok) return json(502, { error: "Could not create the company in HubSpot: " + (r.text || r.status) });
      return json(200, { configured: true, company: shape(r.data) });
    }

    return json(400, { error: "Unknown action. Use 'list' or 'create'." });
  } catch (e) {
    return json(502, { error: (e && e.message) ? e.message : "Request failed." });
  }
};

module.exports._clientKey = clientKey;
module.exports._shapeCrm = shapeCrm;
module.exports._nameKey = nameKey;
