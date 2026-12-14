// Shared "this person is warm" logic for bd-prospects (manual), bd-replies
// (Gmail) and bd-signals (news). Not deployed on its own (leading underscore).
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
  if (opts.pause) { patch.status = opts.status || "responded"; patch.next_touch_date = null; patch.last_reply_at = now.toISOString(); }
  const r = await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + enr.id, { method: "PATCH", headers: JSON_MIN, body: JSON.stringify(patch) });
  if (!r.ok) return { ok: false, error: "enrollment update " + r.status };

  if (opts.pause) {
    // failed program emails too: otherwise a retry from Today would send the
    // next program email to someone who just answered
    await sb.rest("bd_queue?org_id=eq." + org + "&enrollment_id=eq." + enr.id + "&status=in.(pending,failed)&source=eq.cadence", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "skipped" })
    });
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
    await sb.rest("prospect_tenancies?org_id=eq." + org + "&id=eq." + enr.tenancy_id, {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: opts.status === "meeting" ? "meeting" : "responded", last_contact_date: today })
    });
  }
  return { ok: true, queued: queued, call: call };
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

module.exports = { markWarm: markWarm, ENR_SELECT: ENR_SELECT, orgId: orgId, logRun: logRun, caller: caller };
