// Vantage CRM — crm-campaign-send-background: sends a campaign's queued emails through
// Resend's batch endpoint, 100 per call (BACKGROUND function: 202 at once, up to 15 min).
//
// Called by crm-campaign (send now / resume) and crm-automations (schedules, nurture,
// lease triggers, resuming anything left over), with x-crm-internal = HMAC of the
// campaign id, or by a signed-in broker of the same firm with {campaign_id}.
//
// Never double-sends: each batch is claimed in the database (queued -> sending) before
// the call to Resend, so a second sender running at the same time gets other people,
// and a re-run after a timeout picks up only what is still queued. Each batch is also
// sent with an Idempotency-Key. Right before each batch it re-checks opt-outs.
// Sends nothing unless the brand kit is complete, RESEND_API_KEY is set and Resend
// says the sending domain is verified.

const sb = require("./_sb");
const M = require("./_email-render");
const crypto = require("crypto");
const enc = encodeURIComponent;
const BATCH = 100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(fn, args) {
  const r = await sb.rest("rpc/" + fn, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) });
  if (!r.ok) { const e = new Error(fn + " " + r.status); e.status = r.status; throw e; }
  return r.data;
}

// The blocks/subject one recipient gets: the campaign's own, or (automations) the
// approved snapshot of the template chosen for them.
function contentFor(c, rec) {
  if (c.kind === "nurture" || c.kind === "lease_trigger") {
    const snap = ((c.automation || {}).snapshot || []);
    const t = snap.filter((x) => x.template_id === rec.template_id)[0] || snap[0];
    return t ? { blocks: t.blocks, subject: t.subject, preheader: t.preheader } : null;
  }
  return { blocks: c.blocks, subject: c.subject, preheader: c.preheader };
}

