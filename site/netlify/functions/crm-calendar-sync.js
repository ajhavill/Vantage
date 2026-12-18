// schedule: @hourly
//
// Vantage CRM — crm-calendar-sync. Logs meetings with people in the CRM from
// each teammate's connected Google Calendar (read-only; no booking links).
//
// Looks at events from 7 days back to 14 days ahead. An event with an attendee
// whose email matches a person in the CRM becomes ONE 'meeting' touch on their
// timeline (dedup 'gcal:<event id>', dated at the event's start). Once the
// meeting's day has come (today or past, in the firm's time zone), anyone at it
// who is in a sequence is marked as met through _warm.markWarm, the existing
// meeting logic: their sequence stops, their stage moves to 'meeting' and never
// backward, and the tenancy follows. Each meeting is applied once
// (prospect_enrollments.meeting_at).
//
// Callers: Netlify's scheduler, or a signed-in teammate ({run:"now", token}).
// Exits quietly when Google isn't set up, the CRM isn't installed or nobody has
// connected Google.

const sb = require("./_sb");
const bd = require("./_bd");
const g = require("./_google");
const warm = require("./_warm");
const outreach = require("./_outreach");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };
const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };
const BACK_DAYS = 7, AHEAD_DAYS = 14;
const quoteIn = (list) => "(" + list.map((x) => '"' + String(x).replace(/["\\]/g, "") + '"').join(",") + ")";

async function events(tok, now) {
  const out = [];
  let pageToken = null;
  const qs = "singleEvents=true&orderBy=startTime&maxResults=250&timeMin=" + encodeURIComponent(new Date(now.getTime() - BACK_DAYS * 86400000).toISOString()) +
    "&timeMax=" + encodeURIComponent(new Date(now.getTime() + AHEAD_DAYS * 86400000).toISOString());
  for (let page = 0; page < 4; page++) {
    const r = await g.calendar(tok, "calendars/primary/events?" + qs + (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : ""));
    if (!r.ok) return { error: "Calendar " + r.status };
    out.push.apply(out, (r.data && r.data.items) || []);
    pageToken = r.data && r.data.nextPageToken;
    if (!pageToken) break;
  }
  return { items: out };
}

function startOf(ev) {
  const s = ev && ev.start || {};
  if (s.dateTime) return new Date(s.dateTime);
  if (s.date) return new Date(s.date + "T12:00:00Z");
  return null;
}

async function syncCalendar(org, mb, ctx) {
  const res = { mailbox: mb.address, events: 0, logged: 0, met: 0 };
  const t = await outreach.tokenFor(mb, ctx.tokenCache);
  if (!t.token) { res.error = "sign-in"; return res; }
  const ev = await events(t.token, ctx.now);
  if (ev.error) { await g.markMailbox(mb.id, { last_error: ev.error }); res.error = ev.error; return res; }
  const me = String(mb.address || "").toLowerCase();

  const list = ev.items.filter((e) => e && e.id && e.status !== "cancelled" && Array.isArray(e.attendees) && startOf(e));
  res.events = list.length;
  const addrs = {};
  list.forEach((e) => e.attendees.forEach((a) => {
    const em = String((a && a.email) || "").toLowerCase();
    if (em && em !== me && !ctx.team[em] && !(a && a.resource)) addrs[em] = true;
  }));
  const keys = Object.keys(addrs);
  const contacts = {};
  for (let i = 0; i < keys.length; i += 80) {
    const r = await sb.rest("prospect_contacts?org_id=eq." + org + "&email_key=in." + encodeURIComponent(quoteIn(keys.slice(i, i + 80))) + "&select=id,company_id,full_name,email_key");
    ((r.ok && r.data) || []).forEach((c) => { if (!contacts[c.email_key]) contacts[c.email_key] = c; });
  }

  for (const e of list) {
    // people from the CRM at this meeting (the organizer declining doesn't count them out; a guest who declined does)
    const people = [];
    e.attendees.forEach((a) => {
      const c = contacts[String((a && a.email) || "").toLowerCase()];
      if (c && a.responseStatus !== "declined" && people.indexOf(c) < 0) people.push(c);
    });
    if (!people.length) continue;
    const start = startOf(e);
    const first = people[0];
    const touch = await sb.rest("prospect_touches", {
      method: "POST", headers: JSON_REP,
      body: JSON.stringify({ org_id: org, company_id: first.company_id, contact_id: first.id, touch_type: "meeting", direction: "outbound",
        occurred_at: start.toISOString(), subject: e.summary ? String(e.summary).slice(0, 300) : "Meeting", outcome: "meeting on calendar",
        source: "calendar", dedup_key: "gcal:" + e.id, created_by: mb.owner_id,
        meta: { event_id: e.id, start: (e.start && (e.start.dateTime || e.start.date)) || null, end: (e.end && (e.end.dateTime || e.end.date)) || null,
          contacts: people.map((p) => p.id), calendar_of: mb.owner_id, location: e.location ? String(e.location).slice(0, 200) : null } })
    });
    if (touch.ok) res.logged++;

    // the meeting's day has come: it counts as met
    const day = bd.localClock(start, ctx.timezone).today;
    if (day > ctx.today) continue;
    const er = await sb.rest("prospect_enrollments?org_id=eq." + org + "&contact_id=in.(" + people.map((p) => p.id).join(",") + ")&select=" +
      encodeURIComponent(warm.ENR_SELECT + ",meeting_at"));
    for (const enr of ((er.ok && er.data) || [])) {
      if (enr.status === "meeting" || enr.status === "client") continue;
      if (enr.meeting_at && Date.parse(enr.meeting_at) >= start.getTime()) continue;   // this meeting (or a later one) already applied
      if (enr.enrolled_at && Date.parse(enr.enrolled_at) > start.getTime()) continue;  // before they were in outreach
      const out = await warm.markWarm(org, enr, { reason: "Meeting held", pause: true, status: "meeting", call: false, source: "manual",
        key: "gcal:" + e.id });
      if (out.ok) {
        await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + enr.id, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ meeting_at: start.toISOString() }) });
        res.met++;
      }
    }
  }
  await g.markMailbox(mb.id, { calendar_synced_at: new Date().toISOString() });
  return res;
}

