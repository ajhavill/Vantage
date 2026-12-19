// Vantage — deal-ai-assist (synchronous Netlify function).
//
// The broker's in-app AI assistant. Given the broker's question and (optionally)
// the deal they're looking at, it loads that deal's live data server-side
// (buildings, proposals/rounds, checklist, tasks, lease abstract) — or a pipeline
// overview when no deal is in focus — and asks Claude to advise the BROKER.
//
// Fast model (Sonnet) + bounded tokens so it returns within the sync timeout;
// the heavyweight proposal drafting stays on Opus in deal-ai-draft-background.
// Requires env var ANTHROPIC_API_KEY (+ SUPABASE_URL / SERVICE_ROLE via _sb).

const sb = require("./_sb");
const firmLib = require("./_firm");

function arr(r) { return (r && Array.isArray(r.data)) ? r.data : []; }
function money(v) { return v == null ? "n/a" : "$" + Number(v).toLocaleString(); }
function psf(v) { return v == null ? "n/a" : "$" + Number(v).toFixed(2); }

async function callClaude(system, messages) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1800, system: system, messages: messages })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error && data.error.message) || ("Anthropic HTTP " + res.status));
  if (!data || typeof data !== "object") throw new Error("The assistant sent back an unreadable reply. Try again.");
  if (data.stop_reason === "refusal") throw new Error("The model declined this request.");
  const text = (data.content || []).filter((b) => b && b.type === "text" && b.text).map((b) => b.text).join("\n");
  return { text: text, cutOff: data.stop_reason === "max_tokens" };
}

function fmtRound(r) {
  return "  - Round " + r.round_no + " (" + (r.from_party === "landlord" ? "Landlord" : "Tenant") + ", " + (r.status || "") + "): " +
    "basis " + (r.rent_basis || "?") + ", base " + psf(r.base_rent_psf) + "/SF/mo, opex " + psf(r.opex_psf) + "/SF/mo" +
    ", size " + (r.size_sf != null ? r.size_sf + " SF" : "n/a") + ", term " + (r.term_months != null ? r.term_months + "mo" : "n/a") +
    ", esc " + (r.annual_escalation_pct != null ? r.annual_escalation_pct + "%" : "n/a") +
    ", free " + (r.free_rent_months != null ? r.free_rent_months + "mo" : "n/a") + ", TI " + (r.ti_psf != null ? psf(r.ti_psf) : "n/a") +
    (r.summary ? (" — " + r.summary) : "");
}

