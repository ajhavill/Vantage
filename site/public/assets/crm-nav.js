/* Vantage — CRM navigation switch (index.html + deals.html, one <script> tag each).
 *
 * Once a broker is signed in it asks the database whether the CRM is installed
 * (rpc crm_installed, which exists only after supabase/crm-core.sql has run).
 *   - Installed: adds a "CRM" item to the left menu (before Active Deals, linking
 *     to crm.html#today), hides the BD menu item (BD stays reachable at
 *     index.html?m=bd, and its menu shows again while you are in it), fills the
 *     Home card slot (#bhCrmSlot, rendered by broker-home.js) with a CRM card, and
 *     sets window.__vantageCRM = true + fires a "vantage:crm" event on document so
 *     other scripts (bd-center.js) can drop their HubSpot wording.
 *   - Not installed, signed out, or any error: changes nothing.
 * Never blocks page load: it waits quietly in the background.
 */
(function (root) {
  "use strict";

  var ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 20a5.5 5.5 0 0 1 11 0"/><path d="M15 4.5h6M15 9h6M17 13.5h4"/></svg>';

  // The BD menu stays visible while you are inside BD (its button is lit), so its
  // sub-menu still works; everywhere else it is hidden.
  var CSS =
    "html.crm-on #bdNavBtn:not(.on),html.crm-on #bdNavBtn:not(.on)+#bdSub,html.crm-on .vnav-item.crm-bd-link{display:none!important}" +
    ".crmh-card{display:flex;align-items:center;gap:14px;background:var(--paper-2,#fff);border:1px solid var(--line,#EBEDF0);border-radius:13px;padding:14px 16px;margin:0 0 18px;text-decoration:none;color:inherit}" +
    ".crmh-card:hover{border-color:var(--accent,#1F4FD8)}" +
    ".crmh-ic{width:34px;height:34px;flex:none;border-radius:9px;display:flex;align-items:center;justify-content:center;background:var(--paper,#F3F4F6);color:var(--accent,#1F4FD8)}" +
    ".crmh-ic svg{width:19px;height:19px}" +
    ".crmh-t{flex:1;min-width:0}" +
    ".crmh-k{font:600 10px Hanken Grotesk,system-ui,sans-serif;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-faint,#6B7480)}" +
    ".crmh-v{font:700 14px Hanken Grotesk,system-ui,sans-serif;color:var(--ink,#14171C);margin-top:3px}" +
    ".crmh-go{font:700 12.5px Hanken Grotesk,system-ui,sans-serif;color:var(--accent,#1F4FD8);flex:none}";

  var state = { installed: false, due: null, sb: null, uid: null };

  function esc(s) { return (s == null ? "" : String(s)).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function today() { var d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }

  // PURE-ish: true only when the rpc answered without an error.
  function isInstalled(sb) {
    try {
      return Promise.resolve(sb.rpc("crm_installed"))
        .then(function (r) { return !!(r && !r.error && r.data); })
        .catch(function () { return false; });
    } catch (e) { return Promise.resolve(false); }
  }

  function findNav(doc) { return doc.getElementById("vnav") || doc.querySelector("nav.vnav"); }

  // Put the CRM item in the menu and mark the BD items to hide. Safe to call twice.
  function applyNav(doc) {
    var nav = findNav(doc);
    if (!nav) return false;
    doc.documentElement.classList.add("crm-on");
    if (!doc.getElementById("crmNavStyle")) {
      var st = doc.createElement("style"); st.id = "crmNavStyle"; st.textContent = CSS;
      doc.head.appendChild(st);
    }
    var items = nav.querySelectorAll(".vnav-item"), before = null;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.getAttribute("href") === "index.html?m=bd") it.classList.add("crm-bd-link");   // deals.html's static BD link
      if (!before && it.getAttribute("title") === "Active Deals") before = it;
    }
    if (!doc.getElementById("crmNavItem")) {
      var a = doc.createElement("a");
      a.className = "vnav-item"; a.id = "crmNavItem";
      a.setAttribute("href", "crm.html#today"); a.setAttribute("title", "CRM"); a.setAttribute("data-m", "crm");
      a.innerHTML = ICON + "<span>CRM</span>";
      if (before) nav.insertBefore(a, before); else nav.appendChild(a);
    }
    return true;
  }

  function homeCardHtml(due) {
    var line = due == null ? "Your companies, people, pipelines and campaigns"
      : (due === 0 ? "Nothing due today" : due + " task" + (due === 1 ? "" : "s") + " due today");
    return '<a class="crmh-card" href="crm.html#today"><span class="crmh-ic">' + ICON + '</span>' +
      '<span class="crmh-t"><div class="crmh-k">CRM</div><div class="crmh-v">' + esc(line) + "</div></span>" +
      '<span class="crmh-go">Open Today →</span></a>';
  }

  // Tasks on my Today list that are due today or overdue (null when unreadable).
  function countDue(sb, uid) {
    try {
      var q = sb.from("crm_tasks").select("id", { count: "exact", head: true }).eq("done", false).lte("due_date", today());
      if (uid) q = q.eq("owner_id", uid);
      return Promise.resolve(q).then(function (r) { return r && !r.error && typeof r.count === "number" ? r.count : null; })
        .catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }

  // Called by broker-home.js after it draws Home, and by us once we know.
  function fillHome(doc) {
    doc = doc || root.document;
    if (!state.installed || !doc) return false;
    var slot = doc.getElementById("bhCrmSlot");
    if (!slot) return false;
    slot.innerHTML = homeCardHtml(state.due);
    if (state.sb) {
      countDue(state.sb, state.uid).then(function (n) {
        state.due = n;
        var s2 = doc.getElementById("bhCrmSlot");
        if (s2) s2.innerHTML = homeCardHtml(n);
      });
    }
    return true;
  }

  function turnOn(doc, sb, uid) {
    state.installed = true; state.sb = sb; state.uid = uid || null;
    root.__vantageCRM = true;
    applyNav(doc);
    fillHome(doc);
    try { doc.dispatchEvent(new root.CustomEvent("vantage:crm")); } catch (e) { /* old browser: bd-center also reads bd-overview's flag */ }
  }

  var checked = false;
  function checkWith(doc, sb, session) {
    if (checked || !session) return;
    checked = true;
    isInstalled(sb).then(function (yes) {
      if (yes) turnOn(doc, sb, session.user && session.user.id);
    });
  }

  function boot() {
    var doc = root.document, tries = 0;
    // window.vantageSB is made by the page's own sign-in script; wait for it.
    (function wait() {
      var sb = root.vantageSB;
      if (!sb || !sb.auth) { if (++tries < 120) setTimeout(wait, 500); return; }
      try {
        sb.auth.getSession().then(function (r) { checkWith(doc, sb, r && r.data && r.data.session); }).catch(function () {});
        sb.auth.onAuthStateChange(function (evt, session) { if (session) checkWith(doc, sb, session); });
      } catch (e) { /* stays as today */ }
    })();
  }

  var api = { applyNav: applyNav, isInstalled: isInstalled, homeCardHtml: homeCardHtml, fillHome: fillHome, countDue: countDue, turnOn: turnOn, _state: state };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.document) {
    root.VantageCRMNav = api;
    setTimeout(boot, 0);
  }
})(typeof window !== "undefined" ? window : this);
