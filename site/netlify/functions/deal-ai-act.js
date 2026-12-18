// Vantage — deal-ai-act. Executes a SINGLE action Van proposed, after the broker
// confirmed it in the UI. Validates the broker owns the deal and that any
// referenced id (task/step/proposal) belongs to that deal, then performs it with
// the service role. Additive / reversible operations only.

const sb = require("./_sb");

const STAGES = ["needs", "touring", "evaluating", "proposals", "negotiation", "executed", "dead"];
const STEP_ST = ["done", "active", "pending", "na"];
const COMM_ST = ["pending", "invoiced", "paid"];
const PARTY = ["tenant", "landlord"];
const BASES = ["FSG", "MG", "IG", "NNN", "NN", "N", "GROSS", "ABS", "OTHER"];
const PRIS = ["low", "normal", "high"];

// "Today" (e.g. commission_paid_on) is the broker's date sent by the browser, else
// the Los Angeles calendar date — never UTC — after 4-5pm Pacific the UTC date is already tomorrow.
function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function okJSON(o) { return { statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) }; }
const WHDR = { "Content-Type": "application/json", Prefer: "return=minimal" };

// Van's params come from the model, so numbers arrive as "45k", "$45,000", "4%",
// "$5.25/SF/mo" or "5 years". Each parser returns { v } on success (v may be null
// when the field was left out) or { bad: true } when a value was given but can't
// be read — the caller turns that into an error instead of writing NULL.
const ABSENT = { v: null };
function given(v) { return !(v == null || (typeof v === "string" && v.trim() === "")); }
function parseNumber(v) {
  if (!given(v)) return ABSENT;
  if (typeof v === "number") return isFinite(v) ? { v: v } : { bad: true };
  if (typeof v !== "string") return { bad: true };
  const m = v.trim().toLowerCase().replace(/[$,\s]/g, "").match(/^(-?\d*\.?\d+)(k|m|mm|%)?$/);
  if (!m) return { bad: true };
  let n = Number(m[1]);
  if (m[2] === "k") n *= 1e3; else if (m[2] === "m" || m[2] === "mm") n *= 1e6;
  return isFinite(n) ? { v: n } : { bad: true };
}
// $/SF figures: tolerate a trailing "/SF", "psf", "/SF/mo". A stated yearly
// period is flagged (yearly: true) so the caller can ask instead of guessing.
function parsePsf(v) {
  if (typeof v !== "string") return parseNumber(v);
  let s = v.trim().toLowerCase();
  const yearly = /(\/\s*(yr|year)|per\s+(yr|year)|annual|\bpa\b|\/\s*y\b)/.test(s);
  s = s.replace(/\s*(\/|per)?\s*(p?sf|sq\.?\s*ft\.?|square\s+f(oo|ee)t)\b.*$/, "")
       .replace(/\s*(\/|per)\s*(mo|month|yr|year|y)\b.*$/, "")
       .replace(/\s*(monthly|annually|annual)$/, "");
  const r = parseNumber(s);
  if (r.v != null && yearly) r.yearly = true;
  return r;
}
// Months: "60", "60 months", "5 years", "5 yrs", "5y".
function parseMonths(v) {
  if (typeof v !== "string") return parseNumber(v);
  const m = v.trim().toLowerCase().match(/^(\d*\.?\d+)\s*(years?|yrs?|y|months?|mos?|m)?$/);
  if (!m) return { bad: true };
  const n = Number(m[1]) * (m[2] && m[2][0] === "y" ? 12 : 1);
  return isFinite(n) ? { v: n } : { bad: true };
}
function isIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
// Every write is checked: sb.rest RESOLVES on a non-2xx reply (it never throws),
// so an unchecked write would report "✓ Done" for something that never saved.
async function write(path, method, row) {
  const r = await sb.rest(path, { method: method, headers: WHDR, body: JSON.stringify(row) });
  if (r.ok) return null;
  let why = "";
  try { const j = JSON.parse(r.text || "{}"); why = j.message || j.hint || ""; } catch (e) { why = r.text || ""; }
  return okJSON({ error: "Couldn't save that (" + (String(why).slice(0, 160) || ("HTTP " + r.status)) + "). Nothing was changed." });
}

