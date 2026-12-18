// Vantage CRM — marketing email core, shared by the crm-* marketing functions.
//
//   * renderEmail(): blocks -> email-safe HTML (table layout, inline styles) + a
//     plain-text part, using the firm's brand kit (crm_settings.brand). Every user
//     field is escaped; text blocks take only **bold**, *italic* and [label](url)
//     markup, never raw HTML. Every email carries the mailing address and a visible
//     unsubscribe link, or it is not rendered for sending at all.
//   * signed links: click redirects are HMAC-signed (CRM_LINK_SECRET, falling back
//     to CRM_TOKEN_KEY) so crm-t can never be used as an open redirect.
//   * smart segments: normalizeFilters() + matchPerson() — the one place a segment's
//     rules are evaluated (server side, with the service key, always org-scoped).
//   * audience rules: who gets a marketing email and who is excluded, and why.
//   * send gating: sendReadiness() refuses without a sending domain, a From address
//     on it, a mailing address, RESEND_API_KEY and a link secret.
//   * nurture + lease-trigger planning, Svix webhook verification, time zones.
//   * data + Resend helpers used by the functions (never called in tests: fetch is stubbed).
//
// Files starting "_" are bundled into the functions that require them, not deployed alone.

const crypto = require("crypto");

/* ------------------------------------------------------------------ basics */
function esc(s) {
  return (s == null ? "" : String(s)).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
// a link target we will put in an email: http(s) only (mailto/tel allowed for text links)
function safeHttp(u) {
  const s = String(u || "").trim();
  if (/^https?:\/\/[^\s<>"']+$/i.test(s) && s.length <= 2000) return s;
  return null;
}
function safeLink(u) {
  const s = String(u || "").trim();
  if (safeHttp(s)) return s;
  if (/^(mailto:[^\s<>"']+@[^\s<>"']+|tel:[0-9+\-(). ]{3,30})$/i.test(s)) return s;
  return null;
}
const EMAIL_RE = /^[^\s@<>"',;:()\[\]\\]+@[^\s@<>"',;:()\[\]\\]+\.[a-z]{2,}$/i;
function validEmail(e) { return EMAIL_RE.test(String(e || "").trim()) && String(e).length <= 254; }
function emailKey(e) { const s = String(e || "").trim().toLowerCase(); return s || null; }
function color(c, dflt) { return /^#[0-9a-f]{3,8}$/i.test(String(c || "").trim()) ? String(c).trim() : dflt; }
function font(f, dflt) { const s = String(f || "").trim(); return /^[A-Za-z0-9 ,'\-]{2,120}$/.test(s) ? s : dflt; }
function clampText(s, n) { return String(s == null ? "" : s).slice(0, n || 5000); }

const DEFAULT_BRAND = { logo_url: null, primary: "#1F2937", accent: "#B08D57", background: "#F7F5F0",
  font_heading: "Georgia, serif", font_body: "Helvetica, Arial, sans-serif", footer_note: null };

/* ------------------------------------------------------------------ signed links */
function linkSecret(env) { env = env || process.env; return env.CRM_LINK_SECRET || env.CRM_TOKEN_KEY || ""; }
function b64url(s) { return Buffer.from(String(s), "utf8").toString("base64url"); }
function unb64url(s) { try { return Buffer.from(String(s || ""), "base64url").toString("utf8"); } catch (e) { return ""; } }
function hmac(secret, msg) { return crypto.createHmac("sha256", secret).update(String(msg)).digest("base64url"); }
function signClick(secret, token, url) { return hmac(secret, "click|" + token + "|" + url).slice(0, 32); }
function safeEqual(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
// -> the destination URL when the signature is right, else null
function verifyClick(secret, token, u, s) {
  if (!secret || !token || !u || !s) return null;
  const url = unb64url(u);
  if (!safeHttp(url)) return null;
  return safeEqual(signClick(secret, token, url), s) ? url : null;
}
function internalSig(secret, campaignId) { return secret ? hmac(secret, "send|" + campaignId) : ""; }
function newToken() { return crypto.randomBytes(24).toString("base64url"); }
const TOKEN_RE = /^[A-Za-z0-9_-]{16,80}$/;

// The URLs one recipient's email uses. site = the site's own address (never a request header).
function makeLinks(site, token, secret) {
  site = String(site || "").replace(/\/+$/, "");
  const fn = site + "/.netlify/functions/";
  return {
    wrap: (url) => {
      const dest = safeHttp(url);
      if (!dest) return url;           // mailto/tel stay as they are
      return fn + "crm-t?c=" + encodeURIComponent(token) + "&u=" + b64url(dest) + "&s=" + signClick(secret, token, dest);
    },
    openPixel: fn + "crm-t?o=" + encodeURIComponent(token),
    unsubscribePage: site + "/unsubscribe.html?t=" + encodeURIComponent(token),
    oneClick: fn + "crm-unsubscribe?t=" + encodeURIComponent(token)
  };
}

/* ------------------------------------------------------------------ inline markup */
const MERGE = { first_name: 1, last_name: 1, full_name: 1, company_name: 1 };
function mergeValue(rec, key, fallback) {
  const v = rec && rec[key] != null ? String(rec[key]).trim() : "";
  return v || (fallback != null ? fallback : "");
}
// **bold**, *italic*, [label](url), {{first_name|there}}; everything else escaped.
function inline(raw, wrap, rec) {
  raw = String(raw == null ? "" : raw);
  const subs = [];
  // merge tags first, as placeholders that no markup rule can touch
  raw = raw.replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]{0,40}))?\}\}/g, (m, k, fb) => {
    if (!MERGE[k]) return "";
    subs.push(mergeValue(rec, k, fb)); return "\u0000" + (subs.length - 1) + "\u0000";
  });
  function fmt(s) {
    return esc(s).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  }
  const re = /\[([^\]\n]{1,200})\]\(([^)\s]{1,2000})\)/g;
  let out = "", last = 0, m;
  while ((m = re.exec(raw))) {
    out += fmt(raw.slice(last, m.index));
    const url = safeLink(m[2].replace(/\u0000\d+\u0000/g, ""));
    const label = fmt(m[1]);
    out += url ? '<a href="' + esc(wrap ? wrap(url) : url) + '" style="color:inherit;text-decoration:underline">' + label + "</a>" : label;
    last = re.lastIndex;
  }
  out += fmt(raw.slice(last));
  return out.replace(/\u0000(\d+)\u0000/g, (x, i) => esc(subs[+i])).replace(/\n/g, "<br>");
}
function inlineText(raw, wrap, rec) {
  return String(raw == null ? "" : raw)
    .replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]{0,40}))?\}\}/g, (m, k, fb) => (MERGE[k] ? mergeValue(rec, k, fb) : ""))
    .replace(/\[([^\]\n]{1,200})\]\(([^)\s]{1,2000})\)/g, (m, label, url) => { const u = safeLink(url); return u ? label + " (" + (wrap ? wrap(u) : u) + ")" : label; })
    .replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2");
}

