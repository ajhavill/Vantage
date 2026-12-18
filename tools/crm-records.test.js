// Vantage CRM — records tests: CSV parsing, column mapping, import plan (dedupe,
// never-blank, unsubscribed protection), renewal window, name keys, and the
// crm-enrich function against a stubbed fetch + stubbed _sb. Nothing leaves the machine.
// Run:  node tools/crm-records.test.js
"use strict";

const path = require("path");
const L = require("../site/public/assets/crm/records.js");

let passed = 0, failed = 0;
function ok(name, cond) { (cond ? passed++ : failed++); console.log("  " + (cond ? "PASS " : "FAIL ") + name); }
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  ok(name + (g === w ? "" : "  (got " + g + ", want " + w + ")"), g === w);
}

console.log("\n[1] name keys + domains");
eq("prospect_key parity", L.nameKey("Acme Staffing Group, LLC."), "acmestaffinggroupllc");
eq("empty", L.nameKey(null), "");
eq("domain from url", L.normDomain("https://www.Example.com/about?x=1"), "example.com");
eq("bare domain", L.normDomain("acme.io"), "acme.io");
eq("junk domain", L.normDomain("not a site"), "");
eq("free mail ignored", L.emailDomain("bob@gmail.com"), "");
eq("work mail domain", L.emailDomain("bob@acme.io"), "acme.io");
eq("split name", L.splitName("  Mary Ann  van Dyke "), { first: "Mary", last: "Ann van Dyke" });

console.log("\n[2] CSV parser");
let rows = L.parseCSV("\ufeffName,Email\r\nJane Doe,jane@acme.com\r\n");
eq("BOM stripped, CRLF", rows, [["Name", "Email"], ["Jane Doe", "jane@acme.com"]]);
rows = L.parseCSV('a,b,c\n"x, y","He said ""hi""","line1\nline2"\n');
eq("quoted comma, escaped quote, newline in quotes", rows[1], ["x, y", 'He said "hi"', "line1\nline2"]);
rows = L.parseCSV("a,b\n1,\n,2\n\n\n3,4");
eq("empty fields kept, blank lines dropped, no trailing newline", rows, [["a", "b"], ["1", ""], ["", "2"], ["3", "4"]]);
rows = L.parseCSV('a,b\n"",x\n');
eq("empty quoted field", rows[1], ["", "x"]);
rows = L.parseCSV("a\tb\n1\t2\n");
eq("tab-separated detected", rows, [["a", "b"], ["1", "2"]]);
rows = L.parseCSV("a;b\n1;2\n");
eq("semicolon-separated detected", rows, [["a", "b"], ["1", "2"]]);
rows = L.parseCSV('a,b\r"multi\r\nline",z\r');
eq("old-Mac CR line ends + CRLF in quotes", rows, [["a", "b"], ["multi\r\nline", "z"]]);
rows = L.parseCSV('name,note\nBob,5" monitor\n');
eq("stray quote mid-field is literal", rows[1], ["Bob", '5" monitor']);
eq("toCSV round trip", L.parseCSV(L.toCSV([["a,b", 'q"t', "x\ny"]])), [["a,b", 'q"t', "x\ny"]]);

console.log("\n[3] column auto-mapping");
let map = L.autoMap(["First Name", "Last Name", "E-mail Address", "Company Name", "Job Title", "Mobile Phone", "Business Phone", "Website", "LinkedIn Profile URL", "Tags", "Shoe size", "Fav color"],
  [{ key: "fav_color", label: "Fav color" }]);
eq("auto map", map, ["first_name", "last_name", "email", "company", "title", "mobile", "phone", "website", "linkedin", "tags", "", "custom:fav_color"]);
map = L.autoMap(["Email", "Work Email"], []);
eq("one column per field", map, ["email", ""]);
map = L.autoMap(["Name", "Organization"], []);
eq("full name + organization", map, ["full_name", "company"]);

console.log("\n[4] row -> record");
let rec = L.rowToRecord(["Jane", "Doe", " JANE@Acme.com ", "Acme", "VP Ops", "", "", "acme.com", "", "vip; LA |2026", "", "blue"],
  L.autoMap(["First Name", "Last Name", "Email", "Company", "Title", "Mobile", "Phone", "Website", "LinkedIn", "Tags", "x", "Fav color"], [{ key: "fav_color", label: "Fav color" }]));
