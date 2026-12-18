// Shared Google helpers for the CRM's Gmail + Calendar connection. Not deployed
// on its own (leading underscore).
//
//   encrypt / decrypt     AES-256-GCM for refresh tokens at rest. The key is
//                         derived from the CRM_TOKEN_KEY env var (any long random
//                         string); the token is stored only in
//                         crm_mailbox_secrets, which no signed-in user can read.
//   signState / readState the OAuth "state": who started the connection, signed
//                         with HMAC (CRM_TOKEN_KEY), good for 10 minutes, bound to
//                         the starting browser by a nonce cookie (nonceCookie /
//                         nonceMatches).
//   authUrl / exchangeCode / refreshAccess   the OAuth web flow (offline access).
//   accessFor(mailbox)    a fresh access token for a connected mailbox.
//   buildMime / gmailSend plain-text email from the broker's own address.
//   gmail / calendar      read helpers; parseMessage pulls headers + text body.
//
// Never logs tokens or email bodies. Every network call has a timeout and never
// throws a raw network error at the caller: they get { ok:false, status, ... }.
//
// Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, CRM_TOKEN_KEY.

const crypto = require("crypto");
const sb = require("./_sb");

const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly"
];
const STATE_TTL_MS = 10 * 60 * 1000;

function configured() {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && process.env.CRM_TOKEN_KEY);
}
// What is missing, in plain words (for "not set up" answers).
function missing() {
  const m = [];
  if (!process.env.GOOGLE_OAUTH_CLIENT_ID) m.push("GOOGLE_OAUTH_CLIENT_ID");
  if (!process.env.GOOGLE_OAUTH_CLIENT_SECRET) m.push("GOOGLE_OAUTH_CLIENT_SECRET");
  if (!process.env.CRM_TOKEN_KEY) m.push("CRM_TOKEN_KEY");
  return m;
}
function redirectUri() { return sb.siteUrl() + "/.netlify/functions/crm-google-callback"; }

