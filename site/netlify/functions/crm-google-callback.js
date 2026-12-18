// Vantage CRM — where Google sends a teammate back after they allow Gmail and
// Calendar access. Exchanges the one-time code for a refresh token, stores it
// encrypted (crm_mailbox_secrets: no signed-in user can read it), records the
// connected address, then sends them to the CRM's Settings page.
//
// GET ?code=...&state=...   (state: signed by crm-google-connect, 10 minutes)
// Never logs tokens. Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
// CRM_TOKEN_KEY.

const sb = require("./_sb");
const g = require("./_google");

const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };

function back(result) {
  return { statusCode: 302, headers: { Location: sb.siteUrl() + "/crm.html?google=" + encodeURIComponent(result) + "#settings", "Cache-Control": "no-store" }, body: "" };
}

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  if (!g.configured() || !sb.configured()) return { statusCode: 200, headers: { "Content-Type": "text/plain" }, body: "Google isn't set up yet." };
  if (q.error) return back(q.error === "access_denied" ? "denied" : "error");
  const st = g.readState(q.state);
  if (!st) return back("expired");
  if (!q.code) return back("error");

  // the person who started this must still be an active teammate of that firm
  const pr = await sb.rest("profiles?id=eq." + encodeURIComponent(st.userId) + "&select=org_id,role,active&limit=1");
  const p = pr.ok && pr.data && pr.data[0];
  if (!p || p.role === "client" || p.active === false || p.org_id !== st.orgId) return back("error");

  const tr = await g.exchangeCode(q.code);
  const tok = tr.ok && tr.data;
  if (!tok || !tok.access_token) return back("error");
  if (!tok.refresh_token) return back("norefresh");   // shouldn't happen with prompt=consent
  const granted = String(tok.scope || "");
  const need = ["gmail.send", "gmail.readonly", "calendar.readonly"];
  if (need.some((s) => granted.indexOf(s) < 0)) return back("scopes");

  // the address: Gmail's own profile (also says where history starts)
  const prof = await g.gmail(tok.access_token, "profile");
  const address = prof.ok && prof.data && prof.data.emailAddress ? String(prof.data.emailAddress).toLowerCase() : null;
  if (!address) return back("error");

  const now = new Date().toISOString();
  const mr = await sb.rest("crm_mailboxes?on_conflict=owner_id", {
    method: "POST", headers: Object.assign({}, JSON_REP, { Prefer: "resolution=merge-duplicates,return=representation" }),
    body: JSON.stringify({ org_id: st.orgId, owner_id: st.userId, provider: "google", address: address, status: "connected",
      scopes: granted.slice(0, 1000), gmail_history_id: null, last_error: null, updated_at: now })
  });
  const mb = mr.ok && Array.isArray(mr.data) && mr.data[0];
  if (!mb) return back("error");
  const sr = await sb.rest("crm_mailbox_secrets?on_conflict=mailbox_id", {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ mailbox_id: mb.id, refresh_token_enc: g.encrypt(tok.refresh_token), updated_at: now })
  });
  if (!sr.ok) {
    await g.markMailbox(mb.id, { status: "error", last_error: "Couldn't save the Google sign-in. Try connecting again." });
    return back("error");
  }
  return back("connected");
};
