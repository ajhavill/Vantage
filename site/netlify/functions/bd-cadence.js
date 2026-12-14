// Vantage — bd-cadence (Netlify SCHEDULED function, runs daily; also callable
// from the BD Command Center's "Run engine now" button with a broker token).
//
// The marketing-program engine. Each run it:
//   1. Pulls everyone due a touch from TWO rosters: Vantage's own prospect
//      enrollments (prospect_enrollments — the primary roster), and, when
//      HubSpot is connected, HubSpot contacts whose next_touch_date is due and
//      whose program isn't paused (see _bd.isPaused). Either roster alone is
//      enough; HubSpot is optional.
//   2. Drafts the due touch from bd_templates (+merge fields) into bd_queue —
//      emails arrive pre-written, calls arrive with talking points, mail items
//      arrive as print instructions.
//   3. Logs a heartbeat to bd_job_runs so the Command Center can show it working.
//
// It NEVER sends anything. Sending/completing happens in bd-queue-act when
// Andrew approves a row (which is also what advances the HubSpot state machine).
// Re-runs are idempotent: bd_queue upserts on (org_id, dedup_key) and never
// overwrites a draft that's already there (Andrew may have edited it).
//
// Scheduled via netlify.toml ([functions."bd-cadence"] schedule="@daily").
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY; optional
// HUBSPOT_PRIVATE_APP_TOKEN (adds the HubSpot roster); optional BD_ORG_ID (defaults to the first org — Havill-only for now).

const sb = require("./_sb");
const hub = require("./_hubspot");
const bd = require("./_bd");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });

const CONTACT_PROPS = [
  "firstname", "lastname", "email", "phone", "mobilephone", "company", "jobtitle",
  "marketing_program_status", "marketing_program_step", "next_touch_date", "next_touch_type",
  "do_not_mail", "do_not_call_vantage", "associatedcompanyid", "submarket"
];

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

const HS_PER_RUN = 100;
// HubSpot contacts due a touch, oldest due first. Paused programs and people
// whose touch is already drafted and waiting (`waitingHs`) are passed over and
// don't use up the run, so the contacts behind them still get drafted.
async function dueContacts(org, waitingHs) {
  const out = [];
  let after;
  for (let page = 0; page < 20 && out.length < HS_PER_RUN; page++) {
    // Date props are midnight-UTC millis in HubSpot search; LTE "now" = due today or overdue.
    const body = {
      filterGroups: [{ filters: [{ propertyName: "next_touch_date", operator: "LTE", value: String(Date.now()) }] }],
      sorts: [{ propertyName: "next_touch_date", direction: "ASCENDING" }],
      properties: CONTACT_PROPS,
      limit: 100
    };
    if (after) body.after = after;
    const r = await hub.hs("/crm/v3/objects/contacts/search", { method: "POST", body: JSON.stringify(body) });
    if (!r.ok) {
      if (page === 0) throw new Error("HubSpot search failed (" + r.status + "): " + (r.text || "").slice(0, 200));
      break;
    }
    ((r.data && r.data.results) || []).forEach((c) => {
      const p = (c && c.properties) || {};
      if (!c || !c.id || waitingHs[String(c.id)] || bd.isPaused(p.marketing_program_status) || out.length >= HS_PER_RUN) return;
      out.push(c);
    });
    after = r.data && r.data.paging && r.data.paging.next && r.data.paging.next.after;
    if (!after) break;
  }
  await attachLastHubSpotTouch(org, out);
  return out;
}

// The HubSpot side of attachLastTouch: each contact's last completed program
// touch, so builder edits that move positions don't re-send or skip a step
// (see _bd.planTouches). Best-effort.
async function attachLastHubSpotTouch(org, contacts) {
  for (let i = 0; i < contacts.length; i += 100) {
    const part = contacts.slice(i, i + 100);
    const ids = part.map((c) => String(c.id)).filter((x) => /^\d+$/.test(x));
    if (!ids.length) continue;
    const r = await sb.rest("bd_queue?org_id=eq." + org + "&source=eq.cadence&status=in.(sent,done)&enrollment_id=is.null&hs_contact_id=in.(" + ids.join(",") +
      ")&select=hs_contact_id,dedup_key,step&order=updated_at.desc&limit=1000");
    if (!r.ok) continue;
    const byId = {};
    part.forEach((c) => { byId[String(c.id)] = c; });
    (r.data || []).forEach((x) => {
      const c = byId[String(x.hs_contact_id)];
      if (!c || c.last_key !== undefined) return;
      c.last_key = x.dedup_key; c.last_step = x.step;
    });
  }
}

