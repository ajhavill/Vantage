// Tests for the proposal template pre-flight (site/public/assets/proposal-check.js).
// Run: node tools/proposal-check.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const PC = require("../site/public/assets/proposal-check.js");

let n = 0, failed = 0;
function ok(c, name) { n++; if (c) console.log("  ok " + n + " — " + name); else { failed++; console.error("FAIL " + n + " — " + name); } }
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name + " (got " + JSON.stringify(a) + ")"); }

// Word splits a typed tag across runs; stripping markup must rejoin it.
eq(PC.xmlToText("<w:r><w:t>{base</w:t></w:r><w:r><w:t>_rent}</w:t></w:r>"), "{base_rent}", "a tag split across Word runs is rejoined");
eq(PC.tagsIn("Dear {client}, rent {base_rent} and {client} again", false), ["client", "base_rent"], "single-brace tags, de-duplicated");
eq(PC.tagsIn("{{TENANT_NAME}} at {{ BUILDING_ADDRESS }}", true), ["TENANT_NAME", "BUILDING_ADDRESS"], "double-brace tags, spaces tolerated");

const full = { client: "Acme Staffing Group", base_rent: "$5.25", size_sf: "9,500", notes: "", term_months: "60" };
let r = PC.check("Dear {client}: {size_sf} RSF at {base_rent} for {term_months} months. {notes}", full);
ok(!r.blank.length && !r.unknown.length, "a fully filled proposal raises nothing");
eq(r.optionalBlank.map((b) => b.tag), ["notes"], "empty notes are optional, not a warning");
eq(PC.message(r), "", "nothing to flag -> no message");

r = PC.check("{client} {base_rent} {ti} {free_rent}", { client: "Acme", base_rent: "", ti: null, free_rent: "0" });
eq(r.blank.map((b) => b.tag), ["base_rent", "ti"], "empty and null values are flagged blank");
ok(r.blank[0].label === "Base rent", "blank fields are named in plain words");
ok(!r.blank.some((b) => b.tag === "free_rent"), "a real zero is a value, not a blank");

r = PC.check("{client} {base_rnet}", { client: "Acme", base_rent: "$5.25" });
eq(r.unknown, ["base_rnet"], "a mistyped tag is reported as unknown");
ok(/base_rnet/.test(PC.message(r)) && /typo/.test(PC.message(r)), "the message points at the Word file");

r = PC.check("{{TENANT_NAME}} {{BASE_YEAR}}", { TENANT_NAME: "Acme", BASE_YEAR: "", client: "Acme" });
ok(r.doubleBrace && r.blank.length === 1 && r.blank[0].label === "Base year", "letterhead-style templates are checked the same way");

// Tracked-change deletions and field instructions are never merged, so they are not checked
r = PC.check(PC.xmlToText('<w:p><w:del><w:r><w:delText>{{BASE_RENT}}</w:delText></w:r></w:del><w:r><w:t>{{BASE_RENT_PSF_MONTH}}</w:t></w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:p>'), { BASE_RENT_PSF_MONTH: "4.25" });
eq(r.unknown, [], "a deleted tag under Track Changes is not reported as unknown");

// The real template in the repo: every tag it uses must be one the app fills.
const tpl = path.join(__dirname, "..", "Havill-Co-Proposal-Template.docx");
if (fs.existsSync(tpl)) {
  let text = "";
  try {
    ["word/document.xml", "word/header1.xml", "word/footer1.xml"].forEach((f) => {
      try { text += " " + PC.xmlToText(execFileSync("unzip", ["-p", tpl, f], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch (e) {}
    });
  } catch (e) {}
  if (text.trim()) {
    const known = {}; Object.keys(PC.LABELS).forEach((k) => { known[k] = "x"; });
    r = PC.check(text, known);
    ok(r.tags.length >= 10, "the Havill template's tags are found (" + r.tags.length + ")");
    eq(r.unknown, [], "every tag in the Havill template is one Vantage fills");
  }
}

console.log(failed ? "\n" + failed + "/" + n + " FAILED" : "\nAll " + n + " assertions passed.");
process.exit(failed ? 1 : 0);