async function ownsDeal(dealId, user) {
  const r = await sb.rest("deals?id=eq." + encodeURIComponent(dealId) + "&select=id,owner_id,org_id&limit=1");
  const d = r.data && r.data[0];
  if (!d) return null;
  if (d.owner_id === user.id) return d;
  const pr = await sb.rest("profiles?id=eq." + user.id + "&select=role,org_id&limit=1");
  const p = pr.data && pr.data[0];
  if (p && (p.role === "platform_admin" || (p.role === "org_admin" && p.org_id === d.org_id))) return d;
  return null;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Use POST." };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }

  const user = await sb.dealBrokerFromToken(body.token);
  if (!user) return { statusCode: 401, body: "unauthorized" };

  const dealId = String(body.dealId || "");
  const action = body.action || {};
  const type = action.type;
  const p = action.params || {};

  // add_clip is deal-independent: it files a newsletter clip into bd_clips (BD module).
  if (type === "add_clip") {
    if (!p.title && !p.url && !p.note) return okJSON({ error: "The clip needs at least a title, link, or note." });
    if ([p.title, p.url, p.note].some((x) => x != null && typeof x !== "string")) return okJSON({ error: "The clip's title, link and note must be plain text." });
    const pr = await sb.rest("profiles?id=eq." + user.id + "&select=org_id&limit=1");
    const orgId = pr.data && pr.data[0] && pr.data[0].org_id;
    if (!orgId) return okJSON({ error: "No org on your profile." });
    const clip = {
      org_id: orgId, created_by: user.id, source: "van",
      url: p.url ? String(p.url).slice(0, 1000) : null,
      title: p.title ? String(p.title).slice(0, 300) : null,
      note: p.note ? String(p.note).slice(0, 2000) : null
    };
    const fail = await write("bd_clips", "POST", clip);
    if (fail) return fail;
    return okJSON({ message: "Filed for the newsletter: " + (clip.title || clip.url || "note") });
  }

  // Resolve the deal this action targets: the open deal, or (for add_task) a deal linked via params.
  const targetDeal = dealId || String((p && p.deal_id) || "");
  if (type !== "add_task" && !targetDeal) return okJSON({ error: "Open a deal first — that action needs a specific deal." });

  let deal = null;
  if (targetDeal) {
    deal = await ownsDeal(targetDeal, user);
    if (!deal) return okJSON({ error: "You don't have access to that deal." });
  }

  try {
    if (type === "add_task") {
      if (!p.title || (typeof p.title !== "string" && typeof p.title !== "number")) return okJSON({ error: "The task needs a title." });
      const due = given(p.due_date) ? String(p.due_date).trim() : null;
      if (due && !isIsoDate(due)) return okJSON({ error: "Couldn't read the due date “" + String(p.due_date).slice(0, 40) + "” — ask Van again with a specific date (YYYY-MM-DD)." });
      const row = { owner_id: user.id, deal_id: deal ? deal.id : null, title: String(p.title).slice(0, 300), due_date: due, priority: PRIS.indexOf(p.priority) >= 0 ? p.priority : "normal" };
      const fail = await write("deal_tasks", "POST", row);
      if (fail) return fail;
      return okJSON({ message: "Added task: " + row.title + (row.due_date ? (" (due " + row.due_date + ")") : "") });
    }

    if (type === "complete_task") {
      const id = String(p.task_id || "");
      const chk = await sb.rest("deal_tasks?id=eq." + encodeURIComponent(id) + "&deal_id=eq." + deal.id + "&select=id,title&limit=1");
      const row = chk.data && chk.data[0];
      if (!row) return okJSON({ error: "Couldn't find that task on this deal." });
      const fail = await write("deal_tasks?id=eq." + encodeURIComponent(id), "PATCH", { done: true, completed_at: new Date().toISOString() });
      if (fail) return fail;
      return okJSON({ message: "Completed task: " + row.title });
    }

    if (type === "set_step_status") {
      const id = String(p.step_id || "");
      // A missing status means "check it off"; anything else must be a real status.
      const st = given(p.status) ? p.status : "done";
      if (STEP_ST.indexOf(st) < 0) return okJSON({ error: "Unknown checklist status “" + String(p.status).slice(0, 40) + "” — use done, active, pending or na." });
      const chk = await sb.rest("deal_steps?id=eq." + encodeURIComponent(id) + "&deal_id=eq." + deal.id + "&select=id,label&limit=1");
      const row = chk.data && chk.data[0];
      if (!row) return okJSON({ error: "Couldn't find that checklist step on this deal." });
      const fail = await write("deal_steps?id=eq." + encodeURIComponent(id), "PATCH", { status: st, completed_at: st === "done" ? new Date().toISOString() : null });
      if (fail) return fail;
      return okJSON({ message: (st === "done" ? "Checked off: " : ("Marked " + st + ": ")) + row.label });
    }

    if (type === "set_stage") {
      if (STAGES.indexOf(p.stage) < 0) return okJSON({ error: "Unknown stage." });
      const fail = await write("deals?id=eq." + deal.id, "PATCH", { stage: p.stage, updated_at: new Date().toISOString() });
      if (fail) return fail;
      return okJSON({ message: "Moved the deal to “" + p.stage + "”." });
    }

    if (type === "update_commission") {
      const patch = {};
      const amt = parseNumber(p.commission_amount), pct = parseNumber(p.commission_pct), dv = parseNumber(p.deal_value);
      if (amt.bad) return okJSON({ error: "Couldn't read the commission amount “" + String(p.commission_amount).slice(0, 40) + "” as a number." });
      if (pct.bad) return okJSON({ error: "Couldn't read the commission % “" + String(p.commission_pct).slice(0, 40) + "” as a number." });
      if (dv.bad) return okJSON({ error: "Couldn't read the deal value “" + String(p.deal_value).slice(0, 40) + "” as a number." });
      if ([amt.v, pct.v, dv.v].some((n) => n != null && n < 0)) return okJSON({ error: "Commission figures can't be negative." });
      if (pct.v != null && pct.v > 100) return okJSON({ error: "A commission of " + pct.v + "% looks wrong — give the percent as a number like 4." });
      if (amt.v != null) patch.commission_amount = Math.round(amt.v * 100) / 100;
      if (pct.v != null) patch.commission_pct = pct.v;
      if (dv.v != null) patch.deal_value = Math.round(dv.v * 100) / 100;
      if (given(p.commission_status)) {
        if (COMM_ST.indexOf(p.commission_status) < 0) return okJSON({ error: "Unknown commission status — use pending, invoiced or paid." });
        patch.commission_status = p.commission_status;
      }
      if (!Object.keys(patch).length) return okJSON({ error: "Nothing to update on the commission." });
      const needCur = patch.commission_status === "paid" || (patch.commission_amount == null && (patch.commission_pct != null || patch.deal_value != null));
      let c = null;
      if (needCur) {
        const cur = await sb.rest("deals?id=eq." + deal.id + "&select=commission_amount,commission_pct,deal_value,commission_status,commission_paid_on&limit=1");
        c = cur.ok && cur.data && cur.data[0];
      }
      // Stamp the paid date only when it becomes paid — re-saying "paid" on a deal
      // collected last year must not move its collection date (and Collected YTD).
      if (patch.commission_status === "paid" && !(c && c.commission_status === "paid" && c.commission_paid_on)) {
        patch.commission_paid_on = isIsoDate(body.today) ? body.today : today();
      }
      // The % or deal value changed but no amount was given: if the stored amount
      // was the derived one (old value × old %), or there is none yet, derive it so
      // the deal doesn't show a stale or missing dollar figure. A hand-entered
      // amount is left alone.
      if (patch.commission_amount == null && (patch.commission_pct != null || patch.deal_value != null) && c) {
        const nv = patch.deal_value != null ? patch.deal_value : (c.deal_value != null ? Number(c.deal_value) : null);
        const np = patch.commission_pct != null ? patch.commission_pct : (c.commission_pct != null ? Number(c.commission_pct) : null);
        let derive = c.commission_amount == null;
        if (!derive && c.commission_pct != null && c.deal_value != null) {
          const oldDerived = Math.round(Number(c.deal_value) * Number(c.commission_pct) / 100);
          derive = Math.abs(Number(c.commission_amount) - oldDerived) <= 1;
        }
        if (derive && nv != null && np != null) patch.commission_amount = Math.round(nv * np / 100);
      }
      const fail = await write("deals?id=eq." + deal.id, "PATCH", patch);
      if (fail) return fail;
      return okJSON({ message: "Updated the commission" + (patch.commission_amount != null ? (" ($" + Number(patch.commission_amount).toLocaleString("en-US") + ")") : "") + "." });
    }

    if (type === "add_round") {
      const pid = String(p.proposal_id || "");
      const chk = await sb.rest("proposals?id=eq." + encodeURIComponent(pid) + "&deal_id=eq." + deal.id + "&select=id,title&limit=1");
      const pr = chk.data && chk.data[0];
      if (!pr) return okJSON({ error: "Couldn't find that proposal on this deal." });
      // Parse every figure; a value that was given but can't be read is an error,
      // never a silently blank field on a round marked FINAL.
      const F = {
        base_rent_psf: parsePsf(p.base_rent_psf), opex_psf: parsePsf(p.opex_psf), size_sf: parseNumber(p.size_sf),
        term_months: parseMonths(p.term_months), annual_escalation_pct: parseNumber(p.annual_escalation_pct),
        free_rent_months: parseMonths(p.free_rent_months), ti_psf: parsePsf(p.ti_psf)
      };
      const badKey = Object.keys(F).filter((k) => F[k].bad)[0];
      if (badKey) return okJSON({ error: "Couldn't read " + badKey.replace(/_/g, " ") + " “" + String(p[badKey]).slice(0, 40) + "” as a number. Nothing was logged." });
      if (Object.keys(F).some((k) => F[k].v != null && F[k].v < 0)) return okJSON({ error: "Round figures can't be negative. Nothing was logged." });
      let basis = null;
      if (given(p.rent_basis)) {
        basis = String(p.rent_basis).trim().toUpperCase().replace(/[^A-Z]/g, "");
        if (basis === "FULLSERVICE" || basis === "FULLSERVICEGROSS") basis = "FSG";
        if (BASES.indexOf(basis) < 0) return okJSON({ error: "Unknown rent basis “" + String(p.rent_basis).slice(0, 30) + "” — use one of " + BASES.join(", ") + "." });
      }
      // Rent on a round is $/SF per MONTH. A yearly rate (stated, or an office rate
      // above ~$15/SF, or opex above ~$5/SF — opex is usually quoted yearly) is almost
      // always a slip — ask rather than store it 12× too high.
      const rentChk = [["base_rent_psf", "base rent"], ["opex_psf", "opex"]];
      for (let i = 0; i < rentChk.length; i++) {
        const k = rentChk[i][0], f = F[k];
        if (f.v != null && (f.yearly || (f.v > (k === "base_rent_psf" ? 15 : 5) && p.rent_period !== "month"))) {
          return okJSON({ error: "The " + rentChk[i][1] + " of $" + f.v + "/SF looks like a YEARLY rate. Rounds are stored per MONTH ($" + (f.v / 12).toFixed(2) + "/SF/mo if it's yearly). Tell Van which it is and confirm again. Nothing was logged." });
        }
      }
      const term = F.term_months.v == null ? null : Math.round(F.term_months.v);
      if (term != null && (term < 1 || term > 600)) return okJSON({ error: "A " + term + "-month term looks wrong. Nothing was logged." });
      if (F.size_sf.v != null && F.size_sf.v > 50000000) return okJSON({ error: "A size of " + F.size_sf.v + " SF looks wrong. Nothing was logged." });
      if (basis == null && Object.keys(F).every((k) => F[k].v == null)) {
        return okJSON({ error: "That round has no economics (rent, size, term…) — tell Van the terms and try again. Nothing was logged." });
      }
      let nextNo = 1;
      const rr = await sb.rest("proposal_rounds?proposal_id=eq." + encodeURIComponent(pid) + "&select=round_no&order=round_no.desc&limit=1");
      if (rr.data && rr.data[0]) nextNo = (rr.data[0].round_no || 0) + 1;
      const row = {
        deal_id: deal.id, proposal_id: pid, round_no: nextNo,
        from_party: PARTY.indexOf(p.from_party) >= 0 ? p.from_party : "landlord",
        status: "final", source: "manual",
        rent_basis: basis,
        base_rent_psf: F.base_rent_psf.v, opex_psf: F.opex_psf.v, size_sf: F.size_sf.v,
        term_months: term, annual_escalation_pct: F.annual_escalation_pct.v,
        free_rent_months: F.free_rent_months.v, ti_psf: F.ti_psf.v,
        summary: p.summary ? String(p.summary).slice(0, 500) : null, created_by: user.id
      };
      const fail = await write("proposal_rounds", "POST", row);
      if (fail) return fail;
      return okJSON({ message: "Logged round " + nextNo + " on " + (pr.title || "the proposal") + "." });
    }

    return okJSON({ error: "That action isn't supported yet." });
  } catch (e) {
    return okJSON({ error: e.message || "The action failed. Try again." });
  }
};
