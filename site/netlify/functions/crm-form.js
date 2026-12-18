// Vantage CRM — crm-form (public Netlify Function behind f.html and embed.js).
//
//   GET  ?s=<slug>   a PUBLISHED form's public definition: labels, field types, consent
//                    wording, landing-page copy, and the brand colours + logo, plus
//                    form.token: a signed note of when this page loaded (HMAC). Nothing
//                    internal (owner, list, field mapping, counts) leaves the server.
//   POST {slug, token, data:{<field key>: value}, consent, hp}
//                    a visitor's submission. Spam checks first (size, honeypot, time on
//                    page from the signed token: 2 seconds to 24 hours, per-IP rate
//                    limit, at most 60 per form per hour), then: find or create the
//                    company and the person, log a 'form' touch, add to the form's list,
//                    and for inquiry forms put a follow-up task on the owner's Today
//                    list. Returns {ok, message} or {ok, redirect}.
//                    A NEW person gets the form's marketing consent; an EXISTING person
//                    (matched by email) is never changed by a form: no blanks filled, no
//                    consent flipped. Their answers stay on the submission and the touch.
//
// Any website may embed a form, so CORS is open; the responses carry no internal data.
// Supabase REST with the service key (the visitor has no login). Nothing here runs
// until a teammate publishes a form; drafts answer "not found".

const crypto = require("crypto");
const sb = require("./_sb");

const MAX_BODY = 20 * 1024;           // bytes
const MAX_FIELDS = 40;
const MIN_SECONDS = 2;                 // faster than this is a bot
const MAX_AGE_MS = 24 * 3600 * 1000;   // a page left open a day must be reloaded
const RATE_WINDOW_MIN = 10;
const RATE_MAX = 5;                    // submissions per IP per window, across all forms
const FORM_HOURLY_MAX = 60;            // submissions per form per hour, from anywhere

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};
const json = (statusCode, obj, extra) => ({
  statusCode,
  headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, CORS, extra || {}),
  body: JSON.stringify(obj)
});

