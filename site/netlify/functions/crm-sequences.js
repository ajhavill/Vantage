// Vantage CRM — sequence actions the browser can't safely do on its own.
// Broker-only (any active teammate; each action checks who may do it).
//
// POST { action, ... }
//   approve   { program }  admin or the sequence's creator (never an assistant). Fingerprints the
//             steps (_bd.stepsHash); from then on its emails go out on their
//             own (crm-autosend). Any later step change sends it back to draft.
//   pause     { program }  admin or creator (never an assistant): nothing goes out on its own until
//             approved again (drafts still land on Today).
//   enroll    { program, contactIds:[...], perDay? }  only a person's owner or
//             an admin may enroll them. Skips (and says why): someone already
//             in a sequence, a do-not-contact company, a bounced address,
//             someone who marked our email as spam, an address on the firm's
//             do-not-email list, someone the sequence has no way to reach.
//             Marketing unsubscribes do NOT block (a sequence is personal
//             email) but come back as warnings: their sequence emails wait on
//             Today for a broker to send by hand (crm-autosend skips them).
//   enrollment { id, to: "pause"|"resume"|"stop" }  owner or admin.
//   tenancy_stage { tenancy_id, to: "responded"|"meeting"|"client"|"stopped" }
//             a Prospecting card moved on the board: the company's people in a
//             sequence follow it. stopped = stopped (waiting touches skipped);
//             responded/meeting/client move forward only (never back) and their
//             waiting sequence emails are skipped. Admin, the company's owner,
//             or each person's owner.
//
// Answers 200 { ok:true, skipped } while the CRM's tables aren't installed.

const sb = require("./_sb");
const bd = require("./_bd");
const outreach = require("./_outreach");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };
const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };
const PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/;
const isAdmin = (u) => u.role === "org_admin" || u.role === "platform_admin";
const ASSISTANT_NO = "Only a broker or admin can approve or pause a sequence.";

function bearer(event, body) {
  const h = (event.headers && (event.headers.authorization || event.headers.Authorization)) || "";
  return (body && body.token) || h.replace(/^Bearer\s+/i, "");
}

async function sequence(org, program) {
  const r = await sb.rest("crm_sequences?org_id=eq." + org + "&program=eq." + encodeURIComponent(program) + "&select=*&limit=1");
  if (!r.ok) return { missing: true };
  return { row: (r.data && r.data[0]) || null };
}

async function approve(user, body) {
  if (user.role === "assistant") return okJSON({ ok: false, error: ASSISTANT_NO });
  const program = String(body.program || "");
  if (!PROGRAM_RE.test(program)) return okJSON({ ok: false, error: "Unknown sequence." });
  const s = await sequence(user.org_id, program);
  if (s.missing) return okJSON({ ok: true, skipped: "Sequences aren't installed yet (crm-sequences.sql)." });
  if (s.row && !(isAdmin(user) || s.row.created_by === user.id)) return okJSON({ ok: false, error: "Only an admin or the person who made this sequence can approve it." });
  if (!s.row && !isAdmin(user)) return okJSON({ ok: false, error: "Only an admin can approve this sequence." });
  const rows = await outreach.programRows(user.org_id, program);
  if (!rows) return okJSON({ ok: false, error: "Couldn't read the sequence's steps." });
  const steps = bd.stepsFrom(rows);
  if (!steps.length) return okJSON({ ok: false, error: "This sequence has no steps yet." });
  // emails that would be held back for a person anyway: say so at approval
  const unfinished = steps.filter((st) => st.type === "email" && bd.isPlaceholderEmail({ body: st.body, subject: st.subject, step_label: st.label })).map((st) => st.label);
  const now = new Date().toISOString();
  const patch = { status: "approved", approved_by: user.id, approved_at: now, approved_hash: bd.stepsHash(rows), updated_at: now };
  const r = s.row
    ? await sb.rest("crm_sequences?id=eq." + s.row.id, { method: "PATCH", headers: JSON_REP, body: JSON.stringify(patch) })
    : await sb.rest("crm_sequences", { method: "POST", headers: JSON_REP, body: JSON.stringify(Object.assign({ org_id: user.org_id, program: program, name: program, created_by: user.id }, patch)) });
  if (!r.ok) return okJSON({ ok: false, error: "Couldn't approve it (" + r.status + ")." });
  return okJSON({ ok: true, sequence: r.data && r.data[0], unfinished: unfinished });
}

