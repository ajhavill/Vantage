// Vantage — deal-ai-abstract (Netlify BACKGROUND function).
//
// Reads an executed lease (PDF) with Claude and produces (a) the lease-abstract
// key terms + critical dates and (b) a TENANT-SIDE risk review flagging clauses
// worth a second look (relocation, opex exclusions, restoration/make-good, missing
// renewal language, personal guaranty, holdover, etc.). Background function (name
// ends "-background"): 202 immediately, up to 15 min.
//
// SAFETY: never clobbers a broker's manually-entered abstract. If an abstract row
// already exists for the deal, only its `data.__ai` is updated (the review +
// suggestions); the broker's top-level fields are untouched. If none exists, a new
// abstract is created pre-filled from the extraction for the broker to verify.
//
// Requires env var ANTHROPIC_API_KEY (+ the existing SUPABASE_URL / SERVICE_ROLE).

const sb = require("./_sb");

const NUMN = { anyOf: [{ type: "number" }, { type: "null" }] };
const STRN = { anyOf: [{ type: "string" }, { type: "null" }] };
const DATEN = { anyOf: [{ type: "string" }, { type: "null" }] };  // ISO yyyy-mm-dd or null
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    is_lease: { type: "boolean" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    abstract: {
      type: "object",
      additionalProperties: false,
      properties: {
        tenant_name: STRN, landlord_name: STRN, premises: STRN, size_sf: NUMN,
        commencement_date: DATEN, expiration_date: DATEN, base_rent_psf: NUMN,
        security_deposit: NUMN, escalations: STRN, options: STRN
      },
      required: ["tenant_name", "landlord_name", "premises", "size_sf", "commencement_date", "expiration_date", "base_rent_psf", "security_deposit", "escalations", "options"]
    },
    key_dates: {
      type: "array",
      items: { type: "object", additionalProperties: false, properties: { label: { type: "string" }, date: DATEN }, required: ["label", "date"] }
    },
    risk_review: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        properties: { severity: { type: "string", enum: ["high", "medium", "low"] }, issue: { type: "string" } },
        required: ["severity", "issue"]
      }
    }
  },
  required: ["is_lease", "confidence", "abstract", "key_dates", "risk_review"]
};

async function fetchPdfBase64(storagePath) {
  const url = process.env.SUPABASE_URL + "/storage/v1/object/deal-files/" + storagePath.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(url, { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY } });
  if (!res.ok) throw new Error("storage fetch " + res.status);
  return Buffer.from(await res.arrayBuffer()).toString("base64");
}

async function abstractWithClaude(pdfB64, filename) {
  const system =
    "You are an expert commercial real estate tenant-rep attorney's analyst at a tenant-rep brokerage. reviewing an EXECUTED " +
    "office lease on behalf of the TENANT. Do two things. (1) Abstract the key business terms exactly as written — never " +
    "infer a figure that isn't stated; use null for anything not found. Dates as ISO yyyy-mm-dd. size_sf and base_rent_psf " +
    "numeric; base_rent_psf is the starting base rent in dollars per square foot per MONTH. If the source states a yearly rate (\"per year\", \"/yr\", \"annually\", or an office rate above about $15/SF with no period given), divide it by 12; if it gives only a total monthly rent, divide that by the square footage. Put renewal/expansion/termination options and ROFO/ROFR into `options` as concise text. Pull every " +
    "date-driven obligation (renewal-notice deadline, option-exercise windows, expiration, early-termination notice, etc.) " +
    "into `key_dates` with a clear label. (2) Produce a TENANT-SIDE `risk_review`: flag clauses a tenant's broker should " +
    "double-check — landlord relocation rights, broad operating-expense pass-throughs or missing exclusions/caps, " +
    "restoration/make-good obligations, personal guaranty, harsh holdover premium, missing or weak renewal language, " +
    "co-tenancy, assignment/sublease restrictions, demolition/recapture. Each item: severity high|medium|low and a one-line " +
    "plain-English `issue` citing the concern. Be specific and practical; omit boilerplate that is standard and benign. If " +
    "the document is not actually a lease, set is_lease=false. Respond only with the structured result.";
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-opus-4-8",
      // adaptive thinking shares this budget; a long lease could spend all 8000
      // on thinking and return no answer at all
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA } },
      system: system,
      messages: [{
        role: "user",
        content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdfB64 }, title: filename || "lease.pdf" },
          { type: "text", text: "Abstract this executed lease and give me the tenant-side risk review per your instructions." }
        ]
      }]
    })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error && data.error.message) || ("Anthropic HTTP " + res.status));
  if (!data || typeof data !== "object") throw new Error("the AI service sent back an unreadable reply — try again");
  if (data.stop_reason === "refusal") throw new Error("The model's safety system declined this request.");
  if (data.stop_reason === "max_tokens") throw new Error("the document was too long to read in one go");
  const textBlock = (data.content || []).filter((b) => b.type === "text")[0];
  if (!textBlock || !textBlock.text) throw new Error("No abstraction returned.");
  let out;
  try { out = JSON.parse(textBlock.text); } catch (e) { throw new Error("the AI's answer was incomplete — try again"); }
  if (!out || typeof out !== "object" || Array.isArray(out)) throw new Error("the AI's answer was empty — try again");
  return out;
}

