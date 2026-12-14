// Tests for the BD cadence engine's pure logic (_bd.js). Run: node tools/bd-test.js
//
// Since the program builder, the cadence is DATA (bd_templates rows -> stepsFrom)
// rather than a hardcoded plan, so these cover both the default program and
// arbitrary builder-authored programs (added/removed/reordered/retitled steps).
"use strict";
const bd = require("../site/netlify/functions/_bd.js");

let n = 0, failed = 0;
function ok(cond, name) {
  n++;
  if (cond) { console.log("  ok " + n + " — " + name); }
  else { failed++; console.error("FAIL " + n + " — " + name); }
}
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name + " (got " + JSON.stringify(a) + ")"); }

const TODAY = new Date("2026-07-24T00:00:00Z");
const DEF = bd.DEFAULT_STEPS;

/* ---------- default program integrity ---------- */
ok(DEF.length === 8, "default program has 8 steps");
eq(DEF.filter((s) => s.type === "call").length, 2, "default program makes exactly two cold calls");
eq(DEF.map((s) => s.day_offset), [1, 9, 15, 28, 35, 41, 48, 61], "default day offsets are the D1..D61 schedule");
eq(DEF.map((s) => s.type),
   ["mail", "call", "email", "email", "mail", "call", "email", "email"],
   "default touch sequence matches the v2 program");
eq(DEF.map((s) => s.pos), [1, 2, 3, 4, 5, 6, 7, 8], "default steps are positioned 1..8");

/* ---------- stepsFrom (builder rows -> engine steps) ---------- */
let steps = bd.stepsFrom([
  { step: 2, day_offset: 10, touch_type: "call", label: "Ring them", body: "call script" },
  { step: 1, day_offset: 1, touch_type: "mail", label: "Brochure", body: "mail it" },
  { step: 3, day_offset: 30, touch_type: "email", label: "Ask", subject: "Coffee?", body: "hi" }
]);
eq(steps.map((s) => s.label), ["Brochure", "Ring them", "Ask"], "rows sort by day_offset, not row order");
eq(steps.map((s) => s.pos), [1, 2, 3], "positions renumber after sorting");
eq(steps[2].subject, "Coffee?", "subject carried through");
// no rows = no program: nothing is drafted (the default program's "body" is just
// its label, which must never be mailed to a prospect)
eq(bd.stepsFrom([]).length, 0, "no rows means no program, not the default one");
eq(bd.stepsFrom(null).length, 0, "null rows means no program");
eq(bd.planProspectTouches([{ id: "e0", status: "active", step: 0, next_touch_date: "2026-07-01", contact: { work_email: "a@x.com" } }], [], new Date("2026-07-24T00:00:00Z")),
  { rows: [], skipped: [{ id: "e0", why: "the program has no steps" }], complete: [] }, "an empty program drafts nothing and closes nobody out");
eq(bd.planTouches([{ id: "h0", properties: { email: "a@x.com", next_touch_date: "2026-07-01" } }], [], new Date("2026-07-24T00:00:00Z")).rows.length, 0, "an empty program drafts nothing from HubSpot either");
// a blank email step ("+ Add step" left as is) is not a step yet
steps = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "Letter", body: "" },
  { step: 2, day_offset: 8, touch_type: "email", label: "New step", body: "" },
  { step: 3, day_offset: 9, touch_type: "email", label: "Blank-ish", body: "   " },
  { step: 4, day_offset: 15, touch_type: "email", label: "Real", subject: "Hi", body: "hello" }
]);
eq(steps.map((s) => s.label), ["Letter", "Real"], "email steps with no body are left out; calls and letters keep their label as instructions");
eq(bd.stepsFrom([{ step: 1, day_offset: 1, touch_type: "mail", label: "Brochure", body: "x", asset: { file_path: "org/brochure.pdf" } }])[0].attachment_path,
  "org/brochure.pdf", "collateral picked in the builder (asset_id) rides onto the step");
ok(bd.isPlaceholderEmail({ body: "", step_label: "Step 1/2 — Hi" }), "an empty email body is a placeholder");
ok(bd.isPlaceholderEmail({ body: "Email #1 — submarket snapshot", step_label: "Step 3/8 — Email #1 — submarket snapshot" }), "a body that is just the step's label is a placeholder");
ok(!bd.isPlaceholderEmail({ body: "Hi Pat, ...", step_label: "Step 3/8 — Email #1" }), "a written email is not a placeholder");

