// Vantage — list-intakes (Netlify Function, called by the Cockpit / logged-in broker).
//
// Returns the signed-in broker's own intakes (sent + completed, with responses).
// Authorized by the broker's Supabase access token; scoped to their user id.

const { configured, rest, brokerFromToken } = require("./_sb");

const json = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Use POST." });
  if (!configured()) return json(500, { error: "Server is missing Supabase config." });

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "Malformed request body." }); }

  const token = String(body.token || "");
  if (!token) return json(401, { error: "Not signed in." });
  const user = await brokerFromToken(token);
  if (!user) return json(401, { error: "Your session has expired — please sign in again." });

  const cols = "slug,company_name,status,responses,roster_filename,created_at,completed_at";
  // Page through every intake (callers treat this as the broker's complete list).
  // hs_company_id ships in schema.sql's client-spine migration — retry without it until applied
  const PAGE = 500;
  let withHs = true;
  const out = [];
  for (let offset = 0; offset < 20000; offset += PAGE) {
    const q = (hs) => rest("intakes?owner_id=eq." + encodeURIComponent(user.id) +
      "&select=" + cols + (hs ? ",hs_company_id" : "") + "&order=created_at.desc,slug.asc&limit=" + PAGE + "&offset=" + offset);
    let r = await q(withHs);
    if (!r.ok && withHs && /hs_company_id/i.test(String(r.text || ""))) { withHs = false; r = await q(false); }
    if (!r.ok) return json(500, { error: "Lookup failed: " + (r.text || r.status) });
    const rows = Array.isArray(r.data) ? r.data : [];
    out.push.apply(out, rows);
    if (rows.length < PAGE) break;
  }
  return json(200, { intakes: out });
};