/* ------------------------------------------------------------------ blocks */
const BLOCK_TYPES = ["heading", "text", "image", "button", "stats", "building", "divider", "spacer", "signature", "placeholder"];

// Keep only the fields each block type may carry (a building card never carries rent).
function cleanBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.slice(0, 60).filter((b) => b && BLOCK_TYPES.indexOf(b.type) >= 0).map((b) => {
    const id = /^[a-z0-9_-]{1,40}$/i.test(String(b.id || "")) ? String(b.id) : crypto.randomBytes(5).toString("hex");
    switch (b.type) {
      case "heading": return { id, type: "heading", text: clampText(b.text, 300), level: b.level === 2 ? 2 : 1 };
      case "text": return { id, type: "text", text: clampText(b.text, 8000) };
      case "image": return { id, type: "image", url: clampText(b.url, 2000), alt: clampText(b.alt, 300), link: clampText(b.link, 2000) };
      case "button": return { id, type: "button", label: clampText(b.label, 80), url: clampText(b.url, 2000) };
      case "stats": return { id, type: "stats", items: (Array.isArray(b.items) ? b.items : []).slice(0, 4).map((x) => ({ value: clampText(x && x.value, 40), label: clampText(x && x.label, 80) })) };
      case "building": return { id, type: "building", building_id: clampText(b.building_id, 120), name: clampText(b.name, 200), address: clampText(b.address, 300), photo: clampText(b.photo, 2000) };
      case "divider": return { id, type: "divider" };
      case "spacer": return { id, type: "spacer", size: Math.max(4, Math.min(80, parseInt(b.size, 10) || 24)) };
      case "signature": return { id, type: "signature", name: clampText(b.name, 120), title: clampText(b.title, 120), email: clampText(b.email, 200), phone: clampText(b.phone, 40) };
      default: return { id, type: "placeholder", text: clampText(b.text, 300) || "Add a figure here" };
    }
  });
}

// Problems that stop a campaign being approved (empty, placeholders left, bad links).
function blockProblems(blocks) {
  const out = [];
  const bs = cleanBlocks(blocks);
  if (!bs.length) out.push("Add some content first.");
  bs.forEach((b, i) => {
    const n = "Block " + (i + 1);
    if (b.type === "placeholder") out.push(n + " is a placeholder (" + (b.text || "Add a figure here") + "). Fill it in or delete it.");
    if (b.type === "button" && (!b.label || !safeHttp(b.url))) out.push(n + ": the button needs a label and a web address starting with https://");
    if (b.type === "image" && !safeHttp(b.url)) out.push(n + ": the image needs an uploaded picture.");
    if (b.type === "image" && !b.alt) out.push(n + ": add a short description of the image (alt text).");
    if (b.type === "stats" && b.items.filter((x) => x.value).length < 2) out.push(n + ": a stat row needs at least two figures.");
    if (b.type === "building" && !b.name) out.push(n + ": pick a building.");
  });
  return out;
}

function buildingUrl(site, id) {
  site = String(site || "").replace(/\/+$/, "");
  return id ? site + "/building.html?b=" + encodeURIComponent(id) : site || null;
}

