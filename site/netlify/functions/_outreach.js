// The one "send / complete a queue row" path, shared by bd-queue-act (a person
// clicks Send or Done on Today) and crm-autosend (an approved sequence sending
// on its own). Keeping one path means the two can never drift apart: the same
// checks, the same claim (so an email can't go out twice however many requests
// race for it), the same advance of the person's place in the sequence.
// Not deployed on its own (leading underscore).
//
// Sending: from the broker's connected Gmail (crm_mailboxes) when there is one,
// plain text and untracked; otherwise the older Resend path, unchanged.

const sb = require("./_sb");
const bd = require("./_bd");
const g = require("./_google");

const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };
const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };

async function patchQueue(id, patch) {
  return sb.rest("bd_queue?id=eq." + encodeURIComponent(id), { method: "PATCH", headers: JSON_REP, body: JSON.stringify(patch) });
}

// Claim a row atomically before acting on it: move it out of pending/failed in
// ONE conditional update. Two requests for the same row (a double-click, two
// tabs, overlapping Approve-alls, an autosend run) can both read it as waiting;
// only the one whose update actually changed the row gets it back and goes on
// to send/advance. The table has no in-progress status, so the claim writes the
// FINAL status up front and a failed send is rolled back (see releaseQueue).
// `from` narrows which statuses may be claimed (autosend: pending only).
async function claimQueue(id, orgId, patch, from) {
  const r = await sb.rest("bd_queue?id=eq." + encodeURIComponent(id) + "&org_id=eq." + orgId + "&status=in.(" + (from || "pending,failed") + ")", {
    method: "PATCH", headers: JSON_REP, body: JSON.stringify(patch)
  });
  return r.ok && Array.isArray(r.data) && r.data.length ? r.data[0] : null;
}
// Undo a claim that didn't go through, only while the row is still in the state
// this request claimed it into.
async function releaseQueue(id, claimedStatus, patch) {
  return sb.rest("bd_queue?id=eq." + encodeURIComponent(id) + "&status=eq." + claimedStatus, {
    method: "PATCH", headers: JSON_REP, body: JSON.stringify(patch)
  });
}

// A program's steps (its bd_templates rows), with the collateral each step
// points at. If the asset library isn't in this database, the steps are read
// without it rather than not at all. `cache` (optional) keeps one read per
// program per invocation.
async function loadSteps(orgId, program, cache) {
  const p = program || "10-step";
  if (cache && cache[p]) return cache[p];
  const cols = "id,step,touch_type,subject,body,label,day_offset,attachment_path";
  const base = "bd_templates?org_id=eq." + orgId + "&program=eq." + encodeURIComponent(p) + "&select=";
  let tr = await sb.rest(base + encodeURIComponent(cols + ",asset:bd_assets(file_path)"));
  if (!tr.ok) tr = await sb.rest(base + cols);
  const steps = bd.stepsFrom(tr.data || []);
  if (cache) cache[p] = steps;
  return steps;
}

// How many steps of the CURRENT program this completed touch puts behind the
// person: from the calendar tag in its dedup key when it has one (so builder
// edits made since it was drafted don't shift them), else its drafted position.
function donePosition(row, steps) {
  const d = bd.doneFromKey(row.dedup_key, steps);
  return d != null && d > 0 ? d : row.step;
}

// The touch written to the person's timeline when a queue row completes.
// `extra` (Gmail sends) adds the subject, body, the logged email and a dedup key
// so the mail sync never logs the same message a second time.
function touchRow(row, enr, extra) {
  return Object.assign({
    org_id: row.org_id, company_id: enr.company_id, tenancy_id: enr.tenancy_id, contact_id: enr.contact_id,
    touch_type: row.touch_type, direction: "outbound", outcome: row.step_label || null, bd_queue_id: row.id
  }, extra || {});
}

