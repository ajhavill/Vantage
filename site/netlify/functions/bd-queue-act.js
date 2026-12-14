// Vantage — bd-queue-act. Executes ONE action on a BD queue row for an
// authenticated broker, then advances the person's marketing-program state: the
// prospect_enrollments row for a Vantage prospect, or the HubSpot contact
// (step + next_touch_date + next_touch_type; company mirror best-effort).
//
// Actions:
//   save — update an email draft's subject/body (no state change)
//   send — email rows: send via Resend from RESEND_FROM/EMAIL_FROM, mark sent, advance
//   done — call/mail rows: mark completed (call made / piece printed+mailed), advance
//   done_many — { ids } mark a batch of letters printed and mailed (print batch)
//   skip — mark skipped WITHOUT advancing (the touch stays owed; engine re-drafts
//          it tomorrow unless the broker changes the contact in HubSpot)
//
// Program-status writes to HubSpot are deliberately conservative: we only PATCH
// step/date/type (known-safe values). Status transitions (Responded/Never
// responded/...) stay human calls in HubSpot — pausing already works because the
// engine skips paused statuses.
//
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY; RESEND_API_KEY + RESEND_FROM or
// EMAIL_FROM to actually send; HUBSPOT_PRIVATE_APP_TOKEN to advance the program.

const sb = require("./_sb");
const hub = require("./_hubspot");
const bd = require("./_bd");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });

async function patchQueue(id, patch) {
  return sb.rest("bd_queue?id=eq." + id, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify(patch)
  });
}

// Claim a row atomically before acting on it: move it out of pending/failed in
// ONE conditional update. Two requests for the same row (a double-click, two
// tabs, overlapping Approve-alls) can both read it as waiting; only the one whose
// update actually changed the row gets it back and goes on to send/advance. The
// table has no in-progress status, so the claim writes the FINAL status up front
// and a failed send is rolled back (see release). Returns the claimed row or null.
async function claimQueue(id, orgId, patch) {
  const r = await sb.rest("bd_queue?id=eq." + encodeURIComponent(id) + "&org_id=eq." + orgId + "&status=in.(pending,failed)", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify(patch)
  });
  return r.ok && Array.isArray(r.data) && r.data.length ? r.data[0] : null;
}
// Undo a claim that didn't go through, only while the row is still in the state
// this request claimed it into.
async function releaseQueue(id, claimedStatus, patch) {
  return sb.rest("bd_queue?id=eq." + encodeURIComponent(id) + "&status=eq." + claimedStatus, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify(patch)
  });
}
const BUSY = "This touch is already being handled (another request got to it first) — nothing more was done.";

// The program definition now lives in bd_templates (builder). Load the org's
// steps once per invocation; falls back to the built-in default program.
async function loadSteps(orgId) {
  const tr = await sb.rest("bd_templates?org_id=eq." + orgId + "&select=id,step,touch_type,subject,body,label,day_offset,attachment_path");
  return bd.stepsFrom(tr.data || []);
}

// Advance an enrolled Vantage prospect after a cadence touch completes: move the
// enrollment to the next step (or close it), record the touch in the prospect's
// history, and stamp the tenancy so the prospect list shows where things stand.
async function advanceProspect(row, steps) {
  if (!row.step || row.source !== "cadence") return { advanced: false, why: "not a cadence touch" };
  if (!steps) steps = await loadSteps(row.org_id);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const adv = bd.advance(donePosition(row, steps), steps, today);
  const er = await sb.rest("prospect_enrollments?org_id=eq." + row.org_id + "&id=eq." + row.enrollment_id + "&select=id,company_id,tenancy_id,contact_id&limit=1");
  const enr = er.data && er.data[0];
  if (!enr) return { advanced: false, why: "enrollment not found" };
  const patch = adv.done
    ? { step: adv.step, status: "complete", completed_at: new Date().toISOString(), next_touch_date: null }
    : { step: adv.step, next_touch_date: adv.next_touch_date };
  // Only a person still in the program moves: someone who replied, met or was
  // stopped in the meantime keeps that status.
  const r = await sb.rest("prospect_enrollments?id=eq." + enr.id + "&status=eq.active", {
    method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(patch)
  });
  const moved = r.ok && Array.isArray(r.data) && r.data.length > 0;
  // history + list status are best-effort: the step advance above is what matters
  try {
    await sb.rest("prospect_touches", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({
        org_id: row.org_id, company_id: enr.company_id, tenancy_id: enr.tenancy_id, contact_id: enr.contact_id,
        touch_type: row.touch_type, direction: "outbound", outcome: row.step_label || null, bd_queue_id: row.id
      })
    });
    if (enr.tenancy_id && moved) {
      // the contact date always updates; the stage never moves back from a reply, meeting or win
      await sb.rest("prospect_tenancies?id=eq." + enr.tenancy_id, {
        method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify({ last_contact_date: bd.iso(today) })
      });
      await sb.rest("prospect_tenancies?id=eq." + enr.tenancy_id + "&outreach_status=not.in.(responded,meeting,client)", {
        method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify({ outreach_status: adv.done ? "program_complete" : "in_program" })
      });
    }
  } catch (e) { /* best-effort */ }
  if (r.ok && !moved) return { advanced: false, done: false, why: "no longer in outreach — the program was not moved on" };
  return { advanced: r.ok, done: adv.done, why: r.ok ? null : "enrollment update " + r.status };
}