// rows missing day_offset (legacy) sort after dated rows, by step
steps = bd.stepsFrom([
  { step: 9, touch_type: "email", label: "Legacy late", body: "x" },
  { step: 1, day_offset: 5, touch_type: "mail", label: "Dated", body: "y" }
]);
eq(steps.map((s) => s.label), ["Dated", "Legacy late"], "undated legacy rows sort last");
ok(steps[1].day_offset > steps[0].day_offset, "undated row gets a synthesized later day");

// unknown touch type falls back to email rather than breaking the engine
steps = bd.stepsFrom([{ step: 1, day_offset: 1, touch_type: "carrier-pigeon", label: "?", body: "b" }]);
eq(steps[0].type, "email", "unknown touch type degrades to email");

/* ---------- isPaused ---------- */
ok(!bd.isPaused(""), "empty status runs");
ok(!bd.isPaused("Not started"), "'Not started' runs");
ok(!bd.isPaused("Active in program"), "'Active in program' runs");
ok(bd.isPaused("None"), "'None' (not marketed) is excluded");
ok(bd.isPaused("Contact responded - Positive"), "responded+ pauses");
ok(bd.isPaused("Contact responded - Negative"), "responded- pauses");
ok(bd.isPaused("Meeting set"), "meeting set pauses");
ok(bd.isPaused("Meeting held"), "meeting held pauses");
ok(bd.isPaused("Converted to client"), "converted pauses");
ok(bd.isPaused("Contact never responded"), "never-responded (finished) pauses");
ok(bd.isPaused("contact_responded_positive"), "internal snake_case values pause too");

/* ---------- mergeTemplate ---------- */
eq(bd.mergeTemplate("Hi {{first_name}}, re {{company}}.", { first_name: "Dana", company: "Acme" }),
   "Hi Dana, re Acme.", "merge fills fields");
eq(bd.mergeTemplate("Hi {{ first_name }}!", { first_name: "Dana" }), "Hi Dana!", "merge tolerates spaces");
eq(bd.mergeTemplate("{{unknown_field}}ok", {}), "ok", "unknown fields render empty, never literal braces");

/* ---------- planTouches ---------- */
function contact(id, props) { return { id: id, properties: props }; }

// due contact, 2 steps done -> position 3 drafted from the program
let r = bd.planTouches([contact("101", {
  firstname: "Dana", lastname: "Lee", email: "dana@acme.com", company: "Acme",
  marketing_program_status: "Active in program", marketing_program_step: "2", next_touch_date: "2026-07-24"
})], bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "Brochure", body: "mail" },
  { step: 2, day_offset: 9, touch_type: "call", label: "Call", body: "ring" },
  { step: 3, day_offset: 15, touch_type: "email", label: "Snapshot", subject: "Snapshot for {{company}}", body: "Hi {{first_name}} — numbers attached.", attachment_path: "org/brochure.pdf" }
]), TODAY);
ok(r.rows.length === 1, "due contact drafts one touch");
eq(r.rows[0].step, 3, "drafts the next undone position");
eq(r.rows[0].touch_type, "email", "uses that step's touch type");
eq(r.rows[0].subject, "Snapshot for Acme", "template subject merged");
ok(r.rows[0].body.indexOf("Hi Dana") === 0, "template body merged");
eq(r.rows[0].step_label, "Step 3/3 — Snapshot", "label shows position/total + the builder title");
eq(r.rows[0].attachment_path, "org/brochure.pdf", "step attachment rides onto the queue row");
eq(r.rows[0].dedup_key, "101|3|2026-07-24", "dedup key = contact|position|due");
eq(r.rows[0].contact_name, "Dana Lee", "contact name assembled");

// overdue counts as due; future does not
r = bd.planTouches([
  contact("1", { email: "a@x.com", next_touch_date: "2026-07-01", marketing_program_step: "0" }),
  contact("2", { email: "b@x.com", next_touch_date: "2026-07-25", marketing_program_step: "0" })
], DEF, TODAY);
ok(r.rows.length === 1 && r.rows[0].hs_contact_id === "1", "overdue drafts, future waits");
ok(r.skipped.some((s) => s.id === "2" && s.why === "not due"), "future contact reported as not due");