async function dealContext(dealId, userId) {
  const dr = await sb.rest("deals?id=eq." + encodeURIComponent(dealId) + "&select=*&limit=1");
  const deal = arr(dr)[0];
  if (!deal) return { error: "notfound" };
  if (deal.owner_id !== userId) {
    const pr = await sb.rest("profiles?id=eq." + userId + "&select=role,org_id&limit=1");
    const prof = arr(pr)[0];
    const admin = prof && (prof.role === "platform_admin" || (prof.role === "org_admin" && prof.org_id === deal.org_id));
    if (!admin) return { error: "forbidden" };
  }
  const rr = await Promise.all([
    sb.rest("deal_properties?deal_id=eq." + dealId + "&select=name,address,status&order=sort_order.asc"),
    sb.rest("proposals?deal_id=eq." + dealId + "&select=id,title,status&order=created_at.asc"),
    sb.rest("proposal_rounds?deal_id=eq." + dealId + "&select=proposal_id,round_no,from_party,status,rent_basis,base_rent_psf,opex_psf,size_sf,term_months,annual_escalation_pct,free_rent_months,ti_psf,summary&order=round_no.asc"),
    sb.rest("deal_steps?deal_id=eq." + dealId + "&select=id,phase,label,status,due_date&order=sort_order.asc"),
    sb.rest("deal_tasks?deal_id=eq." + dealId + "&select=id,title,due_date,done,priority&order=due_date.asc"),
    sb.rest("lease_abstracts?deal_id=eq." + dealId + "&select=premises,size_sf,commencement_date,expiration_date,base_rent_psf,escalations,options&limit=1")
  ]);
  const props = arr(rr[0]), proposals = arr(rr[1]), rounds = arr(rr[2]), steps = arr(rr[3]), tasks = arr(rr[4]), abst = arr(rr[5])[0];

  let t = "DEAL: " + (deal.client_name || "(unnamed client)") + "\n";
  t += "Stage: " + (deal.stage || "?") + "\n";
  t += "Commission: " + (deal.commission_amount != null ? money(deal.commission_amount) : (deal.commission_pct != null ? deal.commission_pct + "%" : "not set")) +
    (deal.commission_status ? (" (" + deal.commission_status + ")") : "") + (deal.deal_value != null ? ("; deal value " + money(deal.deal_value)) : "") + "\n";

  if (props.length) t += "\nBUILDINGS:\n" + props.map((p) => "  - " + p.name + (p.address ? (" (" + p.address + ")") : "") + (p.status ? (" [" + p.status + "]") : "")).join("\n") + "\n";

  if (proposals.length) {
    t += "\nPROPOSALS & ROUNDS:\n";
    proposals.forEach((pr) => {
      t += " " + (pr.title || "Proposal") + " [" + (pr.status || "") + "] (proposal_id:" + pr.id + ")\n";
      const rs = rounds.filter((r) => r.proposal_id === pr.id);
      t += rs.length ? (rs.map(fmtRound).join("\n") + "\n") : "  (no rounds logged)\n";
    });
  }

  if (steps.length) {
    const done = steps.filter((s) => s.status === "done").length;
    const open = steps.filter((s) => s.status !== "done" && s.status !== "na");
    t += "\nCHECKLIST (" + done + "/" + steps.length + " done). Open steps:\n" +
      (open.length ? open.slice(0, 20).map((s) => "  - [step_id:" + s.id + "] " + s.label + (s.due_date ? (" (due " + s.due_date + ")") : "")).join("\n") : "  (all complete)") + "\n";
  }
  const openTasks = tasks.filter((x) => !x.done);
  if (openTasks.length) t += "\nOPEN TASKS:\n" + openTasks.map((x) => "  - [task_id:" + x.id + "] " + x.title + (x.due_date ? (" (due " + x.due_date + ")") : "")).join("\n") + "\n";

  if (abst) t += "\nLEASE ABSTRACT: premises " + (abst.premises || "n/a") + ", size " + (abst.size_sf != null ? abst.size_sf + " SF" : "n/a") +
    ", term " + (abst.commencement_date || "?") + " to " + (abst.expiration_date || "?") + ", base " + psf(abst.base_rent_psf) + "/SF/mo" +
    ", escalations " + (abst.escalations || "n/a") + (abst.options ? ("; options: " + abst.options) : "") + "\n";

  return { label: deal.client_name || "this deal", text: t };
}

async function pipelineContext(userId) {
  const dr = await sb.rest("deals?owner_id=eq." + userId + "&select=id,client_name,stage,commission_amount,commission_pct,commission_status&order=created_at.desc");
  const deals = arr(dr);
  const tr = await sb.rest("deal_tasks?owner_id=eq." + userId + "&done=is.false&select=title,due_date");
  const tasks = arr(tr);
  const active = deals.filter((d) => d.stage !== "dead" && d.stage !== "executed");
  let t = "BROKER PIPELINE OVERVIEW\n";
  t += "Active deals: " + active.length + " (of " + deals.length + " total)\n";
  if (deals.length) t += "\nDEALS:\n" + deals.map((d) => "  - [deal_id:" + d.id + "] " + (d.client_name || "(unnamed)") + " — stage " + d.stage +
    (d.commission_amount != null ? (", commission " + money(d.commission_amount)) : "") + (d.commission_status ? (" [" + d.commission_status + "]") : "")).join("\n") + "\n";
  if (tasks.length) t += "\nOPEN TASKS: " + tasks.map((x) => x.title + (x.due_date ? (" (due " + x.due_date + ")") : "")).join("; ") + "\n";
  return { label: "your pipeline", text: t };
}

