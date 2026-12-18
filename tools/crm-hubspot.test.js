// Vantage CRM — HubSpot retirement + CRM navigation.  Run: node tools/crm-hubspot.test.js
//
// Covers:
//   1. clients.js roster: CRM installed (Vantage companies, client keys) vs not
//      (today's HubSpot / not-connected behaviour, unchanged)
//   2. bd-overview.js: no HubSpot call once the CRM is installed
//   3. HubSpot setup functions stay inert without their env vars
//   4. crm-nav.js in a small fake DOM: menu item, BD hidden, Home card, install check
// No network: fetch is stubbed; any call to a real HubSpot/Supabase host fails the test.
const path = require("path");
const FN = path.join(__dirname, "..", "site", "netlify", "functions") + path.sep;
let n = 0, bad = 0;
function ok(c, name) { n++; if (!c) { bad++; console.log("FAIL — " + name); } else console.log("  ok  " + name); }

process.env.SUPABASE_URL = "https://db.invalid"; process.env.SUPABASE_SERVICE_ROLE_KEY = "k";
delete process.env.HUBSPOT_PRIVATE_APP_TOKEN; delete process.env.VANTAGE_HUBSPOT_ORG_ID;

const ORG = "11111111-1111-1111-1111-111111111111";
const profiles = { broker: { org_id: ORG, role: "broker", active: true }, client: { org_id: null, role: "client", active: true } };
let crmInstalled = false, calls = [], companies = [], posted = null, patched = null;

global.fetch = async (url, o) => {
  url = String(url); o = o || {};
  const method = o.method || "GET";
  calls.push(method + " " + url);
  const J = (b, s) => new Response(JSON.stringify(b), { status: s || 200 });
  if (url.indexOf("https://db.invalid") !== 0 && url.indexOf("https://api.hubapi.com") !== 0) throw new Error("unexpected host " + url);
  if (url.includes("/auth/v1/user")) { const t = o.headers.Authorization.replace("Bearer ", ""); return profiles[t] ? J({ id: t + "-uid" }) : J({}, 401); }
  if (url.includes("/rest/v1/profiles")) { const id = /id=eq\.([^&]+)/.exec(url)[1].replace("-uid", ""); return J(profiles[id] ? [profiles[id]] : []); }
  if (url.includes("/rest/v1/rpc/crm_installed")) return crmInstalled ? J("crm-core-1") : J({ message: "function not found" }, 404);
  if (url.includes("/rest/v1/orgs")) return J([{ id: ORG }]);
  if (url.includes("/rest/v1/prospect_companies")) {
    if (method === "PATCH") { patched = JSON.parse(o.body); return new Response(null, { status: 204 }); }
    if (method === "POST") { posted = JSON.parse(o.body); return J([Object.assign({ id: "99999999-9999-9999-9999-999999999999", hs_company_id: null, hq_location: null, employees_total: null }, posted)], 201); }
    const nk = /name_key=eq\.([^&]+)/.exec(url);
    if (nk) return J(companies.filter((c) => c.name.toLowerCase().replace(/[^a-z0-9]+/g, "") === decodeURIComponent(nk[1])).slice(0, 1));
    const off = Number((/offset=(\d+)/.exec(url) || [0, 0])[1]);
    return J(companies.slice(off, off + 1000));
  }
  if (url.includes("api.hubapi.com/crm/v3/objects/companies")) return J({ results: [{ id: "501", properties: { name: "Hub Co", industry: "Tech", city: "LA" } }] });
  if (url.includes("api.hubapi.com/crm/v3/properties/contacts/marketing_program_status")) return J({ options: [] });
  if (url.includes("api.hubapi.com")) return J({ total: 0 });
  return J([]);
};
const post = (fn, body) => require(FN + fn + ".js").handler({ httpMethod: "POST", body: JSON.stringify(body), headers: {} });
const hubCalls = () => calls.filter((c) => c.includes("hubapi.com")).length;
const body = (r) => JSON.parse(r.body);

