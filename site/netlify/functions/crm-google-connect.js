// Vantage CRM — connect (or disconnect) a teammate's Google account: Gmail for
// sending + two-way sync, Calendar for meetings. Broker-only.
//
// POST { action: "connect" }    -> { ok, url }  the Google consent page; the
//                                  browser goes there, Google sends them back to
//                                  crm-google-callback with a code
// POST { action: "status" }     -> { ok, configured }  is the Google app set up?
// POST { action: "disconnect" } -> { ok }  forgets the saved sign-in (and asks
//                                  Google to revoke it), stops syncing
//
// Answers 200 { ok:true, skipped:"..." } while the Google app or the CRM's
// tables aren't set up. Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
// CRM_TOKEN_KEY (see _google.js).

const sb = require("./_sb");
const g = require("./_google");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };

function bearer(event, body) {
  const h = (event.headers && (event.headers.authorization || event.headers.Authorization)) || "";
  return (body && body.token) || h.replace(/^Bearer\s+/i, "");
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  if (!sb.configured()) return okJSON({ ok: true, skipped: "The database isn't configured." });
  const user = await sb.brokerFromToken(bearer(event, body));
  if (!user) return { statusCode: 401, body: "unauthorized" };
  const action = String(body.action || "connect");

  if (action === "status") return okJSON({ ok: true, configured: g.configured(), missing: g.missing() });

  if (action === "disconnect") {
    const mr = await sb.rest("crm_mailboxes?owner_id=eq." + user.id + "&select=id&limit=1");
    if (!mr.ok) return okJSON({ ok: true, skipped: "The CRM's mail tables aren't installed yet." });
    const mb = mr.data && mr.data[0];
    if (!mb) return okJSON({ ok: true, skipped: "No Google account is connected." });
    // best-effort revoke at Google, then forget it here whatever Google says
    if (g.configured()) {
      const sr = await sb.rest("crm_mailbox_secrets?mailbox_id=eq." + mb.id + "&select=refresh_token_enc&limit=1");
      const tok = sr.ok && sr.data && sr.data[0] ? g.decrypt(sr.data[0].refresh_token_enc) : null;
      if (tok) await g.revoke(tok);
    }
    await sb.rest("crm_mailbox_secrets?mailbox_id=eq." + mb.id, { method: "DELETE", headers: JSON_MIN });
    await sb.rest("crm_mailboxes?id=eq." + mb.id, { method: "PATCH", headers: JSON_MIN,
      body: JSON.stringify({ status: "disconnected", last_error: null, updated_at: new Date().toISOString() }) });
    return okJSON({ ok: true });
  }

  if (action !== "connect") return okJSON({ ok: false, error: "Unknown action." });
  if (!g.configured()) return okJSON({ ok: true, skipped: "Google isn't set up yet (" + g.missing().join(", ") + " in Netlify)." });
  if (!sb.siteUrl()) return okJSON({ ok: true, skipped: "The site address (URL) isn't known, so Google can't send you back." });
  // the CRM's tables must exist before anything can be saved
  const probe = await sb.rest("crm_mailboxes?select=id&limit=1");
  if (!probe.ok) return okJSON({ ok: true, skipped: "The CRM's mail tables aren't installed yet (crm-sequences.sql)." });
  // bind the state to this browser: the nonce goes in an HttpOnly cookie, its hash in the signed state
  const nonce = g.newNonce();
  const res = okJSON({ ok: true, url: g.authUrl(g.signState(user.id, user.org_id, null, nonce), user.email) });
  res.headers["Set-Cookie"] = g.nonceCookie(nonce);
  res.headers["Cache-Control"] = "no-store";
  return res;
};