// renderEmail({blocks, subject, preheader, brand, firmName, mailingAddress, site, recipient, links})
//   links = makeLinks(...) or null (preview: no tracking, unsubscribe goes nowhere)
// -> {html, text}
function renderEmail(o) {
  const brand = Object.assign({}, DEFAULT_BRAND, o.brand || {});
  const P = color(brand.primary, DEFAULT_BRAND.primary), A = color(brand.accent, DEFAULT_BRAND.accent), BG = color(brand.background, DEFAULT_BRAND.background);
  const FH = font(brand.font_heading, DEFAULT_BRAND.font_heading), FB = font(brand.font_body, DEFAULT_BRAND.font_body);
  const links = o.links || { wrap: (u) => u, openPixel: null, unsubscribePage: "#unsubscribe", oneClick: null };
  const wrap = links.wrap, rec = o.recipient || {};
  const firm = clampText(o.firmName || "", 120);
  const address = clampText(o.mailingAddress || "", 500);
  const blocks = cleanBlocks(o.blocks);
  const h = [], t = [];
  const td = 'style="padding:0 32px"';

  blocks.forEach((b) => {
    if (b.type === "heading") {
      const sz = b.level === 2 ? 20 : 26;
      h.push('<tr><td ' + td + '><h' + b.level + ' style="margin:20px 0 8px;font-family:' + esc(FH) + ';font-size:' + sz + 'px;line-height:1.25;color:' + P + ';font-weight:700">' + inline(b.text, wrap, rec) + "</h" + b.level + "></td></tr>");
      t.push(inlineText(b.text, null, rec).toUpperCase(), "");
    } else if (b.type === "text") {
      const paras = String(b.text || "").split(/\n\s*\n/).filter((p) => p.trim());
      paras.forEach((p) => h.push('<tr><td ' + td + '><p style="margin:0 0 14px;font-family:' + esc(FB) + ';font-size:15px;line-height:1.6;color:#2B2F36">' + inline(p, wrap, rec) + "</p></td></tr>"));
      paras.forEach((p) => t.push(inlineText(p, wrap, rec), ""));
    } else if (b.type === "image") {
      const src = safeHttp(b.url); if (!src) return;
      const href = safeHttp(b.link);
      let img = '<img src="' + esc(src) + '" alt="' + esc(b.alt) + '" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:6px">';
      if (href) img = '<a href="' + esc(wrap(href)) + '">' + img + "</a>";
      h.push('<tr><td ' + td + ' align="center"><div style="margin:8px 0 16px">' + img + "</div></td></tr>");
      if (b.alt) t.push("[" + b.alt + "]" + (href ? " " + wrap(href) : ""), "");
    } else if (b.type === "button") {
      const href = safeHttp(b.url); if (!href || !b.label) return;
      h.push('<tr><td ' + td + '><table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 18px"><tr><td bgcolor="' + A + '" style="border-radius:6px">' +
        '<a href="' + esc(wrap(href)) + '" style="display:inline-block;padding:12px 22px;font-family:' + esc(FB) + ';font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:6px">' + esc(b.label) + "</a></td></tr></table></td></tr>");
      t.push(b.label + ": " + wrap(href), "");
    } else if (b.type === "stats") {
      const items = b.items.filter((x) => x.value || x.label);
      if (!items.length) return;
      const w = Math.floor(100 / items.length);
      h.push('<tr><td ' + td + '><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 18px;border-top:1px solid #E5E2DA;border-bottom:1px solid #E5E2DA"><tr>' +
        items.map((x) => '<td width="' + w + '%" align="center" valign="top" style="padding:14px 6px"><div style="font-family:' + esc(FH) + ';font-size:26px;font-weight:700;color:' + A + '">' + esc(x.value) +
          '</div><div style="font-family:' + esc(FB) + ';font-size:12px;line-height:1.4;color:#5F6670;margin-top:4px">' + esc(x.label) + "</div></td>").join("") + "</tr></table></td></tr>");
      t.push(items.map((x) => x.value + " " + x.label).join("  |  "), "");
    } else if (b.type === "building") {
      if (!b.name) return;
      const href = buildingUrl(o.site, b.building_id);
      const photo = safeHttp(b.photo);
      const card = (photo ? '<img src="' + esc(photo) + '" alt="' + esc(b.name) + '" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:6px 6px 0 0">' : "") +
        '<div style="padding:12px 14px;font-family:' + esc(FB) + '"><div style="font-size:16px;font-weight:700;color:' + P + '">' + esc(b.name) + '</div><div style="font-size:13px;color:#5F6670;margin-top:2px">' + esc(b.address) + "</div>" +
        (href && safeHttp(href) ? '<div style="margin-top:8px;font-size:13px;font-weight:700;color:' + A + '">View the building &rarr;</div>' : "") + "</div>";
      h.push('<tr><td ' + td + '><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 16px;border:1px solid #E5E2DA;border-radius:6px"><tr><td>' +
        (href && safeHttp(href) ? '<a href="' + esc(wrap(href)) + '" style="text-decoration:none;color:inherit;display:block">' + card + "</a>" : card) + "</td></tr></table></td></tr>");
      t.push(b.name + (b.address ? ", " + b.address : "") + (href && safeHttp(href) ? "\n" + wrap(href) : ""), "");
    } else if (b.type === "divider") {
      h.push('<tr><td ' + td + '><div style="border-top:1px solid #E5E2DA;margin:10px 0 18px;line-height:0;font-size:0">&nbsp;</div></td></tr>');
      t.push("----------", "");
    } else if (b.type === "spacer") {
      h.push('<tr><td style="height:' + b.size + 'px;line-height:' + b.size + 'px;font-size:0">&nbsp;</td></tr>');
    } else if (b.type === "signature") {
      const lines = [b.name && "<strong>" + esc(b.name) + "</strong>", b.title && esc(b.title), firm && esc(firm),
        b.phone && esc(b.phone), validEmail(b.email) && '<a href="mailto:' + esc(b.email) + '" style="color:' + A + '">' + esc(b.email) + "</a>"].filter(Boolean);
      if (!lines.length) return;
      h.push('<tr><td ' + td + '><p style="margin:6px 0 16px;font-family:' + esc(FB) + ';font-size:14px;line-height:1.5;color:#2B2F36">' + lines.join("<br>") + "</p></td></tr>");
      t.push([b.name, b.title, firm, b.phone, validEmail(b.email) ? b.email : ""].filter(Boolean).join("\n"), "");
    } else if (b.type === "placeholder") {
      // only ever shown in previews: approval refuses a campaign that still has one
      h.push('<tr><td ' + td + '><div style="margin:6px 0 16px;padding:14px;border:2px dashed #D97706;border-radius:6px;font-family:' + esc(FB) + ';font-size:13px;color:#92400E;text-align:center">' + esc(b.text || "Add a figure here") + "</div></td></tr>");
      t.push("[" + (b.text || "Add a figure here") + "]", "");
    }
  });

  const logo = safeHttp(brand.logo_url);
  const header = logo
    ? '<img src="' + esc(logo) + '" alt="' + esc(firm || "Logo") + '" height="40" style="display:block;height:40px;width:auto;border:0">'
    : '<div style="font-family:' + esc(FH) + ';font-size:20px;font-weight:700;color:' + P + '">' + esc(firm) + "</div>";
  const unsub = links.unsubscribePage;
  const footer = '<p style="margin:0 0 8px">' + (brand.footer_note ? esc(clampText(brand.footer_note, 600)) + "<br>" : "") +
    esc(firm) + (address ? "<br>" + esc(address).replace(/\n/g, "<br>") : "") + "</p>" +
    '<p style="margin:0">You are getting this because you are in touch with ' + esc(firm || "us").replace(/\.$/, "") + '. <a href="' + esc(unsub) + '" style="color:#5F6670;text-decoration:underline">Unsubscribe</a></p>';
  const pre = o.preheader ? '<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:' + BG + ';opacity:0">' + esc(clampText(o.preheader, 200)) + "</div>" : "";
  const pixel = links.openPixel ? '<img src="' + esc(links.openPixel) + '" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">' : "";

  const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>' + esc(o.subject || "") + "</title></head>" +
    '<body style="margin:0;padding:0;background:' + BG + '">' + pre +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + BG + '" style="background:' + BG + '"><tr><td align="center" style="padding:24px 10px">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:8px">' +
    '<tr><td style="padding:24px 32px 8px;border-bottom:3px solid ' + A + '">' + header + "</td></tr>" +
    '<tr><td style="height:12px;line-height:12px;font-size:0">&nbsp;</td></tr>' + h.join("") +
    '<tr><td style="height:12px;line-height:12px;font-size:0">&nbsp;</td></tr></table>' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px"><tr><td style="padding:18px 32px;font-family:' + esc(FB) + ';font-size:12px;line-height:1.5;color:#5F6670;text-align:center">' + footer + "</td></tr></table>" +
    pixel + "</td></tr></table></body></html>";

  const text = t.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n\n--\n" +
    (brand.footer_note ? clampText(brand.footer_note, 600) + "\n" : "") + firm + (address ? "\n" + address : "") +
    "\n\nUnsubscribe: " + unsub + "\n";
  return { html: html, text: text };
}