/* ------------------------------------------------------------ crypto */
function keyBytes(purpose) {
  const k = process.env.CRM_TOKEN_KEY;
  if (!k) throw new Error("CRM_TOKEN_KEY is not set");
  // separate keys for encryption and for signing, both from the one secret
  return crypto.createHash("sha256").update(purpose + ":" + k).digest();
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", keyBytes("enc"), iv);
  const ct = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return "v1:" + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
// null when the value was tampered with or made with another key
function decrypt(enc) {
  try {
    const s = String(enc || "");
    if (!s.startsWith("v1:")) return null;
    const raw = Buffer.from(s.slice(3), "base64");
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", keyBytes("enc"), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch (e) { return null; }
}

function b64url(buf) { return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function fromB64url(s) { return Buffer.from(String(s || "").replace(/-/g, "+").replace(/_/g, "/"), "base64"); }

// state = base64url(payload) + "." + base64url(HMAC). payload {u: user id, o: org id, e: expiry ms,
// n: random, h: sha256 of the browser nonce}. The nonce itself lives only in a short-lived
// HttpOnly cookie on the browser that started the connection (see nonceCookie), so a state
// link someone else started can't be finished in another person's browser.
function nonceHash(nonce) { return nonce ? b64url(crypto.createHash("sha256").update("nonce:" + String(nonce)).digest()) : ""; }
function signState(userId, orgId, now, nonce) {
  const payload = b64url(JSON.stringify({ u: userId, o: orgId, e: (now || Date.now()) + STATE_TTL_MS, n: crypto.randomBytes(9).toString("hex"), h: nonceHash(nonce) }));
  const mac = b64url(crypto.createHmac("sha256", keyBytes("state")).update(payload).digest());
  return payload + "." + mac;
}
// { userId, orgId, nonceHash } or null (tampered, expired, malformed)
function readState(state, now) {
  try {
    const parts = String(state || "").split(".");
    if (parts.length !== 2) return null;
    const want = crypto.createHmac("sha256", keyBytes("state")).update(parts[0]).digest();
    const got = fromB64url(parts[1]);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const p = JSON.parse(fromB64url(parts[0]).toString("utf8"));
    if (!p || !p.u || !p.o || !(Number(p.e) > (now || Date.now()))) return null;
    return { userId: String(p.u), orgId: String(p.o), nonceHash: String(p.h || "") };
  } catch (e) { return null; }
}

/* ------------------------------------------------------------ browser nonce cookie */
const NONCE_COOKIE = "crm_gstate";
function newNonce() { return crypto.randomBytes(24).toString("hex"); }
// 10 minutes, HttpOnly, Secure, SameSite=Lax (sent on Google's top-level redirect back),
// only to our functions.
function nonceCookie(nonce) {
  return NONCE_COOKIE + "=" + nonce + "; Max-Age=" + Math.floor(STATE_TTL_MS / 1000) + "; Path=/.netlify/functions/; HttpOnly; Secure; SameSite=Lax";
}
function clearNonceCookie() { return NONCE_COOKIE + "=; Max-Age=0; Path=/.netlify/functions/; HttpOnly; Secure; SameSite=Lax"; }
function cookieNonce(event) {
  const h = (event && event.headers) || {};
  const raw = h.cookie || h.Cookie || "";
  const m = new RegExp("(?:^|;\\s*)" + NONCE_COOKIE + "=([0-9a-f]{16,128})(?:;|$)").exec(String(raw));
  return m ? m[1] : null;
}
// Does the browser's cookie match the nonce the state was signed with? Constant-time.
function nonceMatches(st, event) {
  const n = cookieNonce(event);
  if (!st || !st.nonceHash || !n) return false;
  const a = Buffer.from(nonceHash(n)), b = Buffer.from(st.nonceHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------ http */
async function call(url, opts, ms) {
  opts = opts || {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 10000);
  try {
    const res = await fetch(url, Object.assign({}, opts, { signal: ctl.signal }));
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
    return { ok: res.ok, status: res.status, data: data, text: text };
  } catch (e) {
    return { ok: false, status: 0, data: null, text: String((e && e.name === "AbortError") ? "timed out" : (e && e.message) || e) };
  } finally { clearTimeout(timer); }
}

/* ------------------------------------------------------------ oauth */
function authUrl(state, loginHint) {
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state: state
  });
  if (loginHint) q.set("login_hint", String(loginHint));
  return "https://accounts.google.com/o/oauth2/v2/auth?" + q.toString();
}
async function exchangeCode(code) {
  return call("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: String(code || ""), client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
      client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET, redirect_uri: redirectUri(), grant_type: "authorization_code" }).toString()
  });
}
async function refreshAccess(refreshToken) {
  return call("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_OAUTH_CLIENT_ID, client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: refreshToken, grant_type: "refresh_token" }).toString()
  });
}
async function revoke(token) {
  return call("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: String(token || "") }).toString() }, 6000);
}

const JSON_MIN = { "Content-Type": "application/json", Prefer: "return=minimal" };
async function markMailbox(id, patch) {
  return sb.rest("crm_mailboxes?id=eq." + encodeURIComponent(id), { method: "PATCH", headers: JSON_MIN,
    body: JSON.stringify(Object.assign({ updated_at: new Date().toISOString() }, patch)) });
}

// A fresh access token for a connected mailbox, or { error }. Google refusing
// the refresh token (revoked, password reset) marks the mailbox as needing to
// be connected again, so the Settings page can say so.
async function accessFor(mailbox) {
  const sr = await sb.rest("crm_mailbox_secrets?mailbox_id=eq." + encodeURIComponent(mailbox.id) + "&select=refresh_token_enc&limit=1");
  const row = sr.ok && Array.isArray(sr.data) && sr.data[0];
  if (!row) return { error: "No saved Google sign-in for this mailbox. Connect Gmail again in Settings." };
  const refresh = decrypt(row.refresh_token_enc);
  if (!refresh) return { error: "The saved Google sign-in can't be read (the CRM_TOKEN_KEY changed?). Connect Gmail again in Settings." };
  const r = await refreshAccess(refresh);
  if (r.ok && r.data && r.data.access_token) return { token: r.data.access_token };
  const why = (r.data && (r.data.error_description || r.data.error)) || ("Google " + r.status);
  if (r.data && r.data.error === "invalid_grant") {
    await markMailbox(mailbox.id, { status: "error", last_error: "Google sign-in expired or was revoked. Connect Gmail again in Settings." });
  }
  return { error: "Google sign-in failed: " + String(why).slice(0, 160) };
}

/* ------------------------------------------------------------ mail */
// One header value: no line breaks (they would start a new header), trimmed.
function headerSafe(v) { return String(v == null ? "" : v).replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim(); }
const ADDR_RE = /^[^\s@<>(),;:"\\\[\]]+@[^\s@<>(),;:"\\\[\]]+\.[A-Za-z]{2,}$/;
function validAddress(a) { return ADDR_RE.test(String(a || "")); }
// "Display Name" <addr>, quoted and encoded when needed
function mailbox(addr, name) {
  const a = headerSafe(addr);
  if (!validAddress(a)) return null;
  const n = headerSafe(name).replace(/["\\]/g, "");
  if (!n) return a;
  return (/^[\x20-\x7e]*$/.test(n) ? '"' + n + '"' : encodeWord(n)) + " <" + a + ">";
}
function encodeWord(s) {
  s = headerSafe(s);
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return "=?UTF-8?B?" + Buffer.from(s, "utf8").toString("base64") + "?=";
}
// A plain-text message, base64url-encoded for Gmail's send API. Throws on a bad
// address. o: { from, fromName, to, toName, cc[], subject, body, inReplyTo, references }
function buildMime(o) {
  const from = mailbox(o.from, o.fromName);
  const to = mailbox(o.to, o.toName);
  if (!from) throw new Error("bad from address");
  if (!to) throw new Error("bad to address");
  const cc = (Array.isArray(o.cc) ? o.cc : []).map((x) => mailbox(x)).filter(Boolean);
  const lines = [
    "From: " + from,
    "To: " + to
  ];
  if (cc.length) lines.push("Cc: " + cc.join(", "));
  lines.push("Subject: " + encodeWord(o.subject || "(no subject)"));
  const irt = headerSafe(o.inReplyTo);
  if (irt && /^<[^<>\s]+>$/.test(irt)) {
    lines.push("In-Reply-To: " + irt);
    const refs = headerSafe(o.references);
    lines.push("References: " + (refs && /^(<[^<>\s]+>\s*)+$/.test(refs) ? refs : irt));
  }
  lines.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "");
  const body = String(o.body || "").replace(/\r?\n/g, "\r\n");
  const b64 = Buffer.from(body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return b64url(lines.join("\r\n") + "\r\n" + b64 + "\r\n");
}
async function gmailSend(token, raw, threadId) {
  const body = { raw: raw };
  if (threadId) body.threadId = String(threadId);
  return call("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body)
  }, 15000);
}
async function gmail(token, path) {
  return call("https://gmail.googleapis.com/gmail/v1/users/me/" + path, { headers: { Authorization: "Bearer " + token } });
}
async function calendar(token, path) {
  return call("https://www.googleapis.com/calendar/v3/" + path, { headers: { Authorization: "Bearer " + token } });
}

// Gmail message (format=full or metadata) -> { id, threadId, internalDate,
// labelIds, headers (lower-case keys), text (plain body, if fetched) }
function parseMessage(msg) {
  const h = {};
  ((msg && msg.payload && msg.payload.headers) || []).forEach((x) => { if (x && x.name) h[x.name.toLowerCase()] = x.value; });
  let plain = "", html = "";
  (function walk(p) {
    if (!p) return;
    const mt = String(p.mimeType || "").toLowerCase();
    if (p.body && p.body.data && !(p.filename)) {
      const txt = fromB64url(p.body.data).toString("utf8");
      if (mt === "text/plain" && !plain) plain = txt;
      else if (mt === "text/html" && !html) html = txt;
    }
    (p.parts || []).forEach(walk);
  })(msg && msg.payload);
  const text = plain || htmlToText(html);
  return { id: msg && msg.id, threadId: msg && msg.threadId, internalDate: msg && msg.internalDate ? Number(msg.internalDate) : null,
    labelIds: (msg && msg.labelIds) || [], snippet: (msg && msg.snippet) || "", headers: h, text: text };
}
function htmlToText(html) {
  return String(html || "")
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
}

module.exports = { SCOPES: SCOPES, STATE_TTL_MS: STATE_TTL_MS, configured: configured, missing: missing, redirectUri: redirectUri,
  encrypt: encrypt, decrypt: decrypt, signState: signState, readState: readState,
  newNonce: newNonce, nonceCookie: nonceCookie, clearNonceCookie: clearNonceCookie, cookieNonce: cookieNonce, nonceMatches: nonceMatches, NONCE_COOKIE: NONCE_COOKIE,
  authUrl: authUrl, exchangeCode: exchangeCode, refreshAccess: refreshAccess, revoke: revoke, accessFor: accessFor, markMailbox: markMailbox,
  headerSafe: headerSafe, validAddress: validAddress, buildMime: buildMime, gmailSend: gmailSend, gmail: gmail, calendar: calendar,
  parseMessage: parseMessage, htmlToText: htmlToText, b64url: b64url, fromB64url: fromB64url, call: call };
