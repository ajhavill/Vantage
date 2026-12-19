// Tests for run-job.js (the "run now" door to the scheduled jobs). Plain node.
//   node tools/run-job.test.js
// The jobs are replaced with stubs that record the event they get, so nothing
// touches a database or the network.
"use strict";
const path = require("path");
const assert = require("assert");
const Module = require("module");

const FN = path.join(__dirname, "..", "site", "netlify", "functions");
const seen = {};
const realLoad = Module._load;
Module._load = function (req, parent, isMain) {
  const name = path.basename(req, ".js");
  if (parent && parent.filename === path.join(FN, "run-job.js") && ["crm-mail-sync", "bd-replies", "bd-signals", "bd-cadence"].includes(name)) {
    return { handler: async (ev) => { seen[name] = ev; return { statusCode: 200, body: JSON.stringify({ ok: true, job: name }) }; } };
  }
  return realLoad.apply(this, arguments);
};
const rj = require(path.join(FN, "run-job.js"));

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log("  ok  " + name); }
  catch (e) { fail++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}
const post = (b) => rj.handler({ httpMethod: "POST", headers: {}, body: JSON.stringify(b) });

(async () => {
  await test("GET is refused", async () => {
    assert.strictEqual((await rj.handler({ httpMethod: "GET", body: "" })).statusCode, 405);
  });
  await test("an unknown job is refused", async () => {
    assert.strictEqual((await post({ job: "crm-autosend", token: "t" })).statusCode, 400);
    assert.strictEqual((await post({ job: "__proto__", token: "t" })).statusCode, 400);
    assert.strictEqual((await post({ job: "constructor", token: "t" })).statusCode, 400);
  });
  await test("no token is refused before any job runs", async () => {
    const r = await post({ job: "crm-mail-sync" });
    assert.strictEqual(r.statusCode, 401);
    assert.ok(!seen["crm-mail-sync"]);
  });
  await test("a caller can't pass as Netlify's scheduler (next_run is never forwarded)", async () => {
    const r = await post({ job: "bd-cadence", token: "tok", next_run: "2026-12-19T00:00:00Z", run: "scheduled" });
    assert.strictEqual(r.statusCode, 200);
    const fwd = JSON.parse(seen["bd-cadence"].body);
    assert.deepStrictEqual(fwd, { run: "now", token: "tok" });
  });
  await test("a scheduler-only body with no token is refused", async () => {
    assert.strictEqual((await post({ job: "bd-replies", next_run: "x" })).statusCode, 401);
  });
  await test("each allowed job is reached with run:now and the token", async () => {
    for (const j of ["crm-mail-sync", "bd-replies", "bd-signals", "bd-cadence"]) {
      const r = await post({ job: j, token: "abc" });
      assert.strictEqual(JSON.parse(r.body).job, j);
      assert.deepStrictEqual(JSON.parse(seen[j].body), { run: "now", token: "abc" });
    }
  });
  await test("bad JSON is refused", async () => {
    assert.strictEqual((await rj.handler({ httpMethod: "POST", body: "{nope" })).statusCode, 400);
  });
  console.log(pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();
