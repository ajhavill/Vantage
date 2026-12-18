// Vantage CRM — where Google sends a teammate back after they allow Gmail and
// Calendar access. Exchanges the one-time code for a refresh token, stores it
// encrypted (crm_mailbox_secrets: no signed-in user can read it), records the
// connected address, then sends them to the CRM's Settings page.
//
// GET ?code=...&state=...   (state: signed by crm-google-connect, 10 minutes,
// and only accepted from the browser holding its nonce cookie). The Google
// account must be the teammate's own Vantage login email, or nothing is saved.
// Never logs tokens. Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
// CRM_TOKEN_KEY.

const sb = require("./_sb");
const g = require("./_google");

const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };

// every answer clears the one-time browser nonce cookie
function back(result) {
  return { statusCode: 302, headers: { Location: sb.siteUrl() + "/crm.html?google=" + encodeURIComponent(result) + "#settings", "Cache-Control": "no-store",
    "Set-Cookie": g.clearNonceCookie() }, body: "" };
}

// The teammate's login email: the auth record first (users can edit their own
// profiles row, not their login), profiles.email only if that can't be read.
async function loginEmail(userId, profileEmail) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + "/auth/v1/admin/users/" + encodeURIComponent(userId),
      { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY } });
    if (r.ok) {
      const u = await r.json().catch(() => null);
      if (u && u.email) return String(u.email).trim().toLowerCase();
    }
  } catch (e) { /* fall back to the profile */ }
  return profileEmail ? String(profileEmail).trim().toLowerCase() : null;
}

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  if (!g.configured() || !sb.configured()) return { statusCode: 200, headers: { "Content-Type": "text/plain" }, body: "Google isn't set up yet." };
  if (q.error) return back(q.error === "access_denied" ? "denied" : "error");
  const st = g.readState(q.state);
  if (!st) return back("expired");
  // the browser that comes back must be the one that started this (its nonce cookie)
  if (!g.nonceMatches(st, event)) return back("browser");
  if (!q.code) return back("error");

  // the person who started this must still be an active teammate of that firm
  const pr = await sb.rest("profiles?id=eq." + encodeURIComponent(st.userId) + "&select=org_id,role,active,email&limit=1");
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
  // only the teammate's own work mailbox: the Google account must be their login email
  const login = await loginEmail(st.userId, p.email);
  if (!login || login !== address) {
    if (tok.refresh_token) await g.revoke(tok.refresh_token);   // don't keep a grant we won't use
    return back("wrongaccount");
  }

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