// no next_touch_date -> skipped
r = bd.planTouches([contact("3", { email: "c@x.com", marketing_program_step: "1" })], DEF, TODAY);
ok(r.rows.length === 0, "no date, no touch");

// paused states skipped
r = bd.planTouches([contact("4", { email: "d@x.com", next_touch_date: "2026-07-24", marketing_program_status: "Meeting set" })], DEF, TODAY);
ok(r.rows.length === 0 && /paused/.test(r.skipped[0].why), "paused contact skipped");

// finished program skipped — and honors a SHORTER builder program
r = bd.planTouches([contact("5", { email: "e@x.com", next_touch_date: "2026-07-24", marketing_program_step: "8" })], DEF, TODAY);
ok(r.rows.length === 0 && r.skipped[0].why === "program complete", "step 8 of 8 = complete");
let three = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "A", body: "a" },
  { step: 2, day_offset: 8, touch_type: "call", label: "B", body: "b" },
  { step: 3, day_offset: 15, touch_type: "email", label: "C", body: "c" }
]);
r = bd.planTouches([contact("5b", { email: "e@x.com", next_touch_date: "2026-07-24", marketing_program_step: "3" })], three, TODAY);
ok(r.rows.length === 0 && r.skipped[0].why === "program complete", "shortened program completes at its own last step");

// do-not flags follow the step's type wherever it now sits
r = bd.planTouches([contact("6", { email: "f@x.com", next_touch_date: "2026-07-24", marketing_program_step: "0", do_not_mail: "true" })], DEF, TODAY);
ok(r.rows.length === 0 && r.skipped[0].why === "do_not_mail", "do_not_mail blocks a mail step");
r = bd.planTouches([contact("7", { email: "g@x.com", next_touch_date: "2026-07-24", marketing_program_step: "1", do_not_call_vantage: "true" })], DEF, TODAY);
ok(r.rows.length === 0 && r.skipped[0].why === "do_not_call", "do_not_call blocks a call step");

// blank step starts at position 1
r = bd.planTouches([contact("8", { firstname: "Sam", email: "h@x.com", next_touch_date: "2026-07-20" })], DEF, TODAY);
ok(r.rows.length === 1 && r.rows[0].step === 1 && r.rows[0].touch_type === "mail" && r.rows[0].body.length > 0,
   "blank step starts at position 1 (mail) with a body");
ok(r.rows[0].subject === null, "non-email touches carry no subject");

// a builder program whose FIRST step is an email drafts an email first
let emailFirst = bd.stepsFrom([{ step: 1, day_offset: 1, touch_type: "email", label: "Opener", subject: "Hi", body: "hello" }]);
r = bd.planTouches([contact("9", { email: "i@x.com", next_touch_date: "2026-07-24" })], emailFirst, TODAY);
eq(r.rows[0].touch_type, "email", "reordered program drafts the new first step's type");
eq(r.rows[0].step_label, "Step 1/1 — Opener", "single-step program labels 1/1");

/* ---------- advance ---------- */
let a = bd.advance(1, DEF, TODAY);
eq(a.next_touch_date, "2026-08-03", "default: after step 1 (D1), next touch in 8 days (D9) — a Saturday, so Monday");
eq(a.next_touch_type, "Call", "default step 2 is a Call");
ok(!a.done, "not done after step 1");
a = bd.advance(7, DEF, TODAY);
eq(a.next_touch_type, "Email", "default step 8 is an Email");
eq(a.next_touch_date, "2026-08-06", "after step 7, breakup email in 13 days");
a = bd.advance(8, DEF, TODAY);
ok(a.done && a.next_touch_date === null, "default step 8 finishes the program");
a = bd.advance("junk", DEF, TODAY);
ok(!a.done && a.step === 1, "garbage position treated as 1, engine keeps moving");