const SYSTEM =
  "You are Van, {{FIRM}}'s AI tenant-representation specialist, embedded in the Vantage deal platform. " +
  "If asked your name you are Van. You advise the BROKER (not the client) on how to move deals forward. Be concise, practical, and specific — a busy broker is reading. " +
  "When asked to draft an email or message, output ready-to-send text with a subject line where appropriate. When asked for next steps or " +
  "risks, give a short prioritized list. Use ONLY the facts in the provided context; never invent specific figures that aren't given — if a " +
  "number is unknown, say so or mark [TBD]. Prefer clean markdown (short paragraphs, bold labels, tight bullets). If the context is thin, say what you'd need.";

const ALLOWED = ["add_task", "complete_task", "set_step_status", "set_stage", "update_commission", "add_round", "open_model", "add_clip"];
const ACTIONS_DOC =
  "\n\nACTIONS — you CAN take actions for the broker (you are not just an advisor). They CONFIRM each one before it runs, so propose freely when asked. " +
  "When the broker asks you to do one of the things below, write a brief natural reply, THEN append an actions block on its own lines, exactly:\n" +
  "<<ACTIONS>>\n[{\"type\":\"...\",\"label\":\"...\",\"params\":{...}}]\n<<END>>\n" +
  "'label' is the short confirmation the broker sees (e.g. 'Add task: Call Savannah (due Jul 1)'). Only propose an action the broker clearly asked for or agreed to. Omit the block entirely when no action is needed. Never wrap the block in code fences. Never invent an id — only use task_id/step_id/proposal_id/deal_id values shown in the context.\n" +
  "add_task and add_clip work ANY time, even with no deal open — add_task creates a to-do for the broker; add_clip files an article/note into the BD newsletter clip bucket (propose it when the broker says things like 'add this to the newsletter', 'clip this', or 'save this for the monthly report'). If a task clearly relates to a deal in the context, set params.deal_id to that deal's deal_id to link it; otherwise leave it off. The OTHER actions each need a specific deal open in context; if none is open, ask the broker to open that deal first.\n" +
  "Allowed actions:\n" +
  "- add_task: params {title (required), due_date 'YYYY-MM-DD' (optional — always a real calendar date, never 'next Friday'), priority 'low'|'normal'|'high' (optional), deal_id (optional — a deal_id from context)}\n" +
  "- add_clip: params {title (short headline for the clip), url (optional link), note (optional — the broker's take, quoted or paraphrased from what they said)}\n" +
  "- complete_task: params {task_id}\n" +
  "- set_step_status: params {step_id, status 'done'|'active'|'pending'|'na'}  (use 'done' to check a step off)\n" +
  "- set_stage: params {stage 'needs'|'touring'|'evaluating'|'proposals'|'negotiation'|'executed'|'dead'}\n" +
  "- update_commission: params {commission_amount, commission_pct, commission_status 'pending'|'invoiced'|'paid', deal_value}  (include only the fields being set)\n" +
  "- add_round: params {proposal_id, from_party 'tenant'|'landlord', rent_basis 'FSG'|'MG'|'IG'|'NNN'|'NN'|'N'|'GROSS'|'ABS'|'OTHER', base_rent_psf ($/SF per MONTH), opex_psf ($/SF per MONTH), size_sf, term_months, annual_escalation_pct, free_rent_months, ti_psf, summary}  (include the numbers the broker gave; omit unknowns). base_rent_psf and opex_psf are dollars per square foot per MONTH; if the broker states a yearly rate (\"per year\", \"/yr\", \"annually\", or an office rate above about $15/SF with no period given), divide it by 12. Numbers as plain numbers (5.25, not \"$5.25/SF\"); term_months in months (5 years = 60). If base rent above $15/SF is truly monthly (the broker said so), add rent_period:'month' so it isn't questioned.\n" +
  "- open_model: params {} — opens the interactive occupancy/financial model for the current deal (it is already auto-populated from the deal's proposals + lease abstract, so you don't need to fill anything). Propose this when the broker asks to model, run the numbers, compare the options, see the financial analysis, or 'model stay-vs-go'.";

