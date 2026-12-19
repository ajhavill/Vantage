// The firm's identity, read from the database instead of typed into code.
//   name    -> orgs.name (CRM -> Settings -> Firm profile)
//   website, phone, market -> crm_settings.firm_*
// Every value can be empty: callers word their text so it reads well without it
// (see phrases below). FIRM_NAME in the environment is a last-resort fallback for
// a database that can't be read.
"use strict";
const sb = require("./_sb");

let cache = null;
let cachedAt = 0;
const TTL_MS = 60 * 1000;

function clean(v, max) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max || 200); }

async function firm(orgId) {
  if (cache && Date.now() - cachedAt < TTL_MS && (!orgId || cache.org_id === orgId)) return cache;
  const out = { org_id: orgId || null, name: "", website: "", phone: "", market: "" };
  try {
    if (sb.configured()) {
      const o = await sb.rest(orgId ? "orgs?id=eq." + encodeURIComponent(orgId) + "&select=id,name&limit=1" : "orgs?select=id,name&order=created_at.asc&limit=1");
      const row = o.ok && Array.isArray(o.data) && o.data[0];
      if (row) { out.org_id = row.id; out.name = clean(row.name, 120); }
      if (out.org_id) {
        const s = await sb.rest("crm_settings?org_id=eq." + encodeURIComponent(out.org_id) + "&select=firm_website,firm_phone,firm_market&limit=1");
        const st = s.ok && Array.isArray(s.data) && s.data[0];
        if (st) { out.website = clean(st.firm_website); out.phone = clean(st.firm_phone, 40); out.market = clean(st.firm_market, 80); }
      }
    }
  } catch (e) { /* fall through to the environment / empty values */ }
  if (!out.name) out.name = clean(process.env.FIRM_NAME, 120);
  cache = out; cachedAt = Date.now();
  return out;
}

// "Havill & Co." or "our firm"
function nameOr(f, fallback) { return (f && f.name) || (fallback == null ? "our firm" : fallback); }
// " at Havill & Co." or ""
function atFirm(f) { return f && f.name ? " at " + f.name : ""; }
// "Greater Los Angeles" or "the local"
function marketOr(f, fallback) { return (f && f.market) || fallback || "the local"; }

// Who a draft is from: a named teammate, else the firm's first active admin.
// Returns the merge fields templates use: {{my_name}} {{my_title}} {{my_phone}}
// {{firm}} {{firm_website}}.
async function sender(orgId, userId) {
  const f = await firm(orgId);
  let p = null;
  try {
    if (sb.configured() && f.org_id) {
      const q = userId && sb.isUuid(userId)
        ? "profiles?id=eq." + userId + "&select=full_name,title,phone&limit=1"
        : "profiles?org_id=eq." + f.org_id + "&role=in.(org_admin,platform_admin)&active=is.true&select=full_name,title,phone&order=created_at.asc&limit=1";
      const r = await sb.rest(q);
      p = r.ok && Array.isArray(r.data) && r.data[0];
    }
  } catch (e) { p = null; }
  p = p || {};
  return { my_name: clean(p.full_name, 120), my_title: clean(p.title, 120), my_phone: clean(p.phone, 40) || f.phone,
    firm: f.name, firm_at: f.name ? " at " + f.name : "", firm_website: f.website };
}
// "Jane Doe\nPrincipal\nAcme Realty" (blank parts dropped)
function signoff(s) { return [s && s.my_name, s && s.my_title, s && s.firm].filter(Boolean).join("\n"); }

function _reset() { cache = null; cachedAt = 0; }

module.exports = { firm, sender, signoff, nameOr, atFirm, marketOr, _reset };
