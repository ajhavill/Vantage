// schedule: @hourly   (runs every hour; the function itself only sends on weekdays, Mon-Fri,
//                      at each firm's digest_hour in the firm's own time zone)
//
// Vantage CRM — crm-digest: the weekday morning digest email.
//
// For each firm whose crm_settings.digest_enabled is on, when it is digest_hour on a
// weekday in crm_settings.timezone, every active teammate (broker, admin, assistant;
// never a client) gets one short email to their own login address with:
//   tasks due today + overdue, sequence steps waiting for approval, replies since the
//   last digest, meetings today, renewal windows that opened since the last digest.
// Nobody with nothing to report gets an email.
//
// Safe to invoke by hand or twice: crm_digest_log holds one row per person per local
// day, claimed BEFORE sending, so a re-run in the same hour never double-sends.
// Quiet exits (200 {ok:true, skipped}) when Supabase or Resend isn't configured, the
// CRM tables don't exist yet, or no firm has the digest switched on.

const sb = require("./_sb");
const enc = encodeURIComponent;
const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Local calendar facts for a time zone: {date:'YYYY-MM-DD', hour, weekday 0-6, offsetMin}
function localParts(tz, now) {
  now = now || new Date();
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: tz || "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(now);
  } catch (e) {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(now);
  }
  const g = (t) => (parts.filter((p) => p.type === t)[0] || {}).value;
  const y = +g("year"), mo = +g("month"), d = +g("day"), h = +g("hour") % 24, mi = +g("minute");
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  const offsetMin = Math.round((asUtc - Math.floor(now.getTime() / 60000) * 60000) / 60000);
  return { date: y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0"), hour: h, weekday: WEEKDAYS.indexOf(g("weekday")), offsetMin };
}

// Should this firm get its digest right now?
function shouldSend(settings, now) {
  if (!settings || !settings.digest_enabled) return { send: false, why: "off" };
  const lp = localParts(settings.timezone, now);
  if (lp.weekday === 0 || lp.weekday === 6) return { send: false, why: "weekend", local: lp };
  const hour = settings.digest_hour == null ? 6 : +settings.digest_hour;
  if (lp.hour !== hour) return { send: false, why: "not digest hour", local: lp };
  return { send: true, local: lp };
}

// The window "since the last digest": 24 h, or back to Friday's on a Monday.
function sinceIso(lp, now) {
  const hours = lp.weekday === 1 ? 72 : 24;
  return new Date((now || new Date()).getTime() - hours * 3600000).toISOString();
}
// UTC bounds of the local day
function dayBounds(lp) {
  const start = Date.parse(lp.date + "T00:00:00Z") - lp.offsetMin * 60000;
  return { start: new Date(start).toISOString(), end: new Date(start + 86400000).toISOString() };
}

// Pure: pick one teammate's items out of the firm-wide data.
// org = {tasks, approvals, replies, meetings, renewals}; each row carries owner ids.
function digestFor(user, org, today) {
  const mine = (r) => r.owner_id === user.id || (r.contact_owner_id && r.contact_owner_id === user.id) || (!r.contact_owner_id && r.company_owner_id === user.id);
  const tasks = (org.tasks || []).filter((t) => t.owner_id === user.id);
  return {
    overdue: tasks.filter((t) => t.due_date && t.due_date < today),
    dueToday: tasks.filter((t) => t.due_date === today),
    approvals: (org.approvals || []).filter(mine),
    replies: (org.replies || []).filter(mine),
    meetings: (org.meetings || []).filter((m) => m.created_by === user.id || mine(m)),
    renewals: (org.renewals || []).filter((r) => r.owner_id === user.id)
  };
}
function digestCount(d) { return d.overdue.length + d.dueToday.length + d.approvals.length + d.replies.length + d.meetings.length + d.renewals.length; }

function escHtml(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function fmtDay(iso) {
  if (!iso) return "";
  const d = new Date(String(iso).slice(0, 10) + "T12:00:00Z");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}
function fmtTime(iso, tz) {
  try { return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz || "America/Los_Angeles" }); } catch (e) { return ""; }
}
function plural(n, one, many) { return n + " " + (n === 1 ? one : many || one + "s"); }

