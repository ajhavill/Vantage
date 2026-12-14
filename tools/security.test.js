// Access rules that must not regress: a client login is not a broker, caller-
// supplied paths can't climb out of their folder, and the public questionnaire
// can't store anything but plain answers.  Run: node tools/security.test.js
const path = require("path");
const FN = path.join(__dirname, "..", "site", "netlify", "functions") + path.sep;
let n = 0, bad = 0;
function ok(c, name) { n++; if (!c) { bad++; console.log("FAIL — " + name); } }

process.env.SUPABASE_URL = "https://db.invalid"; process.env.SUPABASE_SERVICE_ROLE_KEY = "k";
process.env.HUBSPOT_PRIVATE_APP_TOKEN = "h"; process.env.RESEND_API_KEY = "r"; process.env.RESEND_FROM = "Firm <firm@example.com>";
const profiles = { broker: { org_id: "o1", role: "broker", active: true }, client: { org_id: null, role: "client", active: true },
  off: { org_id: "o1", role: "broker", active: false } };
let intake = { status: "sent", responses: { __deal: { id: "d1" } } }, saved = null, mails = [];
global.fetch = async (url, o) => {
  url = String(url); const J = (b, s) => new Response(JSON.stringify(b), { status: s || 200 });
  if (url.includes("/auth/v1/user")) { const t = o.headers.Authorization.replace("Bearer ", ""); return profiles[t] ? J({ id: t, email: t + "@example.com" }) : J({}, 401); }
  if (url.includes("/rest/v1/profiles")) { const id = /id=eq\.([^&]+)/.exec(url)[1]; return J(profiles[id] ? [profiles[id]] : []); }
  if (url.includes("/rest/v1/intakes")) {
    if ((o.method || "GET") === "GET") return J([intake]);
    saved = JSON.parse(o.body); return J([Object.assign({ company_name: "Acme", owner_id: "broker" }, saved)]);
  }
  if (url.includes("/rest/v1/deals")) return J([{ owner_id: "someone-else" }]);
  if (url.includes("api.resend.com")) { mails.push(JSON.parse(o.body)); return J({ id: "1" }); }
  return J([]);
};
const sb = require(FN + "_sb.js");
const post = (fn, body, headers) => require(FN + fn + ".js").handler({ httpMethod: "POST", body: JSON.stringify(body), headers: headers || {} });

(async () => {
  ok((await sb.brokerFromToken("broker")).org_id === "o1", "a broker login is a broker");
  ok((await sb.brokerFromToken("client")) === null, "an invited client's login is not a broker");
  ok((await sb.brokerFromToken("off")) === null, "a deactivated broker is refused");
  ok((await sb.brokerFromToken("nobody")) === null, "a bad token is refused");

  ok(sb.safePath("d1/file.pdf") && !sb.safePath("d1/../d2/file.pdf") && !sb.safePath("d1/./x") && !sb.safePath("d1//x") && !sb.safePath("file.pdf"), "storage paths cannot climb out of their folder");
  ok(sb.isUuid("11111111-1111-1111-1111-111111111111") && !sb.isUuid("1&select=*") && !sb.isUuid(""), "ids must be real ids");

  for (const fn of ["clients", "bd-program", "ai-roster", "deal-ai-assist", "deal-ai-act", "list-intakes", "create-intake", "get-roster", "save-roster", "tenant-get", "tenants-list"]) {
    const r = await post(fn, { token: "client", action: "list" });
    ok(r.statusCode === 401, fn + " refuses a client login (got " + r.statusCode + ")");
  }
  let r = await post("deal-send-email", { token: "client", to: "x@example.com", subject: "s", body: "b" });
  ok(r.statusCode === 401 && mails.length === 0, "a client cannot send email from the firm's address");
  r = await post("deal-send-email", { token: "broker", to: "x@example.com", subject: "s", body: "b", dealId: "11111111-1111-1111-1111-111111111111" });
  ok(/wasn't found/.test(r.body) && mails.length === 0, "a broker cannot send on a deal they don't own");
  r = await post("deal-send-email", { token: "broker", to: "x@example.com", subject: "s", body: "b", replyTo: "attacker@example.net" });
  ok(mails.length === 1 && mails[0].reply_to === "broker@example.com", "reply-to is always the signed-in sender, never a caller-supplied address");

  mails = [];
  r = await post("submit-intake", { slug: "abcdef123", responses: { company: "Acme", amenities: { coffee: "<img src=x onerror=alert(1)>", dining: 3, gym: "2" }, __deal: { id: "evil" }, __rosterAI: { people: [] }, areas: ["A", "B"] } }, { "x-forwarded-host": "evil.example" });
  ok(r.statusCode === 200 && saved.responses.amenities.coffee === undefined && saved.responses.amenities.dining === 3 && saved.responses.amenities.gym === 2, "amenity ratings are stored as whole numbers only");
  ok(saved.responses.__deal.id === "d1" && saved.responses.__rosterAI === undefined, "a visitor cannot set or replace the broker's own markers");
  ok(saved.responses.company === "Acme" && saved.responses.areas.length === 2, "ordinary answers are kept");
  ok(mails.every((m) => !/evil\.example/.test(JSON.stringify(m))), "the broker's email link never uses a header a stranger sent");
  intake = { status: "completed", responses: {} }; saved = null;
  r = await post("submit-intake", { slug: "abcdef123", responses: { company: "Overwrite" } });
  ok(r.statusCode === 409 && saved === null, "a submitted questionnaire cannot be overwritten");

  delete process.env.HUBSPOT_APP_CLIENT_SECRET;
  r = await post("comps-hubspot-webhook", [{ objectId: 1 }]);
  ok(r.statusCode === 401, "the HubSpot webhook refuses unsigned calls when no secret is set");

  console.log(bad ? "\n" + bad + " of " + n + " FAILED" : "All " + n + " assertions passed.");
  process.exit(bad ? 1 : 0);
})();