async function pause(user, body) {
  if (user.role === "assistant") return okJSON({ ok: false, error: ASSISTANT_NO });
  const program = String(body.program || "");
  if (!PROGRAM_RE.test(program)) return okJSON({ ok: false, error: "Unknown sequence." });
  const s = await sequence(user.org_id, program);
  if (s.missing) return okJSON({ ok: true, skipped: "Sequences aren't installed yet (crm-sequences.sql)." });
  if (!s.row) return okJSON({ ok: false, error: "Unknown sequence." });
  if (!(isAdmin(user) || s.row.created_by === user.id)) return okJSON({ ok: false, error: "Only an admin or the person who made this sequence can pause it." });
  const r = await sb.rest("crm_sequences?id=eq." + s.row.id, { method: "PATCH", headers: JSON_REP, body: JSON.stringify({ status: "paused", updated_at: new Date().toISOString() }) });
  return okJSON(r.ok ? { ok: true, sequence: r.data && r.data[0] } : { ok: false, error: "Couldn't pause it (" + r.status + ")." });
}

// Who may be enrolled, and why not. Pure, for tests. `suppression` is the
// firm's crm_suppressions row for their address, if any.
function enrollCheck(user, c, existing, steps, suppression) {
  if (!c) return "not found";
  if (!(isAdmin(user) || c.owner_id === user.id)) return "owned by someone else (only their owner or an admin can enroll them)";
  if (c.company && c.company.status === "do_not_contact") return "their company is marked do not contact";
  const why = suppression && suppression.reason;
  if (c.marketing_status === "complained" || why === "complained") return "they marked our email as spam";
  if (c.email_status === "bounced" || c.marketing_status === "bounced" || why === "bounced") return "their email address bounced";
  if (why === "manual") return "their address is on the firm's do-not-email list";
  if (existing && (existing.status === "active" || existing.status === "paused")) return "already in a sequence";
  if (!bd.nextAllowedStep(0, steps, c)) return "the sequence has no way to reach them (no email, phone or mailing option)";
  return null;
}

