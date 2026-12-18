// Tests for the CRM forms / reports / digest / settings area. Plain node, no deps.
//   node tools/crm-forms.test.js
// fetch is stubbed: an in-memory stand-in for Supabase REST and Resend. Nothing
// leaves this machine; any other host throws.
"use strict";
const path = require("path");
const assert = require("assert");

process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
process.env.URL = "https://vantage.test";
delete process.env.RESEND_API_KEY;

const FN = path.join(__dirname, "..", "site", "netlify", "functions");
const ASSETS = path.join(__dirname, "..", "site", "public", "assets", "crm");
const form = require(path.join(FN, "crm-form.js"));
const digest = require(path.join(FN, "crm-digest.js"));
const invite = require(path.join(FN, "crm-invite.js"));
const formsLib = require(path.join(ASSETS, "forms.js"));
const reports = require(path.join(ASSETS, "reports.js"));
const settings = require(path.join(ASSETS, "settings.js"));

let pass = 0, fail = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

/* ---------------- fake Supabase REST + Resend ---------------- */
const ORG = "00000000-0000-0000-0000-000000000001";
const U = { A: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", B: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", S: "cccccccc-cccc-cccc-cccc-cccccccccccc", C: "dddddddd-dddd-dddd-dddd-dddddddddddd" };
let db, sent, idn, missingTables;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
function reset() {
  db = { prospect_companies: [], prospect_contacts: [], prospect_touches: [], crm_forms: [], crm_form_submissions: [], crm_tasks: [], crm_list_members: [], crm_lists: [],
    crm_settings: [], crm_digest_log: [], profiles: [], bd_queue: [], crm_opportunities: [], cron_runs: [] };
  sent = []; idn = 0; missingTables = new Set();
}
function uuid() { idn++; return "00000000-0000-4000-8000-" + String(idn).padStart(12, "0"); }
function derive(table, r) {
  if (table === "prospect_companies") r.name_key = keyOf(r.name);
  if (table === "prospect_contacts") { r.name_key = keyOf(r.full_name); r.email_key = r.work_email ? String(r.work_email).trim().toLowerCase() : null; }
  return r;
}
function matchOne(row, col, expr) {
  const v = row[col];
  const m = /^(not\.)?(eq|neq|ilike|lte|gte|lt|gt|in|is)\.(.*)$/.exec(expr);
  if (!m) throw new Error("fake: unknown filter " + col + "=" + expr);
  let ok;
  const arg = m[3];
  switch (m[2]) {
    case "eq": ok = String(v) === arg; break;
    case "neq": ok = String(v) !== arg; break;
    case "ilike": ok = String(v || "").toLowerCase() === arg.toLowerCase(); break;
    case "lte": ok = v != null && String(v) <= arg; break;
    case "gte": ok = v != null && String(v) >= arg; break;
    case "lt": ok = v != null && String(v) < arg; break;
    case "gt": ok = v != null && String(v) > arg; break;
    case "in": ok = arg.replace(/^\(|\)$/g, "").split(",").indexOf(String(v)) >= 0; break;
    case "is": ok = arg === "null" ? v == null : String(v) === arg; break;
  }
  return m[1] ? !ok : ok;
}
const RESERVED = new Set(["select", "order", "limit", "on_conflict", "offset"]);
function embed(table, row, select) {
  const out = Object.assign({}, row);
  if (/prospect_contacts\(/.test(select || "")) {
    const cid = row.contact_id || row.prospect_contact_id;
    out.prospect_contacts = db.prospect_contacts.find((c) => c.id === cid) || null;
  }
  if (/prospect_companies\(/.test(select || "")) out.prospect_companies = db.prospect_companies.find((c) => c.id === row.company_id) || null;
  return out;
}
const UNIQUE = { prospect_companies: ["org_id", "name_key"], prospect_contacts: ["org_id", "company_id", "name_key"], crm_digest_log: ["user_id", "digest_date"], crm_list_members: ["list_id", "contact_id"], cron_runs: ["name"] };
function restFake(url, opts) {
  const u = new URL(url);
  const table = u.pathname.replace("/rest/v1/", "");
  if (missingTables.has(table) || !db[table]) return { status: 404, body: { message: 'relation "public.' + table + '" does not exist' } };
  const params = [...u.searchParams.entries()];
  const filters = params.filter(([k]) => !RESERVED.has(k));
  const select = u.searchParams.get("select");
  const filtered = () => db[table].filter((r) => filters.every(([k, v]) => matchOne(r, k, v)));
  const method = (opts && opts.method) || "GET";
  const prefer = (opts && opts.headers && opts.headers.Prefer) || "";
  if (method === "GET") {
    let rows = filtered().map((r) => embed(table, r, select));
    const lim = u.searchParams.get("limit"); if (lim) rows = rows.slice(0, +lim);
    return { status: 200, body: rows };
  }
  if (method === "POST") {
    const body = JSON.parse(opts.body);
    const list = Array.isArray(body) ? body : [body];
    const out = [];
    for (const raw of list) {
      const r = derive(table, Object.assign({ id: uuid(), created_at: new Date().toISOString() }, raw));
      const uq = u.searchParams.get("on_conflict") ? u.searchParams.get("on_conflict").split(",") : UNIQUE[table];
      const clash = uq && db[table].find((x) => uq.every((c) => x[c] != null && String(x[c]) === String(r[c])));
      if (clash) {
        if (/ignore-duplicates/.test(prefer)) continue;
        if (/merge-duplicates/.test(prefer)) { Object.assign(clash, raw); out.push(clash); continue; }
        return { status: 409, body: { message: "duplicate key" } };
      }
      db[table].push(r); out.push(r);
      if (table === "crm_form_submissions") { const f = db.crm_forms.find((x) => x.id === r.form_id); if (f) { f.submissions_count = (f.submissions_count || 0) + 1; f.last_submission_at = r.created_at; } }
    }
    return { status: 201, body: /return=minimal/.test(prefer) ? null : out };
  }
  if (method === "PATCH") {
    const patch = JSON.parse(opts.body);
    const rows = filtered(); rows.forEach((r) => derive(table, Object.assign(r, patch)));
    return { status: 200, body: rows };
  }
  if (method === "DELETE") { const rows = filtered(); db[table] = db[table].filter((r) => rows.indexOf(r) < 0); return { status: 200, body: rows }; }
  throw new Error("fake: method " + method);
}
global.fetch = async function (url, opts) {
  url = String(url);
  let res;
  if (url.startsWith(process.env.SUPABASE_URL + "/rest/v1/")) res = restFake(url, opts);
  else if (url === "https://api.resend.com/emails") { sent.push(JSON.parse(opts.body)); res = { status: 200, body: { id: "em_" + sent.length } }; }
  else throw new Error("Unexpected network call in a test: " + url);
  const text = res.body == null ? "" : JSON.stringify(res.body);
  return { ok: res.status < 300, status: res.status, text: async () => text, json: async () => res.body };
};

/* ---------------- fixtures ---------------- */
function seedForm(over) {
  const f = Object.assign({
    id: uuid(), org_id: ORG, slug: "newsletter-abcd", name: "Newsletter signup", kind: "newsletter", status: "published",
    fields: formsLib.TEMPLATES.newsletter.fields, consent_text: "Send me the newsletter", success_message: "Thanks!",
    redirect_url: null, landing: {}, owner_id: U.B, add_to_list_id: null, notify: false, submissions_count: 0
  }, over || {});
  db.crm_forms.push(f);
  return f;
}
const ago = (s) => Date.now() - s * 1000;
// the server-signed page-load token, as if the page loaded `s` seconds ago
const tok = (f, s) => form._test.formToken(f.id, ago(s));
function post(body, ip) {
  return form.handler({ httpMethod: "POST", headers: { "x-nf-client-connection-ip": ip || "203.0.113.9", "user-agent": "test" }, body: JSON.stringify(body) });
}

/* ================= form validation ================= */
test("validation: honeypot is a silent success", () => {
  const f = { kind: "newsletter", fields: formsLib.TEMPLATES.newsletter.fields, consent_text: "x" };
  const v = form._test.validateSubmission(f, { hp: "http://spam", token: tok(f, 10), data: {} });
  assert.strictEqual(v.ok, false); assert.strictEqual(v.silent, true);
});
test("validation: too fast and too old are refused", () => {
  const f = { kind: "inquiry", fields: formsLib.TEMPLATES.blank.fields };
  const data = { full_name: "Jo", work_email: "jo@acme.com" };
  assert.match(form._test.validateSubmission(f, { token: tok(f, 0.5), data }).error, /quick/);
  assert.match(form._test.validateSubmission(f, { token: tok(f, 2 * 86400), data }).error, /reload/);
  assert.match(form._test.validateSubmission(f, { data }).error, /reload/);
});
test("validation: required fields and email format", () => {
  const f = { kind: "inquiry", fields: formsLib.TEMPLATES.inquiry.fields };
  const v1 = form._test.validateSubmission(f, { token: tok(f, 5), data: { work_email: "a@acme.com" } });
  assert.match(v1.error, /Full name/); assert.match(v1.error, /Company/);
  const v2 = form._test.validateSubmission(f, { token: tok(f, 5), data: { full_name: "A", work_email: "not-an-email", company: "Acme" } });
  assert.match(v2.error, /email/);
  const v3 = form._test.validateSubmission(f, { token: tok(f, 5), data: { full_name: "Ann Lee", work_email: "Ann@Acme.com ", company: "Acme", timing: "Bogus choice", current_square_feet: "5,000" } });
  assert.ok(v3.ok); assert.strictEqual(v3.mapped.work_email, "ann@acme.com");
  assert.strictEqual(v3.data.timing, undefined, "a choice not in the list is dropped");
  assert.match(v3.mapped.notes, /Current square feet: 5,000/);
});
test("validation: newsletter needs the opt-in box ticked", () => {
  const f = { kind: "newsletter", fields: formsLib.TEMPLATES.newsletter.fields, consent_text: "Yes" };
  const data = { full_name: "A B", work_email: "a@acme.com" };
  assert.match(form._test.validateSubmission(f, { token: tok(f, 5), data }).error, /tick/);
  assert.ok(form._test.validateSubmission(f, { token: tok(f, 5), data, consent: true }).ok);
});
test("free-mail and company planning", () => {
  const p = form._test.companyPlan;
  assert.strictEqual(form._test.isFreeMail("gmail.com"), true);
  assert.strictEqual(form._test.isFreeMail("acme.com"), false);
  assert.deepStrictEqual(p({ work_email: "x@gmail.com", company: "Acme, Inc." }).mode, "name");
  assert.strictEqual(p({ work_email: "x@gmail.com", company: "Acme" }).domain, null, "free-mail domain never stored on a company");
  const d = p({ work_email: "x@acme-labs.co.uk" });
  assert.strictEqual(d.mode, "domain"); assert.strictEqual(d.name, "Acme Labs"); assert.strictEqual(d.domain, "acme-labs.co.uk");
  const i = p({ work_email: "jo@yahoo.com", full_name: "Jo Park" });
  assert.strictEqual(i.mode, "individual"); assert.strictEqual(i.name, "Individual — Jo Park");
});
test("fill blanks never overwrites", () => {
  const patch = form._test.fillBlanks({ title: "CFO", direct_phone: "", work_email: "a@b.com", custom: { sf: "9000" } }, { title: "Intern", phone: "555-123-4567", custom: { sf: "1", timing: "Q3" } });
  assert.deepStrictEqual(patch, { direct_phone: "555-123-4567", custom: { sf: "9000", timing: "Q3" } });
});
test("consent: unsubscribed stays unsubscribed", () => {
  const c = form._test.consentPatch;
  assert.deepStrictEqual(c("newsletter", true, { marketing_status: "none" }, "nl", "T").patch, { marketing_status: "subscribed", consent_source: "form:nl", consent_at: "T" });
  const un = c("landing", true, { marketing_status: "unsubscribed" }, "nl", "T");
  assert.deepStrictEqual(un.patch, {}); assert.match(un.note, /unsubscribed/);
  assert.deepStrictEqual(c("inquiry", true, { marketing_status: "none" }, "nl", "T").patch, {}, "inquiry forms never subscribe");
  assert.deepStrictEqual(c("newsletter", false, { marketing_status: "none" }, "nl", "T").patch, {});
});

/* ================= form function, end to end ================= */
test("GET: drafts are hidden; published shows only public parts", async () => {
  reset();
  seedForm({ slug: "draft-form", status: "draft" });
  db.crm_settings.push({ org_id: ORG, brand: { primary: "#112233", accent: "javascript:alert(1)", logo_url: "https://x.test/logo.png" }, timezone: "America/Los_Angeles" });
  seedForm({ slug: "live-form", add_to_list_id: "list-1" });
  const d = await form.handler({ httpMethod: "GET", queryStringParameters: { s: "draft-form" } });
  assert.strictEqual(d.statusCode, 404);
  const r = await form.handler({ httpMethod: "GET", queryStringParameters: { s: "live-form" } });
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(r.headers["Access-Control-Allow-Origin"], "*");
  const j = JSON.parse(r.body);
  const s = JSON.stringify(j);
  ["owner_id", "maps_to", "add_to_list_id", "org_id", "submissions_count", "list-1", U.B].forEach((k) => assert.ok(s.indexOf(k) < 0, "leaked " + k));
  assert.strictEqual(j.form.brand.primary, "#112233");
  assert.strictEqual(j.form.brand.accent, "#B08D57", "a bad colour falls back");
  assert.strictEqual(j.form.consent_required, true);
});
test("POST: new visitor becomes company + person, subscribed, touch logged", async () => {
  reset();
  db.crm_lists.push({ id: "list-9", org_id: ORG, kind: "static", name: "Newsletter" });
  const f = seedForm({ add_to_list_id: "list-9" });
  const r = await post({ slug: f.slug, data: { full_name: "Ann Lee", work_email: "ann@acme.com", company: "Acme Corp" }, consent: true, token: tok(f, 8) });
  assert.strictEqual(r.statusCode, 200, r.body);
  assert.deepStrictEqual(JSON.parse(r.body), { ok: true, message: "Thanks!" });
  assert.strictEqual(db.prospect_companies.length, 1);
  assert.strictEqual(db.prospect_companies[0].name, "Acme Corp");
  assert.strictEqual(db.prospect_companies[0].domain, "acme.com");
  assert.strictEqual(db.prospect_companies[0].owner_id, U.B);
  const p = db.prospect_contacts[0];
  assert.strictEqual(p.owner_id, U.B); assert.strictEqual(p.first_name, "Ann"); assert.strictEqual(p.last_name, "Lee");
  assert.strictEqual(p.marketing_status, "subscribed"); assert.strictEqual(p.consent_source, "form:" + f.slug); assert.ok(p.consent_at);
  assert.strictEqual(db.prospect_touches.length, 1);
  assert.strictEqual(db.prospect_touches[0].touch_type, "form"); assert.strictEqual(db.prospect_touches[0].direction, "inbound");
  assert.match(db.prospect_touches[0].body, /Work email: ann@acme.com/);
  assert.strictEqual(db.crm_form_submissions.length, 1);
  assert.ok(db.crm_form_submissions[0].ip_hash && db.crm_form_submissions[0].ip_hash.indexOf("203.0") < 0, "IP is hashed");
  assert.deepStrictEqual(db.crm_list_members.map((m) => m.list_id), ["list-9"]);
  assert.strictEqual(db.crm_tasks.length, 0, "newsletter makes no task");
  assert.strictEqual(sent.length, 0);
});
test("POST: a smart list (or another firm's list) never gets members from a form", async () => {
  reset();
  db.crm_lists.push({ id: "smart-1", org_id: ORG, kind: "smart", name: "Big tenants" }, { id: "other-1", org_id: "99999999-0000-0000-0000-000000000009", kind: "static", name: "Theirs" });
  const f = seedForm({ add_to_list_id: "smart-1" });
  let r = await post({ slug: f.slug, data: { full_name: "Ann Lee", work_email: "ann@acme.com" }, consent: true, token: tok(f, 8) }, "203.0.113.49");
  assert.strictEqual(r.statusCode, 200, r.body);
  f.add_to_list_id = "other-1";
  r = await post({ slug: f.slug, data: { full_name: "Bo Lee", work_email: "bo@acme.com" }, consent: true, token: tok(f, 8) }, "203.0.113.50");
  assert.strictEqual(r.statusCode, 200, r.body);
  assert.strictEqual(db.crm_list_members.length, 0);
});
test("POST: existing person keeps their data and their unsubscribe", async () => {
  reset();
  const f = seedForm();
  db.prospect_companies.push(derive("prospect_companies", { id: "co-1", org_id: ORG, name: "Acme Corp", domain: "acme.com", owner_id: U.A }));
  db.prospect_contacts.push(derive("prospect_contacts", { id: "p-1", org_id: ORG, company_id: "co-1", full_name: "Ann Lee", work_email: "Ann@Acme.com", title: "CFO", direct_phone: null, marketing_status: "unsubscribed", owner_id: U.A, custom: {} }));
  f.fields = f.fields.concat([{ key: "title", label: "Title", type: "text", maps_to: "title" }, { key: "phone", label: "Phone", type: "phone", maps_to: "phone" }]);
  const r = await post({ slug: f.slug, data: { full_name: "Annie L", work_email: "ann@acme.com", company: "Other Co", title: "Intern", phone: "(310) 555-0100" }, consent: true, token: tok(f, 8) });
  assert.strictEqual(r.statusCode, 200, r.body);
  assert.strictEqual(db.prospect_contacts.length, 1, "matched by email, not duplicated");
  const p = db.prospect_contacts[0];
  assert.strictEqual(p.title, "CFO"); assert.strictEqual(p.full_name, "Ann Lee"); assert.strictEqual(p.owner_id, U.A);
  assert.strictEqual(p.direct_phone, null, "a public form never fills an existing person's blanks");
  assert.strictEqual(p.marketing_status, "unsubscribed");
  assert.match(db.prospect_touches[0].body, /Phone: \(310\) 555-0100/, "the answers stay on the timeline touch");
  assert.match(db.crm_form_submissions[0].data.phone, /555-0100/, "…and on the submission");
});
test("POST: an existing person isn't subscribed or changed by someone typing their email", async () => {
  reset();
  const f = seedForm();
  db.prospect_companies.push(derive("prospect_companies", { id: "co-2", org_id: ORG, name: "Initech", domain: null, owner_id: U.A }));
  db.prospect_contacts.push(derive("prospect_contacts", { id: "p-2", org_id: ORG, company_id: "co-2", full_name: "Peter Gibbons", first_name: null, last_name: null, work_email: "peter@initech.com", marketing_status: "none", owner_id: U.A, custom: {} }));
  const r = await post({ slug: f.slug, data: { full_name: "Peter Gibbons", work_email: "peter@initech.com", company: "Initech" }, consent: true, token: tok(f, 8) });
  assert.strictEqual(r.statusCode, 200, r.body);
  const p = db.prospect_contacts[0];
  assert.strictEqual(p.marketing_status, "none", "consent is not flipped on an existing record");
  assert.strictEqual(p.consent_source, undefined);
  assert.strictEqual(p.first_name, null, "no blanks filled");
  assert.strictEqual(db.prospect_companies[0].domain, null, "the existing company's blank domain isn't filled either");
  assert.match(db.prospect_touches[0].notes, /already in the CRM/);
  assert.strictEqual(db.crm_form_submissions[0].consent, true, "the tick is kept on the submission");
});
test("consent: only a new person gets it", () => {
  const c = form._test.consentPatch;
  assert.deepStrictEqual(c("newsletter", true, { marketing_status: "none" }, "nl", "T", false).patch, {});
  assert.match(c("newsletter", true, { marketing_status: "none" }, "nl", "T", false).note, /wasn't changed/);
  assert.strictEqual(c("newsletter", true, { marketing_status: "none" }, "nl", "T", true).patch.marketing_status, "subscribed");
});
test("token: server-stamped load time is required and can't be forged", async () => {
  reset();
  const f = seedForm();
  const data = { full_name: "Ann Lee", work_email: "ann@acme.com" };
  // a browser-supplied start time alone is no longer accepted
  let r = await post({ slug: f.slug, data, consent: true, started_at: ago(30) });
  assert.strictEqual(r.statusCode, 400); assert.match(JSON.parse(r.body).error, /reload/);
  // a token for another form doesn't work here
  r = await post({ slug: f.slug, data, consent: true, token: form._test.formToken("some-other-form", ago(30)) });
  assert.strictEqual(r.statusCode, 400);
  // a backdated token with a forged signature doesn't work
  const good = tok(f, 1);
  const forgedPayload = Buffer.from(JSON.stringify({ f: f.id, t: ago(30) })).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  r = await post({ slug: f.slug, data, consent: true, token: forgedPayload + "." + good.split(".")[1] });
  assert.strictEqual(r.statusCode, 400);
  // too fast / too old, measured from the token
  r = await post({ slug: f.slug, data, consent: true, token: tok(f, 1) });
  assert.match(JSON.parse(r.body).error, /quick/);
  r = await post({ slug: f.slug, data, consent: true, token: tok(f, 25 * 3600) });
  assert.match(JSON.parse(r.body).error, /reload/);
  assert.strictEqual(db.crm_form_submissions.length, 0);
  // GET hands out a fresh token for this form, never cached
  const g = await form.handler({ httpMethod: "GET", queryStringParameters: { s: f.slug } });
  const j = JSON.parse(g.body);
  assert.ok(form._test.readFormToken(j.form.token, f.id) > 0);
  assert.strictEqual(g.headers["Cache-Control"], "no-store");
});
test("per-form cap: 60 an hour, then a friendly refusal that saves nothing", async () => {
  reset();
  const f = seedForm();
  const recent = new Date(Date.now() - 10 * 60000).toISOString();
  for (let i = 0; i < form._test.FORM_HOURLY_MAX; i++) db.crm_form_submissions.push({ id: "s" + i, org_id: ORG, form_id: f.id, created_at: recent, ip_hash: "h" + i });
  const r = await post({ slug: f.slug, data: { full_name: "Zed", work_email: "zed@acme.com" }, consent: true, token: tok(f, 8) }, "192.0.2.77");
  assert.strictEqual(r.statusCode, 429);
  assert.match(JSON.parse(r.body).error, /try again later/);
  assert.strictEqual(db.prospect_contacts.length, 0);
  assert.strictEqual(db.crm_form_submissions.length, form._test.FORM_HOURLY_MAX);
  // older submissions don't count
  db.crm_form_submissions.forEach((x) => { x.created_at = new Date(Date.now() - 2 * 3600000).toISOString(); });
  const r2 = await post({ slug: f.slug, data: { full_name: "Zed", work_email: "zed@acme.com" }, consent: true, token: tok(f, 8) }, "192.0.2.78");
  assert.strictEqual(r2.statusCode, 200, r2.body);
});
test("POST: free-mail inquiry makes an Individual company and a task", async () => {
  reset();
  const f = seedForm({ slug: "space-needs", kind: "inquiry", fields: formsLib.TEMPLATES.inquiry.fields, consent_text: null, owner_id: U.A });
  const r = await post({ slug: f.slug, data: { full_name: "Jo Park", work_email: "jo@gmail.com", company: "", phone: "", timing: "6-12 months" }, token: tok(f, 30) });
  // company is required on the inquiry template
  assert.strictEqual(r.statusCode, 400);
  f.fields = f.fields.map((x) => x.key === "company" ? Object.assign({}, x, { required: false }) : x);
  const r2 = await post({ slug: f.slug, data: { full_name: "Jo Park", work_email: "jo@gmail.com", timing: "6-12 months" }, token: tok(f, 30) });
  assert.strictEqual(r2.statusCode, 200, r2.body);
  assert.strictEqual(db.prospect_companies[0].name, "Individual — Jo Park");
  assert.strictEqual(db.prospect_companies[0].domain, null);
  assert.strictEqual(db.crm_tasks.length, 1);
  const t = db.crm_tasks[0];
  assert.strictEqual(t.title, "New inquiry from Jo Park at Individual — Jo Park");
  assert.strictEqual(t.kind, "follow_up"); assert.strictEqual(t.priority, "high"); assert.strictEqual(t.source, "form"); assert.strictEqual(t.owner_id, U.A);
  assert.match(t.due_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.strictEqual(db.prospect_contacts[0].marketing_status, undefined, "inquiry leaves marketing status alone");
});
test("POST: company found by email domain", async () => {
  reset();
  const f = seedForm({ fields: [{ key: "email", label: "Email", type: "email", required: true, maps_to: "work_email" }], consent_text: null, kind: "landing", redirect_url: "https://files.test/report.pdf" });
  db.prospect_companies.push(derive("prospect_companies", { id: "co-7", org_id: ORG, name: "Globex Corporation", domain: "globex.com" }));
  const r = await post({ slug: f.slug, data: { email: "hank@globex.com" }, token: tok(f, 8) });
  assert.deepStrictEqual(JSON.parse(r.body), { ok: true, redirect: "https://files.test/report.pdf" });
  assert.strictEqual(db.prospect_companies.length, 1);
  assert.strictEqual(db.prospect_contacts[0].company_id, "co-7");
  assert.strictEqual(db.prospect_contacts[0].full_name, "hank");
});
test("POST: honeypot saves nothing; drafts refuse; size cap; rate limit", async () => {
  reset();
  const f = seedForm();
  const hp = await post({ slug: f.slug, data: { full_name: "Bot", work_email: "bot@spam.com" }, consent: true, token: tok(f, 8), hp: "x" });
  assert.strictEqual(hp.statusCode, 200);
  assert.strictEqual(db.prospect_contacts.length + db.crm_form_submissions.length, 0);
  const draft = seedForm({ slug: "hidden-form", status: "draft" });
  assert.strictEqual((await post({ slug: draft.slug, data: {}, token: tok(draft, 8) })).statusCode, 404);
  const big = await post({ slug: f.slug, data: { full_name: "x".repeat(form._test.MAX_BODY) }, token: tok(f, 8) });
  assert.strictEqual(big.statusCode, 413);
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await post({ slug: f.slug, data: { full_name: "P " + i, work_email: "p" + i + "@acme.com" }, consent: true, token: tok(f, 8) }, "198.51.100.7")).statusCode);
  assert.deepStrictEqual(codes, [200, 200, 200, 200, 200, 429, 429]);
  const opt = await form.handler({ httpMethod: "OPTIONS" });
  assert.strictEqual(opt.statusCode, 204);
});

/* ================= digest ================= */
test("digest: time zone + weekday gating", () => {
  const s = { digest_enabled: true, digest_hour: 6, timezone: "America/Los_Angeles" };
  const friWinter = new Date("2026-12-18T14:00:00Z");   // 6:00 AM Fri in LA (PST)
  assert.strictEqual(digest._test.shouldSend(s, friWinter).send, true);
  assert.strictEqual(digest._test.shouldSend(s, new Date("2026-12-18T15:00:00Z")).send, false);
  assert.strictEqual(digest._test.shouldSend(s, new Date("2026-07-01T13:30:00Z")).send, true, "PDT: 6 AM is 13:00 UTC");
  assert.strictEqual(digest._test.shouldSend(s, new Date("2026-12-19T14:00:00Z")).why, "weekend");
  assert.strictEqual(digest._test.shouldSend(Object.assign({}, s, { digest_enabled: false }), friWinter).why, "off");
  assert.strictEqual(digest._test.shouldSend({ digest_enabled: true, digest_hour: 7, timezone: "America/New_York" }, new Date("2026-12-18T12:05:00Z")).send, true);
  const lp = digest._test.localParts("America/Los_Angeles", new Date("2026-12-21T14:00:00Z"));
  assert.strictEqual(lp.weekday, 1);
  assert.strictEqual(lp.offsetMin, -480);
  assert.strictEqual(digest._test.sinceIso(lp, new Date("2026-12-21T14:00:00Z")), "2026-12-18T14:00:00.000Z", "Monday looks back to Friday");
  assert.deepStrictEqual(digest._test.dayBounds(lp), { start: "2026-12-21T08:00:00.000Z", end: "2026-12-22T08:00:00.000Z" });
});
test("digest: content building", () => {
  const user = { id: U.B, full_name: "Bea Broker", email: "b@x.com" };
  const org = {
    tasks: [{ owner_id: U.B, title: "Call Ann", due_date: "2026-12-16" }, { owner_id: U.B, title: "Send survey <b>", due_date: "2026-12-18", priority: "high" }, { owner_id: U.A, title: "Not mine", due_date: "2026-12-18" }],
    approvals: [{ touch_type: "email", step_label: "Email #2", contact_name: "Ann Lee", company_name: "Acme", contact_owner_id: U.B }],
    replies: [{ subject: "Re: space", contact_name: "Jo", company_name: "Globex", contact_owner_id: U.A }],
    meetings: [{ subject: "Tour", occurred_at: "2026-12-18T18:00:00Z", contact_name: "Ann Lee", created_by: U.B }],
    renewals: [{ owner_id: U.B, title: "Acme renewal", lease_expiration: "2029-12-31" }]
  };
  const d = digest._test.digestFor(user, org, "2026-12-18");
  assert.strictEqual(d.overdue.length, 1); assert.strictEqual(d.dueToday.length, 1); assert.strictEqual(d.replies.length, 0); assert.strictEqual(d.approvals.length, 1);
  const m = digest._test.buildEmail(user, d, { site: "https://vantage.test", timezone: "America/Los_Angeles" });
  assert.strictEqual(m.subject, "Your day: 2 tasks, 1 meeting, 1 approval, 1 renewal");
  assert.match(m.html, /Good morning, Bea/); assert.match(m.html, /Send survey &lt;b&gt;/); assert.ok(m.html.indexOf("<b>\"") < 0);
  assert.match(m.text, /10:00 AM: Tour with Ann Lee/);
  assert.match(m.text, /https:\/\/vantage.test\/crm.html#today/);
  assert.strictEqual(digest._test.digestCount(digest._test.digestFor({ id: U.S }, org, "2026-12-18")), 0);
});
test("digest: run sends once per person per day; quiet when not set up", async () => {
  reset();
  const at = new Date("2026-12-18T14:10:00Z");
  assert.deepStrictEqual(await digest._test.run(at), { ok: true, skipped: "digest off" });
  db.crm_settings.push({ org_id: ORG, digest_enabled: true, digest_hour: 6, timezone: "America/Los_Angeles" });
  assert.deepStrictEqual(await digest._test.run(at), { ok: true, skipped: "email not set up" });
  process.env.RESEND_API_KEY = "re_test";
  try {
    db.profiles.push({ id: U.B, org_id: ORG, role: "broker", email: "b@x.com", full_name: "Bea", active: true },
      { id: U.S, org_id: ORG, role: "assistant", email: "s@x.com", full_name: "Sam", active: true },
      { id: U.A, org_id: ORG, role: "org_admin", email: "a@x.com", full_name: "Al", active: false },
      { id: U.C, org_id: null, role: "client", email: "c@x.com", full_name: "Cli", active: true });
    db.crm_tasks.push({ id: "t1", org_id: ORG, owner_id: U.B, title: "Call Ann", due_date: "2026-12-18", done: false },
      { id: "t2", org_id: ORG, owner_id: U.A, title: "Admin task", due_date: "2026-12-17", done: false },
      { id: "t3", org_id: ORG, owner_id: U.S, title: "Done already", due_date: "2026-12-17", done: true });
    const r1 = await digest._test.run(at);
    assert.strictEqual(r1.sent, 1, JSON.stringify(r1)); assert.strictEqual(r1.empty, 1);
    assert.strictEqual(sent.length, 1); assert.deepStrictEqual(sent[0].to, ["b@x.com"]);
    const r2 = await digest._test.run(new Date("2026-12-18T14:40:00Z"));
    assert.strictEqual(r2.sent, 0); assert.strictEqual(r2.already, 2); assert.strictEqual(sent.length, 1, "no double send");
    assert.ok(db.cron_runs.find((c) => c.name === "crm-digest"), "heartbeat recorded");
    const r3 = await digest._test.run(new Date("2026-12-18T16:00:00Z"));
    assert.strictEqual(r3.orgs[0].skipped, "not digest hour");
    missingTables.add("crm_settings");
    assert.deepStrictEqual(await digest._test.run(at), { ok: true, skipped: "not set up" });
  } finally { delete process.env.RESEND_API_KEY; }
});

/* ================= reports ================= */
test("reports: ranges, weeks, quarters", () => {
  assert.deepStrictEqual(reports.rangeFor("30", "2026-12-18"), { start: "2026-11-19", end: "2026-12-18" });
  assert.deepStrictEqual(reports.rangeFor("quarter", "2026-12-18"), { start: "2026-10-01", end: "2026-12-18" });
  assert.deepStrictEqual(reports.rangeFor("year", "2026-12-18"), { start: "2026-01-01", end: "2026-12-18" });
  assert.strictEqual(reports.weekStart("2026-12-20"), "2026-12-14");
  assert.strictEqual(reports.weekStart("2026-12-14"), "2026-12-14");
  assert.deepStrictEqual(reports.weeksBetween("2026-12-01", "2026-12-18"), ["2026-11-30", "2026-12-07", "2026-12-14"]);
  assert.strictEqual(reports.quarterKey("2027-02-10"), "2027 Q1");
  assert.deepStrictEqual(reports.quartersAhead("2026-12-18", 3), ["2026 Q4", "2027 Q1", "2027 Q2"]);
});
test("reports: outreach summary and reply rate", () => {
  const T = (o) => Object.assign({ direction: "outbound", occurred_at: "2026-12-10T17:00:00Z", created_by: U.B }, o);
  const touches = [
    T({ touch_type: "email", source: "sequence", contact_id: "c1" }), T({ touch_type: "email", bd_queue_id: "q", contact_id: "c2" }),
    T({ touch_type: "email", contact_id: "c3" }), T({ touch_type: "call", contact_id: "c1" }), T({ touch_type: "mail", contact_id: "c1", occurred_at: "2026-12-02T10:00:00Z" }),
    T({ touch_type: "email", direction: "inbound", contact_id: "c1" }), T({ touch_type: "meeting", contact_id: "c2", created_by: U.A }),
    T({ touch_type: "linkedin", contact_id: "c4", occurred_at: "2026-10-01T00:00:00Z" })   // outside range
  ];
  const enr = [{ contact_id: "c1", program: "10-step", status: "active", owner_id: U.B }, { contact_id: "c2", program: "10-step", status: "meeting", owner_id: U.B },
    { contact_id: "c4", program: "10-step", status: "responded", owner_id: U.B }, { contact_id: "c5", program: "Nurture", status: "active", owner_id: U.A }];
  const s = reports.outreachSummary(touches, enr, "2026-11-19", "2026-12-18");
  assert.strictEqual(s.totals.seqEmails, 2); assert.strictEqual(s.totals.oneOffEmails, 1); assert.strictEqual(s.totals.replies, 1); assert.strictEqual(s.totals.meetings, 1);
  assert.strictEqual(s.totals.emailed, 2); assert.strictEqual(s.totals.replied, 2); assert.strictEqual(s.totals.replyRate, 1);
  assert.deepStrictEqual(s.bySequence.map((x) => [x.name, x.emailed, x.replied, x.meetings]), [["10-step", 2, 2, 1]]);
  const wk = s.weeks.find((w) => w.week === "2026-12-07");
  assert.deepStrictEqual([wk.email, wk.call, wk.meeting], [3, 1, 1]);
  assert.strictEqual(s.weeks.find((w) => w.week === "2026-11-30").mail, 1);
  const b = s.byBroker.find((x) => x.owner_id === U.B);
  assert.deepStrictEqual([b.email, b.call, b.mail, b.replies, b.emailed], [3, 1, 1, 1, 2]);
});
test("reports: pipeline, quarters, leases, campaigns, chart", () => {
  const p = reports.pipelineByStage([{ stage: "touring" }, { stage: "touring", commission_amount: 1000 }, { stage: "dead", commission_amount: 9 }]);
  assert.strictEqual(p.hasMoney, true); assert.deepStrictEqual(p.stages.find((x) => x.stage === "touring"), { stage: "touring", label: "Touring", count: 2, value: 1000 });
  assert.ok(!p.stages.some((x) => x.stage === "dead"));
  assert.strictEqual(reports.pipelineByStage([{ stage: "needs" }]).hasMoney, false);
  assert.deepStrictEqual(reports.byQuarter([{ d: "2027-01-05", v: 10 }, { d: "2027-03-30", v: 5 }, { d: null, v: 1 }, { d: "2026-11-01", v: "2" }], "d", "v"),
    [{ q: "2026 Q4", count: 1, value: 2 }, { q: "2027 Q1", count: 2, value: 15 }, { q: "No date", count: 1, value: 1 }]);
  assert.deepStrictEqual([reports.sfBand(4999), reports.sfBand(5000), reports.sfBand(20000), reports.sfBand(null)], ["small", "5k", "20k", "unknown"]);
  const L = [{ lease_expiration: "2027-02-01", sf: 8000, place: "Irvine" }, { lease_expiration: "2026-01-01", sf: 8000, place: "Irvine" },
    { lease_expiration: "2030-06-01", sf: 8000, place: "Irvine" }, { lease_expiration: "2028-05-01", sf: 30000, place: "Costa Mesa" }];
  const r = reports.leaseExpiry(L, { today: "2026-12-18", years: 3 });
  assert.strictEqual(r.rows.length, 2, "past and >3y out are left off");
  assert.strictEqual(r.quarters[0].q, "2026 Q4"); assert.strictEqual(r.quarters.find((q) => q.q === "2027 Q1").count, 1);
  assert.strictEqual(reports.leaseExpiry(L, { today: "2026-12-18", band: "20k" }).rows.length, 1);
  assert.strictEqual(reports.leaseExpiry(L, { today: "2026-12-18", place: "Irvine" }).rows.length, 1);
  const c = reports.campaignRow({ id: 1, name: "Dec newsletter", sent_count: 200, delivered_count: 190, opened_count: 95, clicked_count: 19, unsubscribed_count: 2 });
  assert.strictEqual(c.openRate, 0.5); assert.strictEqual(c.clickRate, 0.1); assert.strictEqual(c.replies, null);
  assert.strictEqual(reports.campaignRow({ subject: "S", stats: { sent: 10, opens: 5 } }).openRate, 0.5);
  const svg = reports.barChart([{ label: "A", values: { x: 2, y: 1 } }, { label: "B<", values: { x: 0 } }], [["x", "X", "#000"], ["y", "Y", "#111"]]);
  assert.strictEqual((svg.match(/<rect/g) || []).length, 2); assert.ok(svg.indexOf("B<") < 0);
  assert.deepStrictEqual([reports.axisNum(50000, true), reports.axisNum(1500000), reports.axisNum(0.5)], ["$50K", "1.5M", "0.5"]);
  assert.strictEqual(reports.pct(0.1234), "12.3%"); assert.strictEqual(reports.pct(null), "—");
});

/* ================= settings + forms builder ================= */
test("settings: renewal rule editor validation", () => {
  const v = settings.validateRenewalRules;
  assert.deepStrictEqual(v([{ min_sf: "0", months: "18" }, { min_sf: "20,000", months: 36 }, { min_sf: 5000, months: "24" }, { min_sf: "", months: "" }]),
    { ok: true, rules: [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }] });
  assert.match(v([{ min_sf: 5000, months: 24 }]).error, /0 SF/);
  assert.match(v([{ min_sf: 0, months: 0 }]).error, /1 to 120/);
  assert.match(v([{ min_sf: -5, months: 12 }]).error, /whole number/);
  assert.match(v([{ min_sf: 0, months: 12 }, { min_sf: 0, months: 18 }]).error, /Two rules/);
  assert.match(v([]).error, /at least one/);
  const rules = [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }];
  assert.deepStrictEqual([settings.renewalMonths(rules, 25000), settings.renewalMonths(rules, 5000), settings.renewalMonths(rules, 100), settings.renewalMonths(rules, null)], [36, 24, 18, 18]);
});
test("settings: keys and stages", () => {
  assert.strictEqual(settings.keyFromLabel("Parking ratio (per 1,000)"), "parking_ratio_per_1_000");
  assert.strictEqual(settings.keyFromLabel("2nd office", []), "f_2nd_office");
  assert.strictEqual(settings.keyFromLabel("Size", ["size", "size_2"]), "size_3");
  assert.ok(/^[a-z][a-z0-9_]{0,40}$/.test(settings.keyFromLabel("x".repeat(80), [])));
  assert.match(settings.validateStages([{ label: "Won", outcome: "won" }]), /open stage/);
  assert.match(settings.validateStages([{ label: "A" }, { label: "a" }]), /Two stages/);
  assert.strictEqual(settings.validateStages([{ label: "A" }, { label: "Won", outcome: "won" }]), null);
  assert.strictEqual(settings.hourLabel(6), "6:00 AM"); assert.strictEqual(settings.hourLabel(12), "12:00 PM"); assert.strictEqual(settings.hourLabel(0), "12:00 AM");
});
test("forms builder: templates are valid; checks catch mistakes", () => {
  Object.keys(formsLib.TEMPLATES).forEach((k) => {
    const t = Object.assign({ slug: formsLib.slugify(formsLib.TEMPLATES[k].name, "ab12") }, formsLib.TEMPLATES[k]);
    const errs = formsLib.validateFormDef(t, k !== "report" && k !== "blank");
    assert.deepStrictEqual(errs, [], k + ": " + errs.join(" "));
  });
  assert.deepStrictEqual(formsLib.validateFormDef(Object.assign({ slug: "report-x" }, formsLib.TEMPLATES.report), true), []);
  const bad = formsLib.validateFormDef({ name: "", slug: "Bad Slug", kind: "newsletter", fields: [{ key: "a", label: "A", type: "select", options: [] }, { key: "a", label: "", type: "text" }], redirect_url: "ftp://x" }, true);
  ["name", "link name", "label", "share the name", "no choices", "email field", "https://", "opt-in"].forEach((w) => assert.ok(bad.some((e) => e.indexOf(w) >= 0), "missing check: " + w + " in " + bad.join(" | ")));
  assert.strictEqual(formsLib.slugify("Tell us about your space needs!", "x1y2"), "tell-us-about-your-space-needs-x1y2");
  assert.strictEqual(formsLib.keyFromLabel("When does your lease end?"), "when_does_your_lease_end");
  assert.strictEqual(formsLib.embedFor("https://v.test", "nl-1"), '<script src="https://v.test/assets/crm/embed.js" data-form="nl-1" async></script>');
  assert.strictEqual(formsLib.linkFor("https://v.test", "nl-1"), "https://v.test/f.html?s=nl-1");
});
test("invite: input checks", () => {
  assert.match(invite._test.validateInvite({ email: "nope" }).error, /valid email/);
  assert.match(invite._test.validateInvite({ email: "a@b.co", role: "client" }).error, /Broker, Assistant or Admin/);
  assert.deepStrictEqual(invite._test.validateInvite({ email: " New@Firm.com ", role: "assistant", full_name: "N" }), { email: "new@firm.com", role: "assistant", fullName: "N" });
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log("  ok  " + name); }
    catch (e) { fail++; console.log("  FAIL " + name + "\n       " + (e && e.stack ? e.stack.split("\n").slice(0, 3).join("\n       ") : e)); }
  }
  console.log((fail ? "FAILED " : "passed ") + pass + "/" + (pass + fail));
  process.exit(fail ? 1 : 0);
})();
