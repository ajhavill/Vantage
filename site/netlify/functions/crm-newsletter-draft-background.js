// Vantage CRM — crm-newsletter-draft-background: Claude writes a first draft of a
// campaign (BACKGROUND function: 202 at once; the editor watches crm_campaigns.ai_status).
//
//   POST {campaign_id}            newsletter: a short, data-led monthly market update
//   POST {campaign_id, prompt}    one-off: a short email from the broker's prompt
//
// The AI never sends anything: it only fills the draft's blocks, which a person then
// edits, approves and sends.
//
// FIGURES (newsletter). Only the firm's own, citable numbers are offered to Claude, and
// Claude may only pick from them by id; it never writes a figure itself:
//   * market_reports: brokerages' own published research (not CoStar exports, see
//     market-reports.sql); any row mentioning CoStar is skipped. Asking rents are
//     shown per YEAR ($/SF/yr).
//   * comps: only source = 'manual' (typed in by the broker), not marked excluded, not
//     mentioning CoStar, and only as an average over 3+ leases so no single deal shows.
//     Imported comps are left out because their origin can't be told apart from a
//     CoStar export.
//   * news notes: the broker's own kept clips (bd_clips), titles + notes only.
// Never used: prospect_buildings / tenancies lease facts, market_spaces, asking rents
// from the building catalog or anything else that may come from CoStar. When fewer
// than three figures are available the draft gets "Add a figure here" placeholders,
// which block approval until a person fills them in.
//
// Env: ANTHROPIC_API_KEY (+ SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).

const sb = require("./_sb");
const M = require("./_email-render");
const crypto = require("crypto");
const enc = encodeURIComponent;
const MODEL = "claude-opus-4-8";
const COSTAR = /co\s*-?\s*star/i;

const STR = { type: "string" };
const NEWS_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    subject: STR, preheader: STR, title: STR, intro: STR,
    stats: { type: "array", items: { type: "object", additionalProperties: false, properties: { fact_id: STR, label: STR }, required: ["fact_id", "label"] } },
    insight: STR,
    building_ids: { type: "array", items: STR },
    signoff: STR
  },
  required: ["subject", "preheader", "title", "intro", "stats", "insight", "building_ids", "signoff"]
};
const ONEOFF_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: { subject: STR, preheader: STR, heading: STR, body: STR, button_label: STR, button_url: STR },
  required: ["subject", "preheader", "heading", "body", "button_label", "button_url"]
};

async function askClaude(system, user, schema) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL, max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "high", format: { type: "json_schema", schema: schema } },
      system: system, messages: [{ role: "user", content: user }]
    })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error && data.error.message) || ("Anthropic HTTP " + res.status));
  if (!data || data.stop_reason === "refusal") throw new Error("Claude declined to write this draft.");
  if (data.stop_reason === "max_tokens") throw new Error("The draft ran too long. Try again.");
  const tb = (data.content || []).filter((b) => b.type === "text")[0];
  let out; try { out = JSON.parse(tb && tb.text); } catch (e) { throw new Error("Claude's answer was incomplete. Try again."); }
  if (!out || typeof out !== "object") throw new Error("Claude's answer was empty. Try again.");
  return out;
}

function fmtInt(n) { return Math.round(+n).toLocaleString("en-US"); }
function fmtSf(n) { const v = +n; return (v < 0 ? "-" : "") + (Math.abs(v) >= 1e6 ? (Math.abs(v) / 1e6).toFixed(1) + "M SF" : fmtInt(Math.abs(v)) + " SF"); }
function money(n) { return "$" + (+n).toFixed(2); }