/* ------------------------------------------------------------------ send gating */
function siteUrl(env) { env = env || process.env; return String(env.URL || env.DEPLOY_PRIME_URL || "").replace(/\/+$/, ""); }
// -> {ok, problems: [plain-English sentences]}
function sendReadiness(settings, env) {
  env = env || process.env; settings = settings || {};
  const p = [];
  const domain = String(settings.sending_domain || "").trim().toLowerCase();
  const from = String(settings.from_email || "").trim().toLowerCase();
  if (!domain || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(domain)) p.push("Add the sending domain in the brand kit (for example news.yourfirm.com).");
  if (!from) p.push("Add the From email address in the brand kit.");
  else if (!validEmail(from) || (domain && from.split("@")[1] !== domain)) p.push("The From email address must be on the sending domain" + (domain ? " (" + domain + ")" : "") + ".");
  if (!String(settings.mailing_address || "").trim()) p.push("Add the firm's mailing address in the brand kit. Every marketing email must show it.");
  if (!env.RESEND_API_KEY) p.push("Email sending isn't switched on yet (RESEND_API_KEY isn't set on the site).");
  if (!linkSecret(env)) p.push("The link-signing secret isn't set (CRM_LINK_SECRET).");
  if (!siteUrl(env)) p.push("The site's own address isn't known, so unsubscribe links can't be made.");
  return { ok: !p.length, problems: p };
}
function fromHeader(settings) {
  const name = String(settings.from_name || "").replace(/["<>\r\n]/g, "").trim();
  const email = String(settings.from_email || "").trim();
  return name ? '"' + name + '" <' + email + ">" : email;
}

// Build the Resend message for one recipient. Refuses (throws) without a mailing
// address or unsubscribe link: no marketing email may leave without both.
function buildMessage(o) {
  const s = o.settings || {};
  if (!String(s.mailing_address || "").trim()) throw new Error("No mailing address");
  if (!o.links || !o.links.unsubscribePage || !o.links.oneClick) throw new Error("No unsubscribe link");
  if (!validEmail(o.to)) throw new Error("Not a valid email address");
  const r = renderEmail({ blocks: o.blocks, subject: o.subject, preheader: o.preheader, brand: s.brand, firmName: o.firmName,
    mailingAddress: s.mailing_address, site: o.site, recipient: o.recipient, links: o.links });
  const replyTo = validEmail(s.reply_to) ? s.reply_to : (validEmail(o.replyTo) ? o.replyTo : s.from_email);
  const mailto = "mailto:" + replyTo + "?subject=" + encodeURIComponent("unsubscribe " + (o.token || ""));
  return {
    from: fromHeader(s), to: [String(o.to).trim()], subject: String(o.subject || "").replace(/[\r\n]+/g, " ").slice(0, 250),
    html: r.html, text: r.text, reply_to: replyTo,
    headers: { "List-Unsubscribe": "<" + o.links.oneClick + ">, <" + mailto + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
  };
}

/* ------------------------------------------------------------------ segments */
// Each rule: {field, op, value}. Unknown fields and ops are dropped.
const FILTER_FIELDS = {
  company_role: "in", company_status: "in", partner_type: "in", owner: "in", contact_role: "in", marketing_status: "in", list: "in",
  industry: "text", city: "text", submarket: "text", tags: "tags",
  has_email: "bool", in_sequence: "bool", is_lease_dm: "bool",
  sf: "range", lease_end: "daterange", custom: "custom"
};
function normalizeFilters(f) {
  f = f && typeof f === "object" ? f : {};
  const rules = (Array.isArray(f.rules) ? f.rules : []).slice(0, 30).map((r) => {
    if (!r || !FILTER_FIELDS[r.field]) return null;
    const kind = FILTER_FIELDS[r.field];
    if (kind === "in") {
      const v = (Array.isArray(r.value) ? r.value : [r.value]).filter((x) => x != null && x !== "").map((x) => String(x).slice(0, 80)).slice(0, 50);
      return v.length ? { field: r.field, op: r.op === "not_in" ? "not_in" : "in", value: v } : null;
    }
    if (kind === "text" || kind === "tags") {
      const v = String(r.value == null ? "" : r.value).trim().slice(0, 120);
      return v ? { field: r.field, op: r.op === "not_contains" ? "not_contains" : "contains", value: v } : null;
    }
    if (kind === "bool") return { field: r.field, op: "is", value: r.value === true || r.value === "true" || r.value === "yes" };
    if (kind === "range") {
      const v = r.value || {}; const min = v.min === "" || v.min == null ? null : +v.min, max = v.max === "" || v.max == null ? null : +v.max;
      if ((min == null || !isFinite(min)) && (max == null || !isFinite(max))) return null;
      return { field: r.field, op: "between", value: { min: isFinite(min) ? min : null, max: isFinite(max) ? max : null } };
    }
    if (kind === "daterange") {
      const v = r.value || {}; const d = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || "")) ? String(x) : null);
      const from = d(v.from), to = d(v.to);
      return from || to ? { field: r.field, op: "between", value: { from: from, to: to } } : null;
    }
    if (kind === "custom") {
      const v = r.value || {}; const key = String(v.key || "");
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(key)) return null;
      const op = ["eq", "contains", "empty", "not_empty"].indexOf(r.op) >= 0 ? r.op : "eq";
      return { field: "custom", op: op, value: { entity: v.entity === "company" ? "company" : "contact", key: key, text: String(v.text == null ? "" : v.text).slice(0, 120) } };
    }
    return null;
  }).filter(Boolean);
  return { match: f.match === "any" ? "any" : "all", rules: rules };
}
function sfOf(t) { return t ? (t.sf_actual != null ? +t.sf_actual : (t.sf_estimated != null ? +t.sf_estimated : null)) : null; }
// same order as crm_company_list: soonest expiry first, then biggest
function bestTenancy(list) {
  const ts = (list || []).filter((t) => t && t.classification !== "not_at_building");
  ts.sort((a, b) => {
    const ae = a.lease_expiration || null, be = b.lease_expiration || null;
    if (!ae !== !be) return ae ? -1 : 1;
    if (ae && be && ae !== be) return ae < be ? -1 : 1;
    return (sfOf(b) || -1) - (sfOf(a) || -1);
  });
  return ts[0] || null;
}
function lc(s) { return String(s == null ? "" : s).toLowerCase(); }
function matchRule(p, r) {
  const c = p.contact || {}, co = p.company || {}, t = p.tenancy || null, b = (t && t.building) || {};
  const inList = (v) => r.value.indexOf(v == null ? "" : String(v)) >= 0;
  switch (r.field) {
    case "company_role": return r.op === "in" ? inList(co.role) : !inList(co.role);
    case "company_status": return r.op === "in" ? inList(co.status) : !inList(co.status);
    case "partner_type": return r.op === "in" ? inList(co.partner_type) : !inList(co.partner_type);
    case "owner": { const o = c.owner_id || co.owner_id; return r.op === "in" ? inList(o) : !inList(o); }
    case "contact_role": return r.op === "in" ? inList(c.contact_role) : !inList(c.contact_role);
    case "marketing_status": return r.op === "in" ? inList(c.marketing_status || "none") : !inList(c.marketing_status || "none");
    case "list": { const ls = p.lists || []; const hit = r.value.some((v) => ls.indexOf(v) >= 0); return r.op === "in" ? hit : !hit; }
    case "industry": case "city": case "submarket": {
      const hay = r.field === "industry" ? [co.industry] : r.field === "submarket" ? [b.submarket] : [b.city, c.location, co.hq_location];
      const hit = hay.some((x) => lc(x).indexOf(lc(r.value)) >= 0);
      return r.op === "contains" ? hit : !hit;
    }
    case "tags": {
      const tags = [].concat(c.tags || [], co.tags || []).map(lc);
      const want = lc(r.value).split(",").map((x) => x.trim()).filter(Boolean);
      const hit = want.some((w) => tags.indexOf(w) >= 0);
      return r.op === "contains" ? hit : !hit;
    }
    case "has_email": return validEmail(c.work_email) === r.value;
    case "in_sequence": { const e = p.enrollment; const on = !!e && (e.status === "active" || e.status === "paused"); return on === r.value; }
    case "is_lease_dm": return (!!c.is_lease_dm || c.contact_role === "decision_maker") === r.value;
    case "sf": { const sf = sfOf(t); if (sf == null) return false; return (r.value.min == null || sf >= r.value.min) && (r.value.max == null || sf <= r.value.max); }
    case "lease_end": { const d = t && t.lease_expiration ? String(t.lease_expiration).slice(0, 10) : null; if (!d) return false; return (!r.value.from || d >= r.value.from) && (!r.value.to || d <= r.value.to); }
    case "custom": {
      const src = r.value.entity === "company" ? co.custom : c.custom;
      const v = src && src[r.value.key] != null ? String(src[r.value.key]) : "";
      if (r.op === "empty") return !v.trim();
      if (r.op === "not_empty") return !!v.trim();
      if (r.op === "contains") return lc(v).indexOf(lc(r.value.text)) >= 0;
      return lc(v).trim() === lc(r.value.text).trim();
    }
  }
  return false;
}
function matchPerson(p, filters) {
  const f = normalizeFilters(filters);
  if (!f.rules.length) return true;
  return f.match === "any" ? f.rules.some((r) => matchRule(p, r)) : f.rules.every((r) => matchRule(p, r));
}