// How many steps of the CURRENT program this completed touch puts behind the
// person: from the calendar tag in its dedup key when it has one (so builder
// edits made since it was drafted don't shift them), else its drafted position.
function donePosition(row, steps) {
  const d = bd.doneFromKey(row.dedup_key, steps);
  return d != null && d > 0 ? d : row.step;
}

// A row can be sent or completed only while it is still waiting: a touch that
// was skipped (they replied, a meeting happened, outreach was stopped) or is
// already done must never go out from a stale screen.
function actionable(row) { return row.status === "pending" || row.status === "failed"; }

// Missing mail settings fail every email the same way: say so once, up front.
function sendingProblem() {
  if (!process.env.RESEND_API_KEY) return "Sending isn't configured (RESEND_API_KEY). Nothing was sent.";
  if (!(process.env.RESEND_FROM || process.env.EMAIL_FROM)) return "No from-address configured (RESEND_FROM / EMAIL_FROM). Nothing was sent.";
  return null;
}
const PLACEHOLDER = "This email isn't finished: it has no text of its own yet, or still has a [placeholder] in it. Write it with Edit, or Skip it.";

// Advance whichever roster the row came from. A touch that isn't a program
// step (a warm call, a meeting follow-up, a note on the news) has nothing to
// advance, and that is not an error.
async function advanceRow(row, steps) {
  if (!row.step || row.source !== "cadence") {
    // still part of the prospect's history, so the meeting brief shows it
    if (row.enrollment_id) {
      try {
        const er = await sb.rest("prospect_enrollments?id=eq." + row.enrollment_id + "&select=company_id,tenancy_id,contact_id&limit=1");
        const enr = er.data && er.data[0];
        if (enr) await sb.rest("prospect_touches", {
          method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ org_id: row.org_id, company_id: enr.company_id, tenancy_id: enr.tenancy_id, contact_id: enr.contact_id,
            touch_type: row.touch_type, direction: "outbound", outcome: row.step_label || null, bd_queue_id: row.id })
        });
      } catch (e) { /* best-effort */ }
    }
    return { advanced: true, done: false };
  }
  return row.enrollment_id ? advanceProspect(row, steps) : advanceHubSpot(row, steps);
}

// Advance the HubSpot contact after a cadence touch completes. Best-effort: a
// 4xx (e.g. unknown option value on next_touch_type) retries without that field
// so the date/step always land.
async function advanceHubSpot(row, steps) {
  if (!hub.configured() || !row.step || row.source !== "cadence") return { advanced: false, why: "not a cadence touch or HubSpot off" };
  if (!steps) steps = await loadSteps(row.org_id);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const adv = bd.advance(donePosition(row, steps), steps, today);
  const props = { marketing_program_step: String(adv.step) };
  if (adv.next_touch_date) props.next_touch_date = adv.next_touch_date;
  if (adv.next_touch_type) props.next_touch_type = adv.next_touch_type;

  let r = await hub.hs("/crm/v3/objects/contacts/" + row.hs_contact_id, { method: "PATCH", body: JSON.stringify({ properties: props }) });
  if (!r.ok && props.next_touch_type) {
    delete props.next_touch_type;
    r = await hub.hs("/crm/v3/objects/contacts/" + row.hs_contact_id, { method: "PATCH", body: JSON.stringify({ properties: props }) });
  }
  // mirror the rollup to the company (same field names) — best-effort
  if (r.ok && row.hs_company_id) {
    try { await hub.hs("/crm/v3/objects/companies/" + row.hs_company_id, { method: "PATCH", body: JSON.stringify({ properties: props }) }); } catch (e) {}
  }
  return { advanced: r.ok, done: adv.done, why: r.ok ? null : "HubSpot PATCH " + r.status };
}

