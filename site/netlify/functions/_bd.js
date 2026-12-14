// Shared BD cadence logic for Vantage functions (bd-cadence, bd-queue-act,
// bd-overview) and for tools/bd-test.js. Pure — no I/O, no env vars.
//
// Since the program BUILDER (bd-builder.sql), the program definition lives in
// bd_templates rows: label, day_offset (ordering truth), touch_type, copy, and
// an optional attachment. The engine works off a STEPS array built by
// stepsFrom(rows); DEFAULT_STEPS (the original v2 10-step program) is the
// reference program (tests, documentation). An org with no rows has NO program:
// the engine drafts nothing rather than mailing placeholder text. It carries
// TWO calls: Andrew's rule is at most two cold calls per program; any further
// call comes from a warm signal.
//
// State contract (unchanged): HubSpot marketing_program_step = the POSITION of
// the last COMPLETED step (1-based, empty/0 = not started); next_touch_date is
// when the next touch is due. Completing queue position P sets step=P and
// next_touch_date = today + (steps[P].day_offset - steps[P-1].day_offset).
//
// Files prefixed with "_" are NOT deployed as their own functions by Netlify.

var DEFAULT_STEPS = [
  { day_offset: 1,  type: "mail",  label: "Brochure + hand-written note" },
  { day_offset: 9,  type: "call",  label: "Call #1 — reference the brochure (VM ok, bridge email after)" },
  { day_offset: 15, type: "email", label: "Email #1 — submarket snapshot" },
  { day_offset: 28, type: "email", label: "Email #2 — building-specific hook" },
  { day_offset: 35, type: "mail",  label: "Unique-value letter, hand-signed" },
  { day_offset: 41, type: "call",  label: "Call #2 — VM referencing the letter" },
  { day_offset: 48, type: "email", label: "Email #3 — direct meeting ask" },
  { day_offset: 61, type: "email", label: "Email #4 — professional breakup" }
].map(function (s, i) { return { pos: i + 1, day_offset: s.day_offset, type: s.type, label: s.label, subject: null, body: s.label, attachment_path: null }; });

// Build the ordered steps array from bd_templates rows. day_offset is the
// ordering truth (display `step` may lag after builder edits); rows without a
// day_offset sort by their legacy step number after all dated rows.
// An email step with no body (what "+ Add step" leaves behind) is not a step
// yet: it is left out instead of mailing the prospect its label. No rows at all
// means no program: [] (the engine then drafts nothing).
// A row's collateral comes from attachment_path, or from the asset it points at
// (asset_id -> bd_assets.file_path, read as the embedded `asset`).
function stepsFrom(rows) {
  var list = (rows || []).slice().filter(function (r) {
    if (!r || !(r.body != null || r.label)) return false;
    var type = ["email", "call", "mail"].indexOf(r.touch_type) >= 0 ? r.touch_type : "email";
    return type !== "email" || !!String(r.body || "").trim();
  });
  if (!list.length) return [];
  list.sort(function (a, b) {
    var da = a.day_offset != null ? a.day_offset : 1000 + (a.step || 0);
    var db = b.day_offset != null ? b.day_offset : 1000 + (b.step || 0);
    if (da !== db) return da - db;
    return (a.step || 0) - (b.step || 0);
  });
  return list.map(function (r, i) {
    return {
      pos: i + 1,
      id: r.id || null,
      day_offset: r.day_offset != null ? r.day_offset : (i ? list[i - 1].day_offset + 7 : 1),
      type: ["email", "call", "mail"].indexOf(r.touch_type) >= 0 ? r.touch_type : "email",
      label: r.label || ("Step " + (i + 1)),
      subject: r.subject || null,
      body: r.body || r.label || "",
      attachment_path: r.attachment_path || (r.asset && r.asset.file_path) || null
    };
  });
}

// Is this email draft only a placeholder (no body, the step's label standing
// in for one, or a "[fill this in]" gap left in it)? Such a draft is never sent.
function isPlaceholderEmail(row) {
  var body = String((row && row.body) || "").trim();
  if (!body) return true;
  // "[fill this in]" gaps are only in program and hand-written drafts; a news note
  // quotes a real headline, which may carry "[Updated]" and must still send
  if (!(row && row.source === "signal") && /\[[^\]\n]+\]/.test(body + " " + ((row && row.subject) || ""))) return true;
  var label = String((row && row.step_label) || "").replace(/^Step \d+\/\d+ — /, "").trim();
  return !!label && body === label;
}

