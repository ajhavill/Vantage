// Vantage CRM — crm-enrich. Look one person up in Lusha when a broker clicks
// "Look up email & phone" on their CRM page.
//
// POST { contact_id }  (token in the Authorization header, or { token } in the body)
//   -> { ok, found: {work_email, direct_phone, mobile_phone, linkedin_url}, saved: [labels], credit_charged }
//
// Rules:
//   * broker-only (sb.brokerFromToken refuses client logins and switched-off users)
//   * the contact must be in the caller's firm
//   * only EMPTY fields are written: work_email, direct_phone, mobile_phone, linkedin_url
//   * a number Lusha flags as do-not-call is never saved
//   * a 'system' touch "Looked up in Lusha" goes on the person's timeline
//   * one lookup per click; Lusha charges a credit when it finds the person
//
// Lusha Person API (v2): GET https://api.lusha.com/v2/person with firstName,
// lastName and companyDomain / companyName, or linkedinUrl. Same api_key header
// as bd-prospects.js. Env: LUSHA_API_KEY (never logged), SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY.

const sb = require("./_sb");

const json = (status, o) => ({ statusCode: status, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const LABEL = { work_email: "email", direct_phone: "direct phone", mobile_phone: "mobile", linkedin_url: "LinkedIn" };

function lushaError(status, data) {
  if (status === 401) return "Lusha rejected the API key.";
  if (status === 402) return "Lusha is out of credits.";
  if (status === 403) return "Lusha says this account can't use its API.";
  if (status === 429) return "Lusha's rate limit was hit. Try again in a minute.";
  return "Lusha error " + status + ": " + String((data && (data.message || data.error)) || "").slice(0, 120);
}

function domainOf(u) {
  const s = String(u || "").trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "").split(/[\/?#]/)[0].replace(/:\d+$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : "";
}

// Lusha's answer -> the four fields we keep. Accepts the v2 shape
// ({contact:{data:{emailAddresses, phoneNumbers, socialLinks}}}) and the flatter
// v3-style shape ({emails, phones, socialLinks}) so a plan change doesn't break it.
function parseLusha(body) {
  const d = (body && body.contact && body.contact.data) || (body && body.data) || body || {};
  const emails = d.emailAddresses || d.emails || [];
  const phones = d.phoneNumbers || d.phones || [];
  const pickEmail = () => {
    const list = emails.map((e) => ({ email: e.email || e.address, type: String(e.emailType || e.type || "").toLowerCase() })).filter((e) => e.email && /@/.test(e.email));
    const work = list.filter((e) => e.type === "work")[0] || list.filter((e) => e.type !== "personal")[0];
    return work ? String(work.email).trim().toLowerCase() : null;
  };
  const callable = phones.filter((p) => p && p.doNotCall !== true && p.dnc !== true);
  const num = (p) => p && (p.internationalNumber || p.number || p.localizedNumber || p.phone) || null;
  const typeOf = (p) => String(p.phoneType || p.type || "").toLowerCase();
  const mobile = callable.filter((p) => typeOf(p) === "mobile")[0];
  const direct = callable.filter((p) => typeOf(p) === "direct" || typeOf(p) === "work" || typeOf(p) === "phone")[0];
  const social = d.socialLinks || d.social || {};
  return {
    work_email: pickEmail(),
    direct_phone: num(direct),
    mobile_phone: num(mobile),
    linkedin_url: social.linkedin || d.linkedinUrl || null,
    dncOnly: phones.length > 0 && callable.length === 0,
    charged: !!(body && body.contact && body.contact.isCreditCharged)
  };
}

function emptyOnly(current, found) {
  const out = {};
  Object.keys(LABEL).forEach((k) => {
    const v = found[k];
    const cur = current[k];
    if (v && String(v).trim() && !(cur && String(cur).trim())) out[k] = String(v).trim();
  });
  return out;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Use POST." });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "Bad request." }); }
  const h = event.headers || {};
  const auth = h.authorization || h.Authorization || "";
  const token = (/^Bearer\s+(.+)$/i.exec(auth) || [])[1] || body.token;
  if (!sb.configured()) return json(500, { error: "The server isn't set up (database keys missing)." });
  const user = await sb.brokerFromToken(token);
  if (!user) return json(401, { error: "Please sign in again." });
  const orgId = user.org_id;

  const id = String(body.contact_id || "");
  if (!sb.isUuid(id)) return json(400, { error: "Missing person." });
  if (!process.env.LUSHA_API_KEY) return json(200, { ok: false, error: "Lusha isn't connected yet. Add LUSHA_API_KEY in Netlify." });

  const cr = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&id=eq." + id +
    "&select=id,company_id,full_name,first_name,last_name,work_email,direct_phone,mobile_phone,linkedin_url,do_not_call,company:prospect_companies(name,domain,website)&limit=1");
  const c = cr.ok && Array.isArray(cr.data) && cr.data[0];
  if (!c) return json(404, { error: "That person wasn't found." });

  const missing = Object.keys(LABEL).filter((k) => !(c[k] && String(c[k]).trim()));
  if (!missing.length) return json(200, { ok: true, found: {}, saved: [], message: "Email, phones and LinkedIn are already filled in. No credit used." });

  const parts = String(c.full_name || "").trim().split(/\s+/);
  const first = (c.first_name || parts[0] || "").trim();
  const last = (c.last_name || parts.slice(1).join(" ") || "").trim();
  const co = c.company || {};
  const domain = domainOf(co.domain) || domainOf(co.website);
  const qs = new URLSearchParams();
  if (c.linkedin_url) qs.set("linkedinUrl", c.linkedin_url);
  if (first && last) {
    qs.set("firstName", first); qs.set("lastName", last);
    if (domain) qs.set("companyDomain", domain); else if (co.name) qs.set("companyName", co.name);
  }
  if (!qs.has("linkedinUrl") && !(qs.has("firstName") && (qs.has("companyDomain") || qs.has("companyName")))) {
    return json(200, { ok: false, error: "Lusha needs a first and last name plus the company (or a LinkedIn link) to find someone." });
  }

  let res, data = null;
  try {
    res = await fetch("https://api.lusha.com/v2/person?" + qs.toString(), { method: "GET", headers: { api_key: process.env.LUSHA_API_KEY } });
    data = await res.json().catch(() => null);
  } catch (e) {
    return json(200, { ok: false, error: "Couldn't reach Lusha. Try again in a minute." });
  }
  if (res.status === 404) return json(200, { ok: true, found: {}, saved: [], message: "Lusha didn't find this person." });
  if (!res.ok) return json(200, { ok: false, error: lushaError(res.status, data) });

  const found = parseLusha(data);
  const patch = emptyOnly(c, found);
  const saved = Object.keys(patch).map((k) => LABEL[k]);
  if (Object.keys(patch).length) {
    const up = await sb.rest("prospect_contacts?org_id=eq." + orgId + "&id=eq." + id, {
      method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(patch)
    });
    if (!up.ok) return json(200, { ok: false, error: "Found details but couldn't save them (" + up.status + ")." });
  }
  const anyFound = Object.keys(LABEL).filter((k) => found[k]).map((k) => LABEL[k]);
  const note = "Looked up in Lusha: " + (anyFound.length ? "found " + anyFound.join(", ") : "nothing found") +
    (saved.length ? "; saved " + saved.join(", ") : anyFound.length ? "; nothing new to save" : "") + (found.dncOnly ? "; phone numbers are on the do-not-call list, not saved" : "");
  await sb.rest("prospect_touches", {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ org_id: orgId, company_id: c.company_id, contact_id: c.id, touch_type: "system", direction: "outbound", source: "lusha", notes: note, created_by: user.id })
  });
  const shown = {};
  Object.keys(LABEL).forEach((k) => { if (found[k]) shown[k] = found[k]; });
  return json(200, { ok: true, found: shown, saved: saved, credit_charged: found.charged, message: saved.length ? null : (anyFound.length ? "Lusha found nothing new." : "Lusha didn't find details for this person.") });
};

exports._parseLusha = parseLusha;     // for tools/crm-records.test.js
exports._emptyOnly = emptyOnly;
exports._domainOf = domainOf;
