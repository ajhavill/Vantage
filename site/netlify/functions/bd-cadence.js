// Vantage — bd-cadence (Netlify SCHEDULED function, runs daily; also callable
// from the BD Command Center's "Run engine now" button with a broker token).
//
// The sequence engine. Each run it:
//   1. Pulls everyone due a touch from prospect_enrollments (the only roster;
//      the old HubSpot roster is retired).
//   2. Drafts the due touch from their sequence's steps — the bd_templates rows
//      whose `program` matches the enrollment's — with merge fields, into
//      bd_queue: emails arrive pre-written, calls with talking points, letters
//      as print instructions, LinkedIn steps as reminders.
//   3. Logs a heartbeat to bd_job_runs so the Command Center can show it working.
//
// It NEVER sends anything. A person sends or completes a row on Today
// (bd-queue-act); emails of an APPROVED sequence go out on their own from the
// owner's Gmail (crm-autosend). Re-runs are idempotent: bd_queue upserts on
// (org_id, dedup_key) and never overwrites a draft that's already there.
//
// Scheduled via netlify.toml ([functions."bd-cadence"] schedule="@daily").
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY; optional BD_ORG_ID (defaults
// to the first org — Havill-only for now).

const sb = require("./_sb");
const bd = require("./_bd");
const outreach = require("./_outreach");
const firmLib = require("./_firm");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });

async function orgId() {
  if (process.env.BD_ORG_ID) return process.env.BD_ORG_ID;
  const r = await sb.rest("orgs?select=id&order=created_at.asc&limit=1");
  return (r.data && r.data[0] && r.data[0].id) || null;
}

async function logRun(org, ok, note, counts) {
  try {
    await sb.rest("bd_job_runs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ org_id: org, job: "bd-cadence", ok: ok, note: note || null, counts: counts || null })
    });
  } catch (e) { /* heartbeat is best-effort */ }
}

// Read every row of a PostgREST query, a page at a time: the server caps one
// response at max-rows (1000 by default) whatever `limit` asks for, and says
// nothing about the rest. `path` must carry an order so pages don't overlap.
async function readAll(path) {
  const all = [];
  for (let page = 0; page < 100; page++) {
    const r = await sb.rest(path + "&limit=1000&offset=" + (page * 1000));
    if (!r.ok) return { ok: false, status: r.status, text: r.text, data: all };
    const got = Array.isArray(r.data) ? r.data : [];
    all.push.apply(all, got);
    if (got.length < 1000) break;
  }
  return { ok: true, data: all };
}

const PER_RUN = 300;
// Enrolled prospects due a touch, with the contact, company and building needed
// to draft it. `missing` = the prospect tables aren't in this database yet.
// People whose touch is already drafted and waiting on Today (pending or
// failed) are passed over, so a backlog bigger than one run still gets drafted
// over the next runs instead of the same first 300 being read every day.
async function dueEnrollments(org, todayIso, waiting) {
  const sel = "id,contact_id,company_id,tenancy_id,program,status,step,next_touch_date,enrolled_at," +
    "contact:prospect_contacts(full_name,first_name,last_name,title,work_email,mobile_phone,direct_phone,do_not_call,do_not_mail,mail_street,mail_suite,mail_city,mail_state,mail_zip)," +
    "company:prospect_companies(name,status)," +
    "tenancy:prospect_tenancies(suite,building:prospect_buildings(address,city,state,zip,submarket))";
  const rows = [];
  for (let page = 0; page < 40 && rows.length < PER_RUN; page++) {
    const r = await sb.rest("prospect_enrollments?org_id=eq." + org + "&status=eq.active&next_touch_date=lte." + todayIso +
      "&select=" + encodeURIComponent(sel) + "&order=next_touch_date.asc,id.asc&limit=" + PER_RUN + "&offset=" + (page * PER_RUN));
    if (!r.ok) {
      if (page === 0) return { ok: false, missing: r.status === 404, error: "prospect roster read failed (" + r.status + "): " + (r.text || "").slice(0, 160), rows: [] };
      break;
    }
    const got = r.data || [];
    got.forEach((e) => { if (!waiting[e.id] && rows.length < PER_RUN) rows.push(e); });
    if (got.length < PER_RUN) break;
  }
  await attachLastTouch(org, rows);
  return { ok: true, rows: rows };
}

// Where each person stands is decided by their last completed program touch in
// this run of their outreach (see _bd.doneFromKey): it survives builder edits
// that move positions. Best-effort: without it the stored position is used.
async function attachLastTouch(org, rows) {
  for (let i = 0; i < rows.length; i += 100) {
    const part = rows.slice(i, i + 100);
    const r = await sb.rest("bd_queue?org_id=eq." + org + "&source=eq.cadence&status=in.(sent,done,skipped)&enrollment_id=in.(" +
      part.map((e) => e.id).join(",") + ")&select=enrollment_id,dedup_key,created_at,updated_at&order=updated_at.desc&limit=5000");
    if (!r.ok) continue;
    const byEnr = {};
    part.forEach((e) => { byEnr[e.id] = e; });
    (r.data || []).forEach((x) => {
      const e = byEnr[x.enrollment_id];
      if (!e || e.last_key !== undefined) return;
      if (e.enrolled_at && Date.parse(x.created_at) < Date.parse(e.enrolled_at)) return;   // from an earlier run
      e.last_key = x.dedup_key;
    });
  }
}

