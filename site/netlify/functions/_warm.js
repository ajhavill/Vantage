// Shared "this person is warm" logic for bd-prospects (manual), the reply
// readers (crm-mail-sync per connected Gmail, bd-replies as the old single-
// mailbox fallback), crm-calendar-sync (meetings) and bd-signals (news).
// Not deployed on its own (leading underscore).
//
// handleReply() is THE reply path: every reader calls it, so a reply always
// stops the sequence, marks them warm and queues the call the same way.
//
// markWarm(org, enrollment, opts):
//   opts.reason  — shown on the call list ("Replied: ...", "News: ...")
//   opts.pause   — true for a reply/meeting: the sequence stops (status
//                  'responded') and any touches waiting for them are skipped.
//                  false for news: the sequence keeps running.
//   opts.call    — queue a call for today (default true)
//   opts.email   — optional { subject, body, signal_note } email draft instead
const sb = require("./_sb");
const bd = require("./_bd");

const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };

async function markWarm(org, enr, opts) {
  opts = opts || {};
  const now = new Date();
  const today = bd.iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())));
  const reason = String(opts.reason || "Marked warm").slice(0, 300);
  const patch = { warm: true, warm_reason: reason, warm_at: now.toISOString() };
  if (opts.pause) { patch.next_touch_date = null; patch.last_reply_at = now.toISOString(); }
  const r = await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + enr.id, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify(patch) });
  if (!r.ok) return { ok: false, error: "enrollment update " + r.status };
  const target = opts.pause ? (opts.status || "responded") : null;
  if (target) {
    // Status only moves forward: a reply after a meeting must not drag them
    // back to 'responded'. The filter makes the database decide, so a meeting
    // logged a moment ago (between our read and this write) still wins.
    const s = await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + enr.id + "&status=not.in.(" + notBelow(target, ENR_RANK) + ")", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: target })
    });
    if (!s.ok) return { ok: false, error: "enrollment status update " + s.status };
  }

  if (opts.pause) {
    // failed program emails too: otherwise a retry from Today would send the
    // next program email to someone who just answered. A waiting note on the
    // news (source signal) is a cold email too and goes the same way. This runs
    // before the drafts below, so a meeting follow-up queued now is kept.
    for (const f of ["&source=eq.cadence", "&source=eq.signal&touch_type=eq.email"]) {
      await sb.rest("bd_queue?org_id=eq." + org + "&enrollment_id=eq." + enr.id + "&status=in.(pending,failed)" + f, {
        method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "skipped" })
      });
    }
  }

  const c = enr.contact || {}, co = enr.company || {};
  const base = {
    org_id: org, hs_contact_id: null, hs_company_id: null,
    prospect_contact_id: enr.contact_id, enrollment_id: enr.id,
    contact_name: c.full_name || "Unnamed contact", company_name: co.name || null,
    email: c.work_email || null, phone: c.mobile_phone || c.direct_phone || null,
    step: null, due_date: today, status: "pending", mail_address: null
  };
  const rows = [];
  const canCall = (c.mobile_phone || c.direct_phone) && !c.do_not_call;
  if (opts.email && c.work_email) {
    rows.push(Object.assign({}, base, {
      touch_type: "email", source: opts.source || "signal", step_label: opts.label || "Note on the news",
      subject: opts.email.subject, body: opts.email.body, signal_note: opts.email.signal_note || reason,
      dedup_key: "w:" + enr.id + "|email|" + (opts.key || today)
    }));
  }
  if (opts.call !== false && canCall) {
    rows.push(Object.assign({}, base, {
      touch_type: "call", source: opts.source || "manual", step_label: "Warm call — " + reason.slice(0, 120),
      subject: null, body: "WARM CALL. " + reason + (opts.detail ? "\n\n" + opts.detail : ""), signal_note: opts.source === "signal" ? reason : null,
      dedup_key: "w:" + enr.id + "|call|" + (opts.key || today)
    }));
  }
  let queued = 0, landed = [];
  const wantCall = opts.call !== false;
  if (rows.length) {
    const ins = await sb.rest("bd_queue?on_conflict=org_id,dedup_key", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(rows)
    });
    landed = Array.isArray(ins.data) ? ins.data : [];
    queued = landed.length;   // what actually landed, not what was tried
  }
  // what happened to the call, so the screen can say so accurately
  const call = !wantCall ? "not_requested" : !canCall ? "no_phone" : landed.some((x) => x.touch_type === "call") ? "queued" : "already_today";
  if (opts.touch) {
    await sb.rest("prospect_touches", {
      method: "POST", headers: JSON_MIN,
      body: JSON.stringify({ org_id: org, company_id: enr.company_id, tenancy_id: enr.tenancy_id || null, contact_id: enr.contact_id,
        touch_type: opts.touch.type, direction: opts.touch.direction || "inbound", outcome: opts.touch.outcome || null, notes: opts.touch.notes || null })
    });
  }
  if (enr.tenancy_id && opts.pause) {
    // the contact date always moves; the stage only moves forward (another
    // contact at the same tenancy may already have had the meeting)
    const tUrl = "prospect_tenancies?org_id=eq." + org + "&id=eq." + enr.tenancy_id;
    const tStage = target === "meeting" ? "meeting" : "responded";
    await sb.rest(tUrl, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ last_contact_date: today }) });
    await sb.rest(tUrl + "&outreach_status=not.in.(" + notBelow(tStage, TEN_RANK) + ")", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: tStage })
    });
  }
  return { ok: true, queued: queued, call: call };
}

