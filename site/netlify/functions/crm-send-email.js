// Vantage CRM — a one-off email from the signed-in teammate's own Gmail.
// Somebody wrote it and clicked Send: it goes out once, plain text, untracked,
// and lands on the person's timeline. Broker-only (any active teammate).
//
// POST { contactId, to?, subject, body, threadId?, inReplyTo? }
//   -> { ok, email_id, gmail_id } or { ok:false, error }
//   -> { ok:true, skipped } while Google or the CRM's tables aren't set up.
//
// One-to-one email is not marketing: a person who unsubscribed from the
// newsletter can still get a personal email. A company marked do-not-contact
// cannot, and neither can an address that complained (marked us as spam),
// hard-bounced or is on the firm's do-not-email list. Env: the Google OAuth env vars (see _google.js).

const sb = require("./_sb");
const g = require("./_google");
const bd = require("./_bd");
const outreach = require("./_outreach");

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
  if (!g.configured()) return okJSON({ ok: true, skipped: "Gmail isn't set up yet (" + g.missing().join(", ") + " in Netlify)." });

  const subject = String(body.subject || "").trim().slice(0, 300);
  const text = String(body.body || "").slice(0, 50000);
  if (!subject) return okJSON({ ok: false, error: "Add a subject." });
  if (!text.trim()) return okJSON({ ok: false, error: "The email is empty." });
  if (/\[[^\]\n]+\]/.test(subject + " " + text)) return okJSON({ ok: false, error: "There's still a [placeholder] in the email. Fill it in first." });

  let contact = null;
  if (body.contactId) {
    if (!sb.isUuid(body.contactId)) return okJSON({ ok: false, error: "Unknown person." });
    const cr = await sb.rest("prospect_contacts?org_id=eq." + user.org_id + "&id=eq." + body.contactId +
      "&select=id,company_id,full_name,work_email,email_status,marketing_status,company:prospect_companies(status)&limit=1");
    contact = cr.ok && cr.data && cr.data[0];
    if (!contact) return okJSON({ ok: false, error: "That person wasn't found." });
    if (contact.company && contact.company.status === "do_not_contact") return okJSON({ ok: false, error: "This company is marked do not contact. Nothing was sent." });
  }
  const to = String(body.to || (contact && contact.work_email) || "").trim().toLowerCase();
  if (!g.validAddress(to)) return okJSON({ ok: false, error: "That email address doesn't look right." });
  // the person's record applies only when sending to their own address
  const ownAddr = contact && String(contact.work_email || "").trim().toLowerCase() === to;
  const consent = await outreach.consentCheck(user.org_id, to, ownAddr ? contact : null, false);
  if (consent && consent.refuse) return okJSON({ ok: false, error: consent.error });

  const mailbox = await outreach.mailboxFor(user.id);
  if (!mailbox) {
    const probe = await sb.rest("crm_mailboxes?select=id&limit=1");
    if (!probe.ok) return okJSON({ ok: true, skipped: "The CRM's mail tables aren't installed yet (crm-sequences.sql)." });
    return okJSON({ ok: false, error: "Connect your Gmail first (Settings → Connect Gmail and Calendar)." });
  }

  const msg = { to: to, toName: contact && contact.full_name, subject: subject, body: text,
    threadId: body.threadId ? String(body.threadId).slice(0, 100) : null, inReplyTo: body.inReplyTo ? String(body.inReplyTo).slice(0, 300) : null };
  const s = await outreach.sendGmail(mailbox, msg);
  if (!s.sent) return okJSON({ ok: false, error: s.error });

  // counted toward today's Gmail total (a person clicked Send, so the cap that
  // holds back sequences doesn't stop it)
  const settings = await outreach.orgSettings(user.org_id);
  await sb.rest("rpc/crm_count_send", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ p_mailbox: mailbox.id, p_day: bd.localClock(new Date(), settings && settings.timezone).today }) });
  let emailId = null;
  try { emailId = await outreach.logGmailEmail(mailbox, msg, s); } catch (e) { /* the send stands */ }
  if (contact) {
    // plain insert: the dedup index is partial, so a repeat comes back 409 (fine)
    await sb.rest("prospect_touches", {
      method: "POST", headers: JSON_MIN,
      body: JSON.stringify({ org_id: user.org_id, company_id: contact.company_id, contact_id: contact.id, touch_type: "email", direction: "outbound",
        subject: subject, body: text.slice(0, 20000), email_id: emailId, source: "gmail", dedup_key: "gmail:" + s.id,
        meta: { gmail_id: s.id, thread_id: s.threadId }, created_by: user.id })
    });
  }
  return okJSON({ ok: true, email_id: emailId, gmail_id: s.id, thread_id: s.threadId });
};