// Where a person stands is recorded as a POSITION, and builder edits move
// positions: a step added earlier in the program would re-send the email they
// just got; a step removed would skip one. So each drafted program touch also
// carries its place in the CALENDAR in its dedup key ("...|d15.0" = the first
// step on day 15). doneFromKey(key, steps) turns the last completed touch back
// into "how many steps of the CURRENT program are behind them": every step on an
// earlier day, plus the same-day steps up to the one completed. null when the
// key predates this (the stored position is used then).
// A key drafted from a builder step also names that step ("|s<template id>"):
// when the step still exists, it decides, so moving a step the person already
// got to a later day never makes it count as not done (and get sent again).
function stepTag(step) { return step && step.id ? "|s" + step.id : ""; }
function calendarTag(steps, i) {
  var d = steps[i].day_offset, k = 0;
  for (var j = 0; j < i; j++) if (steps[j].day_offset === d) k++;
  return "d" + d + "." + k;
}
function doneFromKey(key, steps) {
  var m = /\|d(-?\d+)\.(\d+)$/.exec(String(key || ""));
  if (!m || !steps || !steps.length) return null;
  var sm = /\|s([^|]+)\|d-?\d+\.\d+$/.exec(String(key));
  if (sm) {
    for (var i = 0; i < steps.length; i++) if (steps[i].id != null && String(steps[i].id) === sm[1]) return i + 1;
  }
  var d = parseInt(m[1], 10), k = parseInt(m[2], 10), before = 0, same = 0;
  steps.forEach(function (s) { if (s.day_offset < d) before++; else if (s.day_offset === d) same++; });
  return before + Math.min(k + 1, same);
}

// The next touch never lands on a weekend: Saturday and Sunday roll to Monday,
// the same as start dates.
function weekday(d) {
  var day = d.getUTCDay();
  return day === 6 ? addDays(d, 2) : day === 0 ? addDays(d, 1) : d;
}

// Program states that PAUSE the cadence (matched loosely so we never depend on
// HubSpot internal option names). "None" = not being marketed — skip.
function isPaused(status) {
  var s = String(status || "").toLowerCase();
  if (!s) return false;
  if (/^none$/.test(s.trim())) return true;
  return /respond|meeting|convert|never/.test(s);
}

// {{merge}} fields. Unknown fields render as "" so a template never ships
// literal braces to a prospect.
function mergeTemplate(str, ctx) {
  return String(str || "").replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, function (m, k) {
    var v = ctx && ctx[k.toLowerCase()];
    return v == null ? "" : String(v);
  });
}

function toDate(s) {
  if (!s) return null;
  var d = new Date(String(s).slice(0, 10) + "T00:00:00Z");
  return isNaN(d) ? null : d;
}
function iso(d) { return d.toISOString().slice(0, 10); }
function addDays(d, n) { return new Date(d.getTime() + n * 86400000); }

