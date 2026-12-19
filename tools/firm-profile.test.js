// Tests for the firm profile: nothing names the firm or the broker in code, and
// sign-offs come from Settings. Plain node, no network.
//   node tools/firm-profile.test.js
"use strict";
const path = require("path");
const fs = require("fs");
const assert = require("assert");

process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
delete process.env.FIRM_NAME;

const ROOT = path.join(__dirname, "..");
const FN = path.join(ROOT, "site", "netlify", "functions");
let db = {};
global.fetch = async (url) => {
  const u = new URL(url);
  if (u.host !== "fake.supabase.test") throw new Error("network call to " + u.host);
  const table = u.pathname.replace("/rest/v1/", "");
  const rows = db[table] || [];
  return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
};
const firmLib = require(path.join(FN, "_firm.js"));
const bd = require(path.join(FN, "_bd.js"));
const vfirm = require(path.join(ROOT, "site", "public", "assets", "firm.js"));

let pass = 0, fail = 0;
async function test(name, fn) {
  try { firmLib._reset(); await fn(); pass++; console.log("  ok  " + name); }
  catch (e) { fail++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}

(async () => {
  await test("firm() reads the name from orgs and the rest from crm_settings", async () => {
    db = { orgs: [{ id: "o1", name: "Acme Realty" }], crm_settings: [{ firm_website: "acme.com", firm_phone: "555", firm_market: "Austin" }] };
    const f = await firmLib.firm();
    assert.deepStrictEqual([f.name, f.website, f.phone, f.market], ["Acme Realty", "acme.com", "555", "Austin"]);
    assert.strictEqual(firmLib.atFirm(f), " at Acme Realty");
    assert.strictEqual(firmLib.marketOr(f), "Austin");
  });
  await test("with no firm set, wording still reads well", async () => {
    db = { orgs: [], crm_settings: [] };
    const f = await firmLib.firm();
    assert.strictEqual(f.name, "");
    assert.strictEqual(firmLib.atFirm(f), "");
    assert.strictEqual(firmLib.nameOr(f, "the firm"), "the firm");
    assert.strictEqual(firmLib.nameOr(f, ""), "");
    assert.strictEqual(firmLib.nameOr(f), "our firm");
  });
  await test("sender() fills the sign-off merge fields; blank parts drop out", async () => {
    db = { orgs: [{ id: "00000000-0000-0000-0000-000000000001", name: "Acme Realty" }], crm_settings: [{ firm_phone: "555-0100" }], profiles: [{ full_name: "Jane Doe", title: null, phone: null }] };
    const s = await firmLib.sender("00000000-0000-0000-0000-000000000001");
    assert.strictEqual(s.my_name, "Jane Doe");
    assert.strictEqual(s.my_phone, "555-0100");
    assert.strictEqual(firmLib.signoff(s), "Jane Doe\nAcme Realty");
  });
  await test("cadence drafts fill {{my_name}} and {{firm}}", async () => {
    const steps = bd.stepsFrom([{ step: 1, day_offset: 0, touch_type: "email", label: "Intro", subject: "Hi from {{firm}}", body: "Hi {{first_name}},\n\nThanks.\n\n{{my_name}}\n{{firm}}" }]);
    const enr = [{ id: "e1", status: "active", next_touch_date: "2026-01-05", step: 0, contact: { first_name: "Pat", work_email: "pat@x.com" }, company: { name: "X Co" }, tenancy: {} }];
    const plan = bd.planProspectTouches(enr, steps, new Date("2026-01-05T00:00:00Z"), { my_name: "Jane Doe", firm: "Acme Realty" });
    assert.strictEqual(plan.rows.length, 1);
    assert.strictEqual(plan.rows[0].subject, "Hi from Acme Realty");
    assert.ok(plan.rows[0].body.endsWith("Jane Doe\nAcme Realty"), plan.rows[0].body);
  });
  await test("a prospect's own fields can't be overwritten by the sender", async () => {
    const steps = bd.stepsFrom([{ step: 1, day_offset: 0, touch_type: "email", label: "x", subject: "s", body: "{{first_name}}" }]);
    const enr = [{ id: "e1", status: "active", next_touch_date: "2026-01-05", step: 0, contact: { first_name: "Pat", work_email: "pat@x.com" }, company: {}, tenancy: {} }];
    const plan = bd.planProspectTouches(enr, steps, new Date("2026-01-05T00:00:00Z"), { first_name: "Jane" });
    assert.strictEqual(plan.rows[0].body, "Pat");
  });
  await test("browser sign-off helper", async () => {
    assert.strictEqual(vfirm.signoff({ name: "Jane Doe", title: "Principal", phone: "" }, { name: "Acme", phone: "555" }), "Jane Doe\nPrincipal\nAcme\n555");
    assert.strictEqual(vfirm.signoff({}, {}), "");
    assert.strictEqual(vfirm.atFirm({ name: "" }), "");
  });
  await test("no page, function or asset names the firm, its website or the broker", async () => {
    const hits = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return walk(p);
      if (!/\.(js|html)$/.test(d.name) || d.name === "vantage-data.json") return;
      fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "");
        if (/Havill|havillco|havill\.co|Andrew Havill/.test(code) && !/"company":"Havill & Co\."/.test(code) && !/havill-vantage\.netlify\.app/.test(code))
          hits.push(path.relative(ROOT, p) + ":" + (i + 1));
      });
    });
    walk(path.join(ROOT, "site", "public"));
    walk(FN);
    assert.deepStrictEqual(hits, []);
  });
  console.log(pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();
