// CRM marketing email: rendering, signed links, segments, audience rules, send gating,
// batch claiming, unsubscribe, webhook signatures, lease triggers, nurture cadence,
// newsletter figures. Plain node, no deps; every network call is stubbed.
// Run: node tools/crm-marketing.test.js
const path = require("path");
const crypto = require("crypto");
const FN = path.join(__dirname, "..", "site", "netlify", "functions") + path.sep;
let n = 0, bad = 0;
function ok(c, name) { n++; if (!c) { bad++; console.log("FAIL - " + name); } }

process.env.SUPABASE_URL = "https://db.invalid"; process.env.SUPABASE_SERVICE_ROLE_KEY = "k";
process.env.CRM_LINK_SECRET = "test-secret"; process.env.URL = "https://vantage.example.com";
delete process.env.RESEND_API_KEY; delete process.env.ANTHROPIC_API_KEY; delete process.env.RESEND_WEBHOOK_SECRET;

// ---------------------------------------------------------------- fake backend
const ORG = "00000000-0000-0000-0000-000000000001";
const CID = "11111111-1111-1111-1111-111111111111";
let db, calls;
function reset() {
  calls = [];
  db = {
    settings: { org_id: ORG, brand: {}, mailing_address: "1 Main St, Santa Monica, CA", sending_domain: "news.firm.com", from_name: "Firm", from_email: "hello@news.firm.com", reply_to: null, timezone: "America/Los_Angeles" },
    campaign: { id: CID, org_id: ORG, name: "Dec", kind: "one_off", status: "sending", subject: "Hello {{first_name}}", preheader: "pre", list_id: null, only_subscribed: false,
      blocks: [{ type: "text", text: "Hi {{first_name|there}}, see [our site](https://firm.com/x)." }], automation: {} },
    recipients: [], contacts: {}, suppressions: [], resendDomain: "verified", resendFail: 0, tablesMissing: false
  };
}
const J = (b, s) => new Response(b === undefined ? "" : JSON.stringify(b), { status: s || 200, headers: { "Content-Type": "application/json" } });
global.fetch = async (url, o) => {
  o = o || {}; url = String(url); const method = o.method || "GET";
  calls.push({ url, method, body: o.body, headers: o.headers || {} });
  if (url.includes("api.anthropic.com")) throw new Error("Anthropic must not be called in this test");
  if (url.startsWith("https://api.resend.com/domains")) return J({ data: [{ name: "news.firm.com", status: db.resendDomain }] });
  if (url.startsWith("https://api.resend.com/emails/batch")) {
    if (db.resendFail) { db.resendFail--; return J({ message: "rate limited" }, 429); }
    const msgs = JSON.parse(o.body); return J({ data: msgs.map((m, i) => ({ id: "re_" + m.to[0] })) });
  }
  if (url === "https://api.resend.com/emails") return J({ id: "re_test" });
  if (url.startsWith("https://api.resend.com/")) throw new Error("unexpected Resend call " + url);
  if (url.includes("/.netlify/functions/")) return J({}, 202);
  if (!url.startsWith("https://db.invalid")) throw new Error("unexpected fetch " + url);
  if (db.tablesMissing) return J({ message: "relation does not exist" }, 404);
  const p = url.replace("https://db.invalid", "");
  if (p.startsWith("/auth/v1/user")) { const t = o.headers.Authorization.replace("Bearer ", ""); return t === "broker" || t === "asst" ? J({ id: t === "broker" ? "u-broker" : "u-asst", email: t + "@firm.com" }) : J({}, 401); }
  if (p.startsWith("/rest/v1/profiles")) { const id = /id=eq\.([^&]+)/.exec(p)[1]; return J([{ org_id: ORG, role: id === "u-asst" ? "assistant" : "broker", active: true, full_name: "Bea Broker", email: "bea@firm.com" }]); }
  if (p.startsWith("/rest/v1/crm_settings")) return J([db.settings]);
  if (p.startsWith("/rest/v1/orgs")) return J([{ name: "Havill & Co." }]);
  if (p.startsWith("/rest/v1/crm_campaigns")) {
    if (method === "PATCH") { Object.assign(db.campaign, JSON.parse(o.body)); return J([db.campaign]); }
    return J([db.campaign]);
  }
  if (p.startsWith("/rest/v1/crm_suppressions")) return J(db.suppressions.map((e) => ({ email_key: e })));
  if (p.startsWith("/rest/v1/prospect_contacts")) return J(Object.values(db.contacts));
  if (p.startsWith("/rest/v1/crm_campaign_recipients")) {
    if (/status=in\.\(queued,sending\)/.test(p)) return J(db.recipients.filter((r) => r.status === "queued" || r.status === "sending").slice(0, 1));
    return J(db.recipients);
  }
  if (p.startsWith("/rest/v1/rpc/crm_claim_recipients")) {
    const a = JSON.parse(o.body); const got = [];
    for (const r of db.recipients) { if (got.length >= a.p_limit) break; if (r.status === "queued") { r.status = "sending"; got.push(Object.assign({}, r)); } }
    return J(got);
  }
  if (p.startsWith("/rest/v1/rpc/crm_mark_results")) {
    const a = JSON.parse(o.body);
    a.p_rows.forEach((x) => { const r = db.recipients.filter((y) => y.id === x.id)[0]; if (!r || r.status !== "sending") return;
      r.status = x.ok ? "sent" : x.requeue ? "queued" : x.skip ? "skipped" : "failed"; r.resend_id = x.resend_id; r.error = x.error; });
    return J(1);
  }
  if (p.startsWith("/rest/v1/rpc/crm_campaign_stats")) return J({});
  if (p.startsWith("/rest/v1/rpc/crm_track")) return J(true);
  if (p.startsWith("/rest/v1/rpc/crm_unsubscribe") && db.unsubFail) return J({ message: "could not serialize access", code: "40001" }, 500);
  if (p.startsWith("/rest/v1/rpc/crm_unsubscribe")) { const a = JSON.parse(o.body); return J(a.p_token === "good-token-123456789" ? "Havill & Co." : null); }
  if (p.startsWith("/rest/v1/rpc/crm_mail_event")) return J(true);
  return J([]);
};
reset();

