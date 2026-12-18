// Vantage CRM — crm-resend-webhook: Resend's delivery events (public endpoint).
//
// Every call must carry a valid Svix signature made with RESEND_WEBHOOK_SECRET
// (Resend > Webhooks > the endpoint's signing secret, "whsec_..."); anything else is
// refused with 401. Handled: email.bounced (permanent bounces only) and
// email.complained mark the person and add the address to the do-not-email list;
// email.delivered is logged. Opens and clicks come from our own tracking (crm-t).
// Answers 200 quietly when the tables aren't installed.

const sb = require("./_sb");
const M = require("./_email-render");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "" };
  let raw = event.body || "";
  if (event.isBase64Encoded) { try { raw = Buffer.from(raw, "base64").toString("utf8"); } catch (e) { return { statusCode: 400, body: "" }; } }
  if (!M.verifySvix(process.env.RESEND_WEBHOOK_SECRET, event.headers || {}, raw)) return { statusCode: 401, body: "bad signature" };
  let ev; try { ev = JSON.parse(raw); } catch (e) { return { statusCode: 400, body: "" }; }
  const type = String(ev && ev.type || "");
  const data = (ev && ev.data) || {};
  const id = String(data.email_id || data.id || "");
  let kind = null;
  if (type === "email.bounced") {
    const bt = String((data.bounce && (data.bounce.type || data.bounce.subType)) || "");
    kind = /transient|temporary|soft/i.test(bt) ? null : "bounce";
  } else if (type === "email.complained") kind = "complaint";
  else if (type === "email.delivered") kind = "delivered";
  if (!kind || !id || !sb.configured()) return { statusCode: 200, body: "ignored" };
  try {
    const meta = { type, bounce: data.bounce ? { type: String(data.bounce.type || ""), message: String(data.bounce.message || "").slice(0, 300) } : undefined };
    await sb.rest("rpc/crm_mail_event", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_resend_id: id, p_kind: kind, p_meta: meta }) });
  } catch (e) { /* tables missing or db down: Resend retries are not needed for this */ }
  return { statusCode: 200, body: "ok" };
};