async function processCampaign(campaignId, opts) {
  opts = opts || {};
  const deadline = Date.now() + (opts.budgetMs || 12 * 60 * 1000);
  const env = process.env;
  const site = M.siteUrl(env), secret = M.linkSecret(env), key = env.RESEND_API_KEY;
  let sent = 0, batches = 0;
  let domainChecked = false;

  for (;;) {
    if (Date.now() > deadline) return { sent, batches, stopped: "time" };
    const cr = await sb.rest("crm_campaigns?id=eq." + enc(campaignId) + "&select=*&limit=1");
    const c = cr.ok && Array.isArray(cr.data) ? cr.data[0] : null;
    if (!c) return { sent, batches, stopped: "missing" };
    const isAuto = c.kind === "nurture" || c.kind === "lease_trigger";
    if (!(c.status === "sending" || (isAuto && c.status === "approved"))) return { sent, batches, stopped: "status " + c.status };

    const { settings, firmName } = await M.loadSettings(sb, c.org_id);
    const s = settings || {};
    const rd = M.sendReadiness(s, env);
    if (!rd.ok) { await M.patchCampaign(sb, c.id, { last_error: "Not sending yet: " + rd.problems.join(" ") }); return { sent, batches, stopped: "not ready" }; }
    if (!domainChecked) {
      const d = await M.resendDomain(key, s.sending_domain);
      if (d.status !== "verified") { await M.patchCampaign(sb, c.id, { last_error: "Not sending yet: the sending domain isn't verified in Resend." }); return { sent, batches, stopped: "domain" }; }
      domainChecked = true;
    }

    const claimed = await rpc("crm_claim_recipients", { p_campaign: c.id, p_limit: BATCH });
    if (!Array.isArray(claimed) || !claimed.length) {
      if (!isAuto) {
        const left = await sb.rest("crm_campaign_recipients?campaign_id=eq." + enc(c.id) + "&status=in.(queued,sending)&select=id&limit=1");
        if (left.ok && Array.isArray(left.data) && !left.data.length) await M.patchCampaign(sb, c.id, { status: "sent", sent_at: new Date().toISOString(), last_error: null });
      }
      await rpc("crm_campaign_stats", { p_campaign: c.id }).catch(() => null);
      return { sent, batches, stopped: "done" };
    }

    // re-check opt-outs and load names for merge fields
    const ids = claimed.map((r) => r.contact_id).filter(Boolean);
    const contacts = ids.length ? await M.fetchAll(sb, "prospect_contacts?id=in.(" + ids.join(",") + ")&select=id,first_name,last_name,full_name,marketing_status,email_status,company:prospect_companies(name,status)") : [];
    const byId = new Map(contacts.map((x) => [x.id, x]));
    const supp = await M.loadSuppressions(sb, c.org_id);
    const results = [], msgs = [], order = [];
    let sender = null;
    if (c.sender_id) { const pr = await sb.rest("profiles?id=eq." + enc(c.sender_id) + "&select=email&limit=1"); sender = pr.ok && pr.data && pr.data[0]; }

    claimed.forEach((r) => {
      const ct = byId.get(r.contact_id) || {};
      const person = { contact: Object.assign({ work_email: r.email }, ct, { work_email: r.email }), company: ct.company || {} };
      const why = M.exclusionReason(person, { suppressions: supp, onlySubscribed: !!c.only_subscribed }, null);
      if (why) { results.push({ id: r.id, skip: true, error: M.EXCLUDE_LABELS[why] }); return; }
      const content = contentFor(c, r);
      if (!content) { results.push({ id: r.id, ok: false, error: "No approved template" }); return; }
      try {
        const msg = M.buildMessage({ settings: s, firmName, site, to: r.email, subject: content.subject, preheader: content.preheader, blocks: content.blocks,
          recipient: { first_name: ct.first_name || (ct.full_name || "").split(" ")[0], last_name: ct.last_name, full_name: ct.full_name, company_name: ct.company && ct.company.name },
          links: M.makeLinks(site, r.token, secret), replyTo: sender && sender.email, token: r.token });
        msgs.push(msg); order.push({ id: r.id, subject: content.subject });
      } catch (e) { results.push({ id: r.id, ok: false, error: e.message }); }
    });

    if (msgs.length) {
      const idem = "crm-" + c.id.slice(0, 8) + "-" + crypto.createHash("sha256").update(order.map((x) => x.id).join(",")).digest("hex").slice(0, 32);
      let res;
      try { res = await M.resendBatch(key, msgs, idem); }
      catch (e) { res = { ok: false, status: 0, error: "Couldn't reach Resend: " + e.message, ambiguous: true }; }
      if (res.ok && res.ids.length === msgs.length) {
        order.forEach((x, i) => results.push({ id: x.id, ok: true, resend_id: res.ids[i], subject: x.subject }));
        sent += msgs.length;
      } else if (!res.ambiguous && (res.status === 429 || res.status >= 500)) {
        // refused before anything was accepted: put them back and stop for now
        order.forEach((x) => results.push({ id: x.id, requeue: true, error: "Resend busy (" + res.status + "), will retry" }));
        await rpc("crm_mark_results", { p_campaign: c.id, p_rows: results });
        await M.patchCampaign(sb, c.id, { last_error: "Resend was busy; the rest will go on the next run." });
        return { sent, batches, stopped: "busy" };
      } else {
        order.forEach((x) => results.push({ id: x.id, ok: false, error: res.error || ("Resend said " + res.status) }));
      }
    }
    await rpc("crm_mark_results", { p_campaign: c.id, p_rows: results });
    batches++;
    if (opts.maxBatches && batches >= opts.maxBatches) return { sent, batches, stopped: "max" };
    await sleep(opts.pauseMs == null ? 600 : opts.pauseMs);   // stay under Resend's rate limit
  }
}

exports.processCampaign = processCampaign;
exports.handler = async (event) => {
  if (!sb.configured()) return { statusCode: 200, body: "not set up" };
  let body; try { body = JSON.parse(event.body || "{}"); } catch (e) { return { statusCode: 400, body: "bad body" }; }
  const id = body.campaign_id;
  if (!sb.isUuid(id)) return { statusCode: 400, body: "bad id" };
  const h = event.headers || {};
  const secret = M.linkSecret();
  let allowed = false;
  const sig = h["x-crm-internal"] || h["X-Crm-Internal"];
  // constant-time compare (length-checked) so the signature can't be guessed byte by byte
  if (secret && sig && M.safeEqual(sig, M.internalSig(secret, id))) allowed = true;
  if (!allowed) {
    const a = h.authorization || h.Authorization || "";
    const m = /^Bearer\s+(.+)$/i.exec(a);
    const user = await sb.brokerFromToken((m && m[1]) || body.token);
    if (user && user.role !== "assistant") {
      const r = await sb.rest("crm_campaigns?id=eq." + enc(id) + "&org_id=eq." + enc(user.org_id) + "&select=id&limit=1");
      allowed = r.ok && Array.isArray(r.data) && r.data.length === 1;
    }
  }
  if (!allowed) return { statusCode: 401, body: "unauthorized" };
  try {
    const r = await processCampaign(id);
    return { statusCode: 200, body: JSON.stringify(r) };
  } catch (e) {
    console.error("crm-campaign-send", e);
    try { await M.patchCampaign(sb, id, { last_error: "Sending stopped: " + String(e.message || e).slice(0, 300) }); } catch (x) { /* tables may be missing */ }
    return { statusCode: 200, body: "error" };
  }
};