async function sendEmail(row) {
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

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }

  // brokerFromToken refuses client logins and deactivated brokers
  const user = await sb.brokerFromToken(body.token);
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
    const problem = sendingProblem();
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
    const all = (pendR.data || []).concat(retry);
    const batch = all.slice(0, 15);
    const steps = batch.length ? await loadSteps(orgId) : null;
    let sent = 0; const failed = [];
    for (const r of batch) {
      if (bd.isPlaceholderEmail(r)) {
        if (await claimQueue(r.id, orgId, { status: "failed", error: PLACEHOLDER })) failed.push({ id: r.id, contact: r.contact_name, error: PLACEHOLDER });
        continue;
      }
      // Claim the row (as sent) before sending: if another send/Approve-all got
      // to it first, leave it to that request. Recording the send first also
      // means a run cut off mid-send never sends the email twice.
      if (!(await claimQueue(r.id, orgId, { status: "sent", sent_at: new Date().toISOString(), error: null }))) continue;
      const s = await sendEmail(r);
      if (!s.sent) { await releaseQueue(r.id, "sent", { status: "failed", sent_at: null, error: s.error }); failed.push({ id: r.id, contact: r.contact_name, error: s.error }); continue; }
      const adv = await advanceRow(r, steps);
      if (!adv.advanced) await patchQueue(r.id, { error: adv.why || "couldn't move to the next step" });
      sent++;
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
    const steps = letters.length ? await loadSteps(orgId) : null;
    let done = 0;
    for (const r of letters) {
      // claim first, so an overlapping request never advances the same person twice
      if (!(await claimQueue(r.id, orgId, { status: "done", sent_at: new Date().toISOString(), error: null }))) continue;
      const adv = await advanceRow(r, steps);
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
        const steps = await loadSteps(orgId);
        const today = new Date(); today.setUTCHours(0, 0, 0, 0);
        const adv = bd.advance(donePosition(row, steps), steps, today);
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
    if (row.touch_type !== "email") return okJSON({ error: "Only email touches can be sent — use 'done' for calls and mail." });
    if (row.status === "sent") return okJSON({ error: "Already sent." });
    if (!actionable(row)) return okJSON({ error: "This email is no longer waiting to go out (it was " + row.status + ") — nothing was sent." });
    if (bd.isPlaceholderEmail(row)) return okJSON({ error: PLACEHOLDER });
    // A program email or a note on the news goes only to someone still in
    // outreach: once they replied, met or were stopped, it must not go out.
    if (row.enrollment_id && (row.source === "cadence" || row.source === "signal")) {
      const er = await sb.rest("prospect_enrollments?org_id=eq." + orgId + "&id=eq." + encodeURIComponent(row.enrollment_id) + "&select=status&limit=1");
      const st = er.ok && Array.isArray(er.data) && er.data[0] ? er.data[0].status : null;
      // replied, met, won or stopped: never. Finished the program (complete) is fine
      // for a news note, which is exactly who it is for.
      const blocked = !st || ["responded", "meeting", "client", "stopped", "paused"].indexOf(st) >= 0 || (st === "complete" && row.source === "cadence");
      if (blocked) return okJSON({ error: er.ok ? "This person is no longer in outreach (" + (st || "not found") + ") — nothing was sent." : "Couldn't check this person's outreach status — nothing was sent." });
    }
    // claim the row as sent BEFORE sending: only one request can, so a double
    // click or a second tab never sends the email twice
    const claimed = await claimQueue(row.id, orgId, { status: "sent", sent_at: new Date().toISOString(), error: null });
    if (!claimed) return okJSON({ error: BUSY });
    const s = await sendEmail(row);
    if (!s.sent) {
      await releaseQueue(row.id, "sent", { status: "failed", sent_at: null, error: s.error });
      return okJSON({ error: s.error });
    }
    let out = claimed;
    const adv = await advanceRow(row);
    if (!adv.advanced) { const r = await patchQueue(row.id, { error: adv.why || "couldn't move to the next step" }); if (r.data && r.data[0]) out = r.data[0]; }
    return okJSON({ ok: true, row: out, advanced: adv.advanced, programDone: !!adv.done });
  }

  if (action === "done") {
    if (row.touch_type === "email") return okJSON({ error: "Email touches are completed with 'send'." });
    if (row.status === "done") return okJSON({ error: "Already done." });
    if (!actionable(row)) return okJSON({ error: "This touch is no longer waiting (it was " + row.status + ") — nothing was changed." });
    // claim first: only one request may complete the touch and advance the person
    const claimed = await claimQueue(row.id, orgId, { status: "done", sent_at: new Date().toISOString(), error: null });
    if (!claimed) return okJSON({ error: BUSY });
    let adv;
    try { adv = await advanceRow(row); }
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
