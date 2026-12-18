// Tests for the CRM pipelines area: the renewals planner + scheduled handler (with a
// stubbed fetch, nothing leaves the machine) and the pure helpers in today.js and
// pipelines.js.   node tools/crm-pipelines.test.js
const path = require("path");

let pass = 0, fail = 0;
function ok(name, cond) { (cond ? pass++ : fail++); console.log((cond ? "  PASS " : "  FAIL ") + name); }

process.env.SUPABASE_URL = "https://stub.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-key";
const fn = require(path.join(__dirname, "../site/netlify/functions/crm-renewals.js"));
const RULES = [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }];
const MARKETS = [{ id: "m1", market_rent_psf: 42, lease_term_years: 5, commission_pct: 4 }];
const TODAY = "2026-12-18";
function ten(id, o) {
  return Object.assign({ id: id, org_id: "org1", company_id: "c-" + id, sf_actual: null, sf_estimated: null, lease_expiration: null,
    market_rent_psf: null, classification: "direct_tenant", company: { name: "Co " + id, status: "prospect", owner_id: "u1" }, building: { market_id: "m1" } }, o);
}

console.log("[1] renewal window by size");
{
  const plan = fn._plan([
    ten("big-in", { sf_actual: 25000, lease_expiration: "2029-11-30" }),    // 35 mo, 36-mo rule -> in
    ten("big-out", { sf_actual: 25000, lease_expiration: "2030-01-31" }),   // 37 mo -> out
    ten("mid-in", { sf_actual: 8000, lease_expiration: "2028-12-18" }),     // exactly 24 mo -> in
    ten("mid-out", { sf_actual: 8000, lease_expiration: "2029-01-05" }),    // > 24 mo -> out
    ten("small-in", { sf_estimated: 3000, lease_expiration: "2028-06-01" }),// 17.5 mo -> in
    ten("small-out", { sf_estimated: 3000, lease_expiration: "2028-07-01" }),// > 18 mo -> out
    ten("nosf-in", { lease_expiration: "2028-06-01" }),                     // unknown size -> 18 mo
    ten("nosf-out", { lease_expiration: "2028-12-01" })                     // unknown size, 23 mo -> out
  ], RULES, TODAY, MARKETS);
  const ids = plan.map((p) => p.tenancy_id).sort();
  ok("only the tenancies inside their window", JSON.stringify(ids) === JSON.stringify(["big-in", "mid-in", "nosf-in", "small-in"]));
  const big = plan.find((p) => p.tenancy_id === "big-in");
  ok("36-month rule for 20,000+ SF", big && big.months === 36);
  ok("sf_actual preferred", big && big.sf === 25000);
  ok("unknown size uses the smallest bracket", plan.find((p) => p.tenancy_id === "nosf-in").months === 18);
  ok("sf_estimated used when no actual", plan.find((p) => p.tenancy_id === "small-in").sf === 3000);
}

console.log("[2] exclusions");
{
  const plan = fn._plan([
    ten("past", { sf_actual: 9000, lease_expiration: "2026-12-01" }),
    ten("today", { sf_actual: 9000, lease_expiration: TODAY }),
    ten("nodate", { sf_actual: 9000 }),
    ten("gone", { sf_actual: 9000, lease_expiration: "2027-06-01", classification: "not_at_building" }),
    ten("dnc", { sf_actual: 9000, lease_expiration: "2027-06-01", company: { name: "DNC", status: "do_not_contact", owner_id: "u1" } }),
    ten("ok", { sf_actual: 9000, lease_expiration: "2027-06-01" })
  ], RULES, TODAY, MARKETS);
  ok("past, today, undated, not-at-building and do-not-contact are left out", plan.length === 1 && plan[0].tenancy_id === "ok");
}

console.log("[3] card contents");
{
  const p = fn._plan([ten("x", { sf_actual: 5000, lease_expiration: "2028-03-15", company: { name: "Acme Staffing", status: "prospect", owner_id: "u9" } })], RULES, TODAY, MARKETS)[0];
  ok("title is '<Company> renewal (<Mon YYYY>)'", p.title === "Acme Staffing renewal (Mar 2028)");
  ok("est value = SF x rent x term x commission %", p.est_value === Math.round(5000 * 42 * 5 * 4 / 100));
  ok("owner is the company owner", p.owner_id === "u9");
  ok("lease date carried", p.lease_expiration === "2028-03-15");
  const own = fn._plan([ten("y", { sf_actual: 5000, market_rent_psf: 60, lease_expiration: "2028-03-15" })], RULES, TODAY, MARKETS)[0];
  ok("tenancy rent beats the market rent", own.est_value === Math.round(5000 * 60 * 5 * 4 / 100));
  const none = fn._plan([ten("z", { lease_expiration: "2028-03-15" })], RULES, TODAY, MARKETS)[0];
  ok("no size, no value", none.est_value === null);
}

