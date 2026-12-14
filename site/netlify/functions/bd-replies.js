// Vantage — bd-replies (Netlify SCHEDULED function; also "Check now" from BD).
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
// "Pat Example <pat@example.com>" -> "pat@example.com"
function addrOf(from) {
  const m = /<([^>]+)>/.exec(String(from || ""));
  return (m ? m[1] : String(from || "")).trim().toLowerCase();
}

exports.handler = async (event) => {
  const who = await warm.caller(event);
  if (!who) return { statusCode: 401, body: "unauthorized" };
  const org = await warm.orgId();
  if (!org) return okJSON({ ok: false, error: "No org found." });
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
        // out-of-office and other machine replies are not a person raising their hand
        if (h["auto-submitted"] && h["auto-submitted"].toLowerCase() !== "no") continue;
        if (/^(automatic reply|auto[- ]?reply|out of (the )?office|undeliverable|delivery status)/i.test(h.subject || "")) continue;
        const list2 = byEmail[addrOf(h.from)];
        if (!list2) continue;
        // mail from before they were put in outreach is not a reply to it
        const hit = list2.filter((enr) => !(msg.internalDate && enr.enrolled_at && Number(msg.internalDate) < Date.parse(enr.enrolled_at)));
        if (!hit.length) continue;
        // one reply is enough for each enrollment it answers
        const rest = list2.filter((enr) => hit.indexOf(enr) < 0);
        if (rest.length) byEmail[addrOf(h.from)] = rest; else delete byEmail[addrOf(h.from)];
        const snippet = String(msg.snippet || "").replace(/\s+/g, " ").slice(0, 200);
        let any = false;
        for (let j = 0; j < hit.length; j++) {
          const enr = hit[j];
          // a do-not-contact company's reply is recorded, but no call is put on Today
          const dnc = !!(enr.company && enr.company.status === "do_not_contact");
          // The roster above was read before this loop; a meeting may have been
          // logged since. markWarm moves status forward only (never meeting ->
          // responded), for the enrollment and the tenancy, so the reply is
          // recorded without undoing a later stage.
          const out = await warm.markWarm(org, enr, Object.assign({
            reason: "Replied to your email", detail: "Subject: " + (h.subject || "") + "\nThey wrote: " + snippet,
            pause: true, source: "manual", key: "reply", call: !dnc,
            touch: { type: "email", direction: "inbound", outcome: "replied", notes: snippet }
          }, j > 0 ? { call: false } : {}));   // one warm call for the person, not one per enrollment
          if (out.ok) any = true;
        }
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