async function run(org, now) {
  now = now || new Date();
  const mr = await sb.rest("crm_mailboxes?org_id=eq." + org + "&status=eq.connected&select=id,org_id,owner_id,address,owner:profiles(full_name)");
  if (!mr.ok) return { ok: true, skipped: "The CRM's mail tables aren't installed yet." };
  const boxes = (mr.data || []).filter((m) => m.address);
  if (!boxes.length) return { ok: true, skipped: "Nobody has connected Google yet." };
  const settings = await outreach.orgSettings(org);
  const team = {};
  const pr = await sb.rest("profiles?org_id=eq." + org + "&role=neq.client&select=email");
  ((pr.ok && pr.data) || []).forEach((p) => { if (p.email) team[String(p.email).toLowerCase()] = true; });
  boxes.forEach((m) => { team[String(m.address).toLowerCase()] = true; });
  const tz = settings && settings.timezone;
  const ctx = { now: now, tokenCache: {}, team: team, timezone: tz, today: bd.localClock(now, tz).today };
  const results = [];
  for (const mb of boxes) {
    try { results.push(await syncCalendar(org, mb, ctx)); }
    catch (e) { results.push({ mailbox: mb.address, error: String((e && e.message) || e).slice(0, 200) }); }
  }
  return { ok: true, mailboxes: results };
}

exports.handler = async (event) => {
  if (!sb.configured()) return okJSON({ ok: true, skipped: "The database isn't configured." });
  const who = await warm.caller(event);
  if (!who) return { statusCode: 401, body: "unauthorized" };
  if (!g.configured()) return okJSON({ ok: true, skipped: "Google isn't set up yet (" + g.missing().join(", ") + ")." });
  const org = await warm.orgId();
  if (!org) return okJSON({ ok: true, skipped: "No firm found." });
  const out = await run(org, new Date());
  if (!out.skipped) {
    const counts = { mailboxes: out.mailboxes.length, logged: 0, met: 0 };
    out.mailboxes.forEach((r) => { counts.logged += r.logged || 0; counts.met += r.met || 0; });
    await warm.logRun(org, "crm-calendar-sync", !out.mailboxes.some((r) => r.error), who + " run", counts);
  }
  return okJSON(out);
};
exports._run = run;
