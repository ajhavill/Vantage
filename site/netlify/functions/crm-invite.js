// Vantage CRM — crm-invite (admin only): invite a teammate by email with a role.
//
// POST {token, email, full_name?, role: 'broker'|'assistant'|'org_admin'}
//   1. the caller must be an active Admin of a firm (org_admin / platform_admin)
//   2. the email must not already have a login (a client login is never promoted)
//   3. GoTrue admin invite (service key) with user_metadata {org_id, full_name}: the
//      handle_new_user trigger (client-portal.sql) reads org_id and creates the
//      teammate's profile in the inviter's firm
//   4. the profile gets the chosen role (service key; the role freeze in
//      client-portal.sql only stops end users changing their own role)
// The invite email comes from Supabase Auth and links to /crm.html.

const sb = require("./_sb");
const json = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });
const ROLES = { broker: "Broker", assistant: "Assistant", org_admin: "Admin" };

function validateInvite(body) {
  const email = String((body && body.email) || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return { error: "Enter a valid email address." };
  const role = String((body && body.role) || "broker");
  if (!ROLES[role]) return { error: "Pick a role: Broker, Assistant or Admin." };
  const fullName = String((body && body.full_name) || "").trim().slice(0, 200) || null;
  return { email, role, fullName };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Use POST." });
  if (!sb.configured()) return json(500, { error: "Server is missing Supabase config." });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "Malformed request body." }); }

  const h = event.headers || {};
  const bearer = String(h.authorization || h.Authorization || "").replace(/^Bearer\s+/i, "");
  const user = await sb.brokerFromToken(body.token || bearer);
  if (!user) return json(401, { error: "Please sign in again." });
  if (user.role !== "org_admin" && user.role !== "platform_admin") return json(403, { error: "Only an admin can invite teammates." });

  const v = validateInvite(body);
  if (v.error) return json(400, { error: v.error });

  const existing = await sb.rest("profiles?email=eq." + encodeURIComponent(v.email) + "&select=id,role,org_id&limit=1");
  const found = existing.ok && Array.isArray(existing.data) && existing.data[0];
  if (found) {
    if (found.role === "client") return json(400, { error: "That email has a client portal login, so it can't be added to the team. Use a different address." });
    if (found.org_id === user.org_id) return json(400, { error: "That person is already on the team. Change their role in the list above." });
    return json(400, { error: "That email already has a Vantage login elsewhere." });
  }

  const base = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const redirect = (sb.siteUrl() || "") + "/crm.html";
  const res = await fetch(base + "/auth/v1/invite?redirect_to=" + encodeURIComponent(redirect), {
    method: "POST",
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ email: v.email, data: { org_id: user.org_id, full_name: v.fullName || v.email } })
  });
  const data = await res.json().catch(() => null);
  if (res.status === 422) return json(400, { error: "That email already has a login." });
  if (!res.ok || !data || !data.id) return json(502, { error: (data && (data.msg || data.message || data.error_description)) || "The invite couldn't be sent. Try again." });

  const fix = await sb.rest("profiles?id=eq." + encodeURIComponent(data.id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ role: v.role, org_id: user.org_id, full_name: v.fullName || v.email, active: true })
  });
  const row = fix.ok && Array.isArray(fix.data) && fix.data[0];
  if (!row || row.org_id !== user.org_id || row.role !== v.role) {
    return json(500, { error: "The invite went out but the role didn't save. Set it in the team list once they appear." });
  }
  return json(200, { ok: true, id: data.id, email: v.email, role: v.role, message: "Invite sent to " + v.email + " as " + ROLES[v.role] + "." });
};

exports._test = { validateInvite };