// Decide which queue rows to draft today. contacts = HubSpot contact objects
// ({id, properties:{...}}), steps = stepsFrom(bd_templates rows), today = Date
// at UTC midnight. Returns { rows: [...], skipped: [{id, why}] }.
function planTouches(contacts, steps, today) {
  steps = steps || DEFAULT_STEPS;
  if (!steps.length) return { rows: [], skipped: (contacts || []).map(function (c) { return { id: c && c.id, why: "the program has no steps" }; }) };
  var last = steps.length;
  var rows = [], skipped = [];
  (contacts || []).forEach(function (c) {
    var p = (c && c.properties) || {};
    var id = c && c.id;
    if (!id) return;
    if (isPaused(p.marketing_program_status)) { skipped.push({ id: id, why: "paused: " + p.marketing_program_status }); return; }

    var due = toDate(p.next_touch_date);
    if (!due || due.getTime() > today.getTime()) { skipped.push({ id: id, why: "not due" }); return; }

    var done = parseInt(p.marketing_program_step, 10);
    if (!isFinite(done) || done < 0) done = 0;
    // c.last_key / c.last_step (optional): their last completed program touch.
    // While HubSpot still records the position that touch was drafted at, its
    // step/calendar tag says where they stand in the CURRENT program (builder
    // edits move positions; see doneFromKey). A step changed by hand in HubSpot
    // no longer matches, and the stored position wins.
    if (c.last_key && parseInt(c.last_step, 10) === done) {
      var fromKey = doneFromKey(c.last_key, steps);
      if (fromKey != null) done = fromKey;
    }
    if (done >= last) { skipped.push({ id: id, why: "program complete" }); return; }

    var step = steps[done]; // next undone step (0-indexed array, 1-based pos)
    if (step.type === "mail" && String(p.do_not_mail).toLowerCase() === "true") { skipped.push({ id: id, why: "do_not_mail" }); return; }
    if (step.type === "call" && String(p.do_not_call_vantage).toLowerCase() === "true") { skipped.push({ id: id, why: "do_not_call" }); return; }

    var first = p.firstname || (p.email ? p.email.split("@")[0] : "");
    var ctx = {
      first_name: first,
      last_name: p.lastname || "",
      company: p.company || p.company_name || "",
      submarket: p.submarket || "",
      title: p.jobtitle || ""
    };
    var subject = step.type === "email" ? mergeTemplate(step.subject || step.label, ctx) : null;
    var body = mergeTemplate(step.body || step.label, ctx);

    rows.push({
      hs_contact_id: String(id),
      hs_company_id: p.associatedcompanyid ? String(p.associatedcompanyid) : null,
      contact_name: ((p.firstname || "") + " " + (p.lastname || "")).trim() || p.email || ("Contact " + id),
      company_name: ctx.company || null,
      email: p.email || null,
      phone: p.phone || p.mobilephone || null,
      touch_type: step.type,
      source: "cadence",
      step: step.pos,
      step_label: "Step " + step.pos + "/" + last + " — " + step.label,
      due_date: iso(due),
      subject: subject,
      body: body,
      attachment_path: step.attachment_path || null,
      status: "pending",
      dedup_key: id + "|" + step.pos + "|" + iso(due) + (step.id ? stepTag(step) + "|" + calendarTag(steps, step.pos - 1) : "")
    });
  });
  return { rows: rows, skipped: skipped };
}

// After completing queue position `pos` on `today`: what to write back to
// HubSpot. done=true means the program just finished — no further touches.
function advance(pos, steps, today) {
  steps = steps && steps.length ? steps : DEFAULT_STEPS;
  var last = steps.length;
  var s = parseInt(pos, 10);
  if (!isFinite(s) || s < 1) s = 1;
  if (s >= last) return { step: last, done: true, next_touch_date: null, next_touch_type: null };
  var gap = Math.max(1, steps[s].day_offset - steps[s - 1].day_offset);
  var next = steps[s];
  return {
    step: s,
    done: false,
    next_touch_date: iso(weekday(addDays(today, gap))),
    next_touch_type: next.type.charAt(0).toUpperCase() + next.type.slice(1) // Call / Email / Mail
  };
}

/* ------------------------------------------------------------------------
 * Prospect-driven outreach (prospect_enrollments instead of HubSpot fields).
 * Same step contract: enrollment.step = position of the last COMPLETED step.
 * ---------------------------------------------------------------------- */

// Can this step be done for this contact at all? Returns null when it can,
// otherwise the reason it can't. A step that can't be done is passed over
// (the engine moves to the next one) instead of stalling the person forever.
function stepBlocked(step, contact) {
  var c = contact || {};
  if (step.type === "email" && !c.work_email) return "no email on file";
  if (step.type === "call") {
    if (c.do_not_call) return "do not call";
    if (!c.mobile_phone && !c.direct_phone) return "no phone on file";
  }
  if (step.type === "mail" && c.do_not_mail) return "do not mail";
  return null;
}

// First step after position `done` that this contact can receive, or null.
function nextAllowedStep(done, steps, contact) {
  for (var i = done; i < steps.length; i++) {
    if (!stepBlocked(steps[i], contact)) return steps[i];
  }
  return null;
}