// Pure: the email itself. Returns {subject, html, text}.
function buildEmail(user, d, opts) {
  opts = opts || {};
  const site = opts.site || "";
  const tz = opts.timezone;
  const first = String(user.full_name || user.email || "").split(/[\s@]/)[0] || "there";
  const sections = [];
  const who = (r) => [r.contact_name, r.company_name].filter(Boolean).join(", ");
  if (d.overdue.length) sections.push({ title: "Overdue", items: d.overdue.map((t) => t.title + " (due " + fmtDay(t.due_date) + ")"), link: "#today" });
  if (d.dueToday.length) sections.push({ title: "Due today", items: d.dueToday.map((t) => t.title + (t.priority === "high" ? " (high priority)" : "")), link: "#today" });
  if (d.meetings.length) sections.push({ title: "Meetings today", items: d.meetings.map((m) => fmtTime(m.occurred_at, tz) + ": " + (m.subject || "Meeting") + (who(m) ? " with " + who(m) : "")), link: "#today" });
  if (d.replies.length) sections.push({ title: "New replies", items: d.replies.map((r) => (who(r) || "Someone") + (r.subject ? ': "' + r.subject + '"' : "")), link: "#today" });
  if (d.approvals.length) sections.push({ title: "Waiting for your approval", items: d.approvals.map((a) => (a.step_label || ({ email: "Email", call: "Call", mail: "Letter" }[a.touch_type] || "Step")) + " for " + (who(a) || "a contact")), link: "#sequences" });
  if (d.renewals.length) sections.push({ title: "Renewal windows just opened", items: d.renewals.map((r) => r.title + (r.lease_expiration ? " (lease ends " + fmtDay(r.lease_expiration) + ")" : "")), link: "#renewals" });

  const bits = [];
  if (d.overdue.length + d.dueToday.length) bits.push(plural(d.overdue.length + d.dueToday.length, "task"));
  if (d.meetings.length) bits.push(plural(d.meetings.length, "meeting"));
  if (d.replies.length) bits.push(plural(d.replies.length, "reply", "replies"));
  if (d.approvals.length) bits.push(plural(d.approvals.length, "approval"));
  if (d.renewals.length) bits.push(plural(d.renewals.length, "renewal"));
  const subject = "Your day: " + bits.join(", ");

  const MAX = 8;
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;color:#1A2230;line-height:1.5">' +
    '<p style="margin:0 0 16px">Good morning, ' + escHtml(first) + ". Here's what needs you today.</p>" +
    sections.map((s) => '<h3 style="font-size:14px;margin:18px 0 6px;color:#1B2A4A">' + escHtml(s.title) + " (" + s.items.length + ")</h3>" +
      '<ul style="margin:0;padding-left:18px">' + s.items.slice(0, MAX).map((i) => "<li>" + escHtml(i) + "</li>").join("") +
      (s.items.length > MAX ? '<li style="color:#8A93A0">and ' + (s.items.length - MAX) + " more</li>" : "") + "</ul>").join("") +
    (site ? '<p style="margin:22px 0 0"><a href="' + escHtml(site + "/crm.html#today") + '" style="background:#1B2A4A;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">Open Today</a></p>' : "") +
    '<p style="color:#8A93A0;font-size:12px;margin:22px 0 0">Your weekday digest from the Vantage CRM. An admin can switch it off in CRM Settings.</p></div>';
  const text = "Good morning, " + first + ". Here's what needs you today.\n\n" +
    sections.map((s) => s.title + " (" + s.items.length + ")\n" + s.items.slice(0, MAX).map((i) => "- " + i).join("\n") + (s.items.length > MAX ? "\n- and " + (s.items.length - MAX) + " more" : "")).join("\n\n") +
    (site ? "\n\nOpen Today: " + site + "/crm.html#today" : "") + "\n";
  return { subject, html, text };
}

// ---------------------------------------------------------------- database
function rows(r) { return r && r.ok && Array.isArray(r.data) ? r.data : []; }
function flat(r) {
  const c = r.prospect_contacts || {}, co = r.prospect_companies || {};
  return Object.assign({}, r, { contact_name: r.contact_name || c.full_name || null, company_name: r.company_name || co.name || null, contact_owner_id: c.owner_id || null, company_owner_id: co.owner_id || null });
}