eq("full name built", rec.full_name, "Jane Doe");
eq("email lower-cased + trimmed", rec.email, "jane@acme.com");
eq("tags split", rec.tags, ["vip", "LA", "2026"]);
eq("custom", rec.custom, { fav_color: "blue" });
rec = L.rowToRecord(["Bob Smith Jr"], ["full_name"]);
eq("full name split", [rec.first_name, rec.last_name], ["Bob", "Smith Jr"]);

console.log("\n[5] import plan: dedupe + merge");
const existing = {
  companies: [
    { id: "co1", name: "Acme, Inc.", domain: "acme.com", website: null, industry: "", hq_location: null, owner_id: "u1", tags: [] },
    { id: "co2", name: "Beta LLC", domain: null, website: "https://beta.io", industry: "Law", hq_location: "LA", owner_id: "u1", tags: [] }
  ],
  contacts: [
    { id: "p1", company_id: "co1", full_name: "Jane Doe", first_name: "Jane", last_name: "Doe", work_email: "jane@acme.com", title: "VP", direct_phone: "555-1111", mobile_phone: null, linkedin_url: null, location: null, notes: null, tags: ["old"], custom: {}, marketing_status: "none", owner_id: "u1" },
    { id: "p2", company_id: "co1", full_name: "Ann Out", work_email: "ann@acme.com", title: null, marketing_status: "unsubscribed", owner_id: "u1", tags: [] },
    { id: "p3", company_id: "co2", full_name: "Carl Nomail", work_email: null, title: "Partner", marketing_status: "none", owner_id: null, tags: [] },
    { id: "p4", company_id: "co2", full_name: "Bea Bounce", work_email: "bea@beta.io", marketing_status: "bounced", owner_id: "u1", tags: [] }
  ]
};
const csv = [
  "Name,Email,Company,Title,Phone,Mobile,Website,Tags",
  "Jane Doe,JANE@acme.com,ACME INC,,,555-2222,,newtag",      // 2: update by email, blank title/phone must not blank
  "Ann Out,ann@acme.com,Acme Inc,Director,,,,",               // 3: unsubscribed, subscribe consent ignored
  "Carl Nomail,,Beta LLC,,,,,",                               // 4: match by name in company, nothing new -> skip
  "New Person,new@gamma.com,Gamma Co,CEO,,,gamma.com,",       // 5: new person + new company
  "Dup Person,NEW@gamma.com,Gamma Co,,,,,",                   // 6: same email as row 5 -> skip
  "No Company,nocompany@gmail.com,,,,,,",                     // 7: no company -> skip
  "Domain Match,dm@acme.com,,,,,,",                           // 8: company from work email domain -> Acme
  "Bea Bounce,bea@beta.io,Beta LLC,,,,,",                     // 9: bounced: marketing left alone
  ",,Solo Company,,,,solo.com,",                               // 10: company only
  "Bad Email,not-an-email,Gamma Co,,,,,",                     // 11: email dropped, name used, new
  "Carl Nomail,carl@beta.io,Beta LLC,,,,,"                    // 12: same name+company as row 4 -> skip
].join("\n");
const parsed = L.parseCSV(csv);
const mapping = L.autoMap(parsed[0], []);
const records = parsed.slice(1).map((r) => L.rowToRecord(r, mapping));
const plan = L.planImport(records, existing, { consent: "subscribed", filename: "list.csv", now: "2026-12-18T00:00:00.000Z", owner_id: "u9", addTags: ["Import Dec"] });
const byRow = {}; plan.items.forEach((it) => { byRow[it.row] = it; });
eq("row 2 update", byRow[2].action, "update");
eq("row 2 matched p1", byRow[2].contactId, "p1");
ok("row 2 never blanks title/phone", !("title" in byRow[2].patch) && !("direct_phone" in byRow[2].patch));
eq("row 2 fills mobile", byRow[2].patch.mobile_phone, "555-2222");
eq("row 2 tags merged", byRow[2].patch.tags, ["old", "newtag", "Import Dec"]);
eq("row 2 subscribed with source", [byRow[2].patch.marketing_status, byRow[2].patch.consent_source], ["subscribed", "csv:list.csv"]);
ok("row 2 owner kept (has one)", !("owner_id" in byRow[2].patch));
eq("row 3 update (title)", byRow[3].action, "update");
ok("row 3 stays unsubscribed", !("marketing_status" in byRow[3].patch) && byRow[3].reasons.join().indexOf("kept unsubscribed") >= 0);
eq("row 4 matched by name in company; fills only empty fields", [byRow[4].action, byRow[4].contactId, byRow[4].patch], ["update", "p3", { first_name: "Carl", last_name: "Nomail", tags: ["Import Dec"], owner_id: "u9" }]);
eq("row 5 new", byRow[5].action, "new");
eq("row 5 new company key", byRow[5].companyKey, "gammaco");
eq("row 5 insert", [byRow[5].insert.work_email, byRow[5].insert.marketing_status, byRow[5].insert.owner_id], ["new@gamma.com", "subscribed", "u9"]);
ok("row 5 new company planned with domain", plan.newCompanies.gammaco && plan.newCompanies.gammaco.domain === "gamma.com");
eq("row 6 duplicate in file", byRow[6].action, "skip");
ok("row 6 reason names row 5", byRow[6].reasons.join().indexOf("row 5") >= 0);
eq("row 7 no company", byRow[7].action, "skip");
eq("row 8 company from email domain", [byRow[8].action, byRow[8].companyId], ["new", "co1"]);
ok("row 9 bounced: marketing left alone", byRow[9].action === "update" && !("marketing_status" in byRow[9].patch) && byRow[9].reasons.join().indexOf("bounced") >= 0);
eq("row 10 company only", byRow[10].action, "company");
ok("row 10 new company", !!plan.newCompanies.solocompany);
eq("row 11 bad email dropped", [byRow[11].action, byRow[11].insert.work_email, byRow[11].insert.full_name], ["new", undefined, "Bad Email"]);
eq("row 12 same name same company as row 4", byRow[12].action, "skip");
ok("existing company fill-in (Acme industry stays empty, no patch with blanks)", !plan.companyPatches.co1 || !("industry" in plan.companyPatches.co1));
eq("counts", [plan.counts["new"], plan.counts.update, plan.counts.company, plan.counts.newCompanies], [3, 4, 1, 2]);

