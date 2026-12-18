// Vantage — bd-queue-act. Executes ONE action on a BD queue row for an
// authenticated broker, then advances the person's place in their sequence
// (the prospect_enrollments row).
//
// Actions:
//   save — update an email draft's subject/body (no state change)
//   send — email rows: send from the person's owner's connected Gmail (else the
//          clicker's; crm_mailboxes), taking a slot of that Gmail's daily cap;
//          else via Resend from RESEND_FROM/EMAIL_FROM as before; mark sent, advance
//   done — call/mail/LinkedIn rows: mark completed, advance
//   done_many — { ids } mark a batch of letters printed and mailed (print batch)
//   skip — mark skipped and move the person on to their next step
//
// The send itself is _outreach.sendQueueRow, the same path crm-autosend uses, so
// a click and an approved sequence can never send the same email twice.
// HubSpot is retired: rows from the old HubSpot roster have nothing to advance.
//
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY; RESEND_API_KEY + RESEND_FROM or
// EMAIL_FROM for the Resend fallback; the Google OAuth env vars (see _google.js)
// for Gmail.

const sb = require("./_sb");
const bd = require("./_bd");
const outreach = require("./_outreach");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const patchQueue = outreach.patchQueue, claimQueue = outreach.claimQueue, releaseQueue = outreach.releaseQueue;
const BUSY = outreach.BUSY, PLACEHOLDER = outreach.PLACEHOLDER;

// A row can be sent or completed only while it is still waiting: a touch that
// was skipped (they replied, a meeting happened, outreach was stopped) or is
// already done must never go out from a stale screen.
function actionable(row) { return row.status === "pending" || row.status === "failed"; }

