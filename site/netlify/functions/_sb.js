// Shared Supabase REST helper for Vantage functions.
//
// We talk to Supabase over its REST API (PostgREST + GoTrue) with plain fetch
// instead of @supabase/supabase-js. The SDK tries to spin up a realtime
// WebSocket at init, which throws on Netlify's Node runtime ("no native
// WebSocket support"). We don't use realtime, so direct REST is simpler and
// has no Node-version or bundling pitfalls. The service_role key is server-only
// (Netlify env var) and bypasses Row-Level Security by design.
//
// Files prefixed with "_" are NOT deployed as their own functions by Netlify;
// this is bundled into each function that requires it.

function base() { return process.env.SUPABASE_URL; }
function key() { return process.env.SUPABASE_SERVICE_ROLE_KEY; }
function configured() { return !!(base() && key()); }

// PostgREST call against /rest/v1/<path>. Returns { status, ok, data, text }.
async function rest(path, opts) {
  opts = opts || {};
  const headers = Object.assign(
    { apikey: key(), Authorization: "Bearer " + key() },
    opts.headers || {}
  );
  const res = await fetch(base() + "/rest/v1/" + path, { method: opts.method || "GET", headers: headers, body: opts.body });
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { /* leave null */ }
  return { status: res.status, ok: res.ok, data: data, text: text };
}

// Validate a broker's Supabase access token; returns the user object (with .id) or null.
async function userFromToken(token) {
  if (!token) return null;
  const res = await fetch(base() + "/auth/v1/user", { headers: { apikey: key(), Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  return (u && u.id) ? u : null;
}

// Broker-only endpoints use this instead of userFromToken. A valid login is not
// enough: invited clients have logins too (role 'client', no org), and they must
// never reach the CRM, send mail from the firm's address or spend API credits.
// Returns the user with .org_id and .role, or null.
async function brokerFromToken(token) {
  const user = await userFromToken(token);
  if (!user) return null;
  const pr = await rest("profiles?id=eq." + encodeURIComponent(user.id) + "&select=org_id,role,active&limit=1");
  const p = pr.ok && Array.isArray(pr.data) && pr.data[0];
  if (!p || p.role === "client" || !p.org_id || p.active === false) return null;
  user.org_id = p.org_id; user.role = p.role;
  return user;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v) { return UUID_RE.test(String(v || "")); }
// A storage path a caller supplied: no empty, "." or ".." segments, so it can
// never climb out of the folder it claims to be in.
function safePath(p) {
  const parts = String(p || "").split("/");
  return parts.length > 1 && parts.every((s) => s && s !== "." && s !== ".." && !/[\\\x00-\x1f]/.test(s));
}
// The site's own address, for links in emails. Never taken from request headers,
// which an outside caller controls.
function siteUrl() { return String(process.env.URL || process.env.DEPLOY_PRIME_URL || "").replace(/\/+$/, ""); }

// Deals and commissions are for brokers and admins only: a CRM assistant gets
// null here, so every deal function refuses them the same way it refuses a client.
async function dealBrokerFromToken(token) {
  const u = await brokerFromToken(token);
  return u && u.role !== "assistant" ? u : null;
}

module.exports = { configured: configured, rest: rest, userFromToken: userFromToken, brokerFromToken: brokerFromToken, dealBrokerFromToken: dealBrokerFromToken, isUuid: isUuid, safePath: safePath, siteUrl: siteUrl };