console.log("\n[6] import plan: owner fill + 'none' consent + identity fields");
const plan2 = L.planImport([L.rowToRecord(["Carl Nomail", "carl@beta.io", "Beta LLC", "Senior Partner"], ["full_name", "email", "company", "title"])], existing,
  { consent: "none", filename: "x.csv", owner_id: "u9" });
const it2 = plan2.items[0];
eq("matched by name in company", it2.contactId, "p3");
eq("fills empty email + owner, updates title", [it2.patch.work_email, it2.patch.owner_id, it2.patch.title], ["carl@beta.io", "u9", "Senior Partner"]);
ok("consent none leaves marketing alone", !("marketing_status" in it2.patch));
const plan3 = L.planImport([L.rowToRecord(["Janet Doe", "jane@acme.com", "Acme"], ["full_name", "email", "company"])], existing, { consent: "subscribed" });
ok("name is identity: not renamed on email match", !("full_name" in (plan3.items[0].patch || {})));
const plan4 = L.planImport([L.rowToRecord(["Jane Doe", "", "Acme, Inc."], ["full_name", "email", "company"])], existing, { consent: "subscribed" });
eq("existing email used for consent when CSV has none", plan4.items[0].patch && plan4.items[0].patch.marketing_status, "subscribed");

console.log("\n[7] consent rules");
eq("complained stays", L.consentPatch({ marketing_status: "complained" }, "subscribed", true, "f", "t").patch, {});
eq("no email no subscribe", L.consentPatch(null, "subscribed", false, "f", "t").patch, {});
eq("new subscribe", L.consentPatch(null, "subscribed", true, "f.csv", "T").patch, { marketing_status: "subscribed", consent_source: "csv:f.csv", consent_at: "T" });
eq("already subscribed keeps original source", L.consentPatch({ marketing_status: "subscribed" }, "subscribed", true, "f", "t").patch, {});

console.log("\n[8] merge never overwrites with empty");
const fields = [{ col: "title", rec: "title" }, { col: "work_email", rec: "email", identity: true }];
eq("empty incoming ignored", L.mergePatch({ title: "VP" }, { title: "" }, fields), {});
eq("new value replaces", L.mergePatch({ title: "VP" }, { title: "SVP" }, fields), { title: "SVP" });
eq("identity only fills", L.mergePatch({ work_email: "a@x.com" }, { email: "b@x.com" }, fields), {});
eq("identity fills empty", L.mergePatch({ work_email: null }, { email: "b@x.com" }, fields), { work_email: "b@x.com" });