// Advance an enrolled prospect after a sequence touch completes: move the
// enrollment to the next step (or close it), record the touch in the person's
// history, and stamp the tenancy so the prospect list shows where things stand.
async function advanceProspect(row, cache, extra) {
  if (!row.step || row.source !== "cadence") return { advanced: false, why: "not a cadence touch" };
  const er = await sb.rest("prospect_enrollments?org_id=eq." + row.org_id + "&id=eq." + row.enrollment_id + "&select=id,company_id,tenancy_id,contact_id,program&limit=1");
  const enr = er.data && er.data[0];
  if (!enr) return { advanced: false, why: "enrollment not found" };
  const steps = await loadSteps(row.org_id, enr.program, cache || {});
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const adv = bd.advance(donePosition(row, steps), steps, today);
  const patch = adv.done
    ? { step: adv.step, status: "complete", completed_at: new Date().toISOString(), next_touch_date: null }
    : { step: adv.step, next_touch_date: adv.next_touch_date };
  // Only a person still in the program moves: someone who replied, met or was
  // stopped in the meantime keeps that status.
  const r = await sb.rest("prospect_enrollments?id=eq." + enr.id + "&status=eq.active", { method: "PATCH", headers: JSON_REP, body: JSON.stringify(patch) });
  const moved = r.ok && Array.isArray(r.data) && r.data.length > 0;
  // history + list status are best-effort: the step advance above is what matters
  try {
    await sb.rest("prospect_touches", { method: "POST", headers: JSON_MIN, body: JSON.stringify(touchRow(row, enr, extra)) });
    if (enr.tenancy_id && moved) {
      // the contact date always updates; the stage never moves back from a reply, meeting, win or a stop
      await sb.rest("prospect_tenancies?id=eq." + enr.tenancy_id, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ last_contact_date: bd.iso(today) }) });
      await sb.rest("prospect_tenancies?id=eq." + enr.tenancy_id + "&outreach_status=not.in.(responded,meeting,client,stopped)", {
        method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: adv.done ? "program_complete" : "in_program" })
      });
    }
  } catch (e) { /* best-effort */ }
  if (r.ok && !moved) return { advanced: false, done: false, why: "no longer in outreach — the program was not moved on" };
  return { advanced: r.ok, done: adv.done, why: r.ok ? null : "enrollment update " + r.status };
}

// Advance whoever the row is for. A touch that isn't a program step (a warm
// call, a meeting follow-up, a note on the news) has nothing to advance, and
// that is not an error. A row with no enrollment came from the retired HubSpot
// roster: there is nothing left to move on.
async function advanceRow(row, cache, extra) {
  if (!row.step || row.source !== "cadence") {
    // still part of the prospect's history, so the meeting brief shows it
    if (row.enrollment_id) {
      try {
        const er = await sb.rest("prospect_enrollments?id=eq." + row.enrollment_id + "&select=company_id,tenancy_id,contact_id&limit=1");
        const enr = er.data && er.data[0];
        if (enr) await sb.rest("prospect_touches", { method: "POST", headers: JSON_MIN, body: JSON.stringify(touchRow(row, enr, extra)) });
      } catch (e) { /* best-effort */ }
    }
    return { advanced: true, done: false };
  }
  if (!row.enrollment_id) return { advanced: false, why: "not linked to anyone in a sequence" };
  return advanceProspect(row, cache, extra);
}

/* ------------------------------------------------------------ sending */
const PLACEHOLDER = "This email isn't finished: it has no text of its own yet, or still has a [placeholder] in it. Write it with Edit, or Skip it.";
const BUSY = "This touch is already being handled (another request got to it first) — nothing more was done.";

// Missing Resend settings fail every email the same way: say so once, up front.
function resendProblem() {
  if (!process.env.RESEND_API_KEY) return "Sending isn't configured (RESEND_API_KEY). Nothing was sent.";
  if (!(process.env.RESEND_FROM || process.env.EMAIL_FROM)) return "No from-address configured (RESEND_FROM / EMAIL_FROM). Nothing was sent.";
  return null;
}
async function sendResend(row) {
  if (!process.env.RESEND_API_KEY) return { sent: false, error: "Sending isn't configured (RESEND_API_KEY)." };
  const FROM = process.env.RESEND_FROM || process.env.EMAIL_FROM;
  if (!FROM) return { sent: false, error: "No from-address configured (RESEND_FROM / EMAIL_FROM)." };
  if (!row.email) return { sent: false, error: "Contact has no email address." };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [row.email], subject: row.subject || "(no subject)", text: row.body || "" })
    });
    if (!res.ok) return { sent: false, error: "Resend " + res.status + ": " + (await res.text()).slice(0, 200) };
    return { sent: true };
  } catch (e) { return { sent: false, error: String(e.message || e) }; }
}

