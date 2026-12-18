// Vantage CRM — crm-t: public open pixel and click redirect for marketing email.
//
//   GET ?o=<token>                      -> 1x1 gif, counts an open
//   GET ?c=<token>&u=<url>&s=<signature> -> counts a click, then 302 to the URL
//
// A click only redirects when its HMAC signature (CRM_LINK_SECRET, else CRM_TOKEN_KEY)
// matches the token + URL it was minted for, so this can never be used to bounce
// people to an address of someone else's choosing. Nothing about the recipient is
// ever returned. If the tables aren't installed yet it still answers quietly.

const sb = require("./_sb");
const M = require("./_email-render");

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const pixel = () => ({ statusCode: 200, headers: { "Content-Type": "image/gif", "Cache-Control": "no-store, no-cache, must-revalidate, private", Pragma: "no-cache" }, body: GIF.toString("base64"), isBase64Encoded: true });

async function track(token, kind, url) {
  if (!sb.configured() || !M.TOKEN_RE.test(token || "") || /^test-/.test(token)) return;
  try {
    await sb.rest("rpc/crm_track", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_token: token, p_kind: kind, p_url: url || null }) });
  } catch (e) { /* never let tracking break the email */ }
}

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  if (q.o) { await track(String(q.o), "open"); return pixel(); }
  if (q.c) {
    const token = String(q.c);
    const url = M.verifyClick(M.linkSecret(), token, q.u, q.s);
    if (!url) return { statusCode: 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, body: "This link isn't valid." };
    await track(token, "click", url);
    return { statusCode: 302, headers: { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }, body: "" };
  }
  return pixel();
};