// The firm's own citable figures, each with an id Claude must quote back.
function buildFacts(reports, comps, today) {
  const facts = [];
  const seen = new Set();
  (reports || []).forEach((r) => {
    const text = [r.brokerage, r.report_title, r.source_url, r.filename].join(" ");
    if (COSTAR.test(text)) return;
    const key = [r.market, r.product_type].join("|");
    if (seen.has(key)) return;        // newest report per market + product only
    seen.add(key);
    const src = (r.brokerage || "Market report") + " Q" + r.quarter + " " + r.year;
    const where = [r.market, r.product_type].filter(Boolean).join(" ");
    const add = (k, value, label) => facts.push({ id: "r" + facts.length, value: value, label: label + " (" + where + ")", source: src, kind: k });
    if (r.vacancy_pct != null) add("vacancy", (+r.vacancy_pct).toFixed(1) + "%", "Vacancy");
    if (r.availability_pct != null) add("availability", (+r.availability_pct).toFixed(1) + "%", "Availability");
    if (r.net_absorption_sf != null) add("absorption", fmtSf(r.net_absorption_sf), "Net absorption, the quarter");
    if (r.leasing_activity_sf != null) add("leasing", fmtSf(r.leasing_activity_sf), "Leasing activity, the quarter");
    if (r.sublease_sf != null) add("sublease", fmtSf(r.sublease_sf), "Sublease space available");
    if (r.under_construction_sf != null) add("construction", fmtSf(r.under_construction_sf), "Under construction");
    if (r.avg_asking_rate != null && (r.rate_period === "yr" || r.rate_period === "mo")) {
      const yr = r.rate_period === "mo" ? +r.avg_asking_rate * 12 : +r.avg_asking_rate;
      add("asking", money(yr) + "/SF/yr", "Average asking rent" + (r.rate_basis ? " (" + r.rate_basis + ")" : ""));
    }
  });
  const yearAgo = M.addDaysIso(today, -365);
  const ok = (comps || []).filter((c) => c.source === "manual" && !(c.redaction && c.redaction.exclude) &&
    !COSTAR.test([c.notes, c.external_source].join(" ")) && c.execution_date && String(c.execution_date) >= yearAgo);
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const face = ok.map((c) => +c.face_rate).filter((x) => isFinite(x) && x > 0);
  if (face.length >= 3) facts.push({ id: "c" + facts.length, value: money(avg(face)) + "/SF/yr", label: "Average starting rent across " + face.length + " leases we tracked in the last 12 months", source: "Firm's own lease comps", kind: "comps" });
  const term = ok.map((c) => +c.term_months).filter((x) => isFinite(x) && x > 0);
  if (term.length >= 3) facts.push({ id: "c" + facts.length, value: Math.round(avg(term)) + " months", label: "Average lease term across " + term.length + " leases we tracked in the last 12 months", source: "Firm's own lease comps", kind: "comps" });
  const free = ok.map((c) => +c.free_rent_months).filter((x) => isFinite(x) && x >= 0);
  if (free.length >= 3) facts.push({ id: "c" + facts.length, value: avg(free).toFixed(1) + " months", label: "Average free rent across " + free.length + " leases we tracked in the last 12 months", source: "Firm's own lease comps", kind: "comps" });
  return facts;
}

// Catalog buildings Claude may feature: never rents or any other paid-data field.
function buildingCandidates(catalog) {
  return ((catalog && catalog.buildings) || []).filter((b) => b && b.id && b.name && b.addr).slice(0, 80)
    .map((b) => ({ id: String(b.id), name: String(b.name), address: String(b.addr), submarket: b.submarket ? String(b.submarket) : "", photo: (b.photos && b.photos[0] && b.photos[0].url) || "" }));
}

function blockId() { return crypto.randomBytes(5).toString("hex"); }

