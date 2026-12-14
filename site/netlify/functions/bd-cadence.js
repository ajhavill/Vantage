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
  "do_not_mail", "do_not_call_vantage", "associatedcompanyid"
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

async function dueContacts() {
  // Date props are midnight-UTC millis in HubSpot search; LTE "now" = due today or overdue.
  const body = {
    filterGroups: [{ filters: [{ propertyName: "next_touch_date", operator: "LTE", value: String(Date.now()) }] }],
    properties: CONTACT_PROPS,
    limit: 100
  };
  const r = await hub.hs("/crm/v3/objects/contacts/search", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error("HubSpot search failed (" + r.status + "): " + (r.text || "").slice(0, 200));
  return (r.data && r.data.results) || [];
}

// Enrolled prospects due a touch, with the contact, company and building needed
// to draft it. `missing` = the prospect tables aren't in this database yet.
async function dueEnrollments(org, todayIso) {
  const sel = "id,contact_id,company_id,tenancy_id,status,step,next_touch_date," +
    "contact:prospect_contacts(full_name,first_name,last_name,title,work_email,mobile_phone,direct_phone,do_not_call,do_not_mail,mail_street,mail_suite,mail_city,mail_state,mail_zip)," +
    "company:prospect_companies(name,status)," +
    "tenancy:prospect_tenancies(suite,building:prospect_buildings(address,city,state,zip,submarket))";
  const r = await sb.rest("prospect_enrollments?org_id=eq." + org + "&status=eq.active&next_touch_date=lte." + todayIso +
    "&select=" + encodeURIComponent(sel) + "&order=next_touch_date.asc&limit=300");
  if (!r.ok) return { ok: false, missing: r.status === 404, error: "prospect roster read failed (" + r.status + "): " + (r.text || "").slice(0, 160), rows: [] };
  return { ok: true, rows: r.data || [] };
}

exports.handler = async (event) => {
  // Two legitimate callers only: Netlify's scheduler (its invocation body always
  // carries next_run) and a signed-in broker pressing "Prepare drafts now". Anyone
  // else hitting the public function URL gets a 401 and no engine run.
  let body = {};
  if (event && event.body) { try { body = JSON.parse(event.body); } catch (e) { body = {}; } }
  let manual = false;
  if (body.run === "now") {
    const user = await sb.userFromToken(body.token);
    if (!user) return { statusCode: 401, body: "unauthorized" };
    const pr = await sb.rest("profiles?id=eq." + user.id + "&select=org_id&limit=1");
    const mine = pr.data && pr.data[0] && pr.data[0].org_id;
    if (!mine || mine !== (await orgId())) return { statusCode: 401, body: "unauthorized" };
    manual = true;
  } else if (!body.next_run) {
    return { statusCode: 401, body: "unauthorized" };
  }

  const org = await orgId();
  if (!org) return okJSON({ ok: false, error: "No org found." });

  // The program definition lives in bd_templates (the builder):
  // label + day_offset + touch type + copy + attachment, ordered by day.
  const tr = await sb.rest("bd_templates?org_id=eq." + org + "&select=step,touch_type,subject,body,label,day_offset,attachment_path");
  const steps = bd.stepsFrom(tr.data || []);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const problems = [];

  // Roster 1: Vantage prospects.
  const enr = await dueEnrollments(org, bd.iso(today));
  if (!enr.ok && !enr.missing) problems.push(enr.error);
  const pPlan = bd.planProspectTouches(enr.rows, steps, today);
  if (pPlan.complete.length) {
    // nothing deliverable is left for these people: close them out
    await sb.rest("prospect_enrollments?id=in.(" + pPlan.complete.join(",") + ")", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ status: "complete", completed_at: new Date().toISOString(), next_touch_date: null })
    });
  }

  // Roster 2: HubSpot (optional).
  let contacts = [];
  let hPlan = { rows: [], skipped: [] };
  if (hub.configured()) {
    try { contacts = await dueContacts(); hPlan = bd.planTouches(contacts, steps, today); }
    catch (e) { problems.push(String(e.message || e)); }
  }

  if (enr.missing && !hub.configured()) {
    const msg = "Nothing to run from: the prospect tables aren't in the database yet and HubSpot isn't connected.";
    await logRun(org, false, msg, null);
    return okJSON({ ok: false, error: msg });
  }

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
    prospects_due: enr.rows.length, contacts_due: contacts.length, drafted: planned.length,
    new_in_queue: inserted, skipped: skipped.length, completed: pPlan.complete.length, program_steps: steps.length
  };
  const ok = !problems.length;
  await logRun(org, ok, ok ? (manual ? "manual run" : "scheduled run") : problems.join(" | ").slice(0, 300), counts);
  return okJSON({ ok: ok, counts: counts, skipped: skipped, error: ok ? undefined : problems.join(" | ") });
};