/* ------------------------------------------------------------------ audience */
const EXCLUDE_LABELS = {
  no_email: "No email address", do_not_contact: "Company marked do not contact", unsubscribed: "Unsubscribed",
  complained: "Marked an email as spam", bounced: "Email bounced", suppressed: "On the do-not-email list",
  not_subscribed: "Hasn't signed up (only sign-ups chosen)", duplicate: "Same email as someone else on the list"
};
function exclusionReason(p, opts, seen) {
  const c = p.contact || {}, co = p.company || {};
  const key = emailKey(c.work_email);
  if (!key || !validEmail(key)) return "no_email";
  if (co.status === "do_not_contact") return "do_not_contact";
  const ms = c.marketing_status || "none";
  if (ms === "unsubscribed") return "unsubscribed";
  if (ms === "complained") return "complained";
  if (ms === "bounced" || c.email_status === "bounced") return "bounced";
  if (opts.suppressions && (opts.suppressions.has ? opts.suppressions.has(key) : opts.suppressions[key])) return "suppressed";
  if (ms !== "none" && ms !== "subscribed") return "unsubscribed";
  if (opts.onlySubscribed && ms !== "subscribed") return "not_subscribed";
  if (seen && seen.has(key)) return "duplicate";
  return null;
}
// -> {recipients: [person], excluded: {reason: n}, excludedPeople: [{name, email, reason}]}
function buildAudience(people, opts) {
  opts = opts || {};
  const seen = new Set(), recipients = [], excluded = {}, excludedPeople = [];
  (people || []).forEach((p) => {
    const why = exclusionReason(p, opts, seen);
    if (why) {
      excluded[why] = (excluded[why] || 0) + 1;
      if (excludedPeople.length < 50) excludedPeople.push({ name: (p.contact && p.contact.full_name) || "", email: (p.contact && p.contact.work_email) || "", reason: EXCLUDE_LABELS[why] });
      return;
    }
    seen.add(emailKey(p.contact.work_email));
    recipients.push(p);
  });
  return { recipients, excluded, excludedPeople };
}

