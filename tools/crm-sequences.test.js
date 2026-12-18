// Tests for CRM sequences, Gmail sending + sync, Calendar sync and reply
// handling. Plain node, no deps: node tools/crm-sequences.test.js
//
// Nothing leaves the machine: Supabase REST is an in-memory fake (below) and
// every fetch (Google, Anthropic, Resend) is stubbed; any other URL fails.
"use strict";
const path = require("path");
const FN = path.join(__dirname, "../site/netlify/functions/");

process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-test";
process.env.URL = "https://vantage.test";
process.env.GOOGLE_OAUTH_CLIENT_ID = "cid.apps.googleusercontent.com";
process.env.GOOGLE_OAUTH_CLIENT_SECRET = "csecret";
process.env.CRM_TOKEN_KEY = "k".repeat(48);
process.env.ANTHROPIC_API_KEY = "anthropic-test";
process.env.BD_ORG_ID = "00000000-0000-0000-0000-0000000000o1".replace("o1", "01");
delete process.env.RESEND_API_KEY;

const sb = require(FN + "_sb.js");
const g = require(FN + "_google.js");
const bd = require(FN + "_bd.js");
const warm = require(FN + "_warm.js");
const outreach = require(FN + "_outreach.js");
const autosend = require(FN + "crm-autosend.js");
const mailSync = require(FN + "crm-mail-sync.js");
const calSync = require(FN + "crm-calendar-sync.js");
const seqApi = require(FN + "crm-sequences.js");
const callback = require(FN + "crm-google-callback.js");
const connect = require(FN + "crm-google-connect.js");
const sendEmail = require(FN + "crm-send-email.js");
const bdReplies = require(FN + "bd-replies.js");
const queueAct = require(FN + "bd-queue-act.js");

let n = 0, failed = 0;
function ok(c, name) { n++; if (c) console.log("  ok " + n + " — " + name); else { failed++; console.error("FAIL " + n + " — " + name); } }
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name + " (got " + JSON.stringify(a) + ")"); }

/* ======================================================================
 * In-memory PostgREST stand-in. Supports the filters these functions use
 * (eq, neq, lt, lte, gt, gte, in, not.in, is.null, not.is.null), PATCH /
 * DELETE with filters, POST with unique keys (409, ignore- or merge-
 * duplicates), a few rpc calls, and the embeds these functions select
 * (always attached). Yields between calls so concurrent runs interleave.
 * ==================================================================== */