// The teammate's connected Gmail, or null (none, not connected, or the CRM's
// tables aren't installed yet — then the caller uses the older path).
async function mailboxFor(ownerId) {
  if (!ownerId || !g.configured()) return null;
  const r = await sb.rest("crm_mailboxes?owner_id=eq." + encodeURIComponent(ownerId) + "&status=eq.connected&select=id,org_id,owner_id,address,owner:profiles(full_name)&limit=1");
  return r.ok && Array.isArray(r.data) && r.data[0] && r.data[0].address ? r.data[0] : null;
}
// one access token per mailbox per invocation
async function tokenFor(mailbox, cache) {
  cache = cache || {};
  if (!cache[mailbox.id]) cache[mailbox.id] = await g.accessFor(mailbox);
  return cache[mailbox.id];
}

// Send a plain-text email from a connected Gmail. msg {to, toName, subject,
// body, threadId?, inReplyTo?}. Returns { sent, id, threadId } or { sent:false, error }.
async function sendGmail(mailbox, msg, tokenCache) {
  const t = await tokenFor(mailbox, tokenCache);
  if (!t.token) return { sent: false, error: t.error || "Gmail sign-in failed." };
  let raw;
  try {
    raw = g.buildMime({ from: mailbox.address, fromName: mailbox.owner && mailbox.owner.full_name, to: msg.to, toName: msg.toName,
      subject: msg.subject, body: msg.body, inReplyTo: msg.inReplyTo, references: msg.references });
  } catch (e) { return { sent: false, error: "That email address doesn't look right." }; }
  const r = await g.gmailSend(t.token, raw, msg.threadId);
  if (!r.ok || !r.data || !r.data.id) {
    const why = (r.data && r.data.error && (r.data.error.message || r.data.error.status)) || r.text || "";
    return { sent: false, error: "Gmail " + r.status + (why ? ": " + String(why).slice(0, 160) : "") };
  }
  return { sent: true, id: r.data.id, threadId: r.data.threadId || null };
}

// Log an email that went out from Gmail (the emails table), so the timeline
// and the mail sync both know it. Returns the emails row id or null.
async function logGmailEmail(mailbox, msg, sent, dealId) {
  const now = new Date().toISOString();
  const r = await sb.rest("emails", {
    method: "POST", headers: JSON_REP,
    body: JSON.stringify({ owner_id: mailbox.owner_id, org_id: mailbox.org_id, deal_id: dealId || null, direction: "outbound", status: "sent",
      from_addr: mailbox.address, to_addr: msg.to, subject: msg.subject || null, body: String(msg.body || "").slice(0, 20000),
      snippet: String(msg.body || "").replace(/\s+/g, " ").slice(0, 200), thread_id: sent.threadId, external_id: sent.id, provider: "gmail", sent_at: now })
  });
  return r.ok && Array.isArray(r.data) && r.data[0] ? r.data[0].id : null;
}

