// Vantage CRM — crm-unsubscribe: public unsubscribe for marketing email.
//
//   GET  ?t=<token>            -> sends the browser to /unsubscribe.html?t=<token>
//   GET  ?t=<token>&format=json -> {ok, firm} so the page can name the firm (nothing else)
//   POST ?t=<token>            -> unsubscribes. Handles RFC 8058 one-click
//                                 ("List-Unsubscribe=One-Click" form body) and the page's
//                                 JSON {t}. Always answers 200 for one-click; if
//                                 the database call fails the page gets
//                                 {ok:false, retry:true} so it can offer "try again"
//                                 (the failure is logged, never the token).
//
// Unsubscribing marks the person unsubscribed from marketing, adds the address to the
// do-not-email list and logs it on their timeline. It does NOT block one-to-one email
// from their broker. Unknown tokens learn nothing; missing tables answer quietly.

const sb = require("./_sb");
const M = require("./_email-render");
const enc = encodeURIComponent;
const RETRY = "That didn't go through \u2014 please try again.";
const J = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(o) });

function readBody(event) {
  let raw = event.body || "";
  if (event.isBase64Encoded) { try { raw = Buffer.from(raw, "base64").toString("utf8"); } catch (e) { raw = ""; } }
  raw = String(raw).slice(0, 4000);
  try { const j = JSON.parse(raw); if (j && typeof j === "object") return j; } catch (e) { /* form */ }
  const o = {}; raw.split("&").forEach((kv) => { const i = kv.indexOf("="); if (i > 0) { try { o[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1).replace(/\+/g, " ")); } catch (e) { /* skip */ } } });
  return o;
}
async function firmFor(token) {
  const r = await sb.rest("crm_campaign_recipients?token=eq." + enc(token) + "&select=org_id&limit=1");
  const row = r.ok && Array.isArray(r.data) && r.data[0];
  if (!row) return null;
  const o = await sb.rest("orgs?id=eq." + enc(row.org_id) + "&select=name&limit=1");
  return (o.ok && Array.isArray(o.data) && o.data[0] && o.data[0].name) || "the sender";
}

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  const method = event.httpMethod || "GET";
  if (method === "GET") {
    const t = String(q.t || "");
    if (q.format !== "json") {
      const site = M.siteUrl();
      return { statusCode: 302, headers: { Location: (site || "") + "/unsubscribe.html" + (M.TOKEN_RE.test(t) ? "?t=" + enc(t) : ""), "Cache-Control": "no-store" }, body: "" };
    }
    if (!M.TOKEN_RE.test(t)) return J({ ok: false, error: "This unsubscribe link isn't complete." });
    if (/^test-/.test(t)) return J({ ok: true, firm: "", test: true });
    if (!sb.configured()) return J({ ok: false, error: "This unsubscribe link isn't valid anymore." });
    try {
      const firm = await firmFor(t);
      return firm ? J({ ok: true, firm }) : J({ ok: false, error: "This unsubscribe link isn't valid anymore." });
    } catch (e) { return J({ ok: false, error: "This unsubscribe link isn't valid anymore." }); }
  }
  if (method !== "POST") return { statusCode: 405, body: "" };
  const b = readBody(event);
  const t = String(q.t || b.t || "");
  if (!M.TOKEN_RE.test(t)) return J({ ok: false, error: "This unsubscribe link isn't complete." });
  if (/^test-/.test(t)) return J({ ok: true, test: true, firm: "", message: "This was a test email, so nothing changed." });
  if (!sb.configured()) return J({ ok: true });
  // RFC 8058 one-click (the mail app, no person watching) always gets 200; the
  // page's button gets an honest answer so the person can try again.
  const oneClick = String(b["List-Unsubscribe"] || "").toLowerCase() === "one-click";
  const failed = (why) => {
    // never log the token or the address: just that it failed and why
    console.error("crm-unsubscribe: unsubscribe failed (" + why + ")" + (oneClick ? " [one-click]" : ""));
    return oneClick ? J({ ok: true }) : J({ ok: false, retry: true, error: RETRY });
  };
  try {
    const r = await sb.rest("rpc/crm_unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_token: t }) });
    if (!r.ok) return failed("status " + r.status + (r.data && r.data.code ? " " + String(r.data.code).slice(0, 12) : ""));
    if (r.data == null) return J({ ok: false, error: "This unsubscribe link isn't valid anymore." });
    return J({ ok: true, firm: String(r.data) });
  } catch (e) { return failed(String((e && e.name) || "error").slice(0, 40)); }
};