/* ------------------------------------------------------------------ dates + automations */
function isoDay(d) { return new Date(d).toISOString().slice(0, 10); }
function addDaysIso(iso, n) { const d = new Date(String(iso).slice(0, 10) + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function addMonthsIso(iso, n) {
  const d = new Date(String(iso).slice(0, 10) + "T12:00:00Z"); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last)); return d.toISOString().slice(0, 10);
}
// wall-clock parts of an instant in a time zone
function zoneParts(date, tz) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz || "America/Los_Angeles", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
  const o = {}; f.formatToParts(new Date(date)).forEach((x) => { o[x.type] = x.value; });
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, weekday: o.weekday, date: o.year + "-" + o.month + "-" + o.day };
}
// "2026-12-20T09:00" in tz -> Date (UTC instant)
function zonedToUtc(local, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(local || ""));
  if (!m) return null;
  const want = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = zoneParts(guess, tz);
    const seen = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    guess += want - seen;
  }
  return new Date(guess);
}
// Is it the hour (local time, weekday) when automations send?
function automationHour(now, tz, hour) {
  const p = zoneParts(now, tz);
  return p.h === (hour == null ? 9 : hour) && p.weekday !== "Sat" && p.weekday !== "Sun";
}

// Nurture: who is due within `horizon` days. history: Map contactId -> [{created_at}] (nurture sends so far)
// stops: Set of contact ids that replied since the automation started.
function nurturePlan(o) {
  const every = Math.max(7, parseInt(o.everyDays, 10) || 91), today = o.today, horizon = o.horizonDays || 0;
  const tids = (o.templateIds || []).filter(Boolean);
  const out = [], skipped = {};
  if (!tids.length) return { due: out, skipped };
  (o.people || []).forEach((p) => {
    const c = p.contact || {}, co = p.company || {}, e = p.enrollment;
    let why = null;
    if (e && (e.status === "active" || e.status === "paused")) why = "In a sequence";
    else if (co.status === "active_client" || (e && e.status === "client")) why = "Became a client";
    else if (o.stops && o.stops.has(c.id)) why = "Replied";
    if (why) { skipped[why] = (skipped[why] || 0) + 1; return; }
    const hist = (o.history && o.history.get(c.id)) || [];
    const last = hist.reduce((m, x) => (!m || x.created_at > m ? x.created_at : m), null);
    const dueOn = last ? addDaysIso(isoDay(last), every) : today;
    if (dueOn > addDaysIso(today, horizon)) return;
    const n = hist.length;
    out.push({ person: p, due: dueOn < today ? today : dueOn, seq: n + 1, template_id: tids[n % tids.length], dedup_key: c.id + ":n" + (n + 1) });
  });
  return { due: out, skipped };
}
// Lease triggers: one email per tenancy per trigger, to the company's decision maker.
// o: {tenancies: [{id, company_id, lease_expiration, sf_actual, sf_estimated, classification}], companies: Map,
//     contactsByCompany: Map companyId -> [person], monthsBefore, minSf, maxSf, companyRoles, fired: Set tenancy ids, today, horizonDays, audienceOpts}
function leasePlan(o) {
  const n = Math.max(1, Math.min(60, parseInt(o.monthsBefore, 10) || 24));
  const today = o.today, until = addDaysIso(today, o.horizonDays || 0);
  const out = [], skipped = {};
  (o.tenancies || []).forEach((t) => {
    if (!t || !t.lease_expiration || t.classification === "not_at_building") return;
    const exp = String(t.lease_expiration).slice(0, 10);
    if (exp <= today) return;
    const fireOn = addMonthsIso(exp, -n);
    if (fireOn > until) return;
    if (o.fired && o.fired.has(t.id)) return;
    const sf = sfOf(t);
    if (o.minSf != null && o.minSf !== "" && (sf == null || sf < +o.minSf)) return;
    if (o.maxSf != null && o.maxSf !== "" && (sf == null || sf > +o.maxSf)) return;
    const co = o.companies && o.companies.get(t.company_id);
    if (!co) return;
    if (o.companyRoles && o.companyRoles.length && o.companyRoles.indexOf(co.role) < 0) return;
    if (co.status === "active_client" || co.status === "do_not_contact") { skipped["Client or do not contact"] = (skipped["Client or do not contact"] || 0) + 1; return; }
    const people = ((o.contactsByCompany && o.contactsByCompany.get(t.company_id)) || [])
      .filter((p) => p.contact && (p.contact.is_lease_dm || p.contact.contact_role === "decision_maker"))
      .sort((a, b) => (b.contact.is_lease_dm ? 1 : 0) - (a.contact.is_lease_dm ? 1 : 0));
    const ok = people.filter((p) => !exclusionReason(p, o.audienceOpts || {}, null));
    if (!ok.length) { const k = people.length ? "Decision maker can't be emailed" : "No decision maker on file"; skipped[k] = (skipped[k] || 0) + 1; return; }
    out.push({ person: ok[0], tenancy: t, due: fireOn < today ? today : fireOn, dedup_key: "tenancy:" + t.id });
  });
  return { due: out, skipped };
}