(async () => {
  console.log("[1] clients.js");
  const C = require(FN + "clients.js");
  ok(C._clientKey({ id: "u1", hs_company_id: "123" }) === "123", "a company bridged to HubSpot keeps its HubSpot id as the client key");
  ok(C._clientKey({ id: "u1", hs_company_id: null }) === "u1" && C._clientKey({ id: "u1", hs_company_id: "  " }) === "u1", "otherwise the client key is the CRM company id");
  ok(C._nameKey("Acme, Inc.") === "acmeinc", "name key matches prospect_key()");
  const sh = C._shapeCrm({ id: "u2", name: "Acme", status: "past_client", hq_location: "Dallas, TX / USA", employees_total: 40 });
  ok(sh.id === "u2" && sh.crm_id === "u2" && sh.client === true && sh.city === "Dallas, TX" && sh.employees === 40, "CRM rows take the roster shape the pages render");

  // not installed, no HubSpot -> exactly as before
  calls = []; crmInstalled = false;
  let r = await post("clients", { token: "broker", action: "list" });
  ok(r.statusCode === 200 && body(r).configured === false && body(r).companies.length === 0, "before the CRM, no HubSpot: not connected, empty list (as today)");
  ok(!calls.some((c) => c.includes("prospect_companies")) && hubCalls() === 0, "before the CRM, no company table read and no HubSpot call");

  // not installed, HubSpot set -> HubSpot roster as before
  process.env.HUBSPOT_PRIVATE_APP_TOKEN = "test-token"; calls = [];
  r = await post("clients", { token: "broker", action: "list" });
  ok(r.statusCode === 200 && body(r).configured === true && body(r).companies[0].id === "501" && !body(r).source, "before the CRM, with HubSpot set: the HubSpot roster (as today)");
  ok(hubCalls() > 0, "  ...read from HubSpot");

  // installed -> CRM roster, HubSpot never asked even with its token set
  crmInstalled = true; calls = [];
  companies = [
    { id: "aaaaaaaa-0000-0000-0000-000000000001", name: "Acme", status: "active_client", hs_company_id: null },
    { id: "aaaaaaaa-0000-0000-0000-000000000002", name: "Bridge Co", status: "prospect", hs_company_id: "777" },
    { id: "aaaaaaaa-0000-0000-0000-000000000003", name: "Old Friend", status: "past_client", hs_company_id: null }
  ];
  r = await post("clients", { token: "broker", action: "list" });
  let d = body(r);
  ok(r.statusCode === 200 && d.source === "crm" && d.configured === true && d.companies.length === 3, "with the CRM: the roster is the firm's own companies");
  ok(hubCalls() === 0, "with the CRM: HubSpot is never called, even with its token set");
  ok(d.companies[0].id === companies[0].id && d.companies[0].crm_id === companies[0].id && d.companies[0].client === true, "a CRM client's key is its company id");
  ok(d.companies[1].id === "777" && d.companies[1].crm_id === companies[1].id && d.companies[1].client === false, "a bridged company keeps its old HubSpot key so old deal / portal links still match");
  ok(calls.some((c) => c.includes("prospect_companies?org_id=eq." + ORG) && c.includes("status=neq.do_not_contact")), "  ...scoped to the broker's firm, do-not-contact left out");

  // paging past 1000
  companies = Array.from({ length: 1500 }, (_, i) => ({ id: "c" + i, name: "Co " + i, status: "prospect", hs_company_id: null }));
  r = await post("clients", { token: "broker", action: "list" });
  ok(body(r).companies.length === 1500 && body(r).truncated === false, "with the CRM: every company is read, a page at a time");

  // create: existing name -> handed back, prospect promoted
  companies = [{ id: "aaaaaaaa-0000-0000-0000-000000000002", name: "Bridge Co", status: "prospect", hs_company_id: null }];
  posted = null; patched = null;
  r = await post("clients", { token: "broker", action: "create", client: { name: "bridge co." } });
  d = body(r);
  ok(d.existing === true && d.company && d.company.crm_id === companies[0].id && posted === null, "Add client with a name already in the CRM hands back that company (no duplicate)");
  ok(patched && patched.status === "active_client" && d.company.status === "active_client", "  ...and marks a prospect as a client");
  // create: new
  r = await post("clients", { token: "broker", action: "create", client: { name: "Brand New LLC", industry: "Legal" } });
  d = body(r);
  ok(posted && posted.org_id === ORG && posted.status === "active_client" && posted.owner_id === "broker-uid" && posted.industry === "Legal", "Add client creates a CRM company in the broker's firm, owned by them, as a client");
  ok(d.company.id === "99999999-9999-9999-9999-999999999999" && d.source === "crm", "  ...and returns its client key");
  ok(hubCalls() === 0, "  ...without touching HubSpot");
  r = await post("clients", { token: "broker", action: "create", client: { name: "  " } });
  ok(r.statusCode === 400, "a blank name is refused");
  r = await post("clients", { token: "client", action: "list" });
  ok(r.statusCode === 401, "a client login still cannot read the roster");

  console.log("[2] bd-overview.js");
  calls = []; crmInstalled = true;
  r = await post("bd-overview", { token: "broker" });
  d = body(r);
  ok(r.statusCode === 200 && d.config.crm === true && d.config.hubspot === false && d.funnel.retired === true, "with the CRM: config says CRM, HubSpot funnel retired");
  ok(hubCalls() === 0, "with the CRM: no HubSpot call even with its token set");
  calls = []; crmInstalled = false;
  r = await post("bd-overview", { token: "broker" });
  d = body(r);
  ok(d.config.crm === false && d.config.hubspot === true && d.funnel.connected === true && hubCalls() > 0, "before the CRM: the HubSpot funnel works as today");
  delete process.env.HUBSPOT_PRIVATE_APP_TOKEN; calls = [];
  r = await post("bd-overview", { token: "broker" });
  ok(body(r).funnel.connected === false && hubCalls() === 0, "before the CRM, no token: HubSpot not connected, no call");

  console.log("[3] retired HubSpot setup stays inert");
  calls = [];
  for (const fn of ["hubspot-bootstrap", "comps-hubspot-bootstrap", "comps-hubspot-webhook"]) {
    r = await post(fn, { token: "broker" });
    ok(r.statusCode >= 400, fn + " refuses without HUBSPOT_PRIVATE_APP_TOKEN (" + r.statusCode + ")");
  }
  ok(hubCalls() === 0, "none of them called HubSpot");

  console.log("[4] crm-nav.js");
  const Nav = require(path.join(__dirname, "..", "site", "public", "assets", "crm-nav.js"));
  const doc = fakeDoc([
    { tag: "a", cls: "vnav-item", attrs: { href: "index.html?m=home", title: "Home" } },
    { tag: "a", cls: "vnav-item", attrs: { href: "deals.html?view=pipeline", title: "Active Deals" } },
    { tag: "a", cls: "vnav-item", attrs: { href: "index.html?m=bd", title: "BD Command Center" } }
  ], { navId: null });
  ok(Nav.applyNav(doc) === true, "applyNav finds deals.html's nav (no id)");
  const kids = doc.nav.children.map((c) => c.getAttribute("title"));
  ok(kids.join(",") === "Home,CRM,Active Deals,BD Command Center", "CRM sits right before Active Deals (" + kids.join(",") + ")");
  const crmItem = doc.getElementById("crmNavItem");
  ok(crmItem && crmItem.className === "vnav-item" && crmItem.getAttribute("href") === "crm.html#today" && /<svg/.test(crmItem.innerHTML) && /<span>CRM<\/span>/.test(crmItem.innerHTML), "the CRM item uses the menu's own markup and links to Today");
  ok(doc.nav.children[3].classList.contains("crm-bd-link") && doc.documentElement.classList.contains("crm-on"), "the BD link is marked to hide");
  ok(/#bdNavBtn:not\(\.on\)/.test(doc.getElementById("crmNavStyle").textContent) && /crm-bd-link\{display:none/.test(doc.getElementById("crmNavStyle").textContent.replace(/\s/g, "")), "  ...by a style rule (index.html's BD button too, unless you are in BD)");
  Nav.applyNav(doc);
  ok(doc.nav.children.length === 4 && doc.head.children.length === 1, "applyNav twice adds nothing twice");
  const doc2 = fakeDoc([{ tag: "button", cls: "vnav-item", attrs: { title: "Home" } }], { navId: "vnav" });
  Nav.applyNav(doc2);
  ok(doc2.nav.children[1].id === "crmNavItem", "no Active Deals item: CRM goes at the end");
  ok(Nav.applyNav(fakeDoc([], { noNav: true })) === false, "no menu on the page: nothing happens");

  ok(await Nav.isInstalled({ rpc: () => Promise.resolve({ data: "crm-core-1", error: null }) }) === true, "installed when the rpc answers");
  ok(await Nav.isInstalled({ rpc: () => Promise.resolve({ data: null, error: { message: "Could not find the function" } }) }) === false, "not installed when the rpc is missing");
  ok(await Nav.isInstalled({ rpc: () => Promise.reject(new Error("offline")) }) === false, "not installed when offline");
  ok(await Nav.isInstalled({ rpc: () => { throw new Error("boom"); } }) === false, "not installed when the client throws");

  ok(/3 tasks due today/.test(Nav.homeCardHtml(3)) && /1 task due today/.test(Nav.homeCardHtml(1)) && /Nothing due today/.test(Nav.homeCardHtml(0)), "Home card counts tasks due");
  ok(/href="crm\.html#today"/.test(Nav.homeCardHtml(null)) && !/null|undefined/.test(Nav.homeCardHtml(null)), "Home card without a count still links to Today");

  const homeDoc = fakeDoc([], { navId: "vnav" });
  const slot = homeDoc.add({ tag: "div", id: "bhCrmSlot" });
  Nav._state.installed = false;
  ok(Nav.fillHome(homeDoc) === false && slot.innerHTML === "", "before the CRM: the Home slot stays empty");
  let countQuery = null;
  const fakeSb = { from: (t) => { const q = { t: t, f: [], select() { return q; }, eq(k, v) { q.f.push(k + "=" + v); return q; }, lte(k, v) { q.f.push(k + "<=" + v); return q; }, then(res) { countQuery = q; return Promise.resolve({ count: 2, error: null }).then(res); } }; return q; } };
  Nav._state.installed = true; Nav._state.sb = fakeSb; Nav._state.uid = "me"; Nav._state.due = null;
  ok(Nav.fillHome(homeDoc) === true && /crmh-card/.test(slot.innerHTML), "with the CRM: the Home slot gets the CRM card");
  await new Promise((res) => setTimeout(res, 10));
  ok(/2 tasks due today/.test(slot.innerHTML), "  ...then the count of my tasks due");
  ok(countQuery && countQuery.t === "crm_tasks" && countQuery.f.indexOf("done=false") >= 0 && countQuery.f.indexOf("owner_id=me") >= 0, "  ...counted from my open CRM tasks");

  console.log("\n" + (n - bad) + "/" + n + " passed");
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

/* ---------------- a very small DOM, enough for crm-nav.js ---------------- */
function el(tag) {
  const e = {
    tagName: tag.toUpperCase(), id: "", className: "", attrs: {}, children: [], innerHTML: "", textContent: "", parent: null,
    getAttribute(k) { return k === "id" ? e.id : (k in e.attrs ? e.attrs[k] : null); },
    setAttribute(k, v) { if (k === "id") e.id = v; else e.attrs[k] = String(v); },
    appendChild(c) { c.parent = e; e.children.push(c); return c; },
    insertBefore(c, ref) { const i = e.children.indexOf(ref); c.parent = e; if (i < 0) e.children.push(c); else e.children.splice(i, 0, c); return c; },
    querySelectorAll(sel) { const out = []; walk(e, (x) => { if (x !== e && matches(x, sel)) out.push(x); }); return out; },
    querySelector(sel) { return e.querySelectorAll(sel)[0] || null; }
  };
  e.classList = {
    contains(c) { return e.className.split(/\s+/).indexOf(c) >= 0; },
    add(c) { if (!e.classList.contains(c)) e.className = (e.className ? e.className + " " : "") + c; }
  };
  return e;
}
function walk(root, fn) { fn(root); root.children.forEach((c) => walk(c, fn)); }
function matches(x, sel) {
  const m = /^([a-z]*)(?:\.([\w-]+))?$/.exec(sel); if (!m) return false;
  return (!m[1] || x.tagName === m[1].toUpperCase()) && (!m[2] || x.classList.contains(m[2]));
}
function fakeDoc(items, opts) {
  const html = el("html"), head = el("head"), body = el("body");
  html.appendChild(head); html.appendChild(body);
  const doc = {
    documentElement: html, head: head, nav: null,
    createElement: el,
    getElementById(id) { let f = null; walk(html, (x) => { if (!f && x.id === id) f = x; }); return f; },
    querySelector(sel) { return html.querySelector(sel); },
    add(spec) { const x = el(spec.tag); if (spec.id) x.id = spec.id; body.appendChild(x); return x; }
  };
  if (!opts.noNav) {
    const nav = el("nav"); nav.className = "vnav"; if (opts.navId) nav.id = opts.navId;
    items.forEach((it) => { const x = el(it.tag); x.className = it.cls; Object.keys(it.attrs).forEach((k) => x.setAttribute(k, it.attrs[k])); nav.appendChild(x); });
    body.appendChild(nav); doc.nav = nav;
  }
  return doc;
}