// Claude's newsletter answer -> blocks. Figures come only from our own facts.
function newsletterBlocks(out, facts, buildings, sig) {
  const blocks = [];
  blocks.push({ id: blockId(), type: "heading", level: 1, text: String(out.title || "").slice(0, 200) || "Market update" });
  if (out.intro) blocks.push({ id: blockId(), type: "text", text: String(out.intro).slice(0, 3000) });
  const items = [];
  (out.stats || []).forEach((s) => {
    const f = facts.filter((x) => x.id === s.fact_id)[0];
    if (f && items.length < 3 && !items.some((i) => i.id === f.id)) items.push({ id: f.id, value: f.value, label: String(s.label || f.label).slice(0, 70) + " · " + f.source });
  });
  if (items.length >= 2) blocks.push({ id: blockId(), type: "stats", items: items.map((i) => ({ value: i.value, label: i.label })) });
  for (let i = items.length >= 2 ? items.length : 0; i < 3; i++) blocks.push({ id: blockId(), type: "placeholder", text: "Add a figure here" });
  if (out.insight) blocks.push({ id: blockId(), type: "text", text: String(out.insight).slice(0, 3000) });
  const picked = (out.building_ids || []).map((id) => buildings.filter((b) => b.id === id)[0]).filter(Boolean).slice(0, 3);
  if (picked.length) {
    blocks.push({ id: blockId(), type: "heading", level: 2, text: "Buildings worth a look" });
    picked.forEach((b) => blocks.push({ id: blockId(), type: "building", building_id: b.id, name: b.name, address: b.address, photo: M.safeHttp(b.photo) || "" }));
  }
  if (out.signoff) blocks.push({ id: blockId(), type: "text", text: String(out.signoff).slice(0, 1000) });
  blocks.push(Object.assign({ id: blockId(), type: "signature" }, sig));
  return M.cleanBlocks(blocks);
}
function oneOffBlocks(out, sig) {
  const blocks = [{ id: blockId(), type: "heading", level: 1, text: String(out.heading || "").slice(0, 200) }, { id: blockId(), type: "text", text: String(out.body || "").slice(0, 6000) }];
  const url = M.safeHttp(out.button_url);
  if (url && out.button_label) blocks.push({ id: blockId(), type: "button", label: String(out.button_label).slice(0, 60), url });
  blocks.push(Object.assign({ id: blockId(), type: "signature" }, sig));
  return M.cleanBlocks(blocks.filter((b) => b.type !== "heading" || b.text));
}

async function setAi(id, patch) {
  await sb.rest("crm_campaigns?id=eq." + enc(id), { method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(Object.assign({ ai_at: new Date().toISOString() }, patch)) });
}