// ---------------------------------------------------------------- pure helpers
const FREE_MAIL = new Set(("gmail.com googlemail.com yahoo.com yahoo.co.uk ymail.com rocketmail.com hotmail.com hotmail.co.uk " +
  "outlook.com live.com msn.com aol.com icloud.com me.com mac.com proton.me protonmail.com pm.me gmx.com gmx.net " +
  "mail.com zoho.com yandex.com fastmail.com hey.com tutanota.com comcast.net verizon.net att.net sbcglobal.net " +
  "cox.net charter.net earthlink.net qq.com 163.com").split(" "));

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
function isEmail(s) { return typeof s === "string" && s.length <= 254 && EMAIL_RE.test(s.trim()); }
function emailDomain(email) { const m = /@([^@\s]+)$/.exec(String(email || "").trim().toLowerCase()); return m ? m[1] : ""; }
function isFreeMail(domain) { return FREE_MAIL.has(String(domain || "").toLowerCase()); }
// same rule as public.prospect_key(): lower-case letters and digits only
function nameKey(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }
// "acme-labs.co.uk" -> "Acme Labs"
function companyFromDomain(domain) {
  const parts = String(domain || "").toLowerCase().split(".");
  let base = parts[0] || "";
  if (parts.length > 2 && ["co", "com", "org", "net", "ac"].indexOf(parts[parts.length - 2]) >= 0) base = parts[parts.length - 3];
  else if (parts.length >= 2) base = parts[parts.length - 2];
  return base.split(/[-_]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}
function safeHttpUrl(u) {
  const s = String(u || "").trim();
  return /^https?:\/\/[^\s"'<>]+$/i.test(s) ? s : null;
}
function splitName(full) {
  const p = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (!p.length) return { first: null, last: null };
  return { first: p[0], last: p.length > 1 ? p.slice(1).join(" ") : null };
}

// The parts of a form a visitor's browser may see.
function publicForm(form, brand) {
  const b = brand || {};
  const landing = form.landing || {};
  return {
    slug: form.slug,
    name: form.name,
    kind: form.kind,
    submit_label: form.submit_label || (form.kind === "newsletter" ? "Subscribe" : form.kind === "landing" ? "Get it now" : "Send"),
    consent_text: form.consent_text || null,
    consent_required: form.kind === "newsletter" && !!form.consent_text,
    fields: (Array.isArray(form.fields) ? form.fields : []).slice(0, MAX_FIELDS).map((f) => ({
      key: String(f.key || ""), label: String(f.label || f.key || ""), type: f.type || "text",
      required: !!f.required, options: Array.isArray(f.options) ? f.options.map(String).slice(0, 50) : undefined
    })),
    landing: form.kind === "landing" ? {
      headline: landing.headline || null,
      body: landing.body || null,
      image: safeHttpUrl(landing.image),
      bullets: Array.isArray(landing.bullets) ? landing.bullets.map(String).filter(Boolean).slice(0, 12) : []
    } : null,
    brand: {
      primary: /^#[0-9a-f]{3,8}$/i.test(b.primary || "") ? b.primary : "#1F2937",
      accent: /^#[0-9a-f]{3,8}$/i.test(b.accent || "") ? b.accent : "#B08D57",
      background: /^#[0-9a-f]{3,8}$/i.test(b.background || "") ? b.background : "#F7F5F0",
      logo_url: safeHttpUrl(b.logo_url)
    }
  };
}

// ---------------------------------------------------------------- load token
// The page-load time, stamped by the server: base64url({f: form id, t: ms}) + "." + HMAC.
// The browser can't backdate it, so the 2-second / 24-hour window is real.
function formSecret() { return process.env.CRM_FORM_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "vantage-forms"; }
function b64url(buf) { return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function tokenMac(payload) { return crypto.createHmac("sha256", formSecret()).update("form-token:" + payload).digest(); }
function formToken(formId, nowMs) {
  const payload = b64url(JSON.stringify({ f: String(formId || ""), t: nowMs || Date.now() }));
  return payload + "." + b64url(tokenMac(payload));
}
// the issue time (ms) of a token made for this form, or null
function readFormToken(token, formId) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 2 || parts[0].length > 400) return null;
    const want = tokenMac(parts[0]);
    const got = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const p = JSON.parse(Buffer.from(parts[0].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    if (!p || String(p.f) !== String(formId || "") || !(Number(p.t) > 0)) return null;
    return Number(p.t);
  } catch (e) { return null; }
}

// Spam and shape checks. Returns {ok:true, data, mapped, consent} | {ok:false, status, error, silent}
// `silent` means: tell the visitor it worked, save nothing (a bot filled the trap).
function validateSubmission(form, body, nowMs) {
  nowMs = nowMs || Date.now();
  if (!body || typeof body !== "object") return { ok: false, status: 400, error: "Something went wrong sending the form. Please try again." };
  if (body.hp != null && String(body.hp).trim() !== "") return { ok: false, silent: true };
  // the time on page comes from the server's signed token, never the browser's clock
  const started = readFormToken(body.token, form.id);
  if (started == null) return { ok: false, status: 400, error: "Please reload the page and try again." };
  if (nowMs - started < MIN_SECONDS * 1000) return { ok: false, status: 400, error: "That was quick! Please wait a moment and send it again." };
  if (nowMs - started > MAX_AGE_MS) return { ok: false, status: 400, error: "This page has been open a while. Please reload it and try again." };
  const input = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : {};
  const fields = (Array.isArray(form.fields) ? form.fields : []).slice(0, MAX_FIELDS);
  const data = {}, mapped = { custom: {} }, missing = [];
  for (const f of fields) {
    const key = String(f.key || "");
    if (!key) continue;
    let v = input[key];
    if (f.type === "checkbox") v = v === true || v === "true" || v === "on" || v === "yes";
    else if (v == null) v = "";
    else v = String(v).trim().slice(0, f.type === "textarea" ? 5000 : 500);
    if (f.type === "select" && v && Array.isArray(f.options) && f.options.length && f.options.map(String).indexOf(v) < 0) v = "";
    if (f.required && (v === "" || v === false)) { missing.push(f.label || key); continue; }
    if (f.type === "email" && v && !isEmail(v)) return { ok: false, status: 400, error: "Please check the email address." };
    if (f.type === "phone" && v && !/^[0-9+().\-\s x]{7,30}$/i.test(v)) return { ok: false, status: 400, error: "Please check the phone number." };
    if (v === "" || v === false) continue;
    data[key] = v;
    const m = String(f.maps_to || "");
    if (m.indexOf("custom:") === 0) { const ck = m.slice(7).replace(/[^a-z0-9_]/gi, "").toLowerCase(); if (ck) mapped.custom[ck] = v; }
    else if (m === "notes") mapped.notes = (mapped.notes ? mapped.notes + "\n" : "") + (f.label || key) + ": " + v;
    else if (m) mapped[m] = typeof v === "string" ? v : String(v);
  }
  if (missing.length) return { ok: false, status: 400, error: "Please fill in: " + missing.join(", ") + "." };
  // the email is what ties a visitor to a person; every form needs one
  if (!mapped.work_email) {
    const ef = fields.filter((f) => f.type === "email" && data[f.key])[0];
    if (ef) mapped.work_email = data[ef.key];
  }
  if (!mapped.work_email) return { ok: false, status: 400, error: "Please add your email address." };
  mapped.work_email = mapped.work_email.toLowerCase();
  if (!mapped.full_name && (mapped.first_name || mapped.last_name)) mapped.full_name = [mapped.first_name, mapped.last_name].filter(Boolean).join(" ");
  const consent = body.consent === true || body.consent === "true" || body.consent === "on";
  if (form.kind === "newsletter" && form.consent_text && !consent) return { ok: false, status: 400, error: "Please tick the box to confirm you'd like to receive our emails." };
  return { ok: true, data, mapped, consent };
}

// Which company a submission belongs to: {mode:'name'|'domain'|'individual', name, key, domain}
function companyPlan(mapped) {
  const domain = emailDomain(mapped.work_email);
  const free = isFreeMail(domain);
  const given = String(mapped.company || "").trim();
  if (given && nameKey(given)) return { mode: "name", name: given.slice(0, 200), key: nameKey(given), domain: free ? null : domain };
  if (domain && !free) return { mode: "domain", name: companyFromDomain(domain) || domain, key: nameKey(companyFromDomain(domain) || domain), domain };
  const who = mapped.full_name || mapped.work_email;
  const name = "Individual — " + who;
  return { mode: "individual", name: name.slice(0, 200), key: nameKey(name), domain: null };
}

// Fill blanks only: never overwrite a value a teammate already has.
function fillBlanks(existing, mapped) {
  const patch = {};
  const fieldMap = { first_name: "first_name", last_name: "last_name", title: "title", phone: "direct_phone", linkedin_url: "linkedin_url" };
  Object.keys(fieldMap).forEach((k) => {
    const col = fieldMap[k];
    if (mapped[k] && (existing[col] == null || String(existing[col]).trim() === "")) patch[col] = String(mapped[k]).slice(0, 300);
  });
  if (mapped.work_email && !existing.work_email) patch.work_email = mapped.work_email;
  const custom = Object.assign({}, existing.custom || {});
  let changed = false;
  Object.keys(mapped.custom || {}).forEach((k) => {
    if (custom[k] == null || custom[k] === "") { custom[k] = mapped.custom[k]; changed = true; }
  });
  if (changed) patch.custom = custom;
  return patch;
}

// Marketing consent for a newsletter or landing-page form with the box ticked.
// Returns {patch, note}. Only a person the form itself just created gets the consent
// (`created`); an existing record is never flipped by a public form, a teammate
// confirms it. Someone who unsubscribed (or bounced or complained) stays that way.
function consentPatch(kind, consent, person, slug, nowIso, created) {
  if (!consent || (kind !== "newsletter" && kind !== "landing")) return { patch: {}, note: null };
  const st = (person && person.marketing_status) || "none";
  if (created === false) {
    if (st === "subscribed") return { patch: {}, note: null };
    return { patch: {}, note: "Ticked the email opt-in. They were already in the CRM, so their marketing status wasn't changed: confirm with them before adding them to marketing email." };
  }
  if (st === "unsubscribed" || st === "complained" || st === "bounced") {
    return { patch: {}, note: "Ticked the email opt-in, but they had " + (st === "unsubscribed" ? "unsubscribed" : st === "bounced" ? "a bounced address" : "marked our email as spam") + " before, so they stay off marketing email." };
  }
  if (st === "subscribed") return { patch: {}, note: null };
  return { patch: { marketing_status: "subscribed", consent_source: "form:" + slug, consent_at: nowIso }, note: null };
}

function localDate(tz, now) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(now || new Date());
  } catch (e) { return (now || new Date()).toISOString().slice(0, 10); }
}

