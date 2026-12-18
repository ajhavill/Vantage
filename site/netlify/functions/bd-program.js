// Vantage — bd-program. Fed the BD Command Center's old "Program" board from
// HubSpot contacts carrying marketing-program state. HubSpot is retired (it was
// never used; the CRM replaces it), so this always answers "not connected" in
// the shape the board already understands, and the board falls back to
// Vantage's own prospect roster. Sequences and who is in them now live in the
// CRM (crm.html#sequences).
//
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (auth only).

const sb = require("./_sb");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });

async function orgId() {
  if (process.env.BD_ORG_ID) return process.env.BD_ORG_ID;
  const r = await sb.rest("orgs?select=id&order=created_at.asc&limit=1");
  return (r.data && r.data[0] && r.data[0].id) || null;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  const user = await sb.brokerFromToken(body.token);
  if (!user || user.org_id !== (await orgId())) return { statusCode: 401, body: "unauthorized" };
  return okJSON({ connected: false, contacts: [] });
};