async function loadOrgData(orgId, lp, since) {
  const o = "org_id=eq." + enc(orgId);
  const day = dayBounds(lp);
  const [tasks, approvals, replies, meetings, renewals] = await Promise.all([
    sb.rest("crm_tasks?" + o + "&done=eq.false&due_date=lte." + lp.date + "&select=id,title,due_date,priority,owner_id,kind&order=due_date.asc&limit=1000"),
    sb.rest("bd_queue?" + o + "&status=eq.pending&due_date=lte." + lp.date + "&prospect_contact_id=not.is.null&select=id,touch_type,step_label,contact_name,company_name,due_date,prospect_contacts(full_name,owner_id)&limit=1000"),
    sb.rest("prospect_touches?" + o + "&direction=eq.inbound&touch_type=eq.email&occurred_at=gte." + enc(since) + "&select=id,subject,occurred_at,created_by,prospect_contacts(full_name,owner_id),prospect_companies(name,owner_id)&order=occurred_at.desc&limit=500"),
    sb.rest("prospect_touches?" + o + "&touch_type=eq.meeting&occurred_at=gte." + enc(day.start) + "&occurred_at=lt." + enc(day.end) + "&select=id,subject,occurred_at,created_by,prospect_contacts(full_name,owner_id),prospect_companies(name,owner_id)&order=occurred_at.asc&limit=500"),
    sb.rest("crm_opportunities?" + o + "&pipeline=eq.renewals&created_at=gte." + enc(since) + "&select=id,title,owner_id,lease_expiration,sf&limit=500")
  ]);
  return {
    tasks: rows(tasks), approvals: rows(approvals).map(flat), replies: rows(replies).map(flat),
    meetings: rows(meetings).map(flat), renewals: rows(renewals)
  };
}

async function sendEmail(to, mail) {
  const from = process.env.RESEND_FROM || process.env.EMAIL_FROM || "Vantage <onboarding@resend.dev>";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject: mail.subject, html: mail.html, text: mail.text })
  });
  return res.ok;
}

async function run(now) {
  now = now || new Date();
  if (!sb.configured()) return { ok: true, skipped: "not set up" };
  const st = await sb.rest("crm_settings?digest_enabled=eq.true&select=org_id,digest_enabled,digest_hour,timezone");
  if (!st.ok) return { ok: true, skipped: "not set up" };   // CRM tables not installed yet
  const orgs = rows(st);
  if (!orgs.length) return { ok: true, skipped: "digest off" };
  if (!process.env.RESEND_API_KEY) return { ok: true, skipped: "email not set up" };
  const logCheck = await sb.rest("crm_digest_log?select=user_id&limit=1");
  if (!logCheck.ok) return { ok: true, skipped: "not set up" };   // crm-forms.sql not run

  const out = { ok: true, sent: 0, empty: 0, already: 0, failed: 0, orgs: [] };
  for (const s of orgs) {
    const gate = shouldSend(s, now);
    if (!gate.send) { out.orgs.push({ org_id: s.org_id, skipped: gate.why }); continue; }
    const lp = gate.local;
    const team = rows(await sb.rest("profiles?org_id=eq." + enc(s.org_id) + "&role=in.(broker,org_admin,platform_admin,assistant)&select=id,email,full_name,role,active"))
      .filter((p) => p.active !== false && p.email);
    const data = await loadOrgData(s.org_id, lp, sinceIso(lp, now));
    for (const u of team) {
      const d = digestFor(u, data, lp.date);
      // claim today's slot first: a second run in the same hour finds it taken
      const claim = await sb.rest("crm_digest_log?on_conflict=user_id,digest_date", {
        method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" },
        body: JSON.stringify({ user_id: u.id, digest_date: lp.date, org_id: s.org_id, status: digestCount(d) ? "claimed" : "empty" })
      });
      if (!rows(claim).length) { out.already++; continue; }
      if (!digestCount(d)) { out.empty++; continue; }
      let ok = false;
      try { ok = await sendEmail(u.email, buildEmail(u, d, { site: sb.siteUrl(), timezone: s.timezone })); } catch (e) { ok = false; }
      if (ok) {
        out.sent++;
        await sb.rest("crm_digest_log?user_id=eq." + u.id + "&digest_date=eq." + lp.date, { method: "PATCH", headers: JSON_REP, body: JSON.stringify({ status: "sent", sent_at: now.toISOString() }) });
      } else {
        out.failed++;
        // release the claim so a manual re-run this hour can try again
        await sb.rest("crm_digest_log?user_id=eq." + u.id + "&digest_date=eq." + lp.date + "&status=eq.claimed", { method: "DELETE" });
      }
    }
    out.orgs.push({ org_id: s.org_id, date: lp.date, team: team.length });
  }
  await sb.rest("cron_runs?on_conflict=name", {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ name: "crm-digest", last_run: now.toISOString() })
  });
  return out;
}

exports.handler = async () => {
  try { return okJSON(await run(new Date())); }
  catch (e) { console.error("crm-digest", e && e.message); return okJSON({ ok: false, error: "Digest run failed." }); }
};

exports._test = { localParts, shouldSend, sinceIso, dayBounds, digestFor, digestCount, buildEmail, run };