const M = require(FN + "_email-render.js");

(async () => {
  // ---------------------------------------------------------------- render
  const links = M.makeLinks("https://vantage.example.com", "tok_abcdefghijklmnop", "test-secret");
  const evil = '<script>alert(1)</script>';
  const r = M.renderEmail({
    blocks: [
      { type: "heading", text: evil },
      { type: "text", text: 'Hi {{first_name|there}} **bold** *it* <img src=x onerror=alert(1)> [click](javascript:alert(1)) [ok](https://a.com/?q="x"&y=1)' },
      { type: "image", url: "javascript:alert(1)", alt: "x" },
      { type: "image", url: "https://img.com/a.png", alt: '"><script>' },
      { type: "button", label: evil, url: "https://firm.com/go" },
      { type: "stats", items: [{ value: "<b>9%</b>", label: evil }, { value: "1", label: "x" }] },
      { type: "building", building_id: "watergarden", name: "Water <Garden>", address: "1620 26th St", photo: "https://p.com/a.jpg", rent: "$5.50/SF FS", asking_rent: "$66" },
      { type: "signature", name: evil, email: "bea@firm.com", title: "Broker" },
      { type: "html", html: evil }
    ],
    subject: evil, preheader: evil, brand: { primary: "red;background:url(x)", font_body: 'x;}</style><script>', logo_url: "javascript:x" },
    firmName: "Havill & Co.", mailingAddress: "1 Main St\nSanta Monica", site: "https://vantage.example.com",
    recipient: { first_name: '<b>Eve</b>[pwn](https://evil.com)' }, links
  });
  ok(r.html.indexOf("<script>") < 0, "no raw script tag anywhere in the html");
  ok(r.html.indexOf("onerror=alert") < 0 || r.html.indexOf("&lt;img") >= 0, "user html is escaped");
  ok(r.html.indexOf("javascript:") < 0, "javascript: links are dropped");
  ok(r.html.indexOf("https://evil.com") < 0 && r.html.indexOf("evil.com") < 0 || r.html.indexOf("&lt;b&gt;Eve&lt;/b&gt;[pwn](https://evil.com)") >= 0, "merge values are escaped and never become links");
  ok(r.html.indexOf('href="https://evil.com') < 0, "no link to a merge-field URL");
  ok(r.html.indexOf("<strong>bold</strong>") >= 0 && r.html.indexOf("<em>it</em>") >= 0, "bold and italic markup render");
  ok(/crm-t\?c=tok_abcdefghijklmnop&amp;u=[^"]+&amp;s=/.test(r.html), "links go through the signed click redirect");
  ok(r.html.indexOf("crm-t?o=tok_abcdefghijklmnop") >= 0, "open pixel present");
  ok(r.html.indexOf("unsubscribe.html?t=tok_abcdefghijklmnop") >= 0 && /Unsubscribe<\/a>/.test(r.html), "visible unsubscribe link");
  ok(r.html.indexOf("1 Main St<br>Santa Monica") >= 0, "mailing address in the footer");
  ok(r.text.indexOf("1 Main St") >= 0 && r.text.indexOf("Unsubscribe: https://vantage.example.com/unsubscribe.html?t=") >= 0, "plain-text part has address + unsubscribe");
  ok(r.text.indexOf("Hi <b>Eve</b>") >= 0 && r.text.indexOf("<strong>") < 0, "plain-text part is text");
  ok(r.html.indexOf("$5.50") < 0 && r.html.indexOf("$66") < 0 && r.text.indexOf("$5.50") < 0, "building card never shows rent");
  ok(r.html.indexOf("Water &lt;Garden&gt;") >= 0 && r.html.indexOf("building.html?b=watergarden") < 0 && r.html.indexOf(M.b64url("https://vantage.example.com/building.html?b=watergarden")) >= 0, "building card: name escaped, link tracked");
  ok(r.html.indexOf("red;background") < 0 && r.html.indexOf("</style>") < 0, "brand colors and fonts are sanitized");
  ok(r.html.indexOf('img src="https://img.com/a.png" alt="&quot;&gt;&lt;script&gt;"') >= 0, "alt text escaped");
  ok(M.cleanBlocks([{ type: "html", html: "x" }, { type: "building", name: "B", rent: "$1" }]).length === 1 && !("rent" in M.cleanBlocks([{ type: "building", name: "B", rent: "$1" }])[0]), "unknown blocks and extra fields are dropped");
  const prev = M.renderEmail({ blocks: [{ type: "text", text: "x" }], firmName: "F", mailingAddress: "A" });
  ok(prev.html.indexOf("Unsubscribe") >= 0 && prev.html.indexOf("crm-t") < 0, "preview has unsubscribe text but no tracking");
  ok(M.blockProblems([{ type: "placeholder", text: "Add a figure here" }]).length === 1 && M.blockProblems([]).length === 1 && M.blockProblems([{ type: "text", text: "hi" }]).length === 0, "placeholders and empty emails can't be approved");

  // ---------------------------------------------------------------- signed links
  const wrapped = links.wrap("https://firm.com/page?a=1");
  const qs = new URL(wrapped).searchParams;
  ok(M.verifyClick("test-secret", qs.get("c"), qs.get("u"), qs.get("s")) === "https://firm.com/page?a=1", "a signed link verifies");
  ok(M.verifyClick("test-secret", qs.get("c"), M.b64url("https://evil.com"), qs.get("s")) === null, "a swapped URL is refused");
  ok(M.verifyClick("test-secret", "other-token-12345678", qs.get("u"), qs.get("s")) === null, "a swapped token is refused");
  ok(M.verifyClick("test-secret", qs.get("c"), qs.get("u"), qs.get("s").slice(0, -1) + (qs.get("s").slice(-1) === "A" ? "B" : "A")) === null, "a tampered signature is refused");
  ok(M.verifyClick("other-secret", qs.get("c"), qs.get("u"), qs.get("s")) === null, "another secret's signature is refused");
  ok(links.wrap("javascript:alert(1)") === "javascript:alert(1)" && links.wrap("mailto:a@b.com") === "mailto:a@b.com", "only web links are wrapped");
  const t = require(FN + "crm-t.js");
  let res = await t.handler({ queryStringParameters: { c: qs.get("c"), u: qs.get("u"), s: qs.get("s") } });
  ok(res.statusCode === 302 && res.headers.Location === "https://firm.com/page?a=1", "crm-t redirects a signed click");
  ok(calls.some((c) => c.url.includes("rpc/crm_track")), "crm-t records the click");
  res = await t.handler({ queryStringParameters: { c: qs.get("c"), u: M.b64url("https://evil.com"), s: qs.get("s") } });
  ok(res.statusCode === 400 && !res.headers.Location, "crm-t refuses a forged redirect");
  res = await t.handler({ queryStringParameters: { o: "tok_abcdefghijklmnop" } });
  ok(res.statusCode === 200 && res.headers["Content-Type"] === "image/gif", "crm-t open pixel");
  db.tablesMissing = true;
  res = await t.handler({ queryStringParameters: { o: "tok_abcdefghijklmnop" } });
  ok(res.statusCode === 200, "pixel still answers when tables are missing");
  res = await t.handler({ queryStringParameters: { c: qs.get("c"), u: qs.get("u"), s: qs.get("s") } });
  ok(res.statusCode === 302, "signed click still redirects when tables are missing");
  db.tablesMissing = false;

  // ---------------------------------------------------------------- segments
  const P = (c, co, tn, e, lists) => ({ contact: Object.assign({ id: "c" + Math.random(), work_email: "a@b.com", marketing_status: "none", tags: [], custom: {} }, c), company: Object.assign({ role: "tenant", status: "prospect", tags: [], custom: {} }, co), tenancy: tn || null, enrollment: e || null, lists: lists || [] });
  const f = M.normalizeFilters({ match: "all", rules: [{ field: "evil; drop table", value: 1 }, { field: "company_role", value: ["tenant"] }, { field: "sf", value: { min: 5000, max: "" } }, { field: "company_status", value: [] }] });
  ok(f.rules.length === 2 && f.rules[1].value.max === null, "unknown fields and empty rules are dropped");
  const big = P({}, {}, { sf_actual: 12000, lease_expiration: "2028-03-01", building: { city: "Santa Monica", submarket: "Ocean Ave" } });
  const small = P({}, {}, { sf_estimated: 2000, lease_expiration: "2031-01-01", building: { city: "Culver City" } });
  ok(M.matchPerson(big, f) && !M.matchPerson(small, f), "SF range uses best tenancy SF");
  ok(M.matchPerson(big, { rules: [{ field: "lease_end", value: { from: "2028-01-01", to: "2028-12-31" } }] }) && !M.matchPerson(small, { rules: [{ field: "lease_end", value: { from: "2028-01-01", to: "2028-12-31" } }] }), "lease ends between");
  ok(M.matchPerson(big, { rules: [{ field: "city", value: "santa" }] }) && !M.matchPerson(small, { rules: [{ field: "city", value: "santa" }] }), "city contains");
  ok(M.matchPerson(P({ tags: ["VIP"] }), { rules: [{ field: "tags", value: "vip, other" }] }) && !M.matchPerson(P({}), { rules: [{ field: "tags", value: "vip" }] }), "tags match either side");
  ok(M.matchPerson(P({}, {}, null, { status: "active" }), { rules: [{ field: "in_sequence", value: true }] }) && M.matchPerson(P({}), { rules: [{ field: "in_sequence", value: false }] }), "in a sequence or not");
  ok(M.matchPerson(P({ custom: { tier: "A" } }), { rules: [{ field: "custom", op: "eq", value: { entity: "contact", key: "tier", text: "a" } }] }), "custom field equals");
  ok(M.matchPerson(P({}, { custom: { sector: "Biotech" } }), { rules: [{ field: "custom", op: "contains", value: { entity: "company", key: "sector", text: "bio" } }] }), "company custom field contains");
  ok(M.matchPerson(P({}, { role: "partner", partner_type: "lawyer" }), { match: "any", rules: [{ field: "company_role", value: ["landlord"] }, { field: "partner_type", value: ["lawyer"] }] }), "match any");
  ok(!M.matchPerson(P({ work_email: "" }), { rules: [{ field: "has_email", value: true }] }), "has email");
  ok(M.matchPerson(P({}, {}, null, null, ["L1"]), { rules: [{ field: "list", value: ["L1"] }] }), "on a list");
  ok(M.matchPerson(P({}), { rules: [] }), "an empty segment matches everyone");
  ok(M.bestTenancy([{ lease_expiration: null, sf_actual: 1 }, { lease_expiration: "2030-01-01", sf_actual: 1 }, { lease_expiration: "2029-01-01", sf_actual: 1 }]).lease_expiration === "2029-01-01", "best tenancy = soonest expiry");

  // ---------------------------------------------------------------- audience
  const people = [
    P({ full_name: "A", work_email: "a@x.com" }),
    P({ full_name: "Dup", work_email: "A@x.com " }),
    P({ full_name: "NoEmail", work_email: "" }),
    P({ full_name: "Bad", work_email: "not-an-email" }),
    P({ full_name: "Unsub", work_email: "u@x.com", marketing_status: "unsubscribed" }),
    P({ full_name: "Bounce", work_email: "b@x.com", email_status: "bounced" }),
    P({ full_name: "Spam", work_email: "s@x.com", marketing_status: "complained" }),
    P({ full_name: "DNC", work_email: "d@x.com" }, { status: "do_not_contact" }),
    P({ full_name: "Supp", work_email: "sup@x.com" }),
    P({ full_name: "Sub", work_email: "sub@x.com", marketing_status: "subscribed" })
  ];
  const aud = M.buildAudience(people, { suppressions: new Set(["sup@x.com"]) });
  ok(aud.recipients.map((p) => p.contact.full_name).join(",") === "A,Sub", "only emailable, opted-in-or-neutral people get it");
  ok(aud.excluded.duplicate === 1 && aud.excluded.no_email === 2 && aud.excluded.unsubscribed === 1 && aud.excluded.bounced === 1 && aud.excluded.complained === 1 && aud.excluded.do_not_contact === 1 && aud.excluded.suppressed === 1, "every exclusion is counted with its reason");
  const aud2 = M.buildAudience(people, { suppressions: new Set(), onlySubscribed: true });
  ok(aud2.recipients.length === 1 && aud2.recipients[0].contact.full_name === "Sub" && aud2.excluded.not_subscribed >= 1, "only people who signed up");

  // ---------------------------------------------------------------- send gating
  const env = { RESEND_API_KEY: "re_x", CRM_LINK_SECRET: "s", URL: "https://v.example.com" };
  ok(M.sendReadiness(db.settings, env).ok, "a complete setup is ready");
  ok(!M.sendReadiness(Object.assign({}, db.settings, { sending_domain: "" }), env).ok, "no domain -> refuse");
  ok(!M.sendReadiness(Object.assign({}, db.settings, { mailing_address: " " }), env).ok, "no mailing address -> refuse");
  ok(!M.sendReadiness(Object.assign({}, db.settings, { from_email: "andrew@gmail.com" }), env).ok, "From not on the sending domain -> refuse");
  ok(!M.sendReadiness(db.settings, { CRM_LINK_SECRET: "s", URL: "https://v" }).ok, "no RESEND_API_KEY -> refuse");
  ok(!M.sendReadiness(db.settings, { RESEND_API_KEY: "k", URL: "https://v" }).ok, "no link secret -> refuse");
  let threw = false; try { M.buildMessage({ settings: Object.assign({}, db.settings, { mailing_address: "" }), to: "a@b.com", links, blocks: [] }); } catch (e) { threw = true; }
  ok(threw, "a message without a mailing address can't be built");
  threw = false; try { M.buildMessage({ settings: db.settings, to: "a@b.com", links: { wrap: (u) => u }, blocks: [] }); } catch (e) { threw = true; }
  ok(threw, "a message without an unsubscribe link can't be built");
  const msg = M.buildMessage({ settings: db.settings, firmName: "Havill & Co.", to: "a@b.com", subject: "Hi\r\nBcc: x@y.com", links, blocks: [{ type: "text", text: "x" }], token: "tok_abcdefghijklmnop" });
  ok(/^<https:\/\/vantage\.example\.com\/\.netlify\/functions\/crm-unsubscribe\?t=tok_abcdefghijklmnop>, <mailto:hello@news\.firm\.com\?subject=/.test(msg.headers["List-Unsubscribe"]) && msg.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click", "List-Unsubscribe (https + mailto) and one-click headers");
  ok(msg.subject.indexOf("\n") < 0 && msg.from === '"Firm" <hello@news.firm.com>', "no header injection through the subject; From from the brand kit");

  const camp = require(FN + "crm-campaign.js");
  const api = (body, tok) => camp.handler({ httpMethod: "POST", headers: { authorization: "Bearer " + (tok || "broker") }, body: JSON.stringify(body) }).then((x) => JSON.parse(x.body));
  db.campaign.status = "approved";
  let out = await api({ action: "send_now", campaign_id: CID });
  ok(out.ok === false && /RESEND_API_KEY/.test(out.error), "send_now refuses without RESEND_API_KEY (got " + out.error + ")");
  process.env.RESEND_API_KEY = "re_test";
  db.settings.mailing_address = "";
  out = await api({ action: "send_now", campaign_id: CID });
  ok(out.ok === false && /mailing address/.test(out.error), "send_now refuses without a mailing address");
  db.settings.mailing_address = "1 Main St"; db.resendDomain = "pending";
  out = await api({ action: "send_now", campaign_id: CID });
  ok(out.ok === false && /verified/.test(out.error), "send_now refuses when Resend hasn't verified the domain");
  db.resendDomain = "verified";
  out = await api({ action: "send_now", campaign_id: CID }, "asst");
  ok(out.ok === false && /broker or admin/.test(out.error), "an assistant can't send");
  out = await api({ action: "send_now", campaign_id: CID }, "nobody");
  ok(out.ok === false, "a bad login is refused");
  calls = [];
  out = await api({ action: "test_send", campaign_id: CID });
  const sentTest = calls.filter((c) => c.url === "https://api.resend.com/emails").map((c) => JSON.parse(c.body));
  ok(out.ok && sentTest.length === 1 && sentTest[0].to.length === 1 && sentTest[0].to[0] === "broker@firm.com" && /^\[Test\]/.test(sentTest[0].subject), "a test goes only to the signed-in user's own address");
  out = await api({ action: "schedule", campaign_id: CID, at: "2020-01-01T09:00" });
  ok(out.ok === false && /5 minutes/.test(out.error), "can't schedule in the past");
  ok(M.zonedToUtc("2026-12-20T09:00", "America/Los_Angeles").toISOString() === "2026-12-20T17:00:00.000Z" && M.zonedToUtc("2026-07-01T09:00", "America/Los_Angeles").toISOString() === "2026-07-01T16:00:00.000Z", "schedule times are read in the firm's time zone");
  db.campaign.status = "draft"; db.campaign.blocks = [{ type: "placeholder", text: "Add a figure here" }]; db.campaign.list_id = "22222222-2222-2222-2222-222222222222";
  out = await api({ action: "approve", campaign_id: CID });
  ok(out.ok === false && /placeholder/.test(out.error), "approval refuses leftover placeholders");
  db.campaign.blocks = [{ type: "text", text: "Hello" }, { type: "html", html: "<script>" }];
  out = await api({ action: "approve", campaign_id: CID }, "asst");
  ok(out.ok === false && db.campaign.status === "draft", "an assistant can't approve");
  out = await api({ action: "approve", campaign_id: CID });
  ok(out.ok && db.campaign.status === "approved" && db.campaign.approved_by === "u-broker" && /Hello/.test(db.campaign.html) && db.campaign.blocks.length === 1, "approval stores the cleaned content and a snapshot");
  out = await api({ action: "approve", campaign_id: CID });
  ok(out.ok === false, "approving twice is refused");

  // ---------------------------------------------------------------- batch claiming
  reset(); process.env.RESEND_API_KEY = "re_test";
  for (let i = 0; i < 230; i++) {
    const cid = "c" + i;
    db.contacts[cid] = { id: cid, first_name: "P" + i, full_name: "P" + i + " X", marketing_status: i === 5 ? "unsubscribed" : "none", email_status: "unknown", company: { name: "Co", status: "prospect" } };
    db.recipients.push({ id: "r" + i, campaign_id: CID, contact_id: cid, email: "p" + i + "@x.com", token: "tok_" + i + "_abcdefghijklmnop", status: "queued" });
  }
  const sender = require(FN + "crm-campaign-send-background.js");
  calls = [];
  const [ra, rb] = await Promise.all([sender.processCampaign(CID, { pauseMs: 0 }), sender.processCampaign(CID, { pauseMs: 0 })]);
  const batches = calls.filter((c) => c.url === "https://api.resend.com/emails/batch").map((c) => JSON.parse(c.body));
  const allTo = [].concat.apply([], batches.map((b) => b.map((m) => m.to[0])));
  ok(batches.every((b) => b.length <= 100), "batches of at most 100");
  ok(allTo.length === 229 && new Set(allTo).size === 229, "two senders at once: everyone sent exactly once (" + allTo.length + ")");
  ok(allTo.indexOf("p5@x.com") < 0 && db.recipients.filter((r) => r.id === "r5")[0].status === "skipped", "someone who opted out after queueing is skipped");
  ok(db.campaign.status === "sent", "campaign marked sent when the queue is empty");
  ok(batches[0][0].headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" && batches[0][0].html.indexOf("tok_0_abcdefghijklmnop") >= 0, "each email carries its own token and one-click header");
  ok(calls.filter((c) => c.url === "https://api.resend.com/emails/batch").every((c) => c.headers["Idempotency-Key"]), "every batch has an idempotency key");
  calls = []; db.campaign.status = "sending";
  await sender.processCampaign(CID, { pauseMs: 0 });
  ok(!calls.some((c) => c.url.includes("api.resend.com/emails")), "a re-run sends nothing twice");
  // resumable: a busy Resend puts the batch back, the next run finishes it
  reset(); process.env.RESEND_API_KEY = "re_test";
  for (let i = 0; i < 150; i++) { db.contacts["c" + i] = { id: "c" + i, full_name: "P", marketing_status: "none", company: {} }; db.recipients.push({ id: "r" + i, campaign_id: CID, contact_id: "c" + i, email: "q" + i + "@x.com", token: "tok_" + i + "_abcdefghijklmnop", status: "queued" }); }
  db.resendFail = 1;
  const first = await sender.processCampaign(CID, { pauseMs: 0 });
  ok(first.stopped === "busy" && db.recipients.filter((r) => r.status === "queued").length === 150, "a rate-limited batch goes back to the queue");
  await sender.processCampaign(CID, { pauseMs: 0 });
  ok(db.recipients.filter((r) => r.status === "sent").length === 150 && db.campaign.status === "sent", "the next run finishes the job");
  // refuses to send when not ready
  reset(); delete process.env.RESEND_API_KEY;
  db.recipients.push({ id: "r1", campaign_id: CID, contact_id: null, email: "z@x.com", token: "tok_z_abcdefghijklmnop", status: "queued" });
  calls = [];
  const nr = await sender.processCampaign(CID, { pauseMs: 0 });
  ok(nr.stopped === "not ready" && !calls.some((c) => c.url.includes("api.resend.com")) && /RESEND_API_KEY/.test(db.campaign.last_error), "the sender refuses without RESEND_API_KEY");
  process.env.RESEND_API_KEY = "re_test"; db.settings.sending_domain = "";
  const nr2 = await sender.processCampaign(CID, { pauseMs: 0 });
  ok(nr2.stopped === "not ready", "the sender refuses without a sending domain");
  const bg = await sender.handler({ headers: {}, body: JSON.stringify({ campaign_id: CID }) });
  ok(bg.statusCode === 401, "the background sender refuses an unsigned call");
  const bg2 = await sender.handler({ headers: { "x-crm-internal": "forged" }, body: JSON.stringify({ campaign_id: CID }) });
  ok(bg2.statusCode === 401, "the background sender refuses a forged signature");
  const Mr = require(FN + "_email-render.js");
  const realSig = Mr.internalSig(Mr.linkSecret(), CID);
  const flipped = (realSig[0] === "A" ? "B" : "A") + realSig.slice(1);
  const bg3 = await sender.handler({ headers: { "x-crm-internal": flipped }, body: JSON.stringify({ campaign_id: CID }) });
  ok(bg3.statusCode === 401, "a same-length wrong signature is refused (constant-time compare)");
  const bg4 = await sender.handler({ headers: { "x-crm-internal": realSig }, body: JSON.stringify({ campaign_id: CID }) });
  ok(bg4.statusCode === 200, "the right signature is accepted");
  ok(Mr.safeEqual("abc", "abc") && !Mr.safeEqual("abc", "abd") && !Mr.safeEqual("abc", "abcd") && !Mr.safeEqual("", ""), "safeEqual: equal only for equal, non-empty values");

  // ---------------------------------------------------------------- unsubscribe
  reset();
  const un = require(FN + "crm-unsubscribe.js");
  calls = [];
  let u = await un.handler({ httpMethod: "POST", queryStringParameters: { t: "good-token-123456789" }, body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } });
  ok(u.statusCode === 200 && JSON.parse(u.body).ok && calls.some((c) => c.url.includes("rpc/crm_unsubscribe") && JSON.parse(c.body).p_token === "good-token-123456789"), "RFC 8058 one-click unsubscribe");
  u = await un.handler({ httpMethod: "POST", queryStringParameters: {}, body: JSON.stringify({ t: "good-token-123456789" }) });
  ok(JSON.parse(u.body).firm === "Havill & Co.", "page unsubscribe returns the firm name only");
  u = await un.handler({ httpMethod: "POST", queryStringParameters: {}, body: JSON.stringify({ t: "unknown-token-123456" }) });
  ok(JSON.parse(u.body).ok === false && u.body.indexOf("@") < 0, "an unknown token learns nothing");
  u = await un.handler({ httpMethod: "POST", queryStringParameters: {}, body: JSON.stringify({ t: "x'; drop" }) });
  ok(JSON.parse(u.body).ok === false, "a malformed token is refused");
  u = await un.handler({ httpMethod: "GET", queryStringParameters: { t: "good-token-123456789" } });
  ok(u.statusCode === 302 && u.headers.Location === "https://vantage.example.com/unsubscribe.html?t=good-token-123456789", "GET sends people to the unsubscribe page");
  db.tablesMissing = true;
  u = await un.handler({ httpMethod: "POST", queryStringParameters: { t: "good-token-123456789" }, body: "List-Unsubscribe=One-Click" });
  ok(u.statusCode === 200, "answers quietly when tables are missing");
  db.tablesMissing = false;
  // the database call fails: the page is told to try again; one-click still gets 200; the log has no token
  const errLog = [], origErr = console.error;
  console.error = (...a) => { errLog.push(a.map(String).join(" ")); };
  db.unsubFail = true;
  u = await un.handler({ httpMethod: "POST", queryStringParameters: {}, body: JSON.stringify({ t: "good-token-123456789" }) });
  const uj = JSON.parse(u.body);
  ok(uj.ok === false && uj.retry === true && /didn.t go through/.test(uj.error), "a failed page unsubscribe says to try again");
  u = await un.handler({ httpMethod: "POST", queryStringParameters: { t: "good-token-123456789" }, body: "List-Unsubscribe=One-Click" });
  ok(u.statusCode === 200 && JSON.parse(u.body).ok === true, "a failed one-click unsubscribe still answers 200");
  console.error = origErr;
  ok(errLog.length === 2 && errLog.every((l) => /unsubscribe failed/.test(l) && l.indexOf("good-token") < 0), "the failure is logged without the token");
  db.unsubFail = false;
  const unsubPage = require("fs").readFileSync(path.join(__dirname, "..", "site", "public", "unsubscribe.html"), "utf8");
  ok(/j\.retry/.test(unsubPage) && /Try again/.test(unsubPage), "the unsubscribe page offers Try again on a retry answer");

  // ---------------------------------------------------------------- webhook
  const wh = require(FN + "crm-resend-webhook.js");
  const secretRaw = crypto.randomBytes(24);
  process.env.RESEND_WEBHOOK_SECRET = "whsec_" + secretRaw.toString("base64");
  const sign = (id, ts, body) => "v1," + crypto.createHmac("sha256", secretRaw).update(id + "." + ts + "." + body).digest("base64");
  const now = Math.floor(Date.now() / 1000);
  const evBody = JSON.stringify({ type: "email.bounced", data: { email_id: "re_abc", bounce: { type: "Permanent" } } });
  calls = [];
  let w = await wh.handler({ httpMethod: "POST", headers: { "svix-id": "msg_1", "svix-timestamp": String(now), "svix-signature": "v1,bogus " + sign("msg_1", now, evBody) }, body: evBody });
  ok(w.statusCode === 200 && calls.some((c) => c.url.includes("rpc/crm_mail_event") && JSON.parse(c.body).p_kind === "bounce" && JSON.parse(c.body).p_resend_id === "re_abc"), "a signed bounce is recorded");
  w = await wh.handler({ httpMethod: "POST", headers: { "svix-id": "msg_1", "svix-timestamp": String(now), "svix-signature": sign("msg_1", now, evBody + " ") }, body: evBody });
  ok(w.statusCode === 401, "a wrong signature is refused");
  w = await wh.handler({ httpMethod: "POST", headers: { "svix-id": "msg_1", "svix-timestamp": String(now - 3600), "svix-signature": sign("msg_1", now - 3600, evBody) }, body: evBody });
  ok(w.statusCode === 401, "an old (replayed) event is refused");
  w = await wh.handler({ httpMethod: "POST", headers: {}, body: evBody });
  ok(w.statusCode === 401, "an unsigned event is refused");
  const soft = JSON.stringify({ type: "email.bounced", data: { email_id: "re_abc", bounce: { type: "Transient" } } });
  calls = [];
  w = await wh.handler({ httpMethod: "POST", headers: { "svix-id": "m2", "svix-timestamp": String(now), "svix-signature": sign("m2", now, soft) }, body: soft });
  ok(w.statusCode === 200 && !calls.some((c) => c.url.includes("crm_mail_event")), "a soft bounce doesn't suppress anyone");
  const saved = process.env.RESEND_WEBHOOK_SECRET; delete process.env.RESEND_WEBHOOK_SECRET;
  w = await wh.handler({ httpMethod: "POST", headers: { "svix-id": "msg_1", "svix-timestamp": String(now), "svix-signature": sign("msg_1", now, evBody) }, body: evBody });
  ok(w.statusCode === 401, "with no secret set every event is refused");
  process.env.RESEND_WEBHOOK_SECRET = saved;

  // ---------------------------------------------------------------- lease triggers
  const today = "2026-12-18";
  const cos = new Map([["co1", { id: "co1", role: "tenant", status: "prospect" }], ["co2", { id: "co2", role: "tenant", status: "active_client" }], ["co3", { id: "co3", role: "tenant", status: "prospect" }]]);
  const dm = (id, co, extra) => ({ contact: Object.assign({ id, company_id: co, work_email: id + "@x.com", is_lease_dm: true, marketing_status: "none" }, extra || {}), company: cos.get(co) });
  const byCo = new Map([["co1", [dm("d1", "co1"), dm("d1b", "co1")]], ["co2", [dm("d2", "co2")]], ["co3", [dm("d3", "co3", { marketing_status: "unsubscribed" })]]]);
  const ten = [
    { id: "t1", company_id: "co1", lease_expiration: "2028-12-01", sf_actual: 10000 },   // fires 2026-12-01 (24 mo)
    { id: "t1b", company_id: "co1", lease_expiration: "2029-06-01", sf_actual: 10000 },  // fires 2027-06-01: not yet
    { id: "t2", company_id: "co2", lease_expiration: "2028-06-01", sf_actual: 10000 },   // client: skip
    { id: "t3", company_id: "co3", lease_expiration: "2028-06-01", sf_actual: 10000 },   // DM unsubscribed
    { id: "t4", company_id: "co1", lease_expiration: "2028-06-01", sf_actual: 1000 },    // too small
    { id: "t5", company_id: "co1", lease_expiration: "2025-06-01", sf_actual: 10000 }    // already expired
  ];
  let lp = M.leasePlan({ tenancies: ten, companies: cos, contactsByCompany: byCo, monthsBefore: 24, minSf: 5000, today, horizonDays: 0, fired: new Set() });
  ok(lp.due.length === 1 && lp.due[0].tenancy.id === "t1" && lp.due[0].dedup_key === "tenancy:t1" && lp.due[0].person.contact.id === "d1", "fires once for the tenancy, to one decision maker");
  ok(lp.skipped["Decision maker can't be emailed"] === 1 && lp.skipped["Client or do not contact"] === 1, "skips are explained");
  lp = M.leasePlan({ tenancies: ten, companies: cos, contactsByCompany: byCo, monthsBefore: 24, minSf: 5000, today, horizonDays: 0, fired: new Set(["t1"]) });
  ok(lp.due.length === 0, "never fires twice for the same tenancy");
  lp = M.leasePlan({ tenancies: ten, companies: cos, contactsByCompany: byCo, monthsBefore: 24, minSf: 5000, today, horizonDays: 200, fired: new Set(["t1"]) });
  ok(lp.due.length === 1 && lp.due[0].tenancy.id === "t1b" && lp.due[0].due === "2027-06-01", "the 30-day preview looks ahead");

  // ---------------------------------------------------------------- nurture cadence
  const np = (id, extra) => ({ contact: { id, work_email: id + "@x.com" }, company: Object.assign({ status: "nurture" }, extra && extra.company), enrollment: extra && extra.enrollment || null });
  const hist = new Map([["recent", [{ created_at: "2026-11-18T10:00:00Z" }]], ["old", [{ created_at: "2026-09-01T10:00:00Z" }, { created_at: "2026-06-01T10:00:00Z" }]]]);
  const plan = M.nurturePlan({ people: [np("new"), np("recent"), np("old"), np("seq", { enrollment: { status: "active" } }), np("client", { company: { status: "active_client" } }), np("replied")],
    history: hist, everyDays: 91, templateIds: ["T1", "T2", "T3"], today, horizonDays: 0, stops: new Set(["replied"]) });
  const ids = plan.due.map((d) => d.person.contact.id).sort().join(",");
  ok(ids === "new,old", "due: never sent, or last sent 91+ days ago (got " + ids + ")");
  ok(plan.due.filter((d) => d.person.contact.id === "old")[0].template_id === "T3" && plan.due.filter((d) => d.person.contact.id === "new")[0].template_id === "T1", "templates rotate per person");
  ok(plan.skipped["In a sequence"] === 1 && plan.skipped["Became a client"] === 1 && plan.skipped["Replied"] === 1, "stops for sequences, clients and replies");
  ok(plan.due.filter((d) => d.person.contact.id === "old")[0].dedup_key === "old:n3", "one nurture email per round, never two");
  const p30 = M.nurturePlan({ people: [np("recent")], history: hist, everyDays: 30, templateIds: ["T1"], today, horizonDays: 30 });
  ok(p30.due.length === 1 && p30.due[0].due === "2026-12-18", "30-day preview includes people coming due");
  ok(M.automationHour(new Date("2026-12-18T17:30:00Z"), "America/Los_Angeles", 9) && !M.automationHour(new Date("2026-12-19T17:30:00Z"), "America/Los_Angeles", 9), "automations send weekday mornings only");

  // ---------------------------------------------------------------- newsletter figures
  const nl = require(FN + "crm-newsletter-draft-background.js");
  const facts = nl.buildFacts([
    { brokerage: "CoStar", market: "LA", product_type: "office", year: 2026, quarter: 3, vacancy_pct: 99 },
    { brokerage: "CBRE", market: "LA", product_type: "office", year: 2026, quarter: 3, vacancy_pct: 23.456, avg_asking_rate: 4.5, rate_period: "mo", rate_basis: "FSG" },
    { brokerage: "JLL", market: "LA", product_type: "office", year: 2026, quarter: 2, vacancy_pct: 20 }
  ], [
    { source: "manual", execution_date: "2026-10-01", face_rate: 50, term_months: 60, free_rent_months: 3 },
    { source: "manual", execution_date: "2026-09-01", face_rate: 54, term_months: 36 },
    { source: "manual", execution_date: "2026-08-01", face_rate: 52, notes: "from CoStar comp" },
    { source: "import", execution_date: "2026-08-01", face_rate: 90 },
    { source: "manual", execution_date: "2026-07-01", face_rate: 58, redaction: { exclude: true } },
    { source: "manual", execution_date: "2026-06-01", face_rate: 46 }
  ], today);
  ok(!facts.some((f) => f.value === "99.0%"), "CoStar-labelled reports are left out");
  ok(facts.some((f) => f.value === "23.5%") && !facts.some((f) => f.value === "20.0%"), "newest report per market only");
  ok(facts.some((f) => f.value === "$54.00/SF/yr" && /FSG/.test(f.label)), "monthly asking rents are shown per year");
  const avg = facts.filter((f) => f.kind === "comps" && /starting rent/.test(f.label))[0];
  ok(avg && avg.value === "$50.00/SF/yr" && /3 leases/.test(avg.label), "comps: manual only, no CoStar notes, no excluded, no imports (got " + (avg && avg.value) + ")");
  ok(!facts.some((f) => /free rent/.test(f.label)), "a comps average needs 3+ leases");
  const blocks = nl.newsletterBlocks({ title: "Dec", intro: "Hi", stats: [{ fact_id: facts[0].id, label: "Vacancy" }, { fact_id: "made-up", label: "Fake 12%" }], insight: "x", building_ids: ["b1", "nope"], signoff: "Reply" },
    facts, [{ id: "b1", name: "One", address: "1 St", photo: "https://p/x.jpg", rent: "$9" }], { name: "Bea", email: "bea@firm.com" });
  ok(blocks.filter((b) => b.type === "placeholder").length === 3 && !blocks.some((b) => b.type === "stats"), "unknown figure ids never appear; placeholders fill the gaps");
  ok(blocks.some((b) => b.type === "building" && b.name === "One" && !("rent" in b)), "featured building has no rent");
  const cands = nl.buildingCandidates({ buildings: [{ id: "w", name: "W", addr: "A", rent: "$5", suites: [["x", "y", "z", "$5"]], photos: [{ url: "https://p/1.jpg" }] }] });
  ok(JSON.stringify(cands).indexOf("$5") < 0, "the catalog offered to Claude carries no rents");
  // no Anthropic key: the draft fails politely, nothing is sent
  reset(); db.campaign.status = "draft"; db.campaign.kind = "newsletter"; calls = [];
  await nl.draft({ id: "u-broker", org_id: ORG }, { campaign_id: CID });
  ok(db.campaign.ai_status === "error" && /ANTHROPIC_API_KEY/.test(db.campaign.ai_error) && !calls.some((c) => c.url.includes("anthropic") || c.url.includes("resend")), "no key: draft says so, nothing is called");

  console.log(bad ? bad + " of " + n + " FAILED" : "all " + n + " passed");
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