function okJSON(obj) { return { statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) }; }
// Van's actions block is model-written, so parse it tolerantly: a single object
// as well as an array, trailing commas, code fences around it, more than one
// block, and a block cut off before <<END>> (max_tokens) — which is stripped
// from the visible text rather than shown to the broker as raw JSON.
function parseBlock(body) {
  let t = String(body || "").replace(/```[a-z]*/gi, "").trim();
  if (!t) return [];
  t = t.replace(/,\s*([\]}])/g, "$1");          // trailing commas
  try {
    const j = JSON.parse(t);
    return Array.isArray(j) ? j : (j && typeof j === "object" ? [j] : []);
  } catch (e) { return []; }                     // truncated / malformed → no actions
}
function parseActions(text) {
  const BLOCK = /<<ACTIONS>>([\s\S]*?)(?:<<END>>|$)/g;
  let acts = [], m;
  while ((m = BLOCK.exec(text)) !== null) acts = acts.concat(parseBlock(m[1]));
  let clean = String(text || "").replace(BLOCK, "").replace(/<<END>>/g, "")
    .replace(/```[a-z]*\s*```/gi, "")            // fences left empty once the block is gone
    .trim();
  const seen = {};
  acts = acts.filter((a) => a && ALLOWED.indexOf(a.type) >= 0 && a.params && typeof a.params === "object" && !Array.isArray(a.params))
    .filter((a) => { const k = a.type + JSON.stringify(a.params); if (seen[k]) return false; seen[k] = 1; return true; })
    .slice(0, 5).map((a) => ({ type: a.type, label: String(a.label || a.type).slice(0, 140), params: a.params }));
  if (acts.length && !clean) clean = "Here's what I'll do — confirm below:";
  return { clean: clean, actions: acts };
}

// "Today" for resolving 'Friday', 'next week': the broker's own calendar date
// (sent by the browser), else Los Angeles — never UTC, which flips to tomorrow
// every afternoon Pacific time.
function laToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function isIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }

  const user = await sb.dealBrokerFromToken(body.token);
  if (!user) return { statusCode: 401, body: "unauthorized" };
  if (!process.env.ANTHROPIC_API_KEY) return { statusCode: 200, body: JSON.stringify({ error: "AI isn't configured yet (missing API key)." }) };

  const question = (body.question || "").toString().trim();
  if (!question) return { statusCode: 200, body: JSON.stringify({ error: "Ask a question." }) };

  let ctx;
  try {
    if (body.dealId) {
      ctx = await dealContext(String(body.dealId), user.id);
      if (ctx && ctx.error === "forbidden") return { statusCode: 200, body: JSON.stringify({ error: "You don't have access to that deal." }) };
      if (!ctx || ctx.error) ctx = await pipelineContext(user.id);
    } else {
      ctx = await pipelineContext(user.id);
    }
  } catch (e) { ctx = { label: "your work", text: "(context unavailable)" }; }

  const history = Array.isArray(body.history)
    // an empty turn (e.g. an assistant reply that was only an actions block) is
    // rejected by the API and would break every later question in the chat
    ? body.history.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim()).slice(-6)
    : [];
  const messages = history.concat([{ role: "user", content: question }]);
  const today = isIsoDate(body.today) ? body.today : laToday();
  const f = await firmLib.firm();
  const system = SYSTEM.replace(/\{\{FIRM\}\}/g, firmLib.nameOr(f, "the firm")) + ACTIONS_DOC + "\n\nToday's date is " + today + " (the broker's local date, Los Angeles) — use it to resolve 'tomorrow', 'Friday', 'next week', etc. into YYYY-MM-DD." +
    "\n\nCURRENT CONTEXT (" + (ctx.label || "") + "):\n" + (ctx.text || "(none)");

  try {
    const raw = await callClaude(system, messages);
    const parsed = parseActions(raw.text);
    let out = parsed.clean;
    if (!out) out = raw.text.trim() ? "I couldn't put that together — try asking again." : "(no response)";
    if (raw.cutOff) out += "\n\n(reply was cut off)";
    return okJSON({ text: out, actions: parsed.actions, context: ctx.label });
  } catch (e) {
    return okJSON({ error: e.message || "The assistant hit an error. Try again." });
  }
};