/* ------------------------------------------------------------ consent */
// Opting out of marketing never blocks a personal email a broker chooses to send,
// but nothing goes out AUTOMATICALLY to someone who opted out, and nobody emails
// an address that complained (marked us as spam) or hard-bounced.
//
// consentCheck(orgId, email, contact, auto) ->
//   null                      fine to send
//   { refuse: true, error }   never send (complained, bounced, suppressed as such)
//   { wait: true, error }     automatic only: leave it on Today for a person to send
// `contact` may carry marketing_status / email_status (null = look it up by email).
const REFUSE_COMPLAINED = "This person marked our email as spam, so no more email goes to them. Nothing was sent.";
const REFUSE_BOUNCED = "This address bounced, so email to it can't be delivered. Nothing was sent.";
const REFUSE_SUPPRESSED = "This address is on the firm's do-not-email list. Nothing was sent.";
const WAIT_OPTED_OUT = "Unsubscribed from marketing: this sequence email waits for you to send it by hand.";
function consentFrom(contact, suppression, auto) {
  const ms = contact && contact.marketing_status;
  const es = contact && contact.email_status;
  const why = suppression && suppression.reason;
  if (ms === "complained" || why === "complained") return { refuse: true, error: REFUSE_COMPLAINED };
  if (ms === "bounced" || es === "bounced" || why === "bounced") return { refuse: true, error: REFUSE_BOUNCED };
  if (why === "manual") return { refuse: true, error: REFUSE_SUPPRESSED };
  if (auto && (ms === "unsubscribed" || why === "unsubscribed")) return { wait: true, error: WAIT_OPTED_OUT };
  return null;
}
async function consentCheck(orgId, email, contact, auto) {
  const key = String(email || "").trim().toLowerCase();
  let c = contact || null;
  if (!c && key) {
    const cr = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&email_key=eq." + encodeURIComponent(key) + "&select=marketing_status,email_status");
    // any record for this address that complained/bounced counts
    const rows = cr.ok && Array.isArray(cr.data) ? cr.data : [];
    const rank = (r) => (r.marketing_status === "complained" ? 3 : (r.marketing_status === "bounced" || r.email_status === "bounced") ? 2 : r.marketing_status === "unsubscribed" ? 1 : 0);
    c = rows.sort((a, b) => rank(b) - rank(a))[0] || null;
  }
  let sup = null;
  if (key) {
    // the suppression list arrives with crm-marketing.sql; until then there is none
    const sr = await sb.rest("crm_suppressions?org_id=eq." + orgId + "&email_key=eq." + encodeURIComponent(key) + "&select=reason&limit=1");
    sup = sr.ok && Array.isArray(sr.data) && sr.data[0] ? sr.data[0] : null;
  }
  return consentFrom(c, sup, auto);
}

// Send one email queue row and move the person on. opts:
//   orgId       the caller's org (rows of another org are never touched)
//   mailbox     a connected Gmail to send from (else Resend)
//   requireGmail  autosend: never fall back to Resend
//   claimFrom   which statuses may be claimed ("pending" for autosend)
//   cache       steps cache; tokenCache  access-token cache
//   onClaim     async hook after the claim and before the send (autosend takes
//               a slot from the daily cap here); returning false releases the
//               row untouched and nothing is sent
//   auto        an automatic send: someone who unsubscribed from marketing is
//               left waiting on Today (optedOut) instead of emailed
// Returns { ok, row, advanced, programDone } or { error, placeholder?, busy?, blocked?, refused?, optedOut? }.
async function sendQueueRow(row, opts) {
  opts = opts || {};
  const orgId = opts.orgId;
  if (!row || row.org_id !== orgId) return { error: "Queue item not found." };
  if (row.touch_type !== "email") return { error: "Only email touches can be sent — use 'done' for calls, letters and LinkedIn steps." };
  if (row.status === "sent") return { error: "Already sent." };
  if (!(row.status === "pending" || row.status === "failed")) return { error: "This email is no longer waiting to go out (it was " + row.status + ") — nothing was sent." };
  if (bd.isPlaceholderEmail(row)) return { error: PLACEHOLDER, placeholder: true };
  if (opts.requireGmail && !opts.mailbox) return { error: "No connected Gmail to send from." };
  // A program email or a note on the news goes only to someone still in
  // outreach: once they replied, met or were stopped, it must not go out.
  if (row.enrollment_id && (row.source === "cadence" || row.source === "signal")) {
    const er = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + encodeURIComponent(row.enrollment_id) + "&select=status&limit=1");
    const st = er.ok && Array.isArray(er.data) && er.data[0] ? er.data[0].status : null;
    // replied, met, won, paused or stopped: never. Finished the program
    // (complete) is fine for a news note, which is exactly who it is for.
    const blocked = !st || ["responded", "meeting", "client", "stopped", "paused"].indexOf(st) >= 0 || (st === "complete" && row.source === "cadence");
    if (blocked) return { blocked: true, error: er.ok ? "This person is no longer in outreach (" + (st || "not found") + ") — nothing was sent." : "Couldn't check this person's outreach status — nothing was sent." };
  }
  // consent: complained / bounced / suppressed never; opted out of marketing only by hand
  let contact = null;
  if (row.prospect_contact_id) {
    const cr = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&id=eq." + encodeURIComponent(row.prospect_contact_id) + "&select=marketing_status,email_status&limit=1");
    contact = cr.ok && Array.isArray(cr.data) && cr.data[0] ? cr.data[0] : null;
  }
  const consent = await consentCheck(orgId, row.email, contact, !!opts.auto);
  if (consent && consent.refuse) return { refused: true, error: consent.error };
  if (consent && consent.wait) return { optedOut: true, error: consent.error };
  // claim the row as sent BEFORE sending: only one request can, so a double
  // click, a second tab or an overlapping autosend never sends it twice
  const claimed = await claimQueue(row.id, orgId, { status: "sent", sent_at: new Date().toISOString(), error: null }, opts.claimFrom);
  if (!claimed) return { error: BUSY, busy: true };
  if (opts.onClaim && (await opts.onClaim(claimed)) === false) {
    await releaseQueue(row.id, "sent", { status: row.status, sent_at: row.sent_at || null, error: row.error || null });
    return { error: "Not sent: today's sending limit is reached.", capped: true };
  }
  let s, extra = null;
  if (opts.mailbox) {
    const msg = { to: row.email, toName: row.contact_name, subject: row.subject || "(no subject)", body: row.body || "" };
    if (!row.email) s = { sent: false, error: "Contact has no email address." };
    else s = await sendGmail(opts.mailbox, msg, opts.tokenCache);
    if (s.sent) {
      let emailId = null;
      try { emailId = await logGmailEmail(opts.mailbox, msg, s); } catch (e) { /* the send stands */ }
      extra = { subject: msg.subject, body: String(msg.body).slice(0, 20000), email_id: emailId, source: opts.auto ? "sequence" : "gmail",
        dedup_key: "gmail:" + s.id, meta: { gmail_id: s.id, thread_id: s.threadId, auto: !!opts.auto } };
    }
  } else {
    s = await sendResend(row);
  }
  if (!s.sent) {
    await releaseQueue(row.id, "sent", { status: "failed", sent_at: null, error: s.error });
    return { error: s.error, sendFailed: true };
  }
  let out = claimed;
  let adv;
  try { adv = await advanceRow(row, opts.cache, extra); }
  catch (e) { adv = { advanced: false, why: "couldn't move to the next step: " + String(e.message || e).slice(0, 120) }; }
  if (!adv.advanced) { const r = await patchQueue(row.id, { error: adv.why || "couldn't move to the next step" }); if (r.data && r.data[0]) out = r.data[0]; }
  return { ok: true, row: out, advanced: adv.advanced, programDone: !!adv.done, via: opts.mailbox ? "gmail" : "resend", gmail_id: s.id || null };
}