function clientIp(event) {
  const h = event.headers || {};
  return String(h["x-nf-client-connection-ip"] || h["client-ip"] || (h["x-forwarded-for"] || "").split(",")[0] || "").trim();
}
function hashIp(ip) {
  const secret = process.env.CRM_FORM_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "vantage-forms";
  return crypto.createHmac("sha256", secret).update(String(ip || "unknown")).digest("hex").slice(0, 40);
}

// a warm function instance also remembers recent IPs (first line of defence)
const recent = new Map();
function memoryLimited(ipHash, nowMs) {
  const cut = nowMs - RATE_WINDOW_MIN * 60000;
  const list = (recent.get(ipHash) || []).filter((t) => t > cut);
  list.push(nowMs);
  recent.set(ipHash, list);
  if (recent.size > 5000) recent.clear();
  return list.length > RATE_MAX;
}

// ---------------------------------------------------------------- database steps
const JSON_REP = { "Content-Type": "application/json", Prefer: "return=representation" };
const enc = encodeURIComponent;
function first(r) { return r && r.ok && Array.isArray(r.data) ? r.data[0] || null : null; }

async function loadForm(slug) {
  const r = await sb.rest("crm_forms?slug=eq." + enc(slug) + "&status=eq.published&select=*&limit=1");
  if (!r.ok) return { missing: /crm_forms/.test(r.text || "") || r.status === 404 };
  return { form: first(r) };
}
async function loadBrand(orgId) {
  const r = await sb.rest("crm_settings?org_id=eq." + enc(orgId) + "&select=brand,timezone&limit=1");
  return first(r) || {};
}