// builder-authored gaps drive the schedule
let custom = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "A", body: "a" },
  { step: 2, day_offset: 4, touch_type: "email", label: "B", body: "b" },
  { step: 3, day_offset: 34, touch_type: "call", label: "C", body: "c" }
]);
a = bd.advance(1, custom, TODAY);
eq(a.next_touch_date, "2026-07-27", "custom 3-day gap respected");
eq(a.next_touch_type, "Email", "custom next type respected");
a = bd.advance(2, custom, TODAY);
eq(a.next_touch_date, "2026-08-24", "custom 30-day gap respected (Sunday rolls to Monday)");
a = bd.advance(3, custom, TODAY);
ok(a.done, "custom program finishes at its own last step");

// same-day steps can't produce a zero/negative gap (would re-draft forever)
let sameDay = bd.stepsFrom([
  { step: 1, day_offset: 5, touch_type: "email", label: "A", body: "a" },
  { step: 2, day_offset: 5, touch_type: "call", label: "B", body: "b" }
]);
a = bd.advance(1, sameDay, TODAY);
eq(a.next_touch_date, "2026-07-27", "same-day steps still advance at least one day (Saturday rolls to Monday)");
eq(bd.advance(1, sameDay, new Date("2026-07-22T00:00:00Z")).next_touch_date, "2026-07-23", "a weekday next touch is left alone");

// steps arg omitted entirely -> default program (back-compat safety)
a = bd.advance(1, null, TODAY);
eq(a.next_touch_date, "2026-08-03", "null steps falls back to the default program");

/* ---------- prospect roster (prospect_enrollments -> queue rows) ---------- */
const P_STEPS = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "Letter", body: "Letter to {{first_name}} at {{company}}, {{building}} Suite {{suite}}" },
  { step: 2, day_offset: 8, touch_type: "call", label: "Call", body: "Call {{first_name}}" },
  { step: 3, day_offset: 15, touch_type: "email", label: "Email", subject: "{{company}} in {{submarket}}", body: "Hi {{first_name}}" }
]);
function enr(over) {
  return Object.assign({
    id: "e1", contact_id: "c1", company_id: "co1", tenancy_id: "t1", status: "active", step: 0, next_touch_date: "2026-07-24",
    contact: { full_name: "Pat Example", first_name: "Pat", last_name: "Example", work_email: "pat@example.com", mobile_phone: "555-0100", do_not_call: false, do_not_mail: false },
    company: { name: "Acme Staffing Group", status: "prospect" },
    tenancy: { suite: "400", building: { address: "100 Main St", city: "Springfield", submarket: "Downtown" } }
  }, over || {});
}

let pp = bd.planProspectTouches([enr()], P_STEPS, TODAY);
ok(pp.rows.length === 1 && pp.rows[0].touch_type === "mail", "a new enrollment drafts step 1");
eq(pp.rows[0].body, "Letter to Pat at Acme Staffing Group, 100 Main St Suite 400", "prospect merge fields fill from contact, company and building");
ok(pp.rows[0].enrollment_id === "e1" && pp.rows[0].prospect_contact_id === "c1" && pp.rows[0].hs_contact_id === null, "row points at the enrollment, not HubSpot");
eq(pp.rows[0].dedup_key, "p:c1|1|2026-07-24|d1.0", "prospect dedup key is namespaced away from HubSpot ids and carries the step's day");
eq(pp.rows[0].step_label, "Step 1/3 — Letter", "step label counts against the program length");

pp = bd.planProspectTouches([enr({ next_touch_date: "2026-07-25" })], P_STEPS, TODAY);
ok(pp.rows.length === 0 && pp.skipped[0].why === "not due", "a future start date is not drafted yet");

pp = bd.planProspectTouches([enr({ status: "responded" })], P_STEPS, TODAY);
ok(pp.rows.length === 0 && /not active/.test(pp.skipped[0].why), "anyone who is not active is left alone");

pp = bd.planProspectTouches([enr({ company: { name: "Acme Staffing Group", status: "do_not_contact" } })], P_STEPS, TODAY);
ok(pp.rows.length === 0, "a do-not-contact company never gets a touch");