async function enroll(user, body) {
  const program = String(body.program || "");
  if (!PROGRAM_RE.test(program)) return okJSON({ ok: false, error: "Pick a sequence." });
  const ids = Array.from(new Set((Array.isArray(body.contactIds) ? body.contactIds : []).map(String).filter(sb.isUuid))).slice(0, 500);
  if (!ids.length) return okJSON({ ok: false, error: "Pick at least one person." });
  const perDay = Math.min(200, Math.max(1, parseInt(body.perDay, 10) || 25));
  const org = user.org_id;
  const s = await sequence(org, program);
  if (s.missing) return okJSON({ ok: true, skipped: "Sequences aren't installed yet (crm-sequences.sql)." });
  const steps = await outreach.loadSteps(org, program);
  if (!steps.length) return okJSON({ ok: false, error: "This sequence has no steps yet. Add them first." });

  const contacts = [], enrolls = {};
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100).join(",");
    const [cr, er] = await Promise.all([
      sb.rest("prospect_contacts?org_id=eq." + org + "&id=in.(" + part + ")&select=id,company_id,full_name,owner_id,work_email,email_status,marketing_status," +
        "mobile_phone,direct_phone,do_not_call,do_not_mail,company:prospect_companies(name,status)"),
      sb.rest("prospect_enrollments?org_id=eq." + org + "&contact_id=in.(" + part + ")&select=id,contact_id,status,program")
    ]);
    if (!cr.ok || !er.ok) return okJSON({ ok: false, error: "Couldn't read those people (" + (cr.ok ? er.status : cr.status) + ")." });
    contacts.push.apply(contacts, cr.data || []);
    (er.data || []).forEach((e) => { enrolls[e.contact_id] = e; });
  }
  const byId = {}; contacts.forEach((c) => { byId[c.id] = c; });

  // the firm's suppression list (crm-marketing.sql; none until it's installed)
  const keyOf = (c) => String((c && c.work_email) || "").trim().toLowerCase();
  const keys = Array.from(new Set(contacts.map(keyOf).filter(Boolean)));
  const supp = {};
  for (let i = 0; i < keys.length; i += 100) {
    const list = keys.slice(i, i + 100).map((k) => '"' + k.replace(/["\\]/g, "") + '"').join(",");
    const sr = await sb.rest("crm_suppressions?org_id=eq." + org + "&email_key=in.(" + encodeURIComponent(list) + ")&select=email_key,reason");
    ((sr.ok && Array.isArray(sr.data)) ? sr.data : []).forEach((x) => { supp[x.email_key] = x; });
  }

  // a company's space, for the {{building}} / {{suite}} / {{submarket}} fields
  const companyIds = Array.from(new Set(contacts.map((c) => c.company_id)));
  const tenancy = {};
  for (let i = 0; i < companyIds.length; i += 100) {
    const tr = await sb.rest("prospect_tenancies?org_id=eq." + org + "&company_id=in.(" + companyIds.slice(i, i + 100).join(",") + ")" +
      "&classification=neq.not_at_building&select=id,company_id,lease_expiration&order=lease_expiration.asc.nullslast");
    ((tr.ok && tr.data) || []).forEach((t) => { if (!tenancy[t.company_id]) tenancy[t.company_id] = t.id; });
  }

  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const fresh = [], restarts = [], skipped = [], warnings = [];
  let slot = 0;
  ids.forEach((id) => {
    const c = byId[id];
    const sup = c ? supp[keyOf(c)] : null;
    const why = enrollCheck(user, c, enrolls[id], steps, sup);
    if (why) { skipped.push({ id: id, name: c ? c.full_name : "Unknown person", why: why }); return; }
    if (c.marketing_status === "unsubscribed" || (sup && sup.reason === "unsubscribed")) {
      warnings.push({ id: id, name: c.full_name, why: "unsubscribed from marketing: sequence emails will wait for you to send by hand" });
    }
    const start = bd.startDate(today, slot++, perDay);
    const row = { program: program, status: "active", step: 0, next_touch_date: start, completed_at: null, warm: false, warm_reason: null,
      enrolled_at: new Date().toISOString(), created_by: user.id };
    if (tenancy[c.company_id] || !enrolls[id]) row.tenancy_id = tenancy[c.company_id] || null;
    if (enrolls[id]) restarts.push(Object.assign({ id: enrolls[id].id, prev: enrolls[id].status }, row));
    else fresh.push(Object.assign({ org_id: org, contact_id: id, company_id: c.company_id }, row));
  });

  let enrolled = 0;
  if (fresh.length) {
    const ins = await sb.rest("prospect_enrollments?on_conflict=org_id,contact_id", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(fresh)
    });
    if (!ins.ok) return okJSON({ ok: false, error: "Couldn't start the sequence (" + ins.status + ")." });
    enrolled += Array.isArray(ins.data) ? ins.data.length : 0;
  }
  // starting over: back to step 1; only if they are still not in a sequence
  // (someone else may have enrolled them a moment ago)
  for (const r of restarts) {
    const id = r.id, prev = r.prev;
    delete r.id; delete r.prev; delete r.created_by;
    const u = await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + id + "&status=eq." + encodeURIComponent(prev), {
      method: "PATCH", headers: JSON_REP, body: JSON.stringify(r)
    });
    if (u.ok && Array.isArray(u.data) && u.data.length) enrolled++;
  }
  const tids = fresh.concat(restarts).map((r) => r.tenancy_id).filter(Boolean);
  if (tids.length) {
    await sb.rest("prospect_tenancies?org_id=eq." + org + "&id=in.(" + Array.from(new Set(tids)).join(",") + ")&outreach_status=in.(not_started,stopped,program_complete)", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: "in_program" })
    });
  }
  return okJSON({ ok: true, enrolled: enrolled, skipped: skipped, warnings: warnings });
}

async function enrollment(user, body) {
  const id = String(body.id || "");
  const to = String(body.to || "");
  if (!sb.isUuid(id) || ["pause", "resume", "stop"].indexOf(to) < 0) return okJSON({ ok: false, error: "Unknown request." });
  const org = user.org_id;
  const er = await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + id + "&select=id,status,next_touch_date,tenancy_id,contact:prospect_contacts(owner_id)&limit=1");
  const e = er.ok && er.data && er.data[0];
  if (!e) return okJSON({ ok: false, error: "That person isn't in a sequence." });
  if (!(isAdmin(user) || (e.contact && e.contact.owner_id === user.id))) return okJSON({ ok: false, error: "Only their owner or an admin can change this." });
  const base = "prospect_enrollments?org_id=eq." + org + "&id=eq." + id;
  let r;
  if (to === "pause") r = await sb.rest(base + "&status=eq.active", { method: "PATCH", headers: JSON_REP, body: JSON.stringify({ status: "paused" }) });
  else if (to === "resume") {
    const todayIso = bd.iso(bd.weekday(new Date(new Date().setUTCHours(0, 0, 0, 0))));
    const next = e.next_touch_date && e.next_touch_date > todayIso ? e.next_touch_date : todayIso;
    r = await sb.rest(base + "&status=eq.paused", { method: "PATCH", headers: JSON_REP, body: JSON.stringify({ status: "active", next_touch_date: next }) });
  } else {
    r = await sb.rest(base + "&status=in.(active,paused)", { method: "PATCH", headers: JSON_REP, body: JSON.stringify({ status: "stopped", next_touch_date: null }) });
  }
  if (!r.ok) return okJSON({ ok: false, error: "Couldn't change it (" + r.status + ")." });
  if (!Array.isArray(r.data) || !r.data.length) return okJSON({ ok: false, error: "Nothing to change: they are " + e.status + "." });
  if (to === "stop") {
    // nothing waiting for them can go out any more. (A pause leaves drafts in
    // place: no email goes to a paused person, and they pick up where they
    // left off when resumed.)
    await sb.rest("bd_queue?org_id=eq." + org + "&enrollment_id=eq." + id + "&status=in.(pending,failed)", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "skipped" })
    });
  }
  if (to === "stop" && e.tenancy_id) {
    await sb.rest("prospect_tenancies?org_id=eq." + org + "&id=eq." + e.tenancy_id + "&outreach_status=not.in.(responded,meeting,client)", {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ outreach_status: "stopped" })
    });
  }
  return okJSON({ ok: true, enrollment: r.data[0] });
}