exports.handler = async (event) => {
  // Two legitimate callers only: Netlify's scheduler (its invocation body always
  // carries next_run) and a signed-in broker pressing "Prepare drafts now". Anyone
  // else hitting the public function URL gets a 401 and no engine run.
  let body = {};
  if (event && event.body) { try { body = JSON.parse(event.body); } catch (e) { body = {}; } }
  let manual = false;
  if (body.run === "now") {
    // brokerFromToken refuses client logins and deactivated brokers
    const user = await sb.brokerFromToken(body.token);
    if (!user || user.org_id !== (await orgId())) return { statusCode: 401, body: "unauthorized" };
    manual = true;
  } else if (!body.next_run) {
    return { statusCode: 401, body: "unauthorized" };
  }

  const org = await orgId();
  if (!org) return okJSON({ ok: false, error: "No org found." });

  // Each enrollment follows its own sequence: the bd_templates rows whose
  // `program` matches (label + day_offset + touch type + copy + attachment,
  // ordered by day). A sequence with no steps drafts nothing (and closes nobody
  // out) until steps are added in the builder.
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const problems = [];

  // Everyone with a program touch already drafted and waiting on Today (pending
  // or failed), read in full: they are passed over below.
  const waiting = {};
  const wr = await readAll("bd_queue?org_id=eq." + org + "&source=eq.cadence&status=in.(pending,failed)&select=id,enrollment_id&order=id.asc");
  if (!wr.ok) {
    // without the full list, a re-plan could draft a second touch for someone
    // who already has one waiting: draft nothing this run
    const msg = "waiting-drafts read failed (" + wr.status + ")";
    await logRun(org, false, msg, null);
    return okJSON({ ok: false, error: msg });
  }
  wr.data.forEach((x) => { if (x.enrollment_id) waiting[x.enrollment_id] = true; });

  const enr = await dueEnrollments(org, bd.iso(today), waiting);
  if (!enr.ok && enr.missing) {
    const msg = "Nothing to run from: the prospect tables aren't in the database yet.";
    await logRun(org, false, msg, null);
    return okJSON({ ok: false, error: msg });
  }
  if (!enr.ok) problems.push(enr.error);

  // plan each sequence's people against that sequence's steps
  const from = await firmLib.sender(org);
  const byProgram = {};
  enr.rows.forEach((e) => { const p = e.program || "10-step"; (byProgram[p] = byProgram[p] || []).push(e); });
  const cache = {};
  const pPlan = { rows: [], skipped: [], complete: [] };
  let stepsTotal = 0, emptyPrograms = [];
  for (const program of Object.keys(byProgram)) {
    const steps = await outreach.loadSteps(org, program, cache);
    stepsTotal += steps.length;
    if (!steps.length) emptyPrograms.push(program);
    const plan = bd.planProspectTouches(byProgram[program], steps, today, from);
    pPlan.rows.push.apply(pPlan.rows, plan.rows);
    pPlan.skipped.push.apply(pPlan.skipped, plan.skipped);
    pPlan.complete.push.apply(pPlan.complete, plan.complete);
  }
  if (pPlan.complete.length) {
    // nothing deliverable is left for these people: close them out, and say so
    // on their prospect row
    await sb.rest("prospect_enrollments?org_id=eq." + org + "&status=eq.active&id=in.(" + pPlan.complete.join(",") + ")", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ status: "complete", completed_at: new Date().toISOString(), next_touch_date: null })
    });
    const done = {}; pPlan.complete.forEach((id) => { done[id] = true; });
    const tids = enr.rows.filter((e) => done[e.id] && e.tenancy_id).map((e) => e.tenancy_id);
    if (tids.length) {
      await sb.rest("prospect_tenancies?org_id=eq." + org + "&id=in.(" + tids.join(",") + ")" +
        // finishing the emails never undoes a reply, meeting or client win
        "&outreach_status=not.in.(responded,meeting,client)", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify({ outreach_status: "program_complete" })
      });
    }
  }

  const planned = pPlan.rows;
  let inserted = 0;
  if (planned.length) {
    const rows = planned.map((r) => Object.assign({ org_id: org, prospect_contact_id: null, enrollment_id: null, mail_address: null }, r));
    const ins = await sb.rest("bd_queue?on_conflict=org_id,dedup_key", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(rows)
    });
    if (!ins.ok) {
      await logRun(org, false, "queue insert failed: " + (ins.text || "").slice(0, 200), { due: planned.length });
      return okJSON({ ok: false, error: "Queue insert failed.", detail: (ins.text || "").slice(0, 200) });
    }
    inserted = Array.isArray(ins.data) ? ins.data.length : 0;
  }

  const skipped = pPlan.skipped;
  const counts = {
    prospects_due: enr.rows.length, no_program: emptyPrograms.length ? emptyPrograms : undefined, drafted: planned.length,
    new_in_queue: inserted, skipped: skipped.length, completed: pPlan.complete.length, program_steps: stepsTotal,
    sequences: Object.keys(byProgram).length
  };
  const ok = !problems.length;
  await logRun(org, ok, ok ? (manual ? "manual run" : "scheduled run") + (emptyPrograms.length ? " — no steps yet in: " + emptyPrograms.join(", ") : "") : problems.join(" | ").slice(0, 300), counts);
  return okJSON({ ok: ok, counts: counts, skipped: skipped, error: ok ? undefined : problems.join(" | ") });
};