/* ------------------------------------------------------------------ webhook signature (Svix) */
function verifySvix(secret, headers, rawBody, nowSec) {
  if (!secret) return false;
  const h = {}; Object.keys(headers || {}).forEach((k) => { h[k.toLowerCase()] = headers[k]; });
  const id = h["svix-id"], ts = h["svix-timestamp"], sig = h["svix-signature"];
  if (!id || !ts || !sig || !/^\d{1,12}$/.test(String(ts))) return false;
  const now = nowSec == null ? Math.floor(Date.now() / 1000) : nowSec;
  if (Math.abs(now - +ts) > 300) return false;
  let key; try { key = Buffer.from(String(secret).replace(/^whsec_/, ""), "base64"); } catch (e) { return false; }
  if (!key.length) return false;
  const expected = crypto.createHmac("sha256", key).update(id + "." + ts + "." + rawBody).digest("base64");
  return String(sig).split(" ").some((part) => { const i = part.indexOf(","); return part.slice(0, i) === "v1" && safeEqual(part.slice(i + 1), expected); });
}

/* ------------------------------------------------------------------ data (service key, org-scoped) */
// sb = require("./_sb"). Every query names org_id explicitly: the service key skips RLS.
async function fetchAll(sb, path) {
  const out = [];
  for (let off = 0; off < 50000; off += 1000) {
    const r = await sb.rest(path + (path.indexOf("?") >= 0 ? "&" : "?") + "limit=1000&offset=" + off);
    if (!r.ok) { const e = new Error("db " + r.status + ": " + (r.text || "").slice(0, 200)); e.status = r.status; throw e; }
    const rows = Array.isArray(r.data) ? r.data : [];
    out.push.apply(out, rows);
    if (rows.length < 1000) break;
  }
  return out;
}
function eq(v) { return "eq." + encodeURIComponent(v); }
// Everyone in the firm's CRM as {contact, company, tenancy, enrollment, lists}
async function loadPeople(sb, orgId, opts) {
  opts = opts || {};
  const o = eq(orgId);
  const [contacts, companies, tenancies, enrollments, members] = await Promise.all([
    fetchAll(sb, "prospect_contacts?org_id=" + o + "&select=id,company_id,full_name,first_name,last_name,title,work_email,owner_id,contact_role,is_lease_dm,marketing_status,email_status,tags,custom,location&order=created_at.asc,id.asc"),
    fetchAll(sb, "prospect_companies?org_id=" + o + "&select=id,name,role,status,industry,partner_type,owner_id,tags,custom,hq_location"),
    fetchAll(sb, "prospect_tenancies?org_id=" + o + "&classification=neq.not_at_building&select=id,company_id,suite,sf_actual,sf_estimated,lease_expiration,classification,building:prospect_buildings(city,submarket)"),
    fetchAll(sb, "prospect_enrollments?org_id=" + o + "&select=contact_id,status").catch(() => []),
    opts.withLists === false ? Promise.resolve([]) : fetchAll(sb, "crm_list_members?org_id=" + o + "&select=list_id,contact_id").catch(() => [])
  ]);
  const cos = new Map(companies.map((c) => [c.id, c]));
  const tByCo = new Map(); tenancies.forEach((t) => { if (!tByCo.has(t.company_id)) tByCo.set(t.company_id, []); tByCo.get(t.company_id).push(t); });
  const enr = new Map(enrollments.map((e) => [e.contact_id, e]));
  const lists = new Map(); members.forEach((m) => { if (!lists.has(m.contact_id)) lists.set(m.contact_id, []); lists.get(m.contact_id).push(m.list_id); });
  const people = contacts.map((c) => ({ contact: c, company: cos.get(c.company_id) || {}, tenancy: bestTenancy(tByCo.get(c.company_id)), enrollment: enr.get(c.id) || null, lists: lists.get(c.id) || [] }));
  return { people, companies: cos, tenancies, tenanciesByCompany: tByCo };
}
async function loadSuppressions(sb, orgId) {
  const rows = await fetchAll(sb, "crm_suppressions?org_id=" + eq(orgId) + "&select=email_key").catch(() => []);
  return new Set(rows.map((r) => r.email_key));
}
// The people on a list (static members, or a smart segment evaluated now)
async function listPeople(sb, orgId, listId, loaded) {
  const lr = await sb.rest("crm_lists?id=" + eq(listId) + "&org_id=" + eq(orgId) + "&select=id,kind,filters,name&limit=1");
  const list = lr.ok && Array.isArray(lr.data) && lr.data[0];
  if (!list) return null;
  const all = loaded || await loadPeople(sb, orgId);
  const people = list.kind === "smart" ? all.people.filter((p) => matchPerson(p, list.filters)) : all.people.filter((p) => p.lists.indexOf(list.id) >= 0);
  return { list, people, all };
}
async function loadSettings(sb, orgId) {
  const [s, org] = await Promise.all([
    sb.rest("crm_settings?org_id=" + eq(orgId) + "&select=*&limit=1"),
    sb.rest("orgs?id=" + eq(orgId) + "&select=name&limit=1")
  ]);
  const settings = (s.ok && Array.isArray(s.data) && s.data[0]) || null;
  return { settings, firmName: (org.ok && Array.isArray(org.data) && org.data[0] && org.data[0].name) || "" };
}