// A sequence's raw step rows, as fingerprinted at approval (_bd.stepsHash).
// Approval and autosend both read them here, so they always compare like with
// like. null when they couldn't be read.
async function programRows(orgId, program) {
  const base = "bd_templates?org_id=eq." + orgId + "&program=eq." + encodeURIComponent(program) + "&select=";
  let r = await sb.rest(base + "id,step,day_offset,touch_type,label,subject,body,attachment_path,asset_id");
  if (!r.ok) r = await sb.rest(base + "id,step,day_offset,touch_type,label,subject,body,attachment_path");
  return r.ok && Array.isArray(r.data) ? r.data : null;
}

// The firm's CRM settings row (time zone, daily Gmail cap ...) or null when the
// CRM isn't installed.
async function orgSettings(orgId) {
  const r = await sb.rest("crm_settings?org_id=eq." + orgId + "&select=*&limit=1");
  return r.ok && Array.isArray(r.data) && r.data[0] ? r.data[0] : null;
}

module.exports = { orgSettings: orgSettings, programRows: programRows, patchQueue: patchQueue, claimQueue: claimQueue, releaseQueue: releaseQueue, loadSteps: loadSteps, donePosition: donePosition,
  advanceProspect: advanceProspect, advanceRow: advanceRow, resendProblem: resendProblem, sendResend: sendResend,
  mailboxFor: mailboxFor, tokenFor: tokenFor, sendGmail: sendGmail, logGmailEmail: logGmailEmail, sendQueueRow: sendQueueRow,
  consentCheck: consentCheck, consentFrom: consentFrom,
  PLACEHOLDER: PLACEHOLDER, BUSY: BUSY };