async function findOrCreateCompany(orgId, ownerId, plan) {
  let co = null;
  if (plan.mode === "domain") {
    co = first(await sb.rest("prospect_companies?org_id=eq." + enc(orgId) + "&domain=ilike." + enc(plan.domain) + "&select=id,name,domain&limit=1"));
  }
  if (!co) co = first(await sb.rest("prospect_companies?org_id=eq." + enc(orgId) + "&name_key=eq." + enc(plan.key) + "&select=id,name,domain&limit=1"));
  // an existing company is never changed by a public form
  if (co) return { company: co, created: false };
  const row = { org_id: orgId, name: plan.name, owner_id: ownerId, created_by: ownerId, domain: plan.domain || null, source_file: "web form", role: plan.mode === "individual" ? "other" : "tenant" };
  const ins = await sb.rest("prospect_companies?on_conflict=org_id,name_key", {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(row)
  });
  co = first(ins);
  if (!co) co = first(await sb.rest("prospect_companies?org_id=eq." + enc(orgId) + "&name_key=eq." + enc(plan.key) + "&select=id,name,domain&limit=1"));
  if (!co) throw new Error("company: " + (ins.text || ins.status));
  return { company: co, created: !!first(ins) };
}

const PERSON_COLS = "id,company_id,full_name,first_name,last_name,title,work_email,direct_phone,linkedin_url,custom,marketing_status,owner_id";
async function findOrCreatePerson(orgId, ownerId, companyId, mapped) {
  let p = first(await sb.rest("prospect_contacts?org_id=eq." + enc(orgId) + "&email_key=eq." + enc(mapped.work_email) + "&select=" + PERSON_COLS + "&order=created_at.asc&limit=1"));
  let created = false;
  if (!p) {
    const fullName = (mapped.full_name || mapped.work_email.split("@")[0]).slice(0, 200);
    const nm = splitName(fullName);
    const row = {
      org_id: orgId, company_id: companyId, full_name: fullName,
      first_name: mapped.first_name || nm.first, last_name: mapped.last_name || nm.last,
      title: mapped.title || null, work_email: mapped.work_email, direct_phone: mapped.phone || null,
      linkedin_url: mapped.linkedin_url || null, custom: mapped.custom || {},
      owner_id: ownerId, created_by: ownerId, source: "web form"
    };
    const ins = await sb.rest("prospect_contacts?on_conflict=org_id,company_id,name_key", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(row)
    });
    p = first(ins);
    created = !!p;
    if (!p) {
      // same name already at this company with no email on file: that's them
      p = first(await sb.rest("prospect_contacts?org_id=eq." + enc(orgId) + "&company_id=eq." + enc(companyId) + "&name_key=eq." + enc(nameKey(fullName)) + "&select=" + PERSON_COLS + "&limit=1"));
    }
    if (!p) throw new Error("person: " + (ins.text || ins.status));
  }
  // An existing person is never changed by a public form (anyone can type their
  // email): their answers stay on the submission and the timeline touch only.
  return { person: p, created };
}