const ORG = process.env.BD_ORG_ID;
let DB, idn = 0;
const UNIQUE = {
  prospect_touches: ["org_id", "dedup_key"], crm_tasks: ["org_id", "dedup_key"], bd_queue: ["org_id", "dedup_key"],
  prospect_enrollments: ["org_id", "contact_id"], crm_mailboxes: ["owner_id"], crm_mailbox_secrets: ["mailbox_id"],
  crm_sequences: ["org_id", "program"]
};
function uuid() { idn++; return "00000000-0000-4000-8000-" + String(idn).padStart(12, "0"); }
function reset() {
  DB = { orgs: [{ id: ORG, created_at: "2020-01-01" }], profiles: [], crm_settings: [], crm_sequences: [], bd_templates: [], bd_queue: [], prospect_enrollments: [],
    prospect_contacts: [], prospect_companies: [], prospect_tenancies: [], prospect_touches: [], crm_tasks: [], crm_mailboxes: [], crm_mailbox_secrets: [],
    crm_send_counts: [], emails: [], bd_job_runs: [], crm_suppressions: [] };
}
const tick = () => new Promise((r) => setImmediate(r));
function unq(v) { return String(v).replace(/^"|"$/g, ""); }
function inList(v) { return v.replace(/^\(|\)$/g, "").split(",").filter((x) => x !== "").map(unq); }
function test(row, k, v) {
  const val = row[k] == null ? null : String(row[k]);
  let m;
  if (v === "is.null") return row[k] == null;
  if (v === "not.is.null") return row[k] != null;
  if ((m = /^not\.in\.(.*)$/.exec(v))) return !inList(m[1]).includes(val);
  if ((m = /^in\.(.*)$/.exec(v))) return inList(m[1]).includes(val);
  if ((m = /^(eq|neq|lt|lte|gt|gte)\.(.*)$/.exec(v))) {
    const x = unq(m[2]);
    if (m[1] === "eq") return val === x;
    if (m[1] === "neq") return val !== x;
    if (val == null) return false;
    if (m[1] === "lt") return val < x; if (m[1] === "lte") return val <= x; if (m[1] === "gt") return val > x; return val >= x;
  }
  return true;
}
const SKIP = ["select", "order", "limit", "offset", "on_conflict"];
function filterRows(table, qs) {
  const params = [...new URLSearchParams(qs || "")].filter(([k]) => !SKIP.includes(k));
  return (DB[table] || []).filter((r) => params.every(([k, v]) => test(r, k, v)));
}
function byId(table, id) { return (DB[table] || []).find((r) => r.id === id) || null; }
function embed(table, row) {
  const o = JSON.parse(JSON.stringify(row));
  if (table === "bd_queue" && row.enrollment_id) { const e = byId("prospect_enrollments", row.enrollment_id); o.enrollment = e ? embed("prospect_enrollments", e) : null; }
  if (table === "prospect_enrollments") { o.contact = byId("prospect_contacts", row.contact_id); o.company = byId("prospect_companies", row.company_id); }
  if (table === "prospect_contacts") o.company = byId("prospect_companies", row.company_id);
  if (table === "crm_mailboxes") o.owner = byId("profiles", row.owner_id);
  if (table === "bd_templates") o.asset = null;
  return o;
}
function conflict(table, row) {
  const keys = UNIQUE[table]; if (!keys) return null;
  if (keys.some((k) => row[k] == null)) return null;
  return DB[table].find((r) => keys.every((k) => String(r[k]) === String(row[k]))) || null;
}
let restLog = [];
async function fakeRest(p, o) {
  o = o || {}; await tick();
  const method = o.method || "GET";
  const [table, qs] = p.split("?");
  restLog.push(method + " " + table);
  if (table.startsWith("rpc/")) {
    const a = JSON.parse(o.body || "{}");
    const find = () => DB.crm_send_counts.find((c) => c.mailbox_id === a.p_mailbox && c.day === a.p_day);
    if (table === "rpc/crm_take_send") {
      let c = find(); if (!c) { c = { mailbox_id: a.p_mailbox, day: a.p_day, sent: 0 }; DB.crm_send_counts.push(c); }
      if (c.sent < a.p_cap) { c.sent++; return { ok: true, status: 200, data: true }; }
      return { ok: true, status: 200, data: false };
    }
    if (table === "rpc/crm_return_send") { const c = find(); if (c) c.sent = Math.max(0, c.sent - 1); return { ok: true, status: 200, data: null }; }
    if (table === "rpc/crm_count_send") { let c = find(); if (!c) { c = { mailbox_id: a.p_mailbox, day: a.p_day, sent: 0 }; DB.crm_send_counts.push(c); } c.sent++; return { ok: true, status: 200, data: null }; }
    return { ok: false, status: 404, data: null, text: "no rpc" };
  }
  if (!DB[table]) return { ok: false, status: 404, data: { message: "relation does not exist" }, text: "missing" };
  if (method === "GET") {
    let rows = filterRows(table, qs).map((r) => embed(table, r));
    const lim = new URLSearchParams(qs || "").get("limit");
    if (lim) rows = rows.slice(0, +lim);
    return { ok: true, status: 200, data: rows, text: "" };
  }
  if (method === "PATCH") {
    const patch = JSON.parse(o.body);
    const hit = filterRows(table, qs);
    hit.forEach((r) => Object.assign(r, patch));
    return { ok: true, status: 200, data: hit.map((r) => embed(table, r)), text: "" };
  }
  if (method === "DELETE") {
    const hit = filterRows(table, qs);
    DB[table] = DB[table].filter((r) => hit.indexOf(r) < 0);
    return { ok: true, status: 204, data: null, text: "" };
  }
  if (method === "POST") {
    const prefer = (o.headers && o.headers.Prefer) || "";
    const list = [].concat(JSON.parse(o.body));
    const out = [];
    for (const row0 of list) {
      const row = Object.assign({ id: uuid(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, row0);
      const c = conflict(table, row);
      if (c) {
        if (/ignore-duplicates/.test(prefer)) continue;
        if (/merge-duplicates/.test(prefer)) { const keep = c.id; Object.assign(c, row0); c.id = keep; out.push(c); continue; }
        return { ok: false, status: 409, data: { code: "23505" }, text: "duplicate key" };
      }
      DB[table].push(row); out.push(row);
    }
    return { ok: true, status: 201, data: out.map((r) => embed(table, r)), text: "" };
  }
  return { ok: false, status: 405, data: null, text: "" };
}
sb.rest = fakeRest;
sb.brokerFromToken = async (tok) => {
  const p = DB.profiles.find((x) => "tok-" + x.id === tok);
  return p && p.role !== "client" ? { id: p.id, email: p.email, org_id: p.org_id, role: p.role } : null;
};

/* ======================================================================
 * fetch stub: Google OAuth + Gmail + Calendar, Anthropic, Resend.
 * ==================================================================== */
let G;   // per-test Google fixtures + counters
function resetGoogle() {
  G = { sends: [], tokenFail: false, anthropic: "ok", anthropicCalls: 0, resend: 0, messages: {}, listIds: [], history: null, profileHistory: "900",
    events: [], exchange: null, revoked: 0 };
}
function jres(obj, status) { return new Response(JSON.stringify(obj), { status: status || 200, headers: { "Content-Type": "application/json" } }); }
const b64u = (s) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
globalThis.fetch = async (url, opts) => {
  url = String(url); opts = opts || {};
  await tick();
  if (url === "https://oauth2.googleapis.com/token") {
    const p = new URLSearchParams(opts.body);
    if (p.get("grant_type") === "authorization_code") return jres(G.exchange || { error: "invalid_grant" }, G.exchange ? 200 : 400);
    if (G.tokenFail) return jres({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
    return jres({ access_token: "at-" + p.get("refresh_token"), expires_in: 3600 });
  }
  if (url.startsWith("https://oauth2.googleapis.com/revoke")) { G.revoked++; return jres({}); }
  if (url.startsWith("https://fake.supabase.test/auth/v1/admin/users/")) {
    const id = decodeURIComponent(url.split("/").pop()); const p = DB.profiles.find((x) => x.id === id);
    return p ? jres({ id: id, email: G.authEmail || p.email }) : jres({ msg: "not found" }, 404);
  }
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
    const b = JSON.parse(opts.body); const id = "sent" + (G.sends.length + 1);
    G.sends.push({ raw: b.raw, auth: opts.headers.Authorization, threadId: b.threadId });
    return jres({ id: id, threadId: "th-" + id, labelIds: ["SENT"] });
  }
  if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/")) {
    const rest = url.slice("https://gmail.googleapis.com/gmail/v1/users/me/".length);
    if (rest === "profile") return jres({ emailAddress: G.profileAddress || "b@havill.test", historyId: G.profileHistory });
    if (rest.startsWith("history?")) return G.history ? jres(G.history) : jres({ error: { code: 404 } }, 404);
    if (rest.startsWith("messages?")) return jres({ messages: G.listIds.map((id) => ({ id: id, threadId: "t" + id })) });
    const m = /^messages\/([^?]+)\?format=(\w+)/.exec(rest);
    if (m && G.messages[decodeURIComponent(m[1])]) return jres(G.messages[decodeURIComponent(m[1])]);
    return jres({ error: { code: 404 } }, 404);
  }
  if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events?")) return jres({ items: G.events });
  if (url === "https://api.anthropic.com/v1/messages") {
    G.anthropicCalls++;
    if (G.anthropic === "fail") return jres({ error: { type: "overloaded_error" } }, 529);
    if (G.anthropic === "throw") throw new Error("network down");
    return jres({ content: [{ type: "text", text: '{"summary":"Pat wants to talk about their 2027 renewal. Warm.","next_step":"Call Pat Tuesday to set a tour."}' }] });
  }
  if (url === "https://api.resend.com/emails") { G.resend++; return jres({ id: "rs1" }); }
  throw new Error("unexpected fetch in tests: " + url);
};

/* ======================================================================
 * fixtures
 * ==================================================================== */
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CO = "c0000000-0000-4000-8000-000000000001", CO_DNC = "c0000000-0000-4000-8000-000000000002";
function contactRow(id, o) {
  return Object.assign({ id: id, org_id: ORG, company_id: CO, full_name: "Pat Example", first_name: "Pat", work_email: "pat@acme.test", email_key: "pat@acme.test",
    owner_id: B, email_status: "unknown", marketing_status: "none", mobile_phone: "555-0100", do_not_call: false, do_not_mail: false }, o || {});
}
function seed(o) {
  o = o || {};
  reset(); resetGoogle();
  DB.profiles.push({ id: A, org_id: ORG, role: "org_admin", email: "andrew@havill.test", full_name: "Andrew Havill", active: true },
    { id: B, org_id: ORG, role: "broker", email: "b@havill.test", full_name: "Bea Broker", active: true });
  DB.crm_settings.push({ org_id: ORG, timezone: "America/Los_Angeles", gmail_daily_cap: o.cap || 50 });
  DB.prospect_companies.push({ id: CO, org_id: ORG, name: "Acme Corp", status: "prospect" }, { id: CO_DNC, org_id: ORG, name: "Nope LLC", status: "do_not_contact" });
  const steps = [
    { id: "t1", org_id: ORG, program: "seqA", step: 1, day_offset: 1, touch_type: "email", label: "Opener", subject: "Hi {{first_name}}", body: "Hi {{first_name}}, a real note." },
    { id: "t2", org_id: ORG, program: "seqA", step: 2, day_offset: 5, touch_type: "call", label: "Call", body: "Ring them" },
    { id: "t3", org_id: ORG, program: "seqA", step: 3, day_offset: 9, touch_type: "email", label: "Follow-up", subject: "Following up", body: "Following up, Pat." }
  ];
  DB.bd_templates.push.apply(DB.bd_templates, steps);
  DB.crm_sequences.push({ id: "s1", org_id: ORG, program: "seqA", name: "Seq A", status: o.status || "approved", approved_hash: bd.stepsHash(steps), created_by: B });
  const mb = { id: "mb-b", org_id: ORG, owner_id: B, address: "b@havill.test", status: "connected", gmail_history_id: null };
  if (!o.noMailbox) {
    DB.crm_mailboxes.push(mb);
    DB.crm_mailbox_secrets.push({ mailbox_id: "mb-b", refresh_token_enc: g.encrypt("rt-bea") });
  }
}
// a person in seqA with an email touch waiting
function person(i, o) {
  o = o || {};
  const cid = "d0000000-0000-4000-8000-00000000000" + i, eid = "e0000000-0000-4000-8000-00000000000" + i;
  DB.prospect_contacts.push(contactRow(cid, Object.assign({ full_name: "Person " + i, work_email: "p" + i + "@acme.test", email_key: "p" + i + "@acme.test" }, o.contact || {})));
  DB.prospect_enrollments.push(Object.assign({ id: eid, org_id: ORG, contact_id: cid, company_id: (o.contact && o.contact.company_id) || CO, tenancy_id: null, program: "seqA", status: "active", step: 0,
    next_touch_date: "2026-12-16", enrolled_at: "2026-12-01T00:00:00Z" }, o.enr || {}));
  DB.bd_queue.push(Object.assign({ id: "q" + i, org_id: ORG, prospect_contact_id: cid, enrollment_id: eid, contact_name: "Person " + i, company_name: "Acme Corp",
    email: "p" + i + "@acme.test", touch_type: "email", source: "cadence", step: 1, step_label: "Step 1/3 — Opener", due_date: "2026-12-16",
    subject: "Hi Person", body: "Hi Person, a real note.", status: "pending", dedup_key: "p:" + cid + "|1|2026-12-16|st1|d1.0", sent_at: null, error: null }, o.q || {}));
  return { cid: cid, eid: eid, qid: "q" + i };
}
const WED_10AM = new Date("2026-12-16T18:00:00Z");   // Wed 10:00 in Los Angeles
const SETTINGS = () => DB.crm_settings[0];
function decodeRaw(raw) { return Buffer.from(String(raw).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"); }

(async () => {
  /* ---------- token encryption ---------- */
  const enc = g.encrypt("1//refresh-token-value");
  ok(enc.startsWith("v1:") && enc.indexOf("refresh-token-value") < 0, "an encrypted token doesn't contain the token");
  eq(g.decrypt(enc), "1//refresh-token-value", "encryption round-trips");
  ok(g.encrypt("same") !== g.encrypt("same"), "each encryption uses a fresh IV");
  const raw = Buffer.from(enc.slice(3), "base64"); raw[raw.length - 1] ^= 1;
  eq(g.decrypt("v1:" + raw.toString("base64")), null, "a tampered token doesn't decrypt");
  const keep = process.env.CRM_TOKEN_KEY; process.env.CRM_TOKEN_KEY = "another-key-entirely-another-key";
  eq(g.decrypt(enc), null, "a token made with another key doesn't decrypt");
  process.env.CRM_TOKEN_KEY = keep;
  eq(g.decrypt("garbage"), null, "garbage doesn't decrypt");

  /* ---------- OAuth state ---------- */
  const T0 = Date.now();
  const st = g.signState(B, ORG, T0);
  eq(g.readState(st, T0 + 1000), { userId: B, orgId: ORG, nonceHash: "" }, "a fresh state reads back who started it");
  eq(g.readState(st, T0 + 11 * 60 * 1000), null, "a state older than 10 minutes is refused");
  const [pl, mac] = st.split(".");
  const forged = b64u(JSON.stringify({ u: A, o: ORG, e: T0 + 600000, n: "x" }));
  eq(g.readState(forged + "." + mac, T0), null, "a state with a swapped user is refused");
  eq(g.readState(pl + "." + mac.slice(0, -2) + "AA", T0), null, "a state with a bad signature is refused");
  eq(g.readState("nonsense", T0), null, "a malformed state is refused");
  const url = new URL(g.authUrl(st, "b@havill.test"));
  ok(url.searchParams.get("access_type") === "offline" && url.searchParams.get("prompt") === "consent", "consent URL asks for offline access with a consent prompt");
  eq(url.searchParams.get("redirect_uri"), "https://vantage.test/.netlify/functions/crm-google-callback", "redirect URI is the site's callback");
  eq(url.searchParams.get("scope").split(" ").sort(), g.SCOPES.slice().sort(), "exactly the five scopes are requested");

  /* ---------- MIME ---------- */
  const mime = decodeRaw(g.buildMime({ from: "b@havill.test", fromName: "Bea Broker", to: "pat@acme.test", toName: "Pat Example",
    subject: "Hello\r\nBcc: spy@evil.test", body: "Line one\nLine two — café" }));
  const head = mime.split("\r\n\r\n")[0].split("\r\n");
  ok(!head.some((l) => /^bcc:/i.test(l)), "a newline in the subject can't add a Bcc header");
  ok(head.some((l) => l === "Subject: Hello Bcc: spy@evil.test"), "…it stays inside the subject line");
  ok(head.indexOf('From: "Bea Broker" <b@havill.test>') >= 0 && head.indexOf('To: "Pat Example" <pat@acme.test>') >= 0, "From and To carry display names");
  ok(head.indexOf("Content-Type: text/plain; charset=UTF-8") >= 0, "plain text only");
  eq(Buffer.from(mime.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8"), "Line one\r\nLine two — café", "the body survives encoding");
  let threw = false;
  try { g.buildMime({ from: "b@havill.test", to: "pat@acme.test\r\nBcc: spy@evil.test", subject: "x", body: "y" }); } catch (e) { threw = true; }
  ok(threw, "a newline in the To address is refused, not sent");
  threw = false; try { g.buildMime({ from: "b@havill.test", to: "pat@acme.test, spy@evil.test", subject: "x", body: "y" }); } catch (e) { threw = true; }
  ok(threw, "a second address smuggled into To is refused");
  const nonAscii = decodeRaw(g.buildMime({ from: "b@havill.test", to: "pat@acme.test", subject: "Café ☕", body: "b" }));
  ok(/^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/m.test(nonAscii), "a non-ASCII subject is encoded");
  ok(!/^Bcc:/m.test(decodeRaw(g.buildMime({ from: "b@havill.test", fromName: "Evil\r\nBcc: x@y.z", to: "pat@acme.test", subject: "s", body: "b" })).split("\r\n\r\n")[0]),
    "a newline in a display name can't add a header");

  /* ---------- pure helpers ---------- */
  const rowsA = [{ day_offset: 1, touch_type: "email", label: "A", subject: "s", body: "b" }, { day_offset: 5, touch_type: "call", label: "C", body: "c" }];
  eq(bd.stepsHash(rowsA), bd.stepsHash(rowsA.slice().reverse()), "the approval fingerprint ignores read order");
  ok(bd.stepsHash(rowsA) !== bd.stepsHash([rowsA[0], Object.assign({}, rowsA[1], { body: "c!" })]), "…and changes when any step's text changes");
  ok(bd.stepsHash(rowsA) !== bd.stepsHash([rowsA[0], Object.assign({}, rowsA[1], { day_offset: 6 })]), "…or its day");
  eq(bd.localClock(new Date("2026-12-19T18:00:00Z"), "America/Los_Angeles").sending, false, "Saturday is outside sending hours");
  eq(bd.localClock(new Date("2026-12-16T15:30:00Z"), "America/Los_Angeles").sending, false, "7:30am is outside sending hours");
  eq(bd.localClock(new Date("2026-12-17T02:30:00Z"), "America/Los_Angeles").today, "2026-12-16", "the firm's date, not UTC's");
  eq(bd.localClock(new Date("2026-12-17T01:59:00Z"), "America/Los_Angeles").sending, true, "5:59pm still sends");
  eq(bd.localClock(new Date("2026-12-17T02:00:00Z"), "America/Los_Angeles").sending, false, "6pm stops");
  eq(bd.startDate(new Date("2026-12-18T00:00:00Z"), 25, 25), "2026-12-21", "the 26th start at 25 a day rolls past the weekend");
  ok(bd.MERGE_FIELDS.some((f) => f.key === "first_name") && bd.MERGE_FIELDS.length === 7, "merge fields listed for the builder");

  /* ---------- enroll rules ---------- */
  const steps3 = bd.stepsFrom([{ step: 1, day_offset: 1, touch_type: "email", label: "E", body: "hi" }]);
  const ec = seqApi._enrollCheck;
  const broker = { id: B, role: "broker" }, admin = { id: A, role: "org_admin" };
  eq(ec(broker, contactRow("x", { owner_id: B }), null, steps3), null, "an owner can enroll their person");
  ok(/owned by someone else/.test(ec(broker, contactRow("x", { owner_id: A }), null, steps3)), "a broker can't enroll someone else's person");
  eq(ec(admin, contactRow("x", { owner_id: B }), null, steps3), null, "an admin can enroll anyone");
  ok(/do not contact/.test(ec(broker, contactRow("x", { company: { status: "do_not_contact" } }), null, steps3)), "a do-not-contact company is skipped");
  ok(/bounced/.test(ec(broker, contactRow("x", { email_status: "bounced" }), null, steps3)), "a bounced address is skipped");
  eq(ec(broker, contactRow("x", { marketing_status: "unsubscribed" }), null, steps3), null, "a newsletter unsubscribe doesn't block a personal sequence");
  ok(/already in a sequence/.test(ec(broker, contactRow("x"), { status: "active" }, steps3)), "someone already active is skipped");
  eq(ec(broker, contactRow("x"), { status: "complete" }, steps3), null, "someone who finished can start again");
  ok(/no way to reach/.test(ec(broker, contactRow("x", { work_email: null }), null, steps3)), "an email-only sequence can't enroll someone with no email");

  /* ---------- enroll via the API ---------- */
  seed();
  const pX = "d0000000-0000-4000-8000-0000000000a1", pY = "d0000000-0000-4000-8000-0000000000a2", pZ = "d0000000-0000-4000-8000-0000000000a3";
  DB.prospect_contacts.push(contactRow(pX), contactRow(pY, { owner_id: A, work_email: "y@acme.test" }), contactRow(pZ, { company_id: CO_DNC, work_email: "z@nope.test" }));
  const callApi = async (tok, body) => JSON.parse((await seqApi.handler({ httpMethod: "POST", headers: { authorization: "Bearer " + tok }, body: JSON.stringify(body) })).body);
  let res = await callApi("tok-" + B, { action: "enroll", program: "seqA", contactIds: [pX, pY, pZ] });
  eq(res.enrolled, 1, "the broker enrolls only their own reachable person");
  eq(res.skipped.map((s) => s.why.split(" ")[0]), ["owned", "their"], "…and is told who was skipped and why");
  const enX = DB.prospect_enrollments.find((e) => e.contact_id === pX);
  ok(enX && enX.program === "seqA" && enX.status === "active" && enX.step === 0, "the enrollment is on the chosen sequence, at the start");
  res = await callApi("tok-" + B, { action: "enroll", program: "seqA", contactIds: [pX] });
  ok(res.enrolled === 0 && /already in a sequence/.test(res.skipped[0].why), "enrolling the same person twice is refused");
  res = await callApi("tok-" + B, { action: "enrollment", id: enX.id, to: "pause" });
  eq(res.enrollment && res.enrollment.status, "paused", "the owner can pause their person");
  res = await callApi("tok-" + A, { action: "enrollment", id: enX.id, to: "resume" });
  eq(res.enrollment && res.enrollment.status, "active", "an admin can resume them");

  /* ---------- approval ---------- */
  seed({ status: "draft" });
  DB.crm_sequences[0].approved_hash = null; DB.crm_sequences[0].created_by = A;
  res = await callApi("tok-" + B, { action: "approve", program: "seqA" });
  ok(res.ok === false && /admin or the person who made/.test(res.error), "a broker who didn't make the sequence can't approve it");
  res = await callApi("tok-" + A, { action: "approve", program: "seqA" });
  ok(res.ok && DB.crm_sequences[0].status === "approved" && DB.crm_sequences[0].approved_hash === bd.stepsHash(DB.bd_templates), "an admin approves it and the steps are fingerprinted");

  /* ---------- autosend gating ---------- */
  seed();
  person(1);
  let out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  eq(out.counts && out.counts.sent, 1, "an approved sequence's due email goes out");
  eq(G.sends.length, 1, "…exactly once, through Gmail");
  const sentMime = decodeRaw(G.sends[0].raw);
  ok(/^From: "Bea Broker" <b@havill\.test>/m.test(sentMime) && /^To: "Person 1" <p1@acme\.test>/m.test(sentMime), "…from the owner's own address to the person");
  ok(G.sends[0].auth === "Bearer at-rt-bea", "…signed in with that mailbox's own token");
  ok(!/<img|https?:\/\/[^\s]*track/i.test(sentMime) && /text\/plain/.test(sentMime), "…plain text, no tracking");
  eq(DB.bd_queue[0].status, "sent", "the queue row is marked sent");
  eq([DB.prospect_enrollments[0].step, DB.prospect_enrollments[0].status], [1, "active"], "the person moves on to the next step");
  const t1 = DB.prospect_touches.find((t) => t.bd_queue_id === "q1");
  ok(t1 && t1.dedup_key === "gmail:sent1" && t1.source === "sequence" && t1.email_id, "the send is on the timeline, tied to the logged email");
  ok(DB.emails.length === 1 && DB.emails[0].external_id === "sent1" && DB.emails[0].owner_id === B, "the email is logged for its sender");
  eq(DB.crm_send_counts[0].sent, 1, "today's Gmail count went up by one");
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  eq(G.sends.length, 1, "a second run sends nothing more");

  seed({ status: "draft" }); person(1);
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(out.skipped && G.sends.length === 0 && DB.bd_queue[0].status === "pending", "an unapproved sequence sends nothing (the email waits on Today)");

  seed(); person(1);
  DB.bd_templates[2].body = "Edited after approval.";
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && /changed since approval/.test(out.skipped || ""), "a sequence changed since approval sends nothing");

  seed(); person(1);
  out = await autosend._run(ORG, SETTINGS(), new Date("2026-12-19T18:00:00Z"));
  ok(G.sends.length === 0 && /Outside sending hours/.test(out.skipped || ""), "nothing goes out on a Saturday");
  out = await autosend._run(ORG, SETTINGS(), new Date("2026-12-16T15:00:00Z"));
  ok(G.sends.length === 0 && /Outside sending hours/.test(out.skipped || ""), "nothing goes out at 7am");

  seed({ cap: 2 }); person(1); person(2); person(3);
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  eq([out.counts.sent, out.counts.capped, G.sends.length], [2, 1, 2], "the daily cap holds: 2 of 3 go, 1 waits");
  eq(DB.bd_queue.filter((q) => q.status === "pending").length, 1, "the held email is still waiting, untouched");
  out = await autosend._run(ORG, SETTINGS(), new Date("2026-12-17T18:00:00Z"));
  eq([out.counts.sent, G.sends.length], [1, 3], "…and goes out the next business day");

  seed(); person(1, { q: { body: "Hi Person, I'll have both to you by [day]." } });
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && out.counts.placeholder === 1 && DB.bd_queue[0].status === "pending", "an unfilled [placeholder] is never sent; it waits for a person");

  seed({ noMailbox: true }); person(1);
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && /connected Gmail/.test(out.skipped || ""), "no connected Gmail: nothing is sent");
  seed(); person(1, { contact: { owner_id: A } });
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && out.counts.no_mailbox === 1, "a person whose owner hasn't connected Gmail waits");

  seed(); person(1, { contact: { company_id: CO_DNC } }); person(2, { contact: { email_status: "bounced" } }); person(3, { enr: { status: "responded" } });
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && out.counts.do_not_contact === 1 && out.counts.bounced === 1 && out.counts.not_active === 1, "do-not-contact, bounced and replied people are never emailed");

  seed(); person(1, { q: { touch_type: "call", body: "Ring them" } }); person(2, { q: { touch_type: "linkedin", body: "Connect" } });
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && DB.bd_queue.every((q) => q.status === "pending"), "calls and LinkedIn steps are never automatic");

  seed(); person(1); G.tokenFail = true;
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0 && out.counts.signin === 1 && DB.bd_queue[0].status === "pending", "a broken Google sign-in sends nothing and fails nothing");
  eq(DB.crm_mailboxes[0].status, "error", "…and the mailbox is flagged to connect again");

  // concurrency: two runs and a manual send all at once
  seed(); person(1); person(2); person(3);
  await Promise.all([autosend._run(ORG, SETTINGS(), WED_10AM), autosend._run(ORG, SETTINGS(), WED_10AM),
    outreach.sendQueueRow(Object.assign({}, DB.bd_queue[1]), { orgId: ORG, mailbox: Object.assign({ owner: { full_name: "Bea Broker" } }, DB.crm_mailboxes[0]) })]);
  eq(G.sends.length, 3, "two overlapping runs plus a click: each email goes out exactly once");
  eq(DB.crm_send_counts[0].sent, 2 + 0, "only the automatic sends used the cap (the click went through Today's path)");
  ok(DB.bd_queue.every((q) => q.status === "sent"), "all three rows end up sent");

  /* ---------- manual send: Gmail when connected, else Resend ---------- */
  seed(); person(1);
  let r = await outreach.sendQueueRow(DB.bd_queue[0], { orgId: ORG, mailbox: await outreach.mailboxFor(B) });
  ok(r.ok && r.via === "gmail" && G.sends.length === 1 && G.resend === 0, "a broker with Gmail connected sends from Gmail");
  seed({ noMailbox: true }); person(1);
  process.env.RESEND_API_KEY = "re-test"; process.env.RESEND_FROM = "outreach@havill.test";
  eq(await outreach.mailboxFor(B), null, "no mailbox: none found");
  r = await outreach.sendQueueRow(DB.bd_queue[0], { orgId: ORG, mailbox: null });
  ok(r.ok && r.via === "resend" && G.resend === 1 && G.sends.length === 0, "…and the old Resend path is used, unchanged");
  delete process.env.RESEND_API_KEY; delete process.env.RESEND_FROM;

  /* ---------- Gmail sync + reply handling ---------- */
  function gmsg(id, h, text, o) {
    o = o || {};
    return { id: id, threadId: "th" + id, internalDate: String(o.when || Date.parse("2026-12-16T17:00:00Z")), labelIds: o.labels || ["INBOX"], snippet: text.slice(0, 60),
      payload: { mimeType: "multipart/alternative", headers: Object.keys(h).map((k) => ({ name: k, value: h[k] })),
        parts: [{ mimeType: "text/plain", body: { data: b64u(text) } }, { mimeType: "text/html", body: { data: b64u("<p>" + text + "</p>") } }] } };
  }
  function seedSync() {
    seed(); const p = person(1, { contact: { work_email: "pat@acme.test", email_key: "pat@acme.test", full_name: "Pat Example" } });
    DB.prospect_enrollments[0].tenancy_id = null;
    G.listIds = ["m1", "m2", "m3", "m4"];
    G.messages.m1 = gmsg("m1", { From: "Pat Example <pat@acme.test>", To: "b@havill.test", Subject: "Re: Hi Pat" }, "Yes, let's talk about our renewal next year.");
    G.messages.m2 = gmsg("m2", { From: "Pat Example <pat@acme.test>", To: "b@havill.test", Subject: "Automatic reply: Hi Pat", "Auto-Submitted": "auto-replied" }, "I'm out of the office.");
    G.messages.m3 = gmsg("m3", { From: "Andrew <andrew@havill.test>", To: "b@havill.test", Subject: "lunch?" }, "Team lunch Friday");
    G.messages.m4 = gmsg("m4", { From: "Bea <b@havill.test>", To: "pat@acme.test", Subject: "Quick one" }, "Sent from my Gmail directly.", { labels: ["SENT"] });
    return p;
  }
  let p = seedSync();
  out = await mailSync._run(ORG, WED_10AM);
  const mres = out.mailboxes[0];
  eq([mres.logged, mres.replies], [2, 1], "two emails with the contact are logged, one is a reply");
  eq(DB.prospect_enrollments[0].status, "responded", "the reply stops their sequence");
  eq(DB.bd_queue.find((q) => q.id === "q1").status, "skipped", "…and the email waiting for them won't go");
  const reply = DB.prospect_touches.find((t) => t.dedup_key === "gmail:m1");
  ok(reply && reply.direction === "inbound" && reply.outcome === "replied" && reply.source === "gmail", "the reply is on their timeline");
  ok(reply.meta.summary && /renewal/.test(reply.meta.summary) && /Call Pat/.test(reply.meta.next_step), "…with Claude's summary and suggested next step");
  const task = DB.crm_tasks.find((t) => t.dedup_key === "reply:m1");
  ok(task && task.owner_id === B && task.source === "reply" && /Suggested next step/.test(task.notes), "a follow-up task lands on the owner's Today with the summary");
  ok(DB.bd_queue.some((q) => q.touch_type === "call" && /WARM CALL/.test(q.body) && /Summary:/.test(q.body)), "a warm call is queued, carrying the summary");
  ok(!DB.prospect_touches.some((t) => t.dedup_key === "gmail:m2") && !DB.emails.some((e) => e.external_id === "m2"), "an out-of-office reply is ignored");
  ok(!DB.emails.some((e) => e.external_id === "m3"), "mail between teammates is ignored");
  const sentDirect = DB.prospect_touches.find((t) => t.dedup_key === "gmail:m4");
  ok(sentDirect && sentDirect.direction === "outbound", "an email sent straight from Gmail is logged as outbound");
  ok(DB.emails.find((e) => e.external_id === "m1").body.indexOf("renewal") >= 0, "the email body is stored (plain text)");
  eq(DB.crm_mailboxes[0].gmail_history_id, "900", "the next sync starts from Gmail's current history id");
  const before = [DB.prospect_touches.length, DB.crm_tasks.length, DB.emails.length, DB.bd_queue.length, G.anthropicCalls];
  G.history = { history: [], historyId: "901" };
  DB.crm_mailboxes[0].gmail_history_id = null;   // force a full re-read of the same messages
  await mailSync._run(ORG, WED_10AM);
  eq([DB.prospect_touches.length, DB.crm_tasks.length, DB.emails.length, DB.bd_queue.length, G.anthropicCalls], before, "re-running the sync adds nothing twice");

  p = seedSync(); G.anthropic = "fail";
  out = await mailSync._run(ORG, WED_10AM);
  ok(DB.prospect_enrollments[0].status === "responded" && DB.crm_tasks.length === 1, "when Claude is down the reply is still handled");
  ok(/They wrote:/.test(DB.crm_tasks[0].notes) && !DB.prospect_touches.find((t) => t.dedup_key === "gmail:m1").meta.summary, "…the task carries what they wrote instead");
  p = seedSync(); G.anthropic = "throw";
  out = await mailSync._run(ORG, WED_10AM);
  ok(DB.prospect_enrollments[0].status === "responded" && DB.crm_tasks.length === 1, "…even when the call to Claude throws");

  p = seedSync();
  DB.prospect_enrollments[0].status = "meeting";
  await mailSync._run(ORG, WED_10AM);
  eq(DB.prospect_enrollments[0].status, "meeting", "a reply after a meeting never moves them back to replied");

  p = seedSync();
  DB.prospect_enrollments[0].enrolled_at = "2026-12-17T00:00:00Z";
  await mailSync._run(ORG, WED_10AM);
  ok(DB.prospect_enrollments[0].status === "active" && DB.crm_tasks.length === 0, "mail from before they were enrolled isn't a reply to the sequence");
  ok(DB.prospect_touches.some((t) => t.dedup_key === "gmail:m1"), "…but it is still logged on the timeline");

  // incremental sync from history
  p = seedSync(); DB.crm_mailboxes[0].gmail_history_id = "500";
  G.history = { history: [{ id: "501", messagesAdded: [{ message: { id: "m1", labelIds: ["INBOX"] } }] }], historyId: "777" };
  out = await mailSync._run(ORG, WED_10AM);
  ok(out.mailboxes[0].logged === 1 && DB.crm_mailboxes[0].gmail_history_id === "777", "later syncs read only what's new since the last history id");

  /* ---------- the old single-mailbox reader steps aside ---------- */
  seed();
  const prevFrom = process.env.RESEND_FROM;
  process.env.RESEND_FROM = "Outreach <shared-inbox@example.com>";
  let brOut = JSON.parse((await bdReplies.handler({ body: JSON.stringify({ next_run: "x" }) })).body);
  ok(!/connected Gmail/.test(brOut.skipped || ""), "bd-replies keeps reading the shared inbox while that inbox isn't connected in the CRM");
  DB.crm_mailboxes[0].address = "shared-inbox@example.com";
  brOut = JSON.parse((await bdReplies.handler({ body: JSON.stringify({ next_run: "x" }) })).body);
  ok(brOut.ok && /connected Gmail/.test(brOut.skipped || ""), "…and steps aside once the shared inbox itself is connected in the CRM");
  if (prevFrom === undefined) delete process.env.RESEND_FROM; else process.env.RESEND_FROM = prevFrom;

  /* ---------- Calendar ---------- */
  seed(); person(1, { contact: { work_email: "pat@acme.test", email_key: "pat@acme.test" } });
  DB.prospect_enrollments[0].tenancy_id = "ten1";
  DB.prospect_tenancies.push({ id: "ten1", org_id: ORG, outreach_status: "in_program" });
  G.events = [
    { id: "ev-past", status: "confirmed", summary: "Acme intro", start: { dateTime: "2026-12-15T17:00:00Z" }, end: { dateTime: "2026-12-15T17:30:00Z" },
      attendees: [{ email: "b@havill.test", self: true }, { email: "Pat@Acme.test", responseStatus: "accepted" }, { email: "andrew@havill.test" }] },
    { id: "ev-future", status: "confirmed", summary: "Tour", start: { dateTime: "2026-12-22T17:00:00Z" }, end: { dateTime: "2026-12-22T18:00:00Z" },
      attendees: [{ email: "pat@acme.test" }] },
    { id: "ev-nobody", status: "confirmed", summary: "Dentist", start: { dateTime: "2026-12-15T20:00:00Z" }, attendees: [{ email: "someone@else.test" }] },
    { id: "ev-cancel", status: "cancelled", summary: "Cancelled", start: { dateTime: "2026-12-15T20:00:00Z" }, attendees: [{ email: "pat@acme.test" }] }
  ];
  out = await calSync._run(ORG, WED_10AM);
  const mt = DB.prospect_touches.filter((t) => t.touch_type === "meeting");
  eq(mt.map((t) => t.dedup_key).sort(), ["gcal:ev-future", "gcal:ev-past"], "one meeting touch per event with a known contact (none for others or cancelled ones)");
  eq(mt.find((t) => t.dedup_key === "gcal:ev-past").occurred_at, "2026-12-15T17:00:00.000Z", "the touch is dated at the meeting's start");
  eq(DB.prospect_enrollments[0].status, "meeting", "a meeting that happened moves them to meeting");
  eq(DB.prospect_tenancies[0].outreach_status, "meeting", "…and their space too");
  eq(DB.prospect_enrollments[0].meeting_at, "2026-12-15T17:00:00.000Z", "…once (the meeting is remembered)");
  eq(DB.bd_queue.find((q) => q.id === "q1").status, "skipped", "…and the sequence's waiting email is skipped");
  const touchesBefore = DB.prospect_touches.length, queueBefore = DB.bd_queue.length;
  DB.prospect_enrollments[0].status = "responded";   // even if something moved them since
  await calSync._run(ORG, WED_10AM);
  eq([DB.prospect_touches.length, DB.bd_queue.length], [touchesBefore, queueBefore], "re-running the calendar sync logs nothing twice");
  eq(DB.prospect_enrollments[0].status, "responded", "…and doesn't re-apply a meeting it already applied");
  seed(); person(1, { contact: { work_email: "pat@acme.test", email_key: "pat@acme.test" } });
  G.events = [{ id: "ev-f2", status: "confirmed", summary: "Later", start: { dateTime: "2026-12-22T17:00:00Z" }, attendees: [{ email: "pat@acme.test" }] }];
  await calSync._run(ORG, WED_10AM);
  ok(DB.prospect_enrollments[0].status === "active", "a meeting still in the future doesn't stop the sequence yet");

  /* ---------- connect + callback ---------- */
  seed({ noMailbox: true });
  let crRes = await connect.handler({ httpMethod: "POST", headers: { authorization: "Bearer tok-" + B }, body: "{}" });
  let cr = JSON.parse(crRes.body);
  ok(cr.ok && /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/.test(cr.url), "Connect returns Google's consent page");
  const setCookie = crRes.headers["Set-Cookie"] || "";
  ok(/^crm_gstate=[0-9a-f]{48};/.test(setCookie) && /HttpOnly/.test(setCookie) && /Secure/.test(setCookie) && /SameSite=Lax/.test(setCookie) &&
    /Path=\/\.netlify\/functions\//.test(setCookie) && /Max-Age=600/.test(setCookie), "Connect sets a 10-minute HttpOnly, Secure, SameSite=Lax nonce cookie for the functions path");
  const nonce = /^crm_gstate=([0-9a-f]+)/.exec(setCookie)[1];
  const cookieHdr = { cookie: "other=1; crm_gstate=" + nonce };
  const state = new URL(cr.url).searchParams.get("state");
  ok(state.indexOf(nonce) < 0 && Buffer.from(state.split(".")[0], "base64").toString().indexOf(nonce) < 0, "the state carries only the nonce's hash, not the nonce");
  G.exchange = { access_token: "at-new", refresh_token: "rt-new", scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly" };
  // finished in a different browser (no cookie, or someone else's): nothing connects
  let cb = await callback.handler({ queryStringParameters: { code: "c1", state: state }, headers: {} });
  ok(/google=browser/.test(cb.headers.Location) && DB.crm_mailboxes.length === 0, "a callback without the starting browser's cookie connects nothing");
  cb = await callback.handler({ queryStringParameters: { code: "c1", state: state }, headers: { cookie: "crm_gstate=" + "ab".repeat(24) } });
  ok(/google=browser/.test(cb.headers.Location) && DB.crm_mailboxes.length === 0, "…nor with another browser's nonce");
  // the Google account must be the teammate's own login email
  G.profileAddress = "someone.else@gmail.test";
  const revokedBefore = G.revoked;
  cb = await callback.handler({ queryStringParameters: { code: "c1", state: state }, headers: cookieHdr });
  ok(/google=wrongaccount/.test(cb.headers.Location) && DB.crm_mailboxes.length === 0 && DB.crm_mailbox_secrets.length === 0, "a Google account that isn't their login email is refused");
  ok(G.revoked === revokedBefore + 1, "…and the unused grant is revoked at Google");
  G.profileAddress = null; G.authEmail = "other@havill.test";
  cb = await callback.handler({ queryStringParameters: { code: "c1", state: state }, headers: cookieHdr });
  ok(/google=wrongaccount/.test(cb.headers.Location) && DB.crm_mailboxes.length === 0, "the login email comes from the auth record, not an editable profile field");
  G.authEmail = "B@Havill.test";
  cb = await callback.handler({ queryStringParameters: { code: "c1", state: state }, headers: cookieHdr });
  eq(cb.headers.Location, "https://vantage.test/crm.html?google=connected#settings", "the callback sends them back to Settings (email match ignores case)");
  ok(/^crm_gstate=;/.test(cb.headers["Set-Cookie"] || "") && /Max-Age=0/.test(cb.headers["Set-Cookie"]), "…and clears the nonce cookie");
  G.authEmail = null;
  ok(DB.crm_mailboxes.length === 1 && DB.crm_mailboxes[0].owner_id === B && DB.crm_mailboxes[0].address === "b@havill.test" && DB.crm_mailboxes[0].status === "connected", "the mailbox is recorded for the person who connected it");
  ok(DB.crm_mailbox_secrets[0].refresh_token_enc !== "rt-new" && g.decrypt(DB.crm_mailbox_secrets[0].refresh_token_enc) === "rt-new", "the refresh token is stored encrypted");
  cb = await callback.handler({ queryStringParameters: { code: "c1", state: state.slice(0, -3) + "xyz" }, headers: cookieHdr });
  ok(/google=expired/.test(cb.headers.Location) && DB.crm_mailboxes.length === 1, "a tampered state connects nothing");
  G.exchange.scope = "openid email";
  const nA = g.newNonce();
  cb = await callback.handler({ queryStringParameters: { code: "c1", state: g.signState(A, ORG, null, nA) }, headers: { cookie: "crm_gstate=" + nA } });
  ok(/google=scopes/.test(cb.headers.Location) && DB.crm_mailboxes.length === 1, "missing Gmail/Calendar permissions connect nothing");
  const revokedBeforeDisconnect = G.revoked;
  cr = JSON.parse((await connect.handler({ httpMethod: "POST", headers: { authorization: "Bearer tok-" + B }, body: JSON.stringify({ action: "disconnect" }) })).body);
  ok(cr.ok && DB.crm_mailboxes[0].status === "disconnected" && DB.crm_mailbox_secrets.length === 0 && G.revoked === revokedBeforeDisconnect + 1, "Disconnect revokes and forgets the sign-in");
  eq((await connect.handler({ httpMethod: "POST", headers: { authorization: "Bearer nobody" }, body: "{}" })).statusCode, 401, "Connect is for signed-in teammates only");

  /* ---------- one-off email ---------- */
  seed();
  const cP = "d0000000-0000-4000-8000-0000000000b1";
  DB.prospect_contacts.push(contactRow(cP, { marketing_status: "unsubscribed" }));
  const send1 = async (body) => JSON.parse((await sendEmail.handler({ httpMethod: "POST", headers: { authorization: "Bearer tok-" + B }, body: JSON.stringify(body) })).body);
  res = await send1({ contactId: cP, subject: "Coffee", body: "Hi Pat,\n\nCoffee next week?" });
  ok(res.ok && G.sends.length === 1, "a one-off email goes out from Gmail (an unsubscribe from marketing doesn't block it)");
  ok(DB.prospect_touches.some((t) => t.contact_id === cP && t.dedup_key === "gmail:" + res.gmail_id && t.source === "gmail"), "…and is logged on their timeline");
  eq(DB.crm_send_counts[0].sent, 1, "…and counted in today's Gmail total");
  res = await send1({ contactId: cP, subject: "Coffee", body: "See you on [day]" });
  ok(res.ok === false && /placeholder/.test(res.error) && G.sends.length === 1, "a one-off email with a [placeholder] is refused");
  res = await send1({ contactId: cP, to: "pat@acme.test\r\nBcc: spy@evil.test", subject: "x", body: "y" });
  ok(res.ok === false && G.sends.length === 1, "a bad address is refused");
  DB.prospect_contacts.push(contactRow("d0000000-0000-4000-8000-0000000000b2", { company_id: CO_DNC }));
  res = await send1({ contactId: "d0000000-0000-4000-8000-0000000000b2", subject: "x", body: "y" });
  ok(res.ok === false && /do not contact/.test(res.error), "a do-not-contact company can't be emailed");

  /* ---------- consent: automatic vs by hand ---------- */
  // enrollment rules
  ok(/spam/.test(ec(broker, contactRow("x", { marketing_status: "complained" }), null, steps3)), "someone who marked us as spam can't be enrolled");
  ok(/bounced/.test(ec(broker, contactRow("x", { marketing_status: "bounced" }), null, steps3)), "a marketing bounce can't be enrolled");
  ok(/spam/.test(ec(broker, contactRow("x"), null, steps3, { reason: "complained" })), "an address suppressed for a complaint can't be enrolled");
  ok(/bounced/.test(ec(broker, contactRow("x"), null, steps3, { reason: "bounced" })), "an address suppressed for a bounce can't be enrolled");
  ok(/do-not-email/.test(ec(broker, contactRow("x"), null, steps3, { reason: "manual" })), "an address on the do-not-email list can't be enrolled");
  eq(ec(broker, contactRow("x"), null, steps3, { reason: "unsubscribed" }), null, "an unsubscribe-only suppression doesn't block enrolling");
  seed();
  const pU = "d0000000-0000-4000-8000-0000000000c1", pC = "d0000000-0000-4000-8000-0000000000c2", pS = "d0000000-0000-4000-8000-0000000000c3";
  DB.prospect_contacts.push(contactRow(pU, { full_name: "Una Unsub", work_email: "una@acme.test", email_key: "una@acme.test", marketing_status: "unsubscribed" }),
    contactRow(pC, { full_name: "Cal Complain", work_email: "cal@acme.test", email_key: "cal@acme.test", marketing_status: "complained" }),
    contactRow(pS, { full_name: "Sue Suppressed", work_email: "Sue@Acme.test", email_key: "sue@acme.test" }));
  DB.crm_suppressions.push({ org_id: ORG, email_key: "sue@acme.test", reason: "bounced" });
  res = await callApi("tok-" + B, { action: "enroll", program: "seqA", contactIds: [pU, pC, pS] });
  eq(res.enrolled, 1, "only the unsubscribed person is enrolled (complained and suppressed are refused)");
  eq(res.skipped.map((x) => x.name).sort(), ["Cal Complain", "Sue Suppressed"], "…the refused are listed");
  ok(res.warnings && res.warnings.length === 1 && res.warnings[0].name === "Una Unsub" && /send by hand/.test(res.warnings[0].why), "…and the unsubscribed one comes back with a warning");

  // assistants can't approve or pause
  DB.profiles.push({ id: "55555555-5555-4555-8555-555555555555", org_id: ORG, role: "assistant", email: "s@havill.test", full_name: "Sam Assist", active: true });
  DB.crm_sequences[0].created_by = "55555555-5555-4555-8555-555555555555";
  res = await callApi("tok-55555555-5555-4555-8555-555555555555", { action: "approve", program: "seqA" });
  ok(res.ok === false && /broker or admin/.test(res.error), "an assistant can't approve a sequence, even one they made");
  res = await callApi("tok-55555555-5555-4555-8555-555555555555", { action: "pause", program: "seqA" });
  ok(res.ok === false && /broker or admin/.test(res.error) && DB.crm_sequences[0].status === "approved", "an assistant can't pause a sequence");

  // automatic sends skip anyone who opted out; they stay on Today
  seed();
  person(1, { contact: { marketing_status: "unsubscribed" } }); person(2, { contact: { marketing_status: "complained" } });
  person(3, { contact: { marketing_status: "bounced" } }); person(4);
  person(5);
  DB.crm_suppressions.push({ org_id: ORG, email_key: "p5@acme.test", reason: "unsubscribed" });
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  eq([out.counts.sent, out.counts.opted_out, G.sends.length], [1, 4, 1], "autosend: only the person who didn't opt out is emailed");
  ok(["q1", "q2", "q3", "q5"].every((id) => DB.bd_queue.find((q) => q.id === id).status === "pending"), "…the opted-out emails stay pending on Today");
  eq(DB.crm_send_counts[0].sent, 1, "…and use none of the daily cap");
  // by hand: an unsubscribe doesn't block a broker's click; a complaint or bounce does
  const mbB = Object.assign({ owner: { full_name: "Bea Broker" } }, DB.crm_mailboxes[0]);
  r = await outreach.sendQueueRow(DB.bd_queue.find((q) => q.id === "q1"), { orgId: ORG, mailbox: mbB });
  ok(r.ok && G.sends.length === 2, "a broker clicking Send can still email someone who only unsubscribed from marketing");
  r = await outreach.sendQueueRow(DB.bd_queue.find((q) => q.id === "q5"), { orgId: ORG, mailbox: mbB });
  ok(r.ok && G.sends.length === 3, "…including when the unsubscribe is on the suppression list");
  r = await outreach.sendQueueRow(DB.bd_queue.find((q) => q.id === "q2"), { orgId: ORG, mailbox: mbB });
  ok(r.refused && /spam/.test(r.error) && G.sends.length === 3 && DB.bd_queue.find((q) => q.id === "q2").status === "pending", "a complained address is refused by hand too, with a plain message");
  r = await outreach.sendQueueRow(DB.bd_queue.find((q) => q.id === "q3"), { orgId: ORG, mailbox: mbB });
  ok(r.refused && /bounced/.test(r.error) && G.sends.length === 3, "a bounced address is refused by hand");
  DB.crm_suppressions.push({ org_id: ORG, email_key: "p4@acme.test", reason: "complained" });
  DB.bd_queue.push(Object.assign({}, DB.bd_queue.find((q) => q.id === "q1"), { id: "q4b", prospect_contact_id: DB.bd_queue.find((q) => q.id === "q4").prospect_contact_id, enrollment_id: DB.bd_queue.find((q) => q.id === "q4").enrollment_id,
    email: "p4@acme.test", status: "pending", dedup_key: "x4b" }));
  r = await outreach.sendQueueRow(DB.bd_queue.find((q) => q.id === "q4b"), { orgId: ORG, mailbox: mbB });
  ok(r.refused && G.sends.length === 3, "a suppressed (complained) address is refused even if the person record looks fine");
  // the composer follows the same rules
  seed();
  const cU = "d0000000-0000-4000-8000-0000000000d1", cC = "d0000000-0000-4000-8000-0000000000d2";
  DB.prospect_contacts.push(contactRow(cU, { marketing_status: "unsubscribed" }), contactRow(cC, { work_email: "cc@acme.test", email_key: "cc@acme.test", marketing_status: "complained" }));
  const sendAs = async (body) => JSON.parse((await sendEmail.handler({ httpMethod: "POST", headers: { authorization: "Bearer tok-" + B }, body: JSON.stringify(body) })).body);
  res = await sendAs({ contactId: cC, subject: "Hi", body: "Hello" });
  ok(res.ok === false && /spam/.test(res.error) && G.sends.length === 0, "the composer refuses someone who marked us as spam");
  res = await sendAs({ to: "cc@acme.test", subject: "Hi", body: "Hello" });
  ok(res.ok === false && /spam/.test(res.error) && G.sends.length === 0, "…even typed as a bare address");
  DB.crm_suppressions.push({ org_id: ORG, email_key: "gone@else.test", reason: "bounced" });
  res = await sendAs({ to: "gone@else.test", subject: "Hi", body: "Hello" });
  ok(res.ok === false && /bounced/.test(res.error) && G.sends.length === 0, "the composer refuses a suppressed bounced address");
  res = await sendAs({ contactId: cU, subject: "Hi", body: "Hello" });
  ok(res.ok && G.sends.length === 1, "…but sends to someone who only unsubscribed from marketing");

  /* ---------- Today's single Send: owner's Gmail + the daily cap ---------- */
  const act = async (tok, b) => JSON.parse((await queueAct.handler({ httpMethod: "POST", headers: { authorization: "Bearer " + tok }, body: JSON.stringify(b) })).body);
  seed({ cap: 1 }); person(1); person(2);
  res = await act("tok-" + A, { action: "send", id: "q1" });
  ok(res.ok && res.via === "gmail" && G.sends.length === 1 && G.sends[0].auth === "Bearer at-rt-bea" && /^From: "Bea Broker" <b@havill\.test>/m.test(decodeRaw(G.sends[0].raw)),
    "an admin clicking Send sends from the person's owner's Gmail");
  eq(DB.crm_send_counts[0].sent, 1, "…and takes a slot of that Gmail's daily cap");
  res = await act("tok-" + A, { action: "send", id: "q2" });
  ok(res.capped && /limit of 1/.test(res.error) && G.sends.length === 1 && DB.bd_queue.find((q) => q.id === "q2").status === "pending", "when that Gmail is full, Send says so and the email waits");
  seed(); person(1); G.tokenFail = true;
  res = await act("tok-" + B, { action: "send", id: "q1" });
  ok(!res.ok && DB.bd_queue[0].status === "failed" && DB.crm_send_counts[0].sent === 0, "a failed Gmail send hands its slot back");

  /* ---------- a Prospecting card moved on the board ---------- */
  const moveCard = async (tok, tid, to) => JSON.parse((await seqApi.handler({ httpMethod: "POST", headers: { authorization: "Bearer " + tok }, body: JSON.stringify({ action: "tenancy_stage", tenancy_id: tid, to: to }) })).body);
  const TEN = "f0000000-0000-4000-8000-000000000001";
  const seedBoard = () => { seed(); DB.prospect_companies[0].owner_id = B; DB.prospect_tenancies.push({ id: TEN, org_id: ORG, company_id: CO, outreach_status: "in_program" });
    person(1); person(2, { q: { touch_type: "call", body: "Ring" } }); DB.prospect_enrollments.forEach((e) => { e.tenancy_id = TEN; }); };
  seedBoard();
  res = await moveCard("tok-" + B, TEN, "stopped");
  ok(res.ok && res.moved === 2 && DB.prospect_enrollments.every((e) => e.status === "stopped"), "Stopped on the board stops the company's sequences");
  ok(DB.bd_queue.every((q) => q.status === "skipped"), "…and skips every waiting touch");
  seedBoard();
  res = await moveCard("tok-" + B, TEN, "meeting");
  ok(res.ok && DB.prospect_enrollments.every((e) => e.status === "meeting"), "Meeting on the board moves their sequences to meeting");
  ok(DB.bd_queue.find((q) => q.id === "q1").status === "skipped" && DB.bd_queue.find((q) => q.id === "q2").status === "pending", "…waiting emails are skipped, calls stay");
  out = await autosend._run(ORG, SETTINGS(), WED_10AM);
  ok(G.sends.length === 0, "…and nothing more is emailed");
  res = await moveCard("tok-" + B, TEN, "responded");
  ok(DB.prospect_enrollments.every((e) => e.status === "meeting"), "a move back to Replied never moves a sequence backward");
  seedBoard(); DB.prospect_companies[0].owner_id = A; DB.prospect_contacts.forEach((c) => { c.owner_id = A; });
  res = await moveCard("tok-" + B, TEN, "stopped");
  ok(res.ok === false && DB.prospect_enrollments.every((e) => e.status === "active"), "a broker who owns neither the company nor the people can't stop them");
  res = await moveCard("tok-" + A, "f0000000-0000-4000-8000-000000000999", "stopped");
  ok(res.ok === false, "an unknown space is refused");
  // a send that completes never pulls a stopped card back into the sequence
  seed(); person(1); DB.prospect_enrollments[0].tenancy_id = TEN;
  DB.prospect_tenancies.push({ id: TEN, org_id: ORG, company_id: CO, outreach_status: "stopped" });
  await outreach.advanceProspect(Object.assign({}, DB.bd_queue[0], { org_id: ORG }), {});
  eq(DB.prospect_tenancies[0].outreach_status, "stopped", "the send path leaves a Stopped card where it is");

  /* ---------- Gmail sync keeps only a snippet on the firm-wide timeline ---------- */
  p = seedSync();
  const longText = "Yes, let's talk about our renewal next year. " + "We have some private details about headcount and budget here. ".repeat(20);
  G.messages.m1 = gmsg("m1", { From: "Pat Example <pat@acme.test>", To: "b@havill.test", Subject: "Re: Hi Pat" }, longText);
  await mailSync._run(ORG, WED_10AM);
  const tm1 = DB.prospect_touches.find((t) => t.dedup_key === "gmail:m1");
  ok(tm1 && tm1.subject === "Re: Hi Pat" && tm1.body == null, "the timeline touch doesn't carry the email body");
  ok(tm1.notes && tm1.notes.length <= 280 && /renewal/.test(tm1.notes) && /…$/.test(tm1.notes), "…just a short plain-text snippet");
  const em1 = DB.emails.find((e) => e.external_id === "m1");
  ok(em1 && tm1.email_id === em1.id && em1.body.length > 1000, "…linked to the owner-only email row, which keeps the full text");
  ok(G.anthropicCalls >= 1 && /renewal/.test(tm1.meta.summary || ""), "Claude still summarised the reply");
  eq(mailSync._touchSnippet("  a\n\n b\t c "), "a b c", "the snippet is single-line plain text");

  /* ---------- not set up: quiet exits ---------- */
  const saved = process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_ID;
  for (const [name, mod] of [["crm-autosend", autosend], ["crm-mail-sync", mailSync], ["crm-calendar-sync", calSync]]) {
    const resp = await mod.handler({ body: JSON.stringify({ next_run: "x" }) });
    const j = JSON.parse(resp.body);
    ok(resp.statusCode === 200 && j.ok && /isn't set up/.test(j.skipped), name + " exits quietly when Google isn't set up");
  }
  process.env.GOOGLE_OAUTH_CLIENT_ID = saved;
  reset();
  for (const [name, mod] of [["crm-autosend", autosend], ["crm-mail-sync", mailSync], ["crm-calendar-sync", calSync]]) {
    delete DB.crm_settings; delete DB.crm_mailboxes; delete DB.crm_sequences;
    const resp = await mod.handler({ body: JSON.stringify({ next_run: "x" }) });
    const j = JSON.parse(resp.body);
    ok(resp.statusCode === 200 && j.ok && j.skipped, name + " exits quietly when the CRM's tables are missing");
  }
  const unauth = await autosend.handler({ body: "{}" });
  eq(unauth.statusCode, 401, "the scheduled functions refuse anonymous callers");
})().catch((e) => { failed++; console.error("FAIL — threw: " + (e && e.stack || e)); }).then(() => {
  console.log(failed ? "\n" + failed + "/" + n + " FAILED" : "\nAll " + n + " assertions passed.");
  process.exit(failed ? 1 : 0);
});