// step 1 done; the call can't be made -> the engine passes over it to the email
pp = bd.planProspectTouches([enr({ step: 1, contact: { full_name: "Pat Example", first_name: "Pat", work_email: "pat@example.com", do_not_call: true, mobile_phone: "555-0100" } })], P_STEPS, TODAY);
ok(pp.rows.length === 0, "do-not-call: the email waits for its own day rather than taking the call's");
pp = bd.planProspectTouches([enr({ step: 1, next_touch_date: "2026-07-17", contact: { full_name: "Pat Example", first_name: "Pat", work_email: "pat@example.com", do_not_call: true, mobile_phone: "555-0100" } })], P_STEPS, TODAY);
ok(pp.rows.length === 1 && pp.rows[0].touch_type === "email" && pp.rows[0].step === 3, "do-not-call passes over the call to the next deliverable step");
eq(pp.rows[0].subject, "Acme Staffing Group in Downtown", "email subject is merged");

pp = bd.planProspectTouches([enr({ step: 1, contact: { full_name: "Pat Example" } })], P_STEPS, TODAY);
ok(pp.rows.length === 0 && pp.complete[0] === "e1", "no phone and no email after the letter -> nothing left, enrollment closes");

pp = bd.planProspectTouches([enr({ step: 3 })], P_STEPS, TODAY);
ok(pp.rows.length === 0 && pp.complete.length === 1, "a finished program closes instead of drafting");

pp = bd.planProspectTouches([enr({ contact: { full_name: "Pat Example", do_not_mail: true, work_email: "pat@example.com" } })], P_STEPS, TODAY);
ok(pp.rows[0].touch_type === "email", "do-not-mail with no phone starts at the email");

eq(bd.stepBlocked({ type: "email" }, {}), "no email on file", "stepBlocked names the reason");
eq(bd.stepBlocked({ type: "mail" }, {}), null, "mail needs nothing beyond not being opted out");

/* ---------- builder edits while people are mid-sequence ---------- */
// The last completed touch's calendar tag, not its position, says where they stand.
const before = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "Letter", body: "l" },
  { step: 2, day_offset: 9, touch_type: "call", label: "Call", body: "c" },
  { step: 3, day_offset: 15, touch_type: "email", label: "Email 1", subject: "s", body: "e1" },
  { step: 4, day_offset: 28, touch_type: "email", label: "Email 2", subject: "s", body: "e2" }
]);
pp = bd.planProspectTouches([enr({ step: 2, next_touch_date: "2026-07-01" })], before, TODAY);
const k2 = pp.rows[0].dedup_key;   // Email 1 drafted at position 3
eq(k2.split("|").pop(), "d15.0", "a drafted touch is tagged with its day");
const added = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "Letter", body: "l" },
  { step: 9, day_offset: 5, touch_type: "email", label: "New early email", subject: "s", body: "n" },
  { step: 2, day_offset: 9, touch_type: "call", label: "Call", body: "c" },
  { step: 3, day_offset: 15, touch_type: "email", label: "Email 1", subject: "s", body: "e1" },
  { step: 4, day_offset: 28, touch_type: "email", label: "Email 2", subject: "s", body: "e2" }
]);
eq(bd.doneFromKey(k2, added), 4, "after a step is added earlier, Email 1 still counts as done (4 of the new 5)");
pp = bd.planProspectTouches([enr({ step: 3, last_key: k2, next_touch_date: "2026-07-01" })], added, TODAY);
eq(pp.rows[0].step_label, "Step 5/5 — Email 2", "…so the next touch is Email 2, not Email 1 again");
const removed = bd.stepsFrom([
  { step: 1, day_offset: 1, touch_type: "mail", label: "Letter", body: "l" },
  { step: 3, day_offset: 15, touch_type: "email", label: "Email 1", subject: "s", body: "e1" },
  { step: 4, day_offset: 28, touch_type: "email", label: "Email 2", subject: "s", body: "e2" }
]);
eq(bd.doneFromKey("p:c1|2|2026-07-10|d9.0", removed), 1, "after the call they finished is removed, only the letter is behind them");
pp = bd.planProspectTouches([enr({ step: 2, last_key: "p:c1|2|2026-07-10|d9.0", next_touch_date: "2026-07-01" })], removed, TODAY);
eq(pp.rows[0].step_label, "Step 2/3 — Email 1", "…so Email 1 is not skipped");
eq(bd.doneFromKey("p:c1|1|2026-07-24", removed), null, "an untagged (older) key falls back to the stored position");
eq(bd.doneFromKey("x|d15.1", bd.stepsFrom([
  { step: 1, day_offset: 15, touch_type: "email", label: "A", subject: "s", body: "a" },
  { step: 2, day_offset: 15, touch_type: "call", label: "B", body: "b" },
  { step: 3, day_offset: 20, touch_type: "call", label: "C", body: "c" }])), 2, "same-day steps are told apart by their order that day");

