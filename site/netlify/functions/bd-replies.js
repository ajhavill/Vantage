// Vantage — bd-replies (Netlify SCHEDULED function; also "Check now" from BD).
//
// FALLBACK ONLY. Since the CRM, replies are read from each broker's own
// connected Gmail by crm-mail-sync. This older single-mailbox reader runs only
// while nobody has connected Gmail in the CRM; once anyone has, it steps aside
// (so a reply is never handled twice). Both use _warm.handleReply.
//
// Reply detection. Looks in the Gmail mailbox that outreach replies land in for
// messages FROM anyone currently in outreach. A reply stops that person's
// sequence, marks them warm, and puts a call on today's list with the first
// line of what they wrote.
//
// It only reads: message ids, the From header and Gmail's short snippet. It
// never sends, labels, or changes mail.
//
// Idle until these are set in Netlify (never in the repo):
//   GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN
// (an OAuth client with the gmail.readonly scope, authorized once for the
// mailbox). Also SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.

const sb = require("./_sb");
const warm = require("./_warm");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const FINISHED_WATCH_DAYS = 30;
function configured() { return !!(process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN); }

async function accessToken() {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GMAIL_CLIENT_ID, client_secret: process.env.GMAIL_CLIENT_SECRET,
      refresh_token: process.env.GMAIL_REFRESH_TOKEN, grant_type: "refresh_token" }).toString()
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error("Gmail sign-in failed (" + res.status + "): " + String(j.error_description || j.error || "").slice(0, 120));
  return j.access_token;
}
async function gmail(tok, path) {
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, { headers: { Authorization: "Bearer " + tok } });
  if (!res.ok) throw new Error("Gmail " + res.status + " on " + path.split("?")[0]);
  return res.json();
}
const addrOf = warm.addrOf;

// true when any teammate has connected Gmail in the CRM (crm-mail-sync then
// reads replies). A missing table (the CRM isn't installed) means no.
// The old shared inbox steps aside only when that same inbox is connected in the
// CRM (then crm-mail-sync reads it). Replies to emails sent through Resend still
// land in the shared inbox, so it keeps being read until then.
async function crmMailboxesConnected(org) {
  const shared = String(process.env.RESEND_FROM || process.env.EMAIL_FROM || "").toLowerCase();
  const m = shared.match(/[a-z0-9._%+-]+@[a-z0-9.-]+/);
  if (!m) return false;
  const r = await sb.rest("crm_mailboxes?org_id=eq." + org + "&status=eq.connected&select=address");
  return r.ok && Array.isArray(r.data) && r.data.some((x) => String(x.address || "").toLowerCase() === m[0]);
}

exports.handler = async (event) => {
  const who = await warm.caller(event);
  if (!who) return { statusCode: 401, body: "unauthorized" };
  const org = await warm.orgId();
  if (!org) return okJSON({ ok: false, error: "No org found." });
  if (await crmMailboxesConnected(org)) {
    return okJSON({ ok: true, skipped: "Replies are read from each teammate's connected Gmail in the CRM now." });
  }
  if (!configured()) {
    return okJSON({ ok: false, error: "Gmail isn't connected yet (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN)." });
  }

  // Everyone still in outreach who has an email address, plus people whose
  // program finished in the last 30 days: a reply to the last email often
  // comes after it.
  // Read in pages: the database caps one response at 1000 rows whatever the
  // limit asks for, and anyone left off this list would never be stopped.
  const er = { ok: true, status: 200, data: [] };
  for (let page = 0; page < 100; page++) {
    const r = await sb.rest("prospect_enrollments?org_id=eq." + org + "&status=in.(active,complete)&select=" + encodeURIComponent(warm.ENR_SELECT + ",completed_at") +
      "&order=id.asc&limit=1000&offset=" + (page * 1000));
    if (!r.ok) { er.ok = false; er.status = r.status; break; }
    const got = Array.isArray(r.data) ? r.data : [];
    er.data.push.apply(er.data, got);
    if (got.length < 1000) break;
  }
  if (!er.ok) { await warm.logRun(org, "bd-replies", false, "roster read failed (" + er.status + ")", null); return okJSON({ ok: false, error: "Couldn't read the outreach roster." }); }
  const since = Date.now() - FINISHED_WATCH_DAYS * 86400000;
  // one address can be enrolled more than once (the same person under two
  // company records): a reply stops every one of them
  const byEmail = {};
  (er.data || []).forEach((e) => {
    if (e.status === "complete" && !(e.completed_at && Date.parse(e.completed_at) >= since)) return;
    const a = e.contact && e.contact.work_email;
    if (a) { const k = String(a).trim().toLowerCase(); (byEmail[k] = byEmail[k] || []).push(e); }
  });
  const emails = Object.keys(byEmail);

  let replies = 0, checked = 0;
  try {
    const tok = emails.length ? await accessToken() : null;
    for (let i = 0; i < emails.length; i += 25) {
      const q = "from:(" + emails.slice(i, i + 25).join(" OR ") + ") newer_than:3d -in:sent";
      const list = await gmail(tok, "messages?maxResults=50&q=" + encodeURIComponent(q));
      for (const m of (list.messages || [])) {
        const msg = await gmail(tok, "messages/" + m.id + "?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Auto-Submitted");
        checked++;
        const h = {}; ((msg.payload && msg.payload.headers) || []).forEach((x) => { h[x.name.toLowerCase()] = x.value; });
        if (warm.isAutoReply(h)) continue;
        const list2 = byEmail[addrOf(h.from)];
        if (!list2) continue;
        const out = await warm.handleReply(org, list2, { subject: h.subject, snippet: msg.snippet, internalDate: msg.internalDate }, { touch: true });
        if (!out.hit.length) continue;
        // one reply is enough for each enrollment it answers
        const rest = list2.filter((enr) => out.hit.indexOf(enr) < 0);
        if (rest.length) byEmail[addrOf(h.from)] = rest; else delete byEmail[addrOf(h.from)];
        const any = out.any;
        if (any) replies++;
      }
    }
  } catch (e) {
    await warm.logRun(org, "bd-replies", false, String(e.message || e).slice(0, 300), { watching: emails.length, replies: replies });
    return okJSON({ ok: false, error: String(e.message || e) });
  }
  const counts = { watching: emails.length, messages_checked: checked, replies: replies };
  await warm.logRun(org, "bd-replies", true, who + " run", counts);
  return okJSON({ ok: true, counts: counts });
};
exports._addrOf = addrOf;