// Decide which queue rows to draft today from enrollments. Each enrollment is
//   { id, contact_id, company_id, tenancy_id, status, step, next_touch_date,
//     contact:{...prospect_contacts}, company:{name,status},
//     tenancy:{suite, building:{address,city,submarket}} }
// Returns { rows, skipped:[{id,why}], complete:[enrollment ids] } — `complete`
// are people with no deliverable step left, for the caller to close out.
// e.last_key (optional) is the dedup key of their last completed program touch;
// when it carries a calendar tag, it decides where they stand (doneFromKey).
function planProspectTouches(enrollments, steps, today) {
  steps = steps || DEFAULT_STEPS;
  var last = steps.length;
  var rows = [], skipped = [], complete = [];
  // no program: draft nothing and close nobody out
  if (!last) return { rows: rows, skipped: (enrollments || []).map(function (e) { return { id: e && e.id, why: "the program has no steps" }; }), complete: complete };
  (enrollments || []).forEach(function (e) {
    if (!e || !e.id) return;
    var c = e.contact || {};
    var co = e.company || {};
    var b = (e.tenancy && e.tenancy.building) || {};
    if (e.status !== "active") { skipped.push({ id: e.id, why: "not active: " + e.status }); return; }
    if (co.status === "do_not_contact") { skipped.push({ id: e.id, why: "company is do-not-contact" }); return; }

    var due = toDate(e.next_touch_date);
    if (!due || due.getTime() > today.getTime()) { skipped.push({ id: e.id, why: "not due" }); return; }

    var done = doneFromKey(e.last_key, steps);
    if (done == null) done = parseInt(e.step, 10);
    if (!isFinite(done) || done < 0) done = 0;
    var step = done >= last ? null : nextAllowedStep(done, steps, c);
    if (!step) { complete.push(e.id); return; }

    // A step reached by passing over ones this person can't receive keeps its
    // own place in the calendar: after the day-1 letter, a person with no phone
    // or email gets the next letter on day 35, not on the skipped call's day 9.
    // Someone who hasn't received anything yet starts right away instead.
    if (done > 0 && step.pos > done + 1) {
      due = addDays(due, Math.max(0, step.day_offset - steps[done].day_offset));
      if (due.getTime() > today.getTime()) { skipped.push({ id: e.id, why: "waiting for step " + step.pos + " on " + iso(due) }); return; }
    }

    var first = c.first_name || String(c.full_name || "").split(" ")[0] || "";
    var ctx = {
      first_name: first,
      last_name: c.last_name || "",
      company: co.name || "",
      submarket: b.submarket || b.city || "",
      title: c.title || "",
      building: b.address || "",
      suite: (e.tenancy && e.tenancy.suite) || ""
    };
    var mailTo = step.type === "mail" ? mailAddress(c, co, e.tenancy) : null;
    rows.push({
      hs_contact_id: null,
      hs_company_id: null,
      prospect_contact_id: e.contact_id,
      enrollment_id: e.id,
      contact_name: c.full_name || ((c.first_name || "") + " " + (c.last_name || "")).trim() || "Unnamed contact",
      company_name: co.name || null,
      email: c.work_email || null,
      phone: c.mobile_phone || c.direct_phone || null,
      touch_type: step.type,
      source: "cadence",
      step: step.pos,
      step_label: "Step " + step.pos + "/" + last + " — " + step.label,
      due_date: iso(due),
      subject: step.type === "email" ? mergeTemplate(step.subject || step.label, ctx) : null,
      body: mergeTemplate(step.body || step.label, ctx),
      attachment_path: step.attachment_path || null,
      mail_address: mailTo,
      status: "pending",
      // a restarted enrollment (new enrolled_at) never collides with the drafts
      // of its earlier run, which would silently block it forever
      dedup_key: "p:" + e.contact_id + "|" + step.pos + "|" + iso(due) + (isFinite(Date.parse(e.enrolled_at)) ? "|r" + Date.parse(e.enrolled_at).toString(36) : "") +
        stepTag(step) + "|" + calendarTag(steps, step.pos - 1)
    });
  });
  return { rows: rows, skipped: skipped, complete: complete };
}