async function draft(user, body) {
  const r = await sb.rest("crm_campaigns?id=eq." + enc(body.campaign_id) + "&org_id=eq." + enc(user.org_id) + "&select=*&limit=1");
  const c = r.ok && Array.isArray(r.data) ? r.data[0] : null;
  if (!c) return { ok: false, error: "not found" };
  if (c.status !== "draft") return { ok: false, error: "not a draft" };
  if (!process.env.ANTHROPIC_API_KEY) { await setAi(c.id, { ai_status: "error", ai_error: "Claude isn't switched on yet (ANTHROPIC_API_KEY isn't set)." }); return { ok: false }; }
  await setAi(c.id, { ai_status: "working", ai_error: null });
  try {
    const { settings, firmName } = await M.loadSettings(sb, user.org_id);
    const tz = (settings && settings.timezone) || "America/Los_Angeles";
    const today = M.zoneParts(new Date(), tz).date;
    const prof = await sb.rest("profiles?id=eq." + enc(c.sender_id || user.id) + "&select=full_name,email&limit=1");
    const p = (prof.ok && prof.data && prof.data[0]) || {};
    const sig = { name: p.full_name || "", email: p.email || "", title: "", phone: "" };
    const prompt = String(body.prompt || "").trim().slice(0, 2000);
    let blocks, out;
    if (c.kind !== "newsletter" || prompt) {
      if (!prompt) throw new Error("Write a sentence or two about what the email should say.");
      out = await askClaude(
        "You draft short marketing emails for " + (firmName || "a commercial real estate tenant-representation brokerage") + ". Plain, warm, specific, no hype, no em dashes. " +
        "Never invent numbers, rents, client names or deals. 80-180 words in the body. Body may use **bold**, *italic* and [label](https://url) only. " +
        "If no link fits, return empty strings for button_label and button_url. Do not include a greeting placeholder; you may start the body with \"Hi {{first_name|there}},\".",
        "What the email should say:\n" + prompt, ONEOFF_SCHEMA);
      blocks = oneOffBlocks(out, sig);
    } else {
      const [reports, comps, clips, catalog] = await Promise.all([
        M.fetchAll(sb, "market_reports?org_id=eq." + enc(user.org_id) + "&select=brokerage,report_title,market,product_type,year,quarter,vacancy_pct,availability_pct,net_absorption_sf,leasing_activity_sf,sublease_sf,under_construction_sf,avg_asking_rate,rate_period,rate_basis,takeaways,source_url,filename&order=year.desc,quarter.desc").catch(() => []),
        M.fetchAll(sb, "comps?org_id=eq." + enc(user.org_id) + "&source=eq.manual&select=execution_date,face_rate,term_months,free_rent_months,redaction,notes,external_source,source").catch(() => []),
        M.fetchAll(sb, "bd_clips?org_id=eq." + enc(user.org_id) + "&status=in.(new,kept)&created_at=gte." + enc(M.addDaysIso(today, -45)) + "&select=title,note&order=created_at.desc").catch(() => []),
        fetch(M.siteUrl() + "/vantage-data.json").then((x) => (x.ok ? x.json() : null)).catch(() => null)
      ]);
      const facts = buildFacts(reports, comps, today);
      const buildings = buildingCandidates(catalog);
      const notes = clips.filter((x) => !COSTAR.test([x.title, x.note].join(" "))).slice(0, 12).map((x) => "- " + String(x.title || "").slice(0, 160) + (x.note ? ": " + String(x.note).slice(0, 300) : ""));
      const takeaways = reports.filter((r) => !COSTAR.test([r.brokerage, r.report_title, r.source_url, r.filename].join(" "))).slice(0, 3)
        .map((r) => (r.brokerage || "") + ": " + (Array.isArray(r.takeaways) ? r.takeaways.slice(0, 4).join(" / ") : "")).filter((x) => x.length > 3);
      out = await askClaude(
        "You write the monthly market update email for " + (firmName || "a commercial real estate tenant-representation brokerage") + ", read by office tenants (CEOs, CFOs, COOs). " +
        "Short, plain, useful, no hype, no em dashes. Intro 2-3 sentences. One insight paragraph of 3-5 sentences on what it means for a tenant. " +
        "For stats pick exactly three fact ids from FACTS (fewer if fewer exist) and give each a short label of 3-7 words; never write a number that isn't in FACTS. " +
        "Pick 2-3 building ids from BUILDINGS that suit the month's theme. Do not mention rents for any building. Do not name clients or deals. " +
        "Text may use **bold** and *italic* only. Sign-off is one short sentence inviting a reply.",
        "Month: " + today.slice(0, 7) + "\n\nFACTS (id | value | what | source):\n" + (facts.map((f) => f.id + " | " + f.value + " | " + f.label + " | " + f.source).join("\n") || "(none)") +
        "\n\nREPORT TAKEAWAYS:\n" + (takeaways.join("\n") || "(none)") + "\n\nNEWS NOTES:\n" + (notes.join("\n") || "(none)") +
        "\n\nBUILDINGS (id | name | submarket):\n" + (buildings.map((b) => b.id + " | " + b.name + " | " + b.submarket).join("\n") || "(none)"),
        NEWS_SCHEMA);
      blocks = newsletterBlocks(out, facts, buildings, sig);
    }
    const patch = { blocks, ai_status: "done", ai_error: null };
    if (out.subject) patch.subject = String(out.subject).replace(/[\r\n]+/g, " ").slice(0, 200);
    if (out.preheader) patch.preheader = String(out.preheader).replace(/[\r\n]+/g, " ").slice(0, 200);
    // only while it is still a draft (someone may have approved it meanwhile)
    await sb.rest("crm_campaigns?id=eq." + enc(c.id) + "&status=eq.draft", { method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(Object.assign({ ai_at: new Date().toISOString() }, patch)) });
    return { ok: true };
  } catch (e) {
    await setAi(c.id, { ai_status: "error", ai_error: String(e.message || e).slice(0, 300) });
    return { ok: false };
  }
}

exports.buildFacts = buildFacts;
exports.newsletterBlocks = newsletterBlocks;
exports.buildingCandidates = buildingCandidates;
exports.draft = draft;
exports.handler = async (event) => {
  if (!sb.configured()) return { statusCode: 200, body: "not set up" };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || "");
  const user = await sb.brokerFromToken((m && m[1]) || body.token);
  if (!user) return { statusCode: 401, body: "unauthorized" };
  if (!sb.isUuid(body.campaign_id)) return { statusCode: 400, body: "bad id" };
  try { await draft(user, body); } catch (e) { console.error("crm-newsletter-draft", e); }
  return { statusCode: 200, body: "done" };
};