/* ------------------------------------------------------------------ Resend */
async function resendBatch(key, messages, idemKey) {
  const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
  if (idemKey) headers["Idempotency-Key"] = idemKey;
  const res = await fetch("https://api.resend.com/emails/batch", { method: "POST", headers, body: JSON.stringify(messages) });
  const d = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, ids: res.ok && d && Array.isArray(d.data) ? d.data.map((x) => x && x.id) : [], error: d && (d.message || d.error) };
}
async function resendSend(key, message) {
  const res = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify(message) });
  const d = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, id: d && d.id, error: d && (d.message || d.error) };
}
// -> {found, status ('verified' | 'pending' | ...), error}
async function resendDomain(key, domain) {
  if (!key) return { found: false, status: null, error: "RESEND_API_KEY isn't set." };
  try {
    const res = await fetch("https://api.resend.com/domains", { headers: { Authorization: "Bearer " + key } });
    const d = await res.json().catch(() => null);
    if (!res.ok) return { found: false, status: null, error: (d && (d.message || d.error)) || ("Resend said " + res.status) };
    const hit = ((d && d.data) || []).filter((x) => x && String(x.name || "").toLowerCase() === String(domain || "").toLowerCase())[0];
    return hit ? { found: true, status: hit.status || null } : { found: false, status: null, error: "That domain hasn't been added in Resend yet." };
  } catch (e) { return { found: false, status: null, error: "Couldn't reach Resend." }; }
}

/* ------------------------------------------------------------------ orchestration (service key) */
// Add recipients to a campaign's queue. Re-running adds nobody twice (unique campaign + dedup key).
async function queueRecipients(sb, orgId, campaignId, items) {
  let n = 0;
  for (let i = 0; i < items.length; i += 500) {
    const rows = items.slice(i, i + 500).map((x) => ({
      org_id: orgId, campaign_id: campaignId, contact_id: x.contact_id || null, tenancy_id: x.tenancy_id || null,
      template_id: x.template_id || null, email: String(x.email).trim(), dedup_key: String(x.dedup_key), token: newToken(), status: "queued"
    }));
    const r = await sb.rest("crm_campaign_recipients?on_conflict=campaign_id,dedup_key", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(rows)
    });
    if (!r.ok) throw new Error("Couldn't queue the recipients (" + r.status + ").");
    n += Array.isArray(r.data) ? r.data.length : 0;
  }
  return n;
}
async function patchCampaign(sb, id, patch) {
  const r = await sb.rest("crm_campaigns?id=" + eq(id), { method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify(patch) });
  if (!r.ok) throw new Error("Couldn't update the campaign (" + r.status + ").");
  return Array.isArray(r.data) ? r.data[0] : null;
}
// Ask the background sender to work on a campaign. Safe to call twice: recipients are
// claimed one batch at a time, so two senders never take the same person.
async function kickSender(campaignId, env) {
  env = env || process.env;
  const site = siteUrl(env), secret = linkSecret(env);
  if (!site || !secret) return false;
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 4000) : null;
  try {
    const res = await fetch(site + "/.netlify/functions/crm-campaign-send-background", {
      method: "POST", headers: { "Content-Type": "application/json", "x-crm-internal": internalSig(secret, campaignId) },
      body: JSON.stringify({ campaign_id: campaignId }), signal: ctl ? ctl.signal : undefined
    });
    return res.status === 202 || res.ok;
  } catch (e) { return false; } finally { if (timer) clearTimeout(timer); }
}
// One-off / newsletter: turn the list into queued recipients and start sending.
async function startCampaignSend(sb, orgId, campaign, env) {
  if (!campaign.list_id) throw new Error("Pick who this goes to (a list) first.");
  const lp = await listPeople(sb, orgId, campaign.list_id);
  if (!lp) throw new Error("That list no longer exists.");
  const supp = await loadSuppressions(sb, orgId);
  const aud = buildAudience(lp.people, { onlySubscribed: !!campaign.only_subscribed, suppressions: supp });
  if (!aud.recipients.length) throw new Error("Nobody on this list can be emailed right now.");
  const queued = await queueRecipients(sb, orgId, campaign.id, aud.recipients.map((p) => ({ contact_id: p.contact.id, email: p.contact.work_email, dedup_key: p.contact.id })));
  await patchCampaign(sb, campaign.id, { status: "sending", last_error: null });
  await sb.rest("rpc/crm_campaign_stats", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_campaign: campaign.id }) }).catch(() => null);
  const kicked = await kickSender(campaign.id, env);
  return { queued, total: aud.recipients.length, excluded: aud.excluded, kicked };
}

module.exports = {
  esc, safeHttp, safeLink, validEmail, emailKey, DEFAULT_BRAND, BLOCK_TYPES,
  linkSecret, signClick, verifyClick, internalSig, safeEqual, newToken, TOKEN_RE, makeLinks, b64url,
  inline, inlineText, cleanBlocks, blockProblems, renderEmail, buildingUrl,
  siteUrl, sendReadiness, fromHeader, buildMessage,
  FILTER_FIELDS, normalizeFilters, matchPerson, bestTenancy, sfOf,
  EXCLUDE_LABELS, exclusionReason, buildAudience,
  isoDay, addDaysIso, addMonthsIso, zoneParts, zonedToUtc, automationHour, nurturePlan, leasePlan,
  verifySvix, fetchAll, loadPeople, loadSuppressions, listPeople, loadSettings,
  resendBatch, resendSend, resendDomain,
  queueRecipients, patchCampaign, kickSender, startCampaignSend
};