// The address block for a letter, one line per row. The contact's own mailing
// address wins when there is one; otherwise the leased premises.
function mailAddress(contact, company, tenancy) {
  var c = contact || {}, b = (tenancy && tenancy.building) || {};
  var name = c.full_name || ((c.first_name || "") + " " + (c.last_name || "")).trim();
  var lines = [name, (company && company.name) || ""];
  if (c.mail_street) {
    lines.push(c.mail_street + (c.mail_suite ? ", Suite " + c.mail_suite : ""));
    lines.push([c.mail_city, [c.mail_state, c.mail_zip].filter(Boolean).join(" ")].filter(Boolean).join(", "));
  } else {
    var suite = tenancy && tenancy.suite;
    lines.push((b.address || "") + (suite ? ", Suite " + suite : ""));
    lines.push([b.city, [b.state, b.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "));
  }
  return lines.filter(function (x) { return x && String(x).trim(); }).join("\n");
}

// Company names as they appear in headlines: legal suffixes dropped.
function plainCompanyName(name) {
  return String(name || "").replace(/[,.]/g, " ").replace(/\b(inc|incorporated|llc|l l c|llp|lp|corp|corporation|co|company|ltd|pllc|pc|apc|plc)\b\s*$/i, "").replace(/\s+/g, " ").trim();
}

var NEWS_TRIGGERS = /\b(rais(e|es|ed|ing)|funding|series [a-f]|acquir\w*|acquisition|merg(e|er|es|ed|ing)|expan(d|ds|ded|ding|sion)|relocat\w*|headquarters?|new (office|location|hq)|opens? (a |its |new |an )*(office|headquarters|hq|location)|moves? (to|into)|moving|leas(e|es|ed|ing)|hir(es|ed|ing)|layoffs?|names? .* (ceo|cfo|coo|president)|appoints?|ipo)\b/i;
// Market chatter about a public company is not a reason to call anyone.
var NEWS_NOISE = /\b(price target|stock|shares|options|analysts?|outperform|underperform|downgrades?|upgrades?|earnings|dividend|nyse|nasdaq|q[1-4])\b/i;

// Is this headline a real trigger for this company? The plain company name must
// appear as whole words, and the headline must mention a move, money or people
// change. Names shorter than 4 letters are too ambiguous to match on.
function newsMatches(title, companyName) {
  var name = plainCompanyName(companyName);
  if (name.length < 4) return false;
  var esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // feed headlines end in " - Publisher"; the publisher's name is not the story
  var head = String(title || "").replace(/\s+[-–—|]\s+[^-–—|]{2,60}$/, "");
  // a one-word name ("Summit", "Capital") turns up in everyone's headlines, so
  // it only counts when the headline leads with it
  var one = name.indexOf(" ") < 0;
  if (!new RegExp((one ? "^" : "(^|[^a-z0-9])") + esc + "([^a-z0-9]|$)", "i").test(head)) return false;
  if (NEWS_NOISE.test(head)) return false;
  return NEWS_TRIGGERS.test(head);
}

// Minimal RSS reader for a news search feed: [{title, url, source, published}].
function parseRss(xml) {
  var out = [], m, re = /<item>([\s\S]*?)<\/item>/g;
  function tag(block, t) {
    var x = new RegExp("<" + t + "[^>]*>([\\s\\S]*?)<\\/" + t + ">").exec(block);
    if (!x) return "";
    return x[1].replace(/^<!\[CDATA\[|\]\]>$/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
  }
  while ((m = re.exec(String(xml || "")))) {
    var d = new Date(tag(m[1], "pubDate"));
    out.push({ title: tag(m[1], "title"), url: tag(m[1], "link"), source: tag(m[1], "source"), published: isNaN(d) ? null : d.toISOString() });
  }
  return out;
}

// Rank a job title for "who decides on the lease": higher is better.
function titleRank(title) {
  var t = String(title || "").toLowerCase();
  if (/\b(ceo|chief executive|founder|owner|president|managing (partner|director|member)|principal)\b/.test(t)) return 5;
  if (/\b(coo|chief operating|cfo|chief financial|chief of staff)\b/.test(t)) return 4;
  if (/\b(real estate|facilit|workplace|office manager|operations)\b/.test(t)) return 3;
  if (/\b(vp|vice president|director|partner|general counsel|controller)\b/.test(t)) return 2;
  return t ? 1 : 0;
}

// Pick who to enroll for a tenancy's company: a lease decision-maker first,
// then whoever can be reached by the most channels. Returns a contact or null.
function pickContact(contacts) {
  var list = (contacts || []).slice();
  if (!list.length) return null;
  function score(c) {
    return (c.is_lease_dm ? 8 : 0) + (c.work_email ? 4 : 0) +
      ((c.mobile_phone || c.direct_phone) && !c.do_not_call ? 2 : 0) + (c.do_not_mail ? 0 : 1);
  }
  list.sort(function (a, b) { return score(b) - score(a); });
  return list[0];
}

module.exports = { DEFAULT_STEPS: DEFAULT_STEPS, stepsFrom: stepsFrom, isPlaceholderEmail: isPlaceholderEmail, doneFromKey: doneFromKey, weekday: weekday, isPaused: isPaused, mergeTemplate: mergeTemplate, planTouches: planTouches, advance: advance, toDate: toDate, iso: iso, addDays: addDays,
  stepBlocked: stepBlocked, nextAllowedStep: nextAllowedStep, planProspectTouches: planProspectTouches, pickContact: pickContact,
  mailAddress: mailAddress, plainCompanyName: plainCompanyName, newsMatches: newsMatches, parseRss: parseRss, titleRank: titleRank };