// The program steps, with the collateral each step points at (asset_id ->
// bd_assets.file_path). If the asset library isn't in this database, the steps
// are read without it rather than not at all.
async function loadSteps(org) {
  const cols = "id,step,touch_type,subject,body,label,day_offset,attachment_path";
  let tr = await sb.rest("bd_templates?org_id=eq." + org + "&select=" + encodeURIComponent(cols + ",asset:bd_assets(file_path)"));
  if (!tr.ok) tr = await sb.rest("bd_templates?org_id=eq." + org + "&select=" + cols);
  return bd.stepsFrom(tr.data || []);
}

const PER_RUN = 300;
// Enrolled prospects due a touch, with the contact, company and building needed
// to draft it. `missing` = the prospect tables aren't in this database yet.
// People whose touch is already drafted and waiting on Today (pending or
// failed) are passed over, so a backlog bigger than one run still gets drafted
// over the next runs instead of the same first 300 being read every day.
async function dueEnrollments(org, todayIso, waiting) {
  const sel = "id,contact_id,company_id,tenancy_id,status,step,next_touch_date,enrolled_at," +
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

  // The program definition lives in bd_templates (the builder):
  // label + day_offset + touch type + copy + attachment, ordered by day.
  // An org with no steps has no program: nothing is drafted (and nobody is
  // closed out) until steps are added in the builder.
  const steps = await loadSteps(org);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const problems = [];

  // Everyone with a program touch already drafted and waiting on Today (pending
  // or failed), read in full: they are passed over below.
  const waiting = { enr: {}, hs: {}, email: {} };
  if (steps.length) {
    const wr = await readAll("bd_queue?org_id=eq." + org + "&source=eq.cadence&status=in.(pending,failed)&select=id,enrollment_id,hs_contact_id,email&order=id.asc");
    if (!wr.ok) problems.push("waiting-drafts read failed (" + wr.status + ")");
    wr.data.forEach((x) => {
      if (x.enrollment_id) waiting.enr[x.enrollment_id] = true;
      if (x.hs_contact_id) waiting.hs[String(x.hs_contact_id)] = true;
      if (x.email) waiting.email[String(x.email).trim().toLowerCase()] = true;
    });
    // without the full list, a re-plan could draft a second touch for someone
    // who already has one waiting: draft nothing this run
    if (!wr.ok) {
      await logRun(org, false, problems.join(" | "), null);
      return okJSON({ ok: false, error: problems.join(" | ") });
    }
  }

  // Roster 1: Vantage prospects.
  const enr = steps.length ? await dueEnrollments(org, bd.iso(today), waiting.enr) : { ok: true, rows: [] };
  if (!enr.ok && !enr.missing) problems.push(enr.error);
  const pPlan = bd.planProspectTouches(enr.rows, steps, today);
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

  // Roster 2: HubSpot (optional).
  let contacts = [];
  let hPlan = { rows: [], skipped: [] };
  if (hub.configured()) {
    try { contacts = steps.length ? await dueContacts(org, waiting.hs) : []; hPlan = bd.planTouches(contacts, steps, today); }
    catch (e) { problems.push(String(e.message || e)); }
  }

  if (enr.missing && !hub.configured()) {
    const msg = "Nothing to run from: the prospect tables aren't in the database yet and HubSpot isn't connected.";
    await logRun(org, false, msg, null);
    return okJSON({ ok: false, error: msg });
  }

  // Someone on both rosters (an enrolled prospect who is also a HubSpot
  // contact) gets one program, not two: a HubSpot touch to an address that has
  // a prospect touch drafted now, or any program touch waiting, is dropped.
  const taken = Object.assign({}, waiting.email);
  pPlan.rows.forEach((r) => { if (r.email) taken[String(r.email).trim().toLowerCase()] = true; });
  hPlan.rows = hPlan.rows.filter((r) => {
    const em = r.email && String(r.email).trim().toLowerCase();
    if (em && taken[em]) { hPlan.skipped.push({ id: r.hs_contact_id, why: "already in outreach as a prospect" }); return false; }
    return true;
  });
  const planned = pPlan.rows.concat(hPlan.rows);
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

  const skipped = pPlan.skipped.concat(hPlan.skipped);
  const counts = {
    prospects_due: enr.rows.length, no_program: !steps.length || undefined, contacts_due: contacts.length, drafted: planned.length,
    new_in_queue: inserted, skipped: skipped.length, completed: pPlan.complete.length, program_steps: steps.length
  };
  const ok = !problems.length;
  await logRun(org, ok, ok ? (manual ? "manual run" : "scheduled run") + (steps.length ? "" : " — the program has no steps, nothing drafted") : problems.join(" | ").slice(0, 300), counts);
  return okJSON({ ok: ok, counts: counts, skipped: skipped, error: ok ? undefined : problems.join(" | ") });
};