/* ---------- picking who to enroll ---------- */
eq(bd.pickContact([]), null, "no contacts -> nobody to enroll");
ok(bd.pickContact([{ id: "a", work_email: "a@example.com", mobile_phone: "1" }, { id: "b", is_lease_dm: true }]).id === "b", "the lease decision-maker wins over a better-covered contact");
ok(bd.pickContact([{ id: "a" }, { id: "b", work_email: "b@example.com" }]).id === "b", "otherwise the most reachable contact wins");

/* ---------- start-date spreading (bd-prospects) ---------- */
const startDate = require("../site/netlify/functions/bd-prospects.js")._startDate;
const FRI = new Date("2026-07-24T00:00:00Z"); // a Friday
eq(startDate(FRI, 0, 15), "2026-07-24", "the first batch starts today");
eq(startDate(FRI, 14, 15), "2026-07-24", "15 per day: the 15th is still today");
eq(startDate(FRI, 15, 15), "2026-07-27", "the 16th rolls past the weekend to Monday");
eq(startDate(FRI, 45, 15), "2026-07-29", "batches continue one weekday at a time");
eq(startDate(new Date("2026-07-25T00:00:00Z"), 0, 15), "2026-07-27", "a weekend start moves to Monday");

/* ---------- letters: address block ---------- */
eq(bd.mailAddress({ full_name: "Pat Example" }, { name: "Acme Staffing Group" }, { suite: "400", building: { address: "100 Main St", city: "Springfield", state: "CA", zip: "90000" } }),
  "Pat Example\nAcme Staffing Group\n100 Main St, Suite 400\nSpringfield, CA 90000", "letter goes to the leased premises by default");
eq(bd.mailAddress({ full_name: "Pat Example", mail_street: "9 Home Rd", mail_city: "Shelbyville", mail_state: "CA", mail_zip: "90001" }, { name: "Acme" }, { suite: "400", building: { address: "100 Main St" } }),
  "Pat Example\nAcme\n9 Home Rd\nShelbyville, CA 90001", "a contact's own mailing address wins");
pp = bd.planProspectTouches([enr()], P_STEPS, TODAY);
ok(/100 Main St, Suite 400/.test(pp.rows[0].mail_address), "a drafted letter carries its address");
pp = bd.planProspectTouches([enr({ step: 2 })], P_STEPS, TODAY);
ok(pp.rows[0].touch_type === "email" && pp.rows[0].mail_address === null, "emails carry no mailing address");

/* ---------- news triggers ---------- */
eq(bd.plainCompanyName("Acme Staffing Group, Inc."), "Acme Staffing Group", "legal suffix is dropped");
ok(bd.newsMatches("Acme Staffing raises $20M Series B", "Acme Staffing, LLC"), "funding headline naming the company matches");
ok(bd.newsMatches("Acme Staffing to relocate headquarters downtown", "Acme Staffing"), "a move matches");
ok(!bd.newsMatches("Acme Staffing sponsors local 5K", "Acme Staffing"), "no trigger word -> no match");
ok(!bd.newsMatches("Bigacme Staffing expands", "Acme Staffing"), "the name must be whole words");
ok(!bd.newsMatches("Rival firm expands into Springfield", "Acme Staffing"), "a headline that doesn't name the company is ignored");
ok(!bd.newsMatches("ABC expands", "ABC"), "very short names are too ambiguous to match");
const rss = bd.parseRss('<rss><channel><item><title><![CDATA[A &amp; B expands]]></title><link>https://x.test/1</link><pubDate>Sat, 12 Dec 2026 10:00:00 GMT</pubDate><source url="u">Wire</source></item><item><title>Second</title><link>https://x.test/2</link></item></channel></rss>');
ok(rss.length === 2 && rss[0].title === "A & B expands" && rss[0].url === "https://x.test/1" && rss[0].source === "Wire", "RSS items parse with entities decoded");
ok(rss[1].published === null, "a missing date parses as null, not a bogus date");

