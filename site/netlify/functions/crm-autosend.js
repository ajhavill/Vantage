// schedule: */15 * * * *
//
// Vantage CRM — crm-autosend. "Approve once, then it runs": sends the waiting
// emails of APPROVED sequences from each person's owner's own Gmail.
//
// A drafted sequence email (bd_queue: source cadence, still pending, due today
// or earlier in the firm's time zone) goes out only when ALL of these hold:
//   * its sequence is approved, and its steps still match what was approved
//     (any change since sends the sequence back to draft and stops this);
//   * the person is still active in it (not replied, met, paused or stopped),
//     their company isn't do-not-contact and their address hasn't bounced;
//   * the person's owner has a connected Gmail;
//   * it's a weekday between 8am and 6pm in the firm's time zone;
//   * that Gmail has sent fewer than the firm's daily cap today (default 50):
//     the rest wait for the next run or business day;
//   * the email has no unfinished [placeholder] (those wait for a person);
//   * the person hasn't opted out: marketing_status unsubscribed, complained or
//     bounced, or the address on the firm's suppression list, all wait on Today
//     (counts.opted_out). A broker may still send to someone who only
//     unsubscribed by clicking Send; complained or bounced addresses never get mail.
// Calls, letters and LinkedIn steps are never automatic: they stay on Today.
// Plain text from the broker's own address, no tracking.
//
// The send is _outreach.sendQueueRow, the same path as clicking Send on Today:
// a row is claimed before it is sent, so it can never go out twice.
//
// Callers: Netlify's scheduler, or a signed-in teammate ({run:"now", token}).
// Exits quietly (200, skipped) when the CRM isn't installed, Google isn't set
// up, nothing is approved or nobody has connected Gmail.

const sb = require("./_sb");
const bd = require("./_bd");
const g = require("./_google");
const warm = require("./_warm");
const outreach = require("./_outreach");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const PER_RUN = 25;            // emails per run (every 15 minutes, weekdays 8-6)
const TIME_BUDGET_MS = 20000;  // stop starting new sends after this

async function rpc(name, args) {
  const r = await sb.rest("rpc/" + name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) });
  return r;
}