const WHDR = { "Content-Type": "application/json", Prefer: "return=minimal" };
function isIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
function dbMsg(r) { try { const j = JSON.parse(r.text || ""); if (j && j.message) return j.message; } catch (e) { /* not JSON */ } return r.text || ("HTTP " + r.status); }
function numOrNull(v) { return (typeof v === "number" && isFinite(v)) ? v : null; }
function strOrNull(v) { return (v == null || v === "") ? null : String(v); }

// Operator log (queryable). Never allowed to mask the original failure.
async function logFail(note, ctx) {
  try {
    await sb.rest("bd_job_runs", { method: "POST", headers: WHDR,
      body: JSON.stringify({ job: "deal-ai-abstract", ok: false, note: String(note).slice(0, 500), counts: ctx || null }) });
  } catch (e) { /* best-effort */ }
}

// A background function answers 202 before running, so the broker never sees a
// failure unless it is written somewhere they look. Only called AFTER deal
// ownership is proven. The marker goes in data.__ai — the field the deal page's
// "AI lease review" panel already renders — as a high-severity line, so it is
// visible with no page change; data.__ai_error keeps the raw reason.
//   * abstract exists → its typed fields are untouched; the failure line is put
//     at the top of the review (any earlier AI flags are kept below it)
//   * none exists    → a minimal, client-hidden placeholder abstract is created;
//     the next successful read fills it in (see __ai_placeholder below)
async function failAbstract(dealId, reason, meta) {
  const note = String(reason || "unknown error").slice(0, 300);
  await logFail(note, { dealId: dealId, file: meta.filename });
  const at = new Date().toISOString();
  const line = { severity: "high", issue: "⚠ The AI couldn't read " + (meta.filename || "the lease") + " — " + note + ". Nothing was abstracted; run “Read the lease” again." };
  try {
    const r = await sb.rest("lease_abstracts?deal_id=eq." + dealId + "&select=id,data&order=created_at&limit=1");
    const existing = r.ok && r.data && r.data[0];
    let w;
    if (existing) {
      const data = Object.assign({}, existing.data || {});
      const prev = data.__ai && Array.isArray(data.__ai.review) ? data.__ai.review.filter((x) => !(x && /^⚠ The AI couldn't read/.test(x.issue || ""))) : [];
      data.__ai = Object.assign({}, data.__ai || {}, { review: [line].concat(prev), confidence: "failed", failed: true, at: at });
      data.__ai_error = { error: note, filename: meta.filename || null, source_path: meta.source_path || null, at: at };
      w = await sb.rest("lease_abstracts?id=eq." + existing.id, { method: "PATCH", headers: WHDR, body: JSON.stringify({ data: data, updated_at: at }) });
    } else {
      w = await sb.rest("lease_abstracts", { method: "POST", headers: WHDR, body: JSON.stringify({
        deal_id: dealId, client_visible: false,
        data: {
          __ai_placeholder: true,
          __ai: { review: [line], confidence: "failed", failed: true, is_lease: true, filename: meta.filename || null, source_path: meta.source_path || null, at: at },
          __ai_error: { error: note, filename: meta.filename || null, source_path: meta.source_path || null, at: at }
        }
      }) });
    }
    if (!w.ok) console.log("ai-abstract: failure marker write rejected:", w.text);
  } catch (e) { console.log("ai-abstract: failure marker write failed:", e.message); }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }

  const user = await sb.dealBrokerFromToken(body.token);
  if (!user) { console.log("ai-abstract: unauthorized"); await logFail("unauthorized — broker token rejected", null); return { statusCode: 401, body: "unauthorized" }; }

  const dealId = String(body.dealId || ""), storagePath = String(body.storagePath || "");
  if (!sb.isUuid(dealId) || !storagePath) { await logFail("missing fields", { dealId: dealId }); return { statusCode: 400, body: "missing fields" }; }

  // Ownership before ANY write to the deal's abstract (service_role bypasses RLS).
  let deal = null;
  try { const r = await sb.rest("deals?id=eq." + dealId + "&select=id,owner_id,org_id&limit=1"); deal = r.data && r.data[0]; } catch (e) {}
  // same rule as can_access_deal(): the owner, an org admin of the deal's org, or a platform admin
  const canAccess = deal && (deal.owner_id === user.id || user.role === "platform_admin" || (user.role === "org_admin" && deal.org_id === user.org_id));
  if (!canAccess) { console.log("ai-abstract: deal not owned by user"); await logFail("deal not found or not owned by caller", { dealId: dealId }); return { statusCode: 403, body: "forbidden" }; }

  const meta = { filename: body.filename || null, source_path: storagePath };
  if (!process.env.ANTHROPIC_API_KEY) { console.log("ai-abstract: ANTHROPIC_API_KEY not set"); await failAbstract(dealId, "ANTHROPIC_API_KEY is not set on the site", meta); return { statusCode: 500, body: "no key" }; }
  if (!sb.safePath(storagePath)) { await failAbstract(dealId, "the upload path was invalid", meta); return { statusCode: 400, body: "bad path" }; }
  if (storagePath.split("/")[0] !== dealId) { console.log("ai-abstract: path/deal mismatch"); await failAbstract(dealId, "the upload path did not match this deal", meta); return { statusCode: 400, body: "bad path" }; }

  let pdfB64;
  try { pdfB64 = await fetchPdfBase64(storagePath); }
  catch (e) { console.log("ai-abstract: pdf fetch failed:", e.message); await failAbstract(dealId, "couldn't read the uploaded file back from storage (" + e.message + ")", meta); return { statusCode: 200, body: "pdf fetch failed" }; }

  let ex;
  try { ex = await abstractWithClaude(pdfB64, body.filename); }
  catch (e) { console.log("ai-abstract: abstraction failed:", e.message); await failAbstract(dealId, e.message || String(e), meta); return { statusCode: 200, body: "abstract failed" }; }

  const ab = (ex.abstract && typeof ex.abstract === "object") ? ex.abstract : {};
  const aiMeta = {
    review: Array.isArray(ex.risk_review) ? ex.risk_review.filter((r) => r && r.issue) : [],
    confidence: ex.confidence || "low",
    is_lease: ex.is_lease !== false,
    filename: body.filename || null,
    source_path: storagePath,
    at: new Date().toISOString()
  };

  // Dates must be real YYYY-MM-DD for the date columns (and the critical-dates
  // feed). "Upon substantial completion…", "2027-02-30" or "January 31, 2032"
  // would make the whole INSERT fail, so a non-ISO date is kept as TEXT on a
  // key_dates line (date left blank) for the broker to resolve by hand.
  const keyDates = [];
  const dateField = (v, label) => {
    if (v == null || v === "") return null;
    if (isIsoDate(v)) return v;
    keyDates.push({ label: label + " (as written: " + String(v).slice(0, 200) + ")", date: null });
    return null;
  };
  const commencement = dateField(ab.commencement_date, "Commencement");
  const expiration = dateField(ab.expiration_date, "Expiration");
  (Array.isArray(ex.key_dates) ? ex.key_dates : []).forEach((k) => {
    if (!k || !(k.label || k.date)) return;
    const label = strOrNull(k.label) || "Critical date";
    if (k.date == null || k.date === "" || isIsoDate(k.date)) keyDates.push({ label: label, date: k.date || null });
    else keyDates.push({ label: label + " (as written: " + String(k.date).slice(0, 200) + ")", date: null });
  });

  // does an abstract already exist for this deal?
  let existing = null;
  try { const r = await sb.rest("lease_abstracts?deal_id=eq." + dealId + "&select=id,data,tenant_name,landlord_name,premises,size_sf,commencement_date,expiration_date,base_rent_psf,security_deposit,escalations,options,key_dates&order=created_at&limit=1"); existing = r.ok && r.data && r.data[0]; } catch (e) {}
  // a placeholder left by an earlier FAILED read — fill it, but only the columns still
  // empty: the broker may have typed terms into it since (Save doesn't clear the flag)
  const placeholder = !!(existing && existing.data && existing.data.__ai_placeholder);

  const fields = {
    tenant_name: strOrNull(ab.tenant_name), landlord_name: strOrNull(ab.landlord_name), premises: strOrNull(ab.premises),
    size_sf: numOrNull(ab.size_sf), commencement_date: commencement, expiration_date: expiration,
    base_rent_psf: numOrNull(ab.base_rent_psf), security_deposit: numOrNull(ab.security_deposit),
    escalations: strOrNull(ab.escalations), options: strOrNull(ab.options),
    key_dates: keyDates
  };

  let w;
  try {
    if (existing && !placeholder) {
      // SAFE: never touch the broker's typed fields — only merge the AI review into data
      const mergedData = Object.assign({}, existing.data || {}, { __ai: aiMeta });
      delete mergedData.__ai_error;
      w = await sb.rest("lease_abstracts?id=eq." + existing.id, {
        method: "PATCH", headers: WHDR,
        body: JSON.stringify({ data: mergedData, updated_at: new Date().toISOString() })
      });
    } else if (existing && placeholder) {
      const fill = {};
      Object.keys(fields).forEach((k) => {
        const cur = existing[k];
        const empty = cur == null || cur === "" || (k === "key_dates" && Array.isArray(cur) && !cur.length);
        if (empty) fill[k] = fields[k];
      });
      const phData = Object.assign({}, existing.data || {}, { __ai: aiMeta });
      delete phData.__ai_placeholder; delete phData.__ai_error;
      w = await sb.rest("lease_abstracts?id=eq." + existing.id, {
        method: "PATCH", headers: WHDR,
        body: JSON.stringify(Object.assign(fill, { data: phData, updated_at: new Date().toISOString() }))
      });
    } else {
      // create a pre-filled abstract for the broker to verify; keep it hidden from the client
      w = await sb.rest("lease_abstracts", {
        method: "POST", headers: WHDR,
        body: JSON.stringify(Object.assign({ deal_id: dealId }, fields, { data: { __ai: aiMeta }, client_visible: false }))
      });
    }
  } catch (e) { w = { ok: false, text: e.message }; }
  // sb.rest resolves on a non-2xx reply — check it, or a rejected write logs "success"
  if (!w.ok) {
    console.log("ai-abstract: write failed:", w.text);
    await failAbstract(dealId, "the abstract couldn't be saved (" + String(dbMsg(w)).slice(0, 160) + ")", meta);
    return { statusCode: 200, body: "save failed" };
  }
  console.log("ai-abstract:", existing && !placeholder ? "merged review into existing abstract " + existing.id : "wrote pre-filled abstract for deal " + dealId);
  return { statusCode: 200, body: JSON.stringify({ ok: true, risks: aiMeta.review.length }) };
};