console.log("[4] rules");
{
  const custom = [{ min_sf: 0, months: 6 }, { min_sf: 10000, months: 48 }];   // unsorted on purpose
  const plan = fn._plan([ten("a", { sf_actual: 12000, lease_expiration: "2030-06-01" }), ten("b", { sf_actual: 500, lease_expiration: "2027-09-01" })], custom, TODAY, MARKETS);
  ok("custom rules sorted and applied (largest min_sf that fits wins)", plan.length === 1 && plan[0].tenancy_id === "a" && plan[0].months === 48);
  const bad = fn._plan([ten("c", { sf_actual: 30000, lease_expiration: "2029-06-01" })], "garbage", TODAY, MARKETS);
  ok("bad rules fall back to the defaults", bad.length === 1 && bad[0].months === 36);
  const am = fn._helpers.addMonths(new Date(Date.UTC(2027, 0, 31)), 1);
  ok("addMonths clamps to the month's last day", am.toISOString().slice(0, 10) === "2027-02-28");
}

// ------------------------------------------------------------------ handler, stubbed fetch
const realFetch = global.fetch;
// the handler uses the real date, so its fixtures are relative to it
function fromNow(days) { const d = new Date(); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function longDate(iso) { const d = new Date(iso + "T00:00:00Z"); return MON[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + d.getUTCFullYear(); }
const T1 = fromNow(200), T2 = fromNow(900);
function stubDb(opts) {
  opts = opts || {};
  const calls = [];
  const db = { opps: {}, tasks: {}, jobRuns: 0, cron: 0 };
  let n = 0;
  global.fetch = async (url, init) => {
    init = init || {};
    calls.push({ url: String(url), method: init.method || "GET", body: init.body, headers: init.headers || {} });
    const u = new URL(String(url));
    const reply = (status, data) => ({ ok: status < 300, status: status, text: async () => (data === undefined ? "" : JSON.stringify(data)) });
    if (u.origin !== process.env.SUPABASE_URL) return reply(500, { error: "unexpected host " + u.origin });
    const p = u.pathname.replace("/rest/v1/", "");
    const m = init.method || "GET";
    if (opts.missing && p === "crm_settings") return reply(404, { code: "PGRST205", message: "Could not find the table 'public.crm_settings' in the schema cache" });
    if (p === "crm_settings") return reply(200, [{ org_id: "org1", renewal_rules: RULES }]);
    if (p === "crm_stages") return reply(200, [{ key: "watching" }]);
    if (p === "prospect_markets") return reply(200, MARKETS);
    if (p === "profiles") return reply(200, [{ id: "admin1" }]);
    if (p === "prospect_tenancies") {
      const off = +(u.searchParams.get("offset") || 0);
      return reply(200, off ? [] : [
        ten("t1", { sf_actual: 9000, lease_expiration: T1 }),
        ten("t2", { sf_actual: 30000, lease_expiration: T2, company: { name: "NoOwner", status: "prospect", owner_id: null } }),
        ten("t3", { sf_actual: 9000, lease_expiration: T1, classification: "not_at_building" })
      ]);
    }
    if (p === "crm_opportunities" && m === "POST") {
      const rows = JSON.parse(init.body);
      const created = [];
      rows.forEach((r) => {
        const k = r.org_id + "|" + r.pipeline + "|" + r.tenancy_id;
        if (db.opps[k]) return;
        const row = Object.assign({ id: "opp" + (++n) }, r); db.opps[k] = row; created.push(row);
      });
      return reply(201, created);
    }
    if (p === "crm_tasks" && m === "POST") {
      const rows = JSON.parse(init.body); const created = [];
      rows.forEach((r) => { if (db.tasks[r.dedup_key]) return; db.tasks[r.dedup_key] = r; created.push(r); });
      return reply(201, created);
    }
    if (p === "bd_job_runs") { db.jobRuns++; return reply(201); }
    if (p === "cron_runs") { db.cron++; return reply(201); }
    return reply(404, { message: "no stub for " + m + " " + p });
  };
  return { calls: calls, db: db };
}

(async () => {
  console.log("[5] handler: auth, creates cards + tasks once, never anything else");
  {
    const s = stubDb();
    const denied = await fn.handler({ httpMethod: "POST", body: "{}" });
    ok("refuses a caller that is neither the scheduler nor a signed-in teammate", denied.statusCode === 401);
    ok("no database call for a refused caller", s.calls.length === 0);

    const r1 = await fn.handler({ httpMethod: "POST", body: JSON.stringify({ next_run: "2026-12-19T00:00:00Z" }) });
    const j1 = JSON.parse(r1.body);
    ok("scheduled run returns 200 ok", r1.statusCode === 200 && j1.ok === true);
    ok("two cards created (not-at-building left out)", j1.results[0].created === 2 && Object.keys(s.db.opps).length === 2);
    ok("two tasks created", j1.results[0].tasks === 2);
    const opp = Object.values(s.db.opps).find((o) => o.tenancy_id === "t1");
    ok("card: renewals pipeline, first open stage, auto", opp.pipeline === "renewals" && opp.stage === "watching" && opp.source === "auto");
    ok("card: owner = company owner", opp.owner_id === "u1");
    const opp2 = Object.values(s.db.opps).find((o) => o.tenancy_id === "t2");
    ok("card with no company owner goes to the first admin", opp2.owner_id === "admin1");
    const task = s.db.tasks["renewal:t1"];
    ok("task title + kind + source + dedup key", task && task.title === "Renewal window opened: Co t1 (lease ends " + longDate(T1) + ")" && task.kind === "follow_up" && task.source === "renewal");
    ok("task linked to the card", task && task.opportunity_id === opp.id);
    const ins = s.calls.find((c) => c.method === "POST" && c.url.indexOf("/crm_opportunities") > 0);
    ok("insert asks to ignore duplicates on (org_id, pipeline, tenancy_id)", ins && /on_conflict=org_id,pipeline,tenancy_id/.test(ins.url) && /ignore-duplicates/.test(ins.headers.Prefer));
    ok("heartbeat written to cron_runs and bd_job_runs", s.db.cron === 1 && s.db.jobRuns === 1);
    ok("every call went to the stubbed database only", s.calls.every((c) => c.url.indexOf(process.env.SUPABASE_URL + "/rest/v1/") === 0));
    ok("never PATCHes or DELETEs anything", s.calls.every((c) => c.method === "GET" || c.method === "POST"));

    const r2 = await fn.handler({ httpMethod: "POST", body: JSON.stringify({ next_run: "x" }) });
    const j2 = JSON.parse(r2.body);
    ok("second run creates nothing new", j2.results[0].created === 0 && j2.results[0].tasks === 0 && Object.keys(s.db.opps).length === 2);
  }

  console.log("[6] handler: CRM not installed");
  {
    stubDb({ missing: true });
    const r = await fn.handler({ httpMethod: "POST", body: JSON.stringify({ next_run: "x" }) });
    const j = JSON.parse(r.body);
    ok("200 with skipped when the tables are missing", r.statusCode === 200 && j.ok === true && j.skipped === "CRM not installed");
  }
  global.fetch = realFetch;

  // ------------------------------------------------------------------ front-end helpers
  console.log("[7] Today + Pipelines helpers");
  {
    global.window = global;
    global.CRM = { register: function () {}, on: function () {} };
    require(path.join(__dirname, "../site/public/assets/crm/today.js"));
    require(path.join(__dirname, "../site/public/assets/crm/pipelines.js"));
    const T = global.CRM._today, P = global.CRM._pipelines;
    const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const tasks = [
      { id: "a", title: "B low", priority: "low", due_date: "2026-12-10" },
      { id: "b", title: "A high later", priority: "high", due_date: "2026-12-18" },
      { id: "c", title: "A high early", priority: "high", due_date: "2026-12-01" },
      { id: "d", title: "normal", priority: "normal", due_date: "2026-12-17" },
      { id: "e", title: "soon", priority: "high", due_date: "2026-12-20" },
      { id: "f", title: "far", priority: "normal", due_date: "2027-01-30" },
      { id: "g", title: "undated", priority: "normal", due_date: null },
      { id: "h", title: "done", priority: "high", due_date: "2026-12-01", done: true }
    ];
    const sp = T.splitTasks(tasks, "2026-12-18", addDays);
    ok("due now sorted by priority then date", sp.now.map((t) => t.id).join("") === "cbda");
    ok("coming up = next 7 days only", sp.soon.map((t) => t.id).join("") === "e");
    ok("next week snoozes to the coming Monday", T.nextMonday("2026-12-18") === "2026-12-21" && T.nextMonday("2026-12-21") === "2026-12-28");

    const st = P.orderStages([{ key: "lost", outcome: "lost", sort_order: 1 }, { key: "b", sort_order: 2 }, { key: "won", outcome: "won", sort_order: 0 }, { key: "a", sort_order: 1 }]);
    ok("open stages first, then won, then lost", st.map((s) => s.key).join(",") === "a,b,won,lost");
    const g = P.groupByStage([{ stage: "a" }, { stage: "zzz" }, { stage: "won" }], st);
    ok("unknown stage lands in the first column", g.a.length === 2 && g.won.length === 1 && g.b.length === 0);
    ok("column total ignores empty values", P.sumValue([{ value: 100 }, { value: null }, { value: "50" }]) === 150 && P.sumValue([{ value: null }]) === null);
    ok("prospect est. commission uses market defaults", P.estCommission({ sf_actual: 5000, building: { market: { market_rent_psf: 42, lease_term_years: 5, commission_pct: 4 } } }) === 42000);
    ok("prospect est. commission null without size", P.estCommission({ building: { market: { market_rent_psf: 42 } } }) === null);
    const lost = P.oppPatch({ key: "lost", outcome: "lost" }, { lost_reason: "Renewed direct" });
    ok("lost patch: stage, closed_at, reason", lost.stage === "lost" && !!lost.closed_at && lost.lost_reason === "Renewed direct");
    const open = P.oppPatch({ key: "engaged" });
    ok("reopen patch clears closed_at and reason", open.closed_at === null && open.lost_reason === null);
    ok("prospecting columns in the agreed order", P.PROSPECT_STAGES.map((s) => s.key).join(",") === "not_started,in_program,responded,meeting,client,program_complete,stopped");
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