async function notifyOwner(form, ownerId, who, lines, personId) {
  if (!form.notify || !ownerId || !process.env.RESEND_API_KEY) return;
  const pr = first(await sb.rest("profiles?id=eq." + enc(ownerId) + "&select=email&limit=1"));
  if (!pr || !pr.email) return;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const link = sb.siteUrl() + "/crm.html#person/" + personId;
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;color:#1A2230">' +
    '<h2 style="font-size:18px;margin:0 0 6px">New form submission</h2>' +
    '<p style="color:#55606F;margin:0 0 14px">' + esc(who) + ' filled in <b>' + esc(form.name) + "</b>.</p>" +
    '<ul style="line-height:1.7;padding-left:18px;margin:0 0 18px">' + lines.map((l) => "<li>" + esc(l) + "</li>").join("") + "</ul>" +
    (sb.siteUrl() ? '<p><a href="' + esc(link) + '" style="background:#1B2A4A;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open in the CRM</a></p>' : "") +
    "</div>";
  const from = process.env.RESEND_FROM || process.env.EMAIL_FROM || "Vantage <onboarding@resend.dev>";
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [pr.email], subject: "New lead: " + who + " (" + form.name + ")", html, text: who + " filled in " + form.name + "\n\n" + lines.join("\n") + (sb.siteUrl() ? "\n\n" + link : "") })
    });
  } catch (e) { /* best effort */ }
}

// The whole write path for one accepted submission. Exported for tests.
async function processSubmission(form, v, ctx) {
  ctx = ctx || {};
  const now = ctx.now || new Date();
  const nowIso = now.toISOString();
  const orgId = form.org_id;
  const ownerId = form.owner_id || form.created_by || null;
  const m = v.mapped;

  const plan = companyPlan(m);
  const { company } = await findOrCreateCompany(orgId, ownerId, plan);
  const { person, created } = await findOrCreatePerson(orgId, ownerId, company.id, m);

  // consent (newsletter and landing forms only; a new person only)
  const c = consentPatch(form.kind, v.consent, person, form.slug, nowIso, created);
  if (Object.keys(c.patch).length) {
    await sb.rest("prospect_contacts?id=eq." + person.id, { method: "PATCH", headers: JSON_REP, body: JSON.stringify(c.patch) });
  }

  const labels = {};
  (form.fields || []).forEach((f) => { labels[f.key] = f.label || f.key; });
  const lines = Object.keys(v.data).map((k) => (labels[k] || k) + ": " + (v.data[k] === true ? "Yes" : v.data[k]));
  if (v.consent) lines.push("Email opt-in: ticked");
  if (c.note) lines.push(c.note);

  // the submission, then the timeline entry
  const sub = first(await sb.rest("crm_form_submissions", {
    method: "POST", headers: JSON_REP,
    body: JSON.stringify({ org_id: orgId, form_id: form.id, data: v.data, contact_id: person.id, company_id: company.id, consent: !!v.consent, ip_hash: ctx.ipHash || null, user_agent: String(ctx.userAgent || "").slice(0, 300) || null })
  }));
  await sb.rest("prospect_touches", {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({
      org_id: orgId, company_id: company.id, contact_id: person.id, touch_type: "form", direction: "inbound",
      occurred_at: nowIso, subject: "Filled in \u201c" + form.name + "\u201d", body: lines.join("\n"),
      notes: c.note || null, source: "form", created_by: ownerId,
      meta: { form_id: form.id, slug: form.slug, kind: form.kind, submission_id: sub && sub.id, consent: !!v.consent },
      dedup_key: sub ? "form:" + sub.id : null
    })
  });

  // marketing list (only if crm-marketing.sql is installed and the form names one)
  if (form.add_to_list_id) {
    try {
      // only a static list in the form's own firm takes members (a smart list is a filter)
      const lr = await sb.rest("crm_lists?id=eq." + enc(form.add_to_list_id) + "&org_id=eq." + enc(orgId) + "&select=id,kind&limit=1");
      const list = first(lr);
      if (!list || list.kind !== "static") throw new Error("not a static list");
      await sb.rest("crm_list_members?on_conflict=list_id,contact_id", {
        method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal" },
        body: JSON.stringify({ org_id: orgId, list_id: form.add_to_list_id, contact_id: person.id })
      });
    } catch (e) { /* lists not installed: fine */ }
  }

  // inquiry: a follow-up on the owner's Today list
  let task = null;
  if (form.kind === "inquiry") {
    const who = person.full_name || m.full_name || m.work_email;
    const t = first(await sb.rest("crm_tasks", {
      method: "POST", headers: JSON_REP,
      body: JSON.stringify({
        org_id: orgId, owner_id: ownerId, created_by: ownerId,
        title: "New inquiry from " + who + " at " + company.name,
        kind: "follow_up", priority: "high", source: "form", due_date: localDate(ctx.timezone, now),
        company_id: company.id, contact_id: person.id, notes: lines.join("\n").slice(0, 4000),
        dedup_key: sub ? "form:" + sub.id : null
      })
    }));
    task = t;
  }

  try { await notifyOwner(form, ownerId, (person.full_name || m.work_email) + " at " + company.name, lines, person.id); } catch (e) { /* never fail the visitor */ }
  return { company, person, submission: sub, task, note: c.note };
}