/* ---------- contact lookup ranking ---------- */
ok(bd.titleRank("Chief Executive Officer") > bd.titleRank("Office Manager") && bd.titleRank("Office Manager") > bd.titleRank("Analyst"), "decision-makers outrank others");
eq(bd.titleRank(""), 0, "no title ranks last");

/* ---------- reply detection ---------- */
const addrOf = require("../site/netlify/functions/bd-replies.js")._addrOf;
eq(addrOf("Pat Example <Pat@Example.com>"), "pat@example.com", "From header reduces to a lowercase address");
eq(addrOf("pat@example.com"), "pat@example.com", "a bare address passes through");

/* ---------- passed-over steps keep their own day ---------- */
const CAL = bd.DEFAULT_STEPS;   // D1 mail, D9 call, D15 email, D28 email, D35 mail, ...
// letter done (step 1); no phone and no email -> next deliverable is the D35 letter, 26 days after the call's day
pp = bd.planProspectTouches([enr({ step: 1, contact: { full_name: "Pat Example" } })], CAL, TODAY);
ok(pp.rows.length === 0 && /waiting for step 5 on 2026-08-19/.test(pp.skipped[0].why), "a passed-over call does not pull the next letter forward (" + (pp.skipped[0] && pp.skipped[0].why) + ")");
pp = bd.planProspectTouches([enr({ step: 1, next_touch_date: "2026-06-28", contact: { full_name: "Pat Example" } })], CAL, TODAY);
ok(pp.rows.length === 1 && pp.rows[0].step === 5 && pp.rows[0].due_date === "2026-07-24", "once that day arrives the letter is drafted");
// nothing delivered yet and the first steps are blocked -> start right away
pp = bd.planProspectTouches([enr({ contact: { full_name: "Pat Example", work_email: "pat@example.com", do_not_mail: true } })], CAL, TODAY);
ok(pp.rows.length === 1 && pp.rows[0].touch_type === "email" && pp.rows[0].due_date === "2026-07-24", "someone who can't get the letter or call starts with the email today");

/* ---------- news: precision ---------- */
ok(!bd.newsMatches("Acme Staffing Options Spot-On: 120K Contracts Traded, Open Interest Up", "Acme Staffing"), "'Open Interest' is not an office opening");
ok(!bd.newsMatches("RBC maintains Acme Staffing at Outperform, raises price target to $18", "Acme Staffing"), "analyst chatter is ignored");
ok(!bd.newsMatches("Acme Staffing opens the first pop-up wrap counter", "Acme Staffing"), "'opens' alone is not a trigger");
ok(bd.newsMatches("Acme Staffing opens new office in Culver City", "Acme Staffing"), "opening an office is a trigger");
ok(bd.newsMatches("Acme Staffing appoints Dana Boss as Chief Financial Officer", "Acme Staffing"), "a leadership change is a trigger");
ok(bd.newsMatches("Acme Staffing expanding to a second floor", "Acme Staffing"), "expanding matches");

/* ---------- news: generic names and publisher tails ---------- */
ok(!bd.newsMatches("Capital flows as OpenAI weighs options - Reuters", "Capital Group"), "'Capital Group' is not matched by a headline about capital");
ok(bd.plainCompanyName("Capital Group, Inc.") === "Capital Group", "only legal suffixes are stripped from a name");
ok(!bd.newsMatches("Investors eye Summit as rival expands", "Summit LLC"), "a one-word name must lead the headline");
ok(bd.newsMatches("Summit relocates headquarters to Irvine - LA Business Journal", "Summit LLC"), "a one-word name leading the headline counts");
ok(!bd.newsMatches("Local firm wins award - Acme Staffing Expansion Weekly", "Acme Staffing"), "the publisher's name is not the story");
ok(!bd.newsMatches("Acme Staffing books a dentist appointment drive", "Acme Staffing"), "'appointment' is not 'appoints'");

console.log(failed ? "\n" + failed + "/" + n + " FAILED" : "\nAll " + n + " assertions passed.");
process.exit(failed ? 1 : 0);