// Where an enrollment may be moved FROM for each board stage (forward only).
const STAGE_FROM = {
  stopped: ["active", "paused"],
  responded: ["active", "paused"],
  meeting: ["active", "paused", "responded"],
  client: ["active", "paused", "responded", "meeting"]
};
async function tenancyStage(user, body) {
  const tid = String(body.tenancy_id || "");
  const to = String(body.to || "");
  if (!sb.isUuid(tid) || !STAGE_FROM[to]) return okJSON({ ok: false, error: "Unknown request." });
  const org = user.org_id;
  const tr = await sb.rest("prospect_tenancies?org_id=eq." + org + "&id=eq." + tid + "&select=id,company_id,company:prospect_companies(owner_id)&limit=1");
  if (!tr.ok) return okJSON({ ok: true, skipped: "Sequences aren't installed yet." });
  const t = tr.data && tr.data[0];
  if (!t) return okJSON({ ok: false, error: "That company's space wasn't found." });
  const er = await sb.rest("prospect_enrollments?org_id=eq." + org + "&company_id=eq." + t.company_id + "&status=in.(" + STAGE_FROM[to].join(",") + ")" +
    "&select=id,status,contact:prospect_contacts(owner_id)");
  if (!er.ok) return okJSON({ ok: false, error: "Couldn't read their sequences (" + er.status + ")." });
  const rows = er.data || [];
  const coOwner = t.company && t.company.owner_id;
  const mine = rows.filter((e) => isAdmin(user) || coOwner === user.id || (e.contact && e.contact.owner_id === user.id));
  if (rows.length && !mine.length) return okJSON({ ok: false, error: "Only their owner or an admin can stop their sequence." });
  let moved = 0;
  for (const e of mine) {
    const patch = to === "stopped" ? { status: "stopped", next_touch_date: null } : { status: to, next_touch_date: null };
    // conditional on the status we read: a reply or meeting logged meanwhile is never undone
    const u = await sb.rest("prospect_enrollments?org_id=eq." + org + "&id=eq." + e.id + "&status=eq." + encodeURIComponent(e.status), {
      method: "PATCH", headers: JSON_REP, body: JSON.stringify(patch)
    });
    if (!(u.ok && Array.isArray(u.data) && u.data.length)) continue;
    moved++;
    // nothing waiting for them goes out: every touch when stopped, the emails otherwise
    await sb.rest("bd_queue?org_id=eq." + org + "&enrollment_id=eq." + e.id + "&status=in.(pending,failed)" + (to === "stopped" ? "" : "&touch_type=eq.email"), {
      method: "PATCH", headers: JSON_MIN, body: JSON.stringify({ status: "skipped" })
    });
  }
  return okJSON({ ok: true, moved: moved, left: rows.length - mine.length });
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  if (!sb.configured()) return okJSON({ ok: true, skipped: "The database isn't configured." });
  const user = await sb.brokerFromToken(bearer(event, body));
  if (!user) return { statusCode: 401, body: "unauthorized" };
  const action = String(body.action || "");
  if (action === "approve") return approve(user, body);
  if (action === "pause") return pause(user, body);
  if (action === "enroll") return enroll(user, body);
  if (action === "enrollment") return enrollment(user, body);
  if (action === "tenancy_stage") return tenancyStage(user, body);
  return okJSON({ ok: false, error: "Unknown action." });
};
exports._enrollCheck = enrollCheck;