// ---------------------------------------------------------------- handler
exports.handler = async (event) => {
  const method = event.httpMethod;
  if (method === "OPTIONS") return { statusCode: 204, headers: CORS, body: "" };
  if (!sb.configured()) return json(503, { ok: false, error: "Forms aren't available right now." });

  if (method === "GET") {
    const slug = String((event.queryStringParameters || {}).s || "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug)) return json(404, { ok: false, error: "This form isn't available." });
    const lf = await loadForm(slug);
    if (!lf.form) return json(404, { ok: false, error: "This form isn't available." });
    const st = await loadBrand(lf.form.org_id);
    const pf = publicForm(lf.form, st.brand);
    pf.token = formToken(lf.form.id, Date.now());   // per page load, so never cached
    return json(200, { ok: true, form: pf });
  }
  if (method !== "POST") return json(405, { ok: false, error: "Use POST." });

  const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : String(event.body || "");
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY) return json(413, { ok: false, error: "That's more than this form can take. Please shorten your message." });
  let body;
  try { body = JSON.parse(raw || "{}"); } catch (e) { return json(400, { ok: false, error: "Something went wrong sending the form. Please try again." }); }

  const slug = String(body.slug || "").toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug)) return json(404, { ok: false, error: "This form isn't available." });
  const lf = await loadForm(slug);
  if (!lf.form) return json(404, { ok: false, error: "This form isn't available." });
  const form = lf.form;
  const okReply = () => {
    const red = safeHttpUrl(form.redirect_url);
    return red ? json(200, { ok: true, redirect: red }) : json(200, { ok: true, message: form.success_message || "Thank you. We'll be in touch soon." });
  };

  const v = validateSubmission(form, body, Date.now());
  if (!v.ok && v.silent) return okReply();
  if (!v.ok) return json(v.status || 400, { ok: false, error: v.error });

  // rate limit per IP (hashed with a server secret; the address itself is never stored)
  const ipHash = hashIp(clientIp(event));
  if (memoryLimited(ipHash, Date.now())) return json(429, { ok: false, error: "Too many submissions from your connection. Please try again in a few minutes." });
  const since = new Date(Date.now() - RATE_WINDOW_MIN * 60000).toISOString();
  const rc = await sb.rest("crm_form_submissions?ip_hash=eq." + ipHash + "&created_at=gte." + enc(since) + "&select=id&limit=" + (RATE_MAX + 1));
  if (rc.ok && Array.isArray(rc.data) && rc.data.length >= RATE_MAX) return json(429, { ok: false, error: "Too many submissions from your connection. Please try again in a few minutes." });
  // and per form, from anywhere: a flood is turned away without saving
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const fc = await sb.rest("crm_form_submissions?form_id=eq." + enc(form.id) + "&created_at=gte." + enc(hourAgo) + "&select=id&limit=" + FORM_HOURLY_MAX);
  if (fc.ok && Array.isArray(fc.data) && fc.data.length >= FORM_HOURLY_MAX) return json(429, { ok: false, error: "This form is very busy right now. Please try again later." });

  const st = await loadBrand(form.org_id);
  try {
    const h = event.headers || {};
    await processSubmission(form, v, { ipHash, userAgent: h["user-agent"], timezone: st.timezone });
  } catch (e) {
    console.error("crm-form", slug, e && e.message);
    return json(500, { ok: false, error: "Sorry, we couldn't save that. Please try again, or email us directly." });
  }
  return okReply();
};

exports._test = { formToken, readFormToken, FORM_HOURLY_MAX, validateSubmission, companyPlan, fillBlanks, consentPatch, publicForm, isFreeMail, emailDomain, companyFromDomain, nameKey, isEmail, processSubmission, localDate, hashIp, MAX_BODY };
