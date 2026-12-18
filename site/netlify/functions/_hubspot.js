// RETIRED (Dec 18 2026): Havill & Co. replaced HubSpot with the Vantage CRM
// (crm.html, supabase/crm-core.sql); nothing was ever imported from HubSpot. This
// file is kept, not deleted, so old data and links keep working. It is inert unless
// HUBSPOT_PRIVATE_APP_TOKEN is set on the server; with the env var(s)
// removed it never calls HubSpot. Do not build on it.
//
// Shared HubSpot CRM v3 helper for Vantage functions.
//
// Same spirit as _sb.js: plain fetch, no SDK, secret held ONLY in a server-side
// Netlify env var (HUBSPOT_PRIVATE_APP_TOKEN — a HubSpot private-app token). The
// token never touches the browser; all HubSpot calls run inside these functions.
//
// Required private-app scopes:
//   crm.objects.companies.read, crm.objects.companies.write,
//   crm.schemas.companies.read, crm.schemas.companies.write
//
// Files prefixed with "_" are NOT deployed as their own functions by Netlify;
// this is bundled into each function that requires it.

const BASE = "https://api.hubapi.com";

function token() { return process.env.HUBSPOT_PRIVATE_APP_TOKEN; }
function configured() { return !!token(); }

// Call the HubSpot API. Returns { status, ok, data, text }. Never throws: a
// network error or a call slower than 8s comes back as status 0, ok false, so
// callers take their normal not-ok path instead of dying mid-way.
async function hs(path, opts) {
  opts = opts || {};
  const headers = Object.assign(
    { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
    opts.headers || {}
  );
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(BASE + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body,
      signal: ctl.signal
    });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { /* leave null */ }
    return { status: res.status, ok: res.ok, data: data, text: text };
  } catch (e) {
    return { status: 0, ok: false, data: null, text: ctl.signal.aborted ? "HubSpot didn't answer in time" : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { configured: configured, hs: hs, BASE: BASE };