// One pass. Exported for tools/crm-sequences.test.js.
async function run(org, settings, now) {
  now = now || new Date();
  const started = Date.now();
  const clock = bd.localClock(now, settings && settings.timezone);
  if (!clock.sending) return { ok: true, skipped: "Outside sending hours (weekdays 8am to 6pm, " + ((settings && settings.timezone) || "America/Los_Angeles") + ")." };
  const cap = Math.max(1, Math.min(500, parseInt(settings && settings.gmail_daily_cap, 10) || 50));

  const sr = await sb.rest("crm_sequences?org_id=eq." + org + "&status=eq.approved&select=program,approved_hash");
  if (!sr.ok) return { ok: true, skipped: "Sequences aren't installed yet (crm-sequences.sql)." };
  const live = {}, changed = [];
  for (const s of (sr.data || [])) {
    const rows = await outreach.programRows(org, s.program);
    if (rows && rows.length && s.approved_hash && bd.stepsHash(rows) === s.approved_hash) live[s.program] = true;
    else changed.push(s.program);
  }
  if (!Object.keys(live).length) return { ok: true, skipped: changed.length ? "Approved sequences changed since approval: " + changed.join(", ") : "No approved sequences." };

  const mr = await sb.rest("crm_mailboxes?org_id=eq." + org + "&status=eq.connected&select=id,org_id,owner_id,address,owner:profiles(full_name)");
  const boxes = {};
  ((mr.ok && mr.data) || []).forEach((m) => { if (m.address) boxes[m.owner_id] = m; });
  if (!Object.keys(boxes).length) return { ok: true, skipped: "Nobody has connected Gmail yet." };

  const sel = "*,enrollment:prospect_enrollments(program,status,contact:prospect_contacts(owner_id,email_status,marketing_status),company:prospect_companies(status))";
  const qr = await sb.rest("bd_queue?org_id=eq." + org + "&status=eq.pending&touch_type=eq.email&source=eq.cadence&enrollment_id=not.is.null" +
    "&due_date=lte." + clock.today + "&select=" + encodeURIComponent(sel) + "&order=due_date.asc,created_at.asc&limit=300");
  if (!qr.ok) return { ok: false, error: "Couldn't read the waiting emails (" + qr.status + ")." };

  const counts = { due: 0, sent: 0, failed: 0, not_approved: 0, no_mailbox: 0, capped: 0, placeholder: 0, not_active: 0, do_not_contact: 0, bounced: 0, opted_out: 0, busy: 0, signin: 0 };
  const cache = {}, tokenCache = {}, full = {}, broken = {};
  for (const row of (qr.data || [])) {
    const e = row.enrollment || {};
    if (!live[e.program || "10-step"]) { counts.not_approved++; continue; }
    counts.due++;
    if (e.status !== "active") { counts.not_active++; continue; }
    if (e.company && e.company.status === "do_not_contact") { counts.do_not_contact++; continue; }
    if (e.contact && e.contact.email_status === "bounced") { counts.bounced++; continue; }
    if (e.contact && ["unsubscribed", "complained", "bounced"].indexOf(e.contact.marketing_status) >= 0) { counts.opted_out++; continue; }
    if (bd.isPlaceholderEmail(row)) { counts.placeholder++; continue; }
    const box = boxes[e.contact && e.contact.owner_id];
    if (!box) { counts.no_mailbox++; continue; }
    if (full[box.id]) { counts.capped++; continue; }
    if (broken[box.id]) { counts.signin++; continue; }
    if (counts.sent >= PER_RUN || Date.now() - started > TIME_BUDGET_MS) break;
    // a mailbox whose Google sign-in fails is passed over (its emails wait), not failed
    const t = await outreach.tokenFor(box, tokenCache);
    if (!t.token) { broken[box.id] = true; counts.signin++; continue; }

    let took = false;
    const res = await outreach.sendQueueRow(row, {
      orgId: org, mailbox: box, requireGmail: true, claimFrom: "pending", auto: true, cache: cache, tokenCache: tokenCache,
      onClaim: async () => {
        const r = await rpc("crm_take_send", { p_mailbox: box.id, p_day: clock.today, p_cap: cap });
        took = r.ok && r.data === true;
        if (!took) full[box.id] = true;
        return took;
      }
    });
    if (res.ok) { counts.sent++; continue; }
    if (res.capped) { counts.capped++; continue; }
    if (res.busy) { counts.busy++; continue; }
    if (res.blocked) { counts.not_active++; continue; }
    if (res.optedOut || res.refused) { counts.opted_out++; continue; }   // suppressed address: stays pending
    if (res.sendFailed) {
      counts.failed++;
      if (took) await rpc("crm_return_send", { p_mailbox: box.id, p_day: clock.today });
    }
  }
  return { ok: true, counts: counts, changed: changed.length ? changed : undefined, day: clock.today };
}

exports.handler = async (event) => {
  if (!sb.configured()) return okJSON({ ok: true, skipped: "The database isn't configured." });
  const who = await warm.caller(event);
  if (!who) return { statusCode: 401, body: "unauthorized" };
  if (!g.configured()) return okJSON({ ok: true, skipped: "Gmail isn't set up yet (" + g.missing().join(", ") + ")." });
  const org = await warm.orgId();
  if (!org) return okJSON({ ok: true, skipped: "No firm found." });
  const settings = await outreach.orgSettings(org);
  if (!settings) return okJSON({ ok: true, skipped: "The CRM isn't installed yet." });
  let out;
  try { out = await run(org, settings, new Date()); }
  catch (e) { out = { ok: false, error: String((e && e.message) || e).slice(0, 300) }; }
  if (!out.skipped) await warm.logRun(org, "crm-autosend", !!out.ok, out.error || (who + " run"), out.counts || null);
  return okJSON(out);
};
exports._run = run;