console.log("\n[9] renewal window");
const rules = [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }];
eq("25k SF 30 months: in", [L.renewalWindow(25000, 30, rules).state, L.renewalWindow(25000, 30, rules).months], ["in", 36]);
eq("8k SF 30 months: before by 6", [L.renewalWindow(8000, 30, rules).state, L.renewalWindow(8000, 30, rules).until], ["before", 6]);
eq("3k SF 18 months: in (edge)", L.renewalWindow(3000, 18, rules).state, "in");
eq("unknown SF uses smallest rule", L.renewalWindow(null, 20, rules).months, 18);
eq("expired", L.renewalWindow(9000, -2, rules).state, "expired");
eq("no date", L.renewalWindow(9000, null, rules).state, "unknown");
eq("default rules when settings missing", L.renewalWindow(5000, 10, null).months, 24);
ok("label mentions size band", L.renewalWindow(3000, 10, rules).label.indexOf("under 5,000 SF") >= 0);
eq("months label", [L.monthsLabel(-1), L.monthsLabel(0), L.monthsLabel(7)], ["ended", "this month", "7 mo left"]);

/* ---------------------------------------------------------------- crm-enrich */
async function enrichTests() {
  console.log("\n[10] crm-enrich (stubbed Supabase + Lusha)");
  const FN = path.join(__dirname, "../site/netlify/functions/");
  const sbPath = require.resolve(FN + "_sb.js"), fnPath = require.resolve(FN + "crm-enrich.js");
  const CONTACT = "11111111-1111-1111-1111-111111111111";
  let contact, writes, touches, lushaCalls, lushaReply, profile;
  const fakeSb = {
    configured: () => true,
    isUuid: (v) => /^[0-9a-f-]{36}$/i.test(String(v || "")),
    brokerFromToken: async (t) => (t === "good" ? Object.assign({ id: "u1" }, profile) : null),
    rest: async (p, o) => {
      o = o || {};
      if (p.indexOf("prospect_contacts?") === 0 && (!o.method || o.method === "GET")) {
        const orgOk = p.indexOf("org_id=eq.org1") >= 0;
        return { ok: true, status: 200, data: orgOk && contact ? [contact] : [] };
      }
      if (p.indexOf("prospect_contacts?") === 0 && o.method === "PATCH") { writes.push(JSON.parse(o.body)); return { ok: true, status: 204, data: null }; }
      if (p === "prospect_touches") { touches.push(JSON.parse(o.body)); return { ok: true, status: 201, data: null }; }
      return { ok: false, status: 500, data: null };
    }
  };
  const realSb = require.cache[sbPath];
  delete require.cache[fnPath];
  require.cache[sbPath] = { id: sbPath, filename: sbPath, loaded: true, exports: fakeSb };
  const fn = require(fnPath);
  const savedFetch = globalThis.fetch, savedKey = process.env.LUSHA_API_KEY;
  globalThis.fetch = async (url, init) => {
    if (String(url).indexOf("https://api.lusha.com/") !== 0) throw new Error("unexpected network call " + url);
    lushaCalls.push({ url: String(url), headers: init && init.headers });
    return { ok: lushaReply.status < 300, status: lushaReply.status, json: async () => lushaReply.body };
  };
  const call = (b, hdr) => fn.handler({ httpMethod: "POST", headers: hdr || { authorization: "Bearer good" }, body: JSON.stringify(b) });
  const reset = () => {
    profile = { org_id: "org1", role: "broker" };
    contact = { id: CONTACT, company_id: "c1", full_name: "Jane Doe", first_name: "Jane", last_name: "Doe", work_email: "jane@acme.com", direct_phone: null, mobile_phone: null, linkedin_url: null,
      company: { name: "Acme", domain: null, website: "https://www.acme.com/x" } };
    writes = []; touches = []; lushaCalls = [];
    lushaReply = { status: 200, body: { contact: { isCreditCharged: true, data: {
      emailAddresses: [{ email: "Personal@gmail.com", emailType: "personal" }, { email: "JANE.D@acme.com", emailType: "work" }],
      phoneNumbers: [{ internationalNumber: "+1 310 555 0100", phoneType: "mobile", doNotCall: false }, { internationalNumber: "+1 310 555 0199", phoneType: "direct", doNotCall: true }],
      socialLinks: { linkedin: "https://linkedin.com/in/janedoe" } } } } };
  };
  try {
    reset();
    delete process.env.LUSHA_API_KEY;
    let r = await call({ contact_id: CONTACT }); let j = JSON.parse(r.body);
    ok("missing key -> clear error, no Lusha call", j.ok === false && /LUSHA_API_KEY/.test(j.error) && lushaCalls.length === 0);
    process.env.LUSHA_API_KEY = "test-key-not-real";

    r = await call({ contact_id: CONTACT }, {}); eq("no token -> 401", r.statusCode, 401);
    r = await call({ contact_id: "nope" }); eq("bad id -> 400", r.statusCode, 400);
    profile = { org_id: "org2", role: "broker" };
    r = await call({ contact_id: CONTACT }); eq("other firm's contact -> 404", r.statusCode, 404);
    ok("no Lusha call for other firm", lushaCalls.length === 0);

    reset();
    r = await call({ contact_id: CONTACT }); j = JSON.parse(r.body);
    eq("ok", j.ok, true);
    ok("lookup by name + domain from website", lushaCalls.length === 1 && /firstName=Jane/.test(lushaCalls[0].url) && /lastName=Doe/.test(lushaCalls[0].url) && /companyDomain=acme\.com/.test(lushaCalls[0].url));
    ok("api key sent as header, not in url", lushaCalls[0].headers.api_key === "test-key-not-real" && lushaCalls[0].url.indexOf("test-key") < 0);
    eq("writes only empty fields; DNC number skipped", writes[0], { mobile_phone: "+1 310 555 0100", linkedin_url: "https://linkedin.com/in/janedoe" });
    ok("existing email not overwritten", !("work_email" in writes[0]));
    eq("saved labels", j.saved, ["mobile", "LinkedIn"]);
    ok("system touch logged", touches.length === 1 && touches[0].touch_type === "system" && /Looked up in Lusha/.test(touches[0].notes) && touches[0].contact_id === CONTACT && touches[0].org_id === "org1");
    ok("response doesn't echo the key", r.body.indexOf("test-key") < 0);

    reset();
    contact.mobile_phone = "1"; contact.direct_phone = "2"; contact.linkedin_url = "x";
    r = await call({ contact_id: CONTACT }); j = JSON.parse(r.body);
    ok("everything filled -> no credit spent", lushaCalls.length === 0 && j.ok === true && /No credit/.test(j.message));

    reset();
    lushaReply = { status: 404, body: {} };
    r = await call({ contact_id: CONTACT }); j = JSON.parse(r.body);
    ok("not found -> ok + message, nothing written", j.ok === true && writes.length === 0 && /didn't find/.test(j.message));

    reset();
    lushaReply = { status: 402, body: { message: "no credits" } };
    r = await call({ contact_id: CONTACT }); j = JSON.parse(r.body);
    ok("out of credits -> plain error", j.ok === false && /out of credits/.test(j.error) && writes.length === 0);

    reset();
    contact.first_name = null; contact.last_name = null; contact.full_name = "Cher"; contact.company = { name: "Acme" };
    r = await call({ contact_id: CONTACT }); j = JSON.parse(r.body);
    ok("single name, no LinkedIn -> refuses before spending", j.ok === false && lushaCalls.length === 0);

    reset();
    contact.linkedin_url = null; contact.company = { name: "Acme Co", domain: null, website: null };
    lushaReply = { status: 200, body: { emails: [{ email: "j@acme.co", type: "work" }], phones: [{ number: "+1 555", type: "work" }] } };
    r = await call({ contact_id: CONTACT }); j = JSON.parse(r.body);
    ok("falls back to companyName", /companyName=Acme\+Co/.test(lushaCalls[0].url));
    eq("flat response shape parsed", writes[0], { direct_phone: "+1 555" });

    eq("parse: all phones DNC", fn._parseLusha({ contact: { data: { phoneNumbers: [{ internationalNumber: "1", phoneType: "mobile", doNotCall: true }] } } }).dncOnly, true);
    eq("emptyOnly", fn._emptyOnly({ work_email: "a", mobile_phone: " " }, { work_email: "b", mobile_phone: "c" }), { mobile_phone: "c" });
    eq("GET refused", (await fn.handler({ httpMethod: "GET", headers: {} })).statusCode, 405);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.LUSHA_API_KEY; else process.env.LUSHA_API_KEY = savedKey;
    if (realSb) require.cache[sbPath] = realSb; else delete require.cache[sbPath];
    delete require.cache[fnPath];
  }
}

enrichTests().then(() => {
  console.log("\n" + (failed ? "✗ " : "✓ ") + passed + " passed, " + failed + " failed\n");
  process.exit(failed ? 1 : 0);
}, (e) => { console.error(e); process.exit(1); });