// Forward-only stages. A write to stage X is refused when the row already sits
// at X or later (X itself too: nothing to change). Stages not listed here
// (active, paused, complete, stopped, in_program, ...) are earlier than all.
const ENR_RANK = { responded: 1, meeting: 2, client: 3 };
const TEN_RANK = { responded: 1, meeting: 2, client: 3 };
function notBelow(stage, rank) {
  return Object.keys(rank).filter((k) => rank[k] >= rank[stage]).join(",");
}

const ENR_SELECT = "id,org_id,contact_id,company_id,tenancy_id,status,step,warm,enrolled_at," +
  "contact:prospect_contacts(full_name,first_name,work_email,mobile_phone,direct_phone,do_not_call)," +
  "company:prospect_companies(name,status)";

async function orgId() {
  if (process.env.BD_ORG_ID) return process.env.BD_ORG_ID;
  const r = await sb.rest("orgs?select=id&order=created_at.asc&limit=1");
  return (r.data && r.data[0] && r.data[0].id) || null;
}
async function logRun(org, job, ok, note, counts) {
  try {
    await sb.rest("bd_job_runs", { method: "POST", headers: JSON_MIN,
      body: JSON.stringify({ org_id: org, job: job, ok: ok, note: note || null, counts: counts || null }) });
  } catch (e) { /* best-effort */ }
}
// Scheduled functions accept Netlify's scheduler (body carries next_run) or a
// signed-in broker pressing a button ({run:"now", token}). Anyone else: null.
async function caller(event) {
  let body = {};
  if (event && event.body) { try { body = JSON.parse(event.body); } catch (e) { body = {}; } }
  if (body.run === "now") {
    // a signed-in broker of the org the job runs for; not just any login
    // brokerFromToken refuses client logins and deactivated brokers
    const user = await sb.brokerFromToken(body.token);
    if (!user) return null;
    return user.org_id === (await orgId()) ? "manual" : null;
  }
  return body.next_run ? "scheduled" : null;
}

// "Pat Example <pat@example.com>" -> "pat@example.com"
function addrOf(from) {
  const m = /<([^>]+)>/.exec(String(from || ""));
  return (m ? m[1] : String(from || "")).trim().toLowerCase();
}
// Every address in a To/Cc header ("A <a@x.com>, b@y.com").
function addrsOf(list) {
  const out = [];
  String(list || "").replace(/"[^"]*"/g, " ").split(",").forEach((part) => {
    const a = addrOf(part);
    if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(a)) out.push(a);
  });
  return out;
}
// Out-of-office and other machine replies are not a person raising their hand.
// headers = lower-cased header map.
function isAutoReply(h) {
  h = h || {};
  if (h["auto-submitted"] && String(h["auto-submitted"]).toLowerCase() !== "no") return true;
  if (h["x-autoreply"] || h["x-autorespond"]) return true;
  if (/^(bulk|junk|auto_reply)$/i.test(String(h.precedence || "").trim())) return true;
  return /^(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|undeliverable|delivery status|mail delivery|returned mail)/i.test(String(h.subject || "").trim());
}

// A person in outreach wrote back. `list` = their enrollments (ENR_SELECT rows
// plus enrolled_at), msg = { subject, snippet, internalDate (ms) }. Mail from
// before they were put in outreach is not a reply to it. Each enrollment it
// answers is paused (status forward-only) and marked warm; one warm call goes
// on Today for the person (none for a do-not-contact company). opts.touch:
// true logs an inbound touch here (bd-replies); a reader that logs its own
// touch (crm-mail-sync, with the message's dedup key) passes false.
// Returns { hit: [enrollments answered], any: bool }.
async function handleReply(org, list, msg, opts) {
  opts = opts || {};
  const when = Number(msg && msg.internalDate);
  const hit = (list || []).filter((enr) => !(when && enr.enrolled_at && when < Date.parse(enr.enrolled_at)));
  const snippet = String((msg && msg.snippet) || "").replace(/\s+/g, " ").slice(0, 200);
  let any = false;
  for (let j = 0; j < hit.length; j++) {
    const enr = hit[j];
    const dnc = !!(enr.company && enr.company.status === "do_not_contact");
    // The roster was read before this; a meeting may have been logged since.
    // markWarm moves status forward only (never meeting -> responded).
    const out = await markWarm(org, enr, {
      reason: "Replied to your email", detail: "Subject: " + ((msg && msg.subject) || "") + "\nThey wrote: " + snippet + (opts.summary ? "\n\n" + opts.summary : ""),
      pause: true, source: "manual", key: "reply", call: !dnc && j === 0,   // one warm call for the person, not one per enrollment
      touch: opts.touch === false ? null : { type: "email", direction: "inbound", outcome: "replied", notes: snippet }
    });
    if (out.ok) any = true;
  }
  return { hit: hit, any: any };
}

module.exports = { _notBelow: notBelow, markWarm: markWarm, handleReply: handleReply, isAutoReply: isAutoReply, addrOf: addrOf, addrsOf: addrsOf,
  ENR_SELECT: ENR_SELECT, orgId: orgId, logRun: logRun, caller: caller };