// The program an enrolled person is on (default '10-step').
async function programOf(orgId, enrollmentId) {
  const r = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + encodeURIComponent(enrollmentId) + "&select=program&limit=1");
  return (r.ok && Array.isArray(r.data) && r.data[0] && r.data[0].program) || "10-step";
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }

  // brokerFromToken refuses client logins and deactivated brokers. The token
  // comes in the body (Command Center) or the Authorization header (CRM).
  const hdr = (event.headers && (event.headers.authorization || event.headers.Authorization)) || "";
  const user = await sb.brokerFromToken(body.token || hdr.replace(/^Bearer\s+/i, ""));
  if (!user) return { statusCode: 401, body: "unauthorized" };

  // broker's org must own the row (service key bypasses RLS, so check explicitly)
  const orgId = user.org_id;

  const action = String(body.action || "");

  // Approve-all covers program emails only. One-off drafts (a note on the news,
  // a meeting follow-up) carry placeholders and must be read before they go.
  // Approve-all: send every pending EMAIL in the org's queue (calls and mail
  // stay individual — they're physical actions). Batches of 15 per invocation
  // to stay inside the function time budget; the UI re-calls while remaining>0.
  // Failed program emails are retried too, once per Approve-all: the UI passes
  // back `started` (from the first call), and a row that failed after that
  // moment is left for the broker instead of being retried in a loop.
  if (action === "send_all") {
    const myBox = await outreach.mailboxFor(user.id);
    const problem = myBox ? null : outreach.resendProblem();
    if (problem) return okJSON({ error: problem });
    const started = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(String(body.started || "")) ? String(body.started) : new Date().toISOString();
    const base = "bd_queue?org_id=eq." + orgId + "&touch_type=eq.email&source=eq.cadence&select=*&order=due_date.asc&limit=100";
    const [pendR, failR] = await Promise.all([
      sb.rest(base + "&status=eq.pending"),
      sb.rest(base + "&status=eq.failed&updated_at=lt." + encodeURIComponent(started))
    ]);
    // and never a row this same Approve-all already tried (`tried`, from the UI)
    const tried = {};
    (Array.isArray(body.tried) ? body.tried : []).slice(0, 1000).forEach((x) => { tried[String(x)] = true; });
    // A failed email is retried only while its person is still active in outreach:
    // someone who replied, was stopped or finished since must never get it. Failed
    // HubSpot-roster rows (no enrollment) are left for the broker, as before.
    let retry = (failR.data || []).filter((r) => !tried[r.id] && r.enrollment_id);
    if (retry.length) {
      const ids = Array.from(new Set(retry.map((r) => r.enrollment_id))).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x)));
      const er = ids.length ? await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=in.(" + ids.join(",") + ")&status=eq.active&select=id") : { ok: true, data: [] };
      const live = {}; (er.ok && Array.isArray(er.data) ? er.data : []).forEach((e) => { live[e.id] = true; });
      retry = er.ok ? retry.filter((r) => live[r.enrollment_id]) : [];
    }
    // a pending row this Approve-all already tried (e.g. its person is paused) is
    // not offered again, so the UI's loop always ends
    const all = (pendR.data || []).filter((r) => !tried[r.id]).concat(retry);
    const batch = all.slice(0, 15);
    const cache = {}, tokenCache = {};
    let sent = 0; const failed = [];
    // Gmail: each email goes from its person's OWNER's connected Gmail and takes
    // a slot of that mailbox's daily cap (the same counter crm-autosend uses).
    // A person whose owner has no Gmail connected goes by Resend, as before, or
    // waits when Resend isn't set up. Without the CRM, myBox is null: old path.
    let boxFor = null, settings = null;
    if (myBox) {
      const sr = await sb.rest("crm_settings?org_id=eq." + orgId + "&select=gmail_daily_cap,timezone&limit=1");
      settings = (sr.ok && Array.isArray(sr.data) && sr.data[0]) || {};
      const cids = Array.from(new Set(batch.map((r) => r.prospect_contact_id).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x)))));
      const owners = {};
      if (cids.length) {
        const cr = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&id=in.(" + cids.join(",") + ")&select=id,owner_id");
        (cr.ok && Array.isArray(cr.data) ? cr.data : []).forEach((c) => { owners[c.id] = c.owner_id; });
      }
      const boxes = {};
      boxFor = async (r) => {
        const o = owners[r.prospect_contact_id] || user.id;
        if (!(o in boxes)) boxes[o] = o === user.id ? myBox : await outreach.mailboxFor(o);
        return boxes[o];
      };
    }
    const cap = Math.max(1, Math.min(500, parseInt(settings && settings.gmail_daily_cap, 10) || 50));
    const day = bd.localClock(new Date(), settings && settings.timezone).today;
    const full = {};
    for (const r of batch) {
      if (bd.isPlaceholderEmail(r)) {
        if (await claimQueue(r.id, orgId, { status: "failed", error: PLACEHOLDER })) failed.push({ id: r.id, contact: r.contact_name, error: PLACEHOLDER });
        continue;
      }
      // Claimed (as sent) before sending: if another send/Approve-all/autosend
      // got to it first, it is left to that request. Recording the send first
      // also means a run cut off mid-send never sends the email twice.
      const mailbox = boxFor ? await boxFor(r) : null;
      if (boxFor && !mailbox && outreach.resendProblem()) {
        failed.push({ id: r.id, contact: r.contact_name, error: "This person's owner hasn't connected Gmail yet — it waits for them." });
        continue;
      }
      if (mailbox && full[mailbox.id]) {
        failed.push({ id: r.id, contact: r.contact_name, error: "That Gmail reached today's limit of " + cap + " — it goes next business day." });
        continue;
      }
      let took = false;
      const res = await outreach.sendQueueRow(r, {
        orgId: orgId, mailbox: mailbox, cache: cache, tokenCache: tokenCache,
        onClaim: mailbox ? async () => {
          const t = await sb.rest("rpc/crm_take_send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_mailbox: mailbox.id, p_day: day, p_cap: cap }) });
          took = t.ok && t.data === true;
          if (!took) full[mailbox.id] = true;
          return took;
        } : undefined
      });
      if (res.ok) { sent++; continue; }
      if (res.busy) continue;
      if (res.refused || res.optedOut) { failed.push({ id: r.id, contact: r.contact_name, error: res.error }); continue; }
      if (res.capped || (mailbox && !took && !res.blocked)) { failed.push({ id: r.id, contact: r.contact_name, error: res.error || "That Gmail reached today's limit of " + cap + " — it goes next business day." }); continue; }
      if (res.sendFailed && took) await sb.rest("rpc/crm_return_send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_mailbox: mailbox.id, p_day: day }) });
      if (res.sendFailed || res.blocked) failed.push({ id: r.id, contact: r.contact_name, error: res.error });
    }
    return okJSON({ ok: true, sent: sent, failed: failed, remaining: Math.max(0, all.length - batch.length), started: started });
  }

  // Print batch: mark a set of letters printed-and-mailed in one go. Only mail
  // rows in this org that are still pending are touched; each one advances its
  // person exactly as marking it individually would.
  if (action === "done_many") {
    const ids = (Array.isArray(body.ids) ? body.ids : []).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, 200);
    if (!ids.length) return okJSON({ error: "No letters selected." });
    const lr = await sb.rest("bd_queue?org_id=eq." + orgId + "&id=in.(" + ids.join(",") + ")&status=eq.pending&touch_type=eq.mail&select=*");
    const letters = lr.data || [];
    const cache = {};
    let done = 0;
    for (const r of letters) {
      // claim first, so an overlapping request never advances the same person twice
      if (!(await claimQueue(r.id, orgId, { status: "done", sent_at: new Date().toISOString(), error: null }))) continue;
      const adv = await outreach.advanceRow(r, cache);
      if (!adv.advanced && adv.why) await patchQueue(r.id, { error: adv.why });
      done++;
    }
    return okJSON({ ok: true, done: done });
  }

  const qr = await sb.rest("bd_queue?id=eq." + encodeURIComponent(body.id || "") + "&select=*&limit=1");
  const row = qr.data && qr.data[0];
  if (!row || row.org_id !== orgId) return okJSON({ error: "Queue item not found." });

  if (action === "save") {
    // a touch that already went out (or was skipped) keeps the text it had
    if (!actionable(row)) return okJSON({ error: "This touch is no longer waiting (it was " + row.status + ") — nothing was changed." });
    const r = await patchQueue(row.id, { subject: body.subject != null ? String(body.subject) : row.subject, body: body.body != null ? String(body.body) : row.body });
    return okJSON({ ok: r.ok, row: r.data && r.data[0] });
  }

  if (action === "skip") {
    // Skipping a prospect's program step means "don't do this one": move them
    // on to the next step. Leaving the step owed would strand them, because the
    // engine never re-drafts a touch it has already drafted for that date.
    if (actionable(row)) {
      // claim it as skipped first: a skip racing a send/done must not move the
      // person on a second time (or skip an email that is going out)
      const claimed = await claimQueue(row.id, orgId, { status: "skipped" });
      if (!claimed) return okJSON({ error: BUSY });
      if (row.enrollment_id && row.source === "cadence" && row.step) {
        const steps = await outreach.loadSteps(orgId, await programOf(orgId, row.enrollment_id));
        const today = new Date(); today.setUTCHours(0, 0, 0, 0);
        const adv = bd.advance(outreach.donePosition(row, steps), steps, today);
        await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + row.enrollment_id + "&status=eq.active", {
          method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify(adv.done ? { step: adv.step, status: "complete", completed_at: new Date().toISOString(), next_touch_date: null }
            : { step: adv.step, next_touch_date: adv.next_touch_date })
        });
      }
      return okJSON({ ok: true, row: claimed });
    }
    // an email that was sent (or a call/letter that was done) stays on the record as it happened
    if (row.status === "skipped") return okJSON({ ok: true, row: row });
    return okJSON({ error: "This touch is no longer waiting (it was " + row.status + ") — nothing was changed." });
  }

  if (action === "send") {
    if (row.touch_type !== "email") return okJSON({ error: "Only email touches can be sent — use 'done' for calls, letters and LinkedIn steps." });
    if (row.status === "sent") return okJSON({ error: "Already sent." });
    if (!actionable(row)) return okJSON({ error: "This email is no longer waiting to go out (it was " + row.status + ") — nothing was sent." });
    // From the person's OWNER's connected Gmail (the address they've been hearing
    // from), else the clicker's own Gmail, else Resend as before. A Gmail send
    // takes a slot of that mailbox's daily cap, like Approve-all and crm-autosend.
    let mailbox = null;
    if (/^[0-9a-f-]{36}$/i.test(String(row.prospect_contact_id || ""))) {
      const cr = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&id=eq." + row.prospect_contact_id + "&select=owner_id&limit=1");
      const owner = cr.ok && Array.isArray(cr.data) && cr.data[0] ? cr.data[0].owner_id : null;
      if (owner && owner !== user.id) mailbox = await outreach.mailboxFor(owner);
    }
    if (!mailbox) mailbox = await outreach.mailboxFor(user.id);
    let took = false, day = null, cap = 50;
    if (mailbox) {
      const sr = await sb.rest("crm_settings?org_id=eq." + orgId + "&select=gmail_daily_cap,timezone&limit=1");
      const settings = (sr.ok && Array.isArray(sr.data) && sr.data[0]) || {};
      cap = Math.max(1, Math.min(500, parseInt(settings.gmail_daily_cap, 10) || 50));
      day = bd.localClock(new Date(), settings.timezone).today;
    }
    const res = await outreach.sendQueueRow(row, {
      orgId: orgId, mailbox: mailbox,
      onClaim: mailbox ? async () => {
        const t = await sb.rest("rpc/crm_take_send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_mailbox: mailbox.id, p_day: day, p_cap: cap }) });
        took = t.ok && t.data === true;
        return took;
      } : undefined
    });
    if (res.capped) return okJSON({ error: "Today's limit of " + cap + " emails from " + mailbox.address + " is reached. It can go out next business day.", capped: true });
    if (res.sendFailed && took) await sb.rest("rpc/crm_return_send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_mailbox: mailbox.id, p_day: day }) });
    if (!res.ok) return okJSON({ error: res.error });
    return okJSON({ ok: true, row: res.row, advanced: res.advanced, programDone: res.programDone, via: res.via });
  }

  if (action === "done") {
    if (row.touch_type === "email") return okJSON({ error: "Email touches are completed with 'send'." });
    if (row.status === "done") return okJSON({ error: "Already done." });
    if (!actionable(row)) return okJSON({ error: "This touch is no longer waiting (it was " + row.status + ") — nothing was changed." });
    // claim first: only one request may complete the touch and advance the person
    const claimed = await claimQueue(row.id, orgId, { status: "done", sent_at: new Date().toISOString(), error: null });
    if (!claimed) return okJSON({ error: BUSY });
    let adv;
    try { adv = await outreach.advanceRow(row); }
    catch (e) {
      await releaseQueue(row.id, "done", { status: row.status, sent_at: row.sent_at || null, error: "Couldn't move to the next step: " + String(e.message || e) });
      return okJSON({ error: "Couldn't move to the next step — the touch is still waiting. " + String(e.message || e) });
    }
    let out = claimed;
    if (!adv.advanced && adv.why) { const r = await patchQueue(row.id, { error: adv.why }); if (r.data && r.data[0]) out = r.data[0]; }
    return okJSON({ ok: true, row: out, advanced: adv.advanced, programDone: !!adv.done });
  }

  return okJSON({ error: "Unknown action." });
};
