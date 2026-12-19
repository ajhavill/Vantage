/* Vantage: the firm's identity and the signed-in person's own details, read from
 * the database (CRM -> Settings -> Firm profile / Your details) so nothing names
 * the firm or the broker in code.
 *
 *   VFirm.load()  -> Promise<{ name, website, phone, market }>   (cached)
 *   VFirm.me()    -> Promise<{ name, title, phone, email }>      (cached)
 *   VFirm.signoff(me, firm) -> "Jane Doe\nPrincipal\nAcme Realty\n(555) 555-0100"
 *   VFirm.nameOr(firm, "our firm"), VFirm.atFirm(firm) -> " at Acme Realty" or ""
 *
 * Uses window.vantageSB (the page's Supabase client). Every value may be empty. */
(function () {
  "use strict";
  var firmP = null, meP = null;
  function sb() { return window.vantageSB || null; }
  function clean(v) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim(); }

  function load() {
    if (firmP) return firmP;
    var c = sb();
    if (!c) return Promise.resolve({ name: "", website: "", phone: "", market: "" });
    firmP = c.from("orgs").select("id,name").order("created_at", { ascending: true }).limit(1).then(function (r) {
      var o = (r && r.data && r.data[0]) || {};
      var f = { name: clean(o.name), website: "", phone: "", market: "" };
      if (!o.id) return f;
      return c.from("crm_settings").select("firm_website,firm_phone,firm_market").eq("org_id", o.id).maybeSingle().then(function (s) {
        var d = (s && s.data) || {};
        f.website = clean(d.firm_website); f.phone = clean(d.firm_phone); f.market = clean(d.firm_market);
        return f;
      }, function () { return f; });
    }).catch(function () { firmP = null; return { name: "", website: "", phone: "", market: "" }; });
    return firmP;
  }

  function me() {
    if (meP) return meP;
    var c = sb();
    if (!c) return Promise.resolve({ name: "", title: "", phone: "", email: "" });
    meP = c.auth.getUser().then(function (u) {
      var user = u && u.data && u.data.user;
      if (!user) return { name: "", title: "", phone: "", email: "" };
      return c.from("profiles").select("full_name,title,phone,email").eq("id", user.id).maybeSingle().then(function (r) {
        var p = (r && r.data) || {};
        return { name: clean(p.full_name), title: clean(p.title), phone: clean(p.phone), email: clean(p.email || user.email) };
      }, function () { return { name: "", title: "", phone: "", email: clean(user.email) }; });
    }).catch(function () { meP = null; return { name: "", title: "", phone: "", email: "" }; });
    return meP;
  }

  function signoff(p, f) {
    p = p || {}; f = f || {};
    return [p.name, p.title, f.name, p.phone || f.phone].filter(function (x) { return x; }).join("\n");
  }
  function nameOr(f, fallback) { return (f && f.name) || (fallback == null ? "our firm" : fallback); }
  function atFirm(f) { return f && f.name ? " at " + f.name : ""; }
  function forget() { firmP = null; meP = null; }

  var api = { load: load, me: me, signoff: signoff, nameOr: nameOr, atFirm: atFirm, forget: forget };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.VFirm = api;
})();
