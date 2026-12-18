/* Vantage CRM — core: sign-in, install check, router, shared data + UI helpers.
 *
 * Every screen is a module in its own file that calls CRM.register(name, {...}).
 * The router reads location.hash: "#company/<id>" renders module "company" with
 * args ["<id>"]. Modules with a `tab` label appear in the top tab strip, ordered
 * by `order`.
 *
 *   CRM.register("companies", { tab: "Companies", order: 20, render: function (el, args) {...} });
 *
 * Data goes through window.CRM.sb (supabase-js, the signed-in broker's session,
 * so Row-Level Security applies) or CRM.api("<netlify function>", body) for
 * server work. Nothing here sends email.
 */
(function () {
  "use strict";
  var SUPA_URL = "https://siaoqjvvxuckyxpxftwt.supabase.co";
  var SUPA_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InNpYW9xanZ2eHVja3l4cHhmdHd0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI2OTU5MTMsImV4cCI6MjA5ODI3MTkxM30.HgWjVlB9e0rYgX-MCTee16UV5tZ6m-pCXXjwY1cu3b0";

  var modules = {};
  var listeners = {};
  var booted = false;
  var CRM = window.CRM = {
    sb: null, me: null, team: [], settings: null, installed: false, route: { name: "", args: [] }
  };

  /* ---------------- tiny utilities ---------------- */
  function $(id) { return document.getElementById(id); }
  CRM.$ = $;
  CRM.esc = function (s) {
    return (s == null ? "" : String(s)).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  // a value safe inside an href: only http(s), mailto and tel links, else "#"
  CRM.safeUrl = function (u) {
    var s = String(u || "").trim();
    if (/^(https?:|mailto:|tel:)/i.test(s)) return s;
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(s)) return "https://" + s;
    return "#";
  };
  CRM.today = function () { var d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  CRM.addDays = function (iso, n) { var d = new Date(String(iso).slice(0, 10) + "T12:00:00"); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  CRM.fmtDate = function (d) {
    if (!d) return "—";
    var dt = new Date(String(d).length <= 10 ? String(d) + "T12:00:00" : d);
    if (isNaN(dt)) return "—";
    var opts = { month: "short", day: "numeric" };
    if (dt.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return dt.toLocaleDateString("en-US", opts);
  };
  CRM.fmtDateTime = function (d) {
    if (!d) return "—";
    var dt = new Date(d); if (isNaN(dt)) return "—";
    return CRM.fmtDate(d) + ", " + dt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  };
  CRM.ago = function (iso) {
    if (!iso) return "never";
    var ms = Date.now() - new Date(iso).getTime();
    if (!isFinite(ms)) return "never";
    if (ms < 0) return CRM.fmtDate(iso);
    var m = Math.round(ms / 60000);
    if (m < 2) return "just now";
    if (m < 90) return m + "m ago";
    var h = Math.round(m / 60);
    if (h < 36) return h + "h ago";
    var dd = Math.round(h / 24);
    if (dd < 60) return dd + "d ago";
    return CRM.fmtDate(iso);
  };
  CRM.isOverdue = function (d) { return !!d && String(d).slice(0, 10) < CRM.today(); };
  CRM.money = function (n) {
    if (n == null || n === "" || !isFinite(+n)) return "—";
    n = +n;
    if (Math.abs(n) >= 1e6) return "$" + (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
    if (Math.abs(n) >= 1e4) return "$" + Math.round(n / 1000) + "K";
    return "$" + Math.round(n).toLocaleString("en-US");
  };
  CRM.num = function (n) { return (n == null || n === "" || !isFinite(+n)) ? "—" : (+n).toLocaleString("en-US"); };
  CRM.debounce = function (fn, ms) { var t; return function () { var a = arguments, me = this; clearTimeout(t); t = setTimeout(function () { fn.apply(me, a); }, ms || 250); }; };
  CRM.monthsUntil = function (iso) {
    if (!iso) return null;
    var a = new Date(), b = new Date(String(iso).slice(0, 10) + "T12:00:00");
    return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth()) - (b.getDate() < a.getDate() ? 1 : 0);
  };

  /* ---------------- events between modules ---------------- */
  CRM.on = function (ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); };
  CRM.emit = function (ev, data) { (listeners[ev] || []).forEach(function (fn) { try { fn(data); } catch (e) { console.error(e); } }); };

  /* ---------------- data ---------------- */
  // supabase-js resolves with {error} instead of throwing; this throws so callers can try/catch
  CRM.q = function (p) {
    return Promise.resolve(p).then(function (r) {
      if (r && r.error) throw new Error(r.error.message || "Database error");
      return r ? r.data : null;
    });
  };
  CRM.token = function () {
    return CRM.sb.auth.getSession().then(function (r) { return r && r.data && r.data.session ? r.data.session.access_token : null; });
  };
  // POST (or GET) a Netlify function with the broker's token. Resolves with the parsed
  // JSON; rejects with an Error whose message is the function's own `error` text.
  CRM.api = function (fn, body, method) {
    return CRM.token().then(function (tok) {
      method = method || (body === undefined ? "GET" : "POST");
      return fetch("/.netlify/functions/" + fn, {
        method: method,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + (tok || "") },
        body: method === "GET" ? undefined : JSON.stringify(body || {})
      });
    }).then(function (res) {
      return res.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { /* not json */ }
        if (!res.ok || (j && j.ok === false)) throw new Error((j && (j.error || j.message)) || ("Request failed (" + res.status + ")"));
        return j || {};
      });
    });
  };
  CRM.isAdmin = function () { return !!CRM.me && (CRM.me.role === "org_admin" || CRM.me.role === "platform_admin"); };
  CRM.isAssistant = function () { return !!CRM.me && CRM.me.role === "assistant"; };
  // assistants never see deals, commissions or pipeline value
  CRM.canSeeMoney = function () { return !!CRM.me && CRM.me.role !== "assistant"; };
  CRM.teamName = function (id) {
    if (!id) return "Unassigned";
    var t = CRM.team.filter(function (p) { return p.id === id; })[0];
    if (!t) return "Former teammate";
    return t.full_name || (t.email ? t.email.split("@")[0] : "Teammate");
  };
  CRM.ownerOptions = function (selected, withAll) {
    var h = withAll ? '<option value="">Everyone</option>' : "";
    CRM.team.filter(function (p) { return p.active !== false; }).forEach(function (p) {
      h += '<option value="' + p.id + '"' + (p.id === selected ? " selected" : "") + ">" + CRM.esc(CRM.teamName(p.id)) + (p.id === CRM.me.id ? " (you)" : "") + "</option>";
    });
    return h;
  };
  // write one timeline entry. row: {company_id, contact_id?, touch_type, notes?, subject?, outcome?, direction?, meta?, source?}
  CRM.logTouch = function (row) {
    row = Object.assign({ direction: "outbound", source: "manual" }, row);
    return CRM.q(CRM.sb.from("prospect_touches").insert(row).select().single()).then(function (r) { CRM.emit("touch:added", r); return r; });
  };
  CRM.reloadSettings = function () {
    return CRM.q(CRM.sb.from("crm_settings").select("*").limit(1)).then(function (rows) { CRM.settings = (rows && rows[0]) || null; return CRM.settings; });
  };

  /* ---------------- UI helpers ---------------- */
  var toastT;
  CRM.toast = function (msg, kind) {
    var t = $("crmToast"); if (!t) return;
    t.textContent = msg; t.className = "crm-toast show " + (kind || "");
    clearTimeout(toastT); toastT = setTimeout(function () { t.className = "crm-toast"; }, kind === "err" ? 6000 : 3200);
  };
  // CRM.modal({title, body: html, wide: bool, actions: [{label, primary, danger, onClick(close, el) -> false keeps it open}]})
  CRM.modal = function (o) {
    var wrap = document.createElement("div");
    wrap.className = "crm-modal-bg";
    wrap.innerHTML = '<div class="crm-modal' + (o.wide ? " wide" : "") + '" role="dialog" aria-modal="true"><div class="crm-modal-h"><h3>' + CRM.esc(o.title || "") +
      '</h3><button class="crm-x" aria-label="Close">&times;</button></div><div class="crm-modal-b">' + (o.body || "") + '</div><div class="crm-modal-f"></div></div>';
    var foot = wrap.querySelector(".crm-modal-f");
    function close() { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); document.removeEventListener("keydown", onKey); if (o.onClose) o.onClose(); }
    function onKey(e) { if (e.key === "Escape") close(); }
    (o.actions || [{ label: "Close" }]).forEach(function (a) {
      var b = document.createElement("button");
      b.className = "crm-btn" + (a.primary ? " primary" : "") + (a.danger ? " danger" : "");
      b.textContent = a.label;
      b.onclick = function () {
        if (!a.onClick) return close();
        var r = a.onClick(close, wrap);
        if (r && typeof r.then === "function") {
          b.disabled = true;
          r.then(function (keep) { b.disabled = false; if (keep !== false) close(); }, function (e) { b.disabled = false; CRM.toast(e.message || String(e), "err"); });
        } else if (r !== false) close();
      };
      foot.appendChild(b);
    });
    wrap.querySelector(".crm-x").onclick = close;
    wrap.addEventListener("mousedown", function (e) { if (e.target === wrap) close(); });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(wrap);
    var first = wrap.querySelector("input,textarea,select"); if (first) setTimeout(function () { first.focus(); }, 30);
    return { el: wrap, close: close };
  };
  CRM.confirm = function (msg, okLabel, danger) {
    return new Promise(function (resolve) {
      var done = false;
      CRM.modal({ title: "Please confirm", body: "<p>" + CRM.esc(msg) + "</p>", onClose: function () { if (!done) resolve(false); },
        actions: [{ label: "Cancel" }, { label: okLabel || "Confirm", primary: !danger, danger: !!danger, onClick: function () { done = true; resolve(true); } }] });
    });
  };
  // read every [name] field of a form-ish element into an object (checkbox -> boolean, empty -> null)
  CRM.formData = function (el) {
    var o = {};
    el.querySelectorAll("[name]").forEach(function (f) {
      if (f.type === "checkbox") o[f.name] = f.checked;
      else if (f.type === "radio") { if (f.checked) o[f.name] = f.value; }
      else o[f.name] = f.value === "" ? null : f.value;
    });
    return o;
  };
  CRM.empty = function (msg, actionHtml) { return '<div class="crm-empty"><p>' + msg + "</p>" + (actionHtml || "") + "</div>"; };
  CRM.badge = function (text, tone) { return '<span class="crm-badge ' + (tone || "") + '">' + CRM.esc(text) + "</span>"; };
  CRM.initials = function (name) { return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(function (s) { return s[0].toUpperCase(); }).join(""); };
  // sortable table: cols = [{key, label, render(row) -> html, sort(row) -> value, cls}], opts {onRow(row), empty}
  CRM.table = function (el, cols, rows, opts) {
    opts = opts || {};
    var state = { key: opts.sortKey || null, dir: opts.sortDir || 1 };
    function draw() {
      var data = rows.slice();
      if (state.key) {
        var c = cols.filter(function (x) { return x.key === state.key; })[0];
        var f = (c && c.sort) || function (r) { return r[state.key]; };
        data.sort(function (a, b) {
          var x = f(a), y = f(b);
          if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
          if (typeof x === "string") return x.localeCompare(y) * state.dir;
          return (x < y ? -1 : x > y ? 1 : 0) * state.dir;
        });
      }
      if (!data.length) { el.innerHTML = opts.empty || CRM.empty("Nothing here yet."); return; }
      el.innerHTML = '<div class="crm-tblwrap"><table class="crm-tbl"><thead><tr>' + cols.map(function (c) {
        return '<th data-k="' + c.key + '" class="' + (c.cls || "") + (state.key === c.key ? " sorted" : "") + '">' + CRM.esc(c.label) + (state.key === c.key ? (state.dir > 0 ? " ↑" : " ↓") : "") + "</th>";
      }).join("") + "</tr></thead><tbody>" + data.map(function (r, i) {
        return '<tr data-i="' + i + '"' + (opts.onRow ? ' class="click"' : "") + ">" + cols.map(function (c) {
          return '<td class="' + (c.cls || "") + '">' + (c.render ? c.render(r) : CRM.esc(r[c.key])) + "</td>";
        }).join("") + "</tr>";
      }).join("") + "</tbody></table></div>";
      el.querySelectorAll("th").forEach(function (th) {
        th.onclick = function () { var k = th.getAttribute("data-k"); if (state.key === k) state.dir = -state.dir; else { state.key = k; state.dir = 1; } draw(); };
      });
      if (opts.onRow) el.querySelectorAll("tbody tr").forEach(function (tr) {
        tr.onclick = function (e) { if (e.target.closest("a,button,input,select,label")) return; opts.onRow(data[+tr.getAttribute("data-i")]); };
      });
    }
    draw();
    return { redraw: function (newRows) { if (newRows) rows = newRows; draw(); } };
  };
  // segmented control: CRM.seg(el, [{v, label}], current, onChange)
  CRM.seg = function (el, items, cur, onChange) {
    el.innerHTML = '<div class="crm-seg">' + items.map(function (it) { return '<button data-v="' + CRM.esc(it.v) + '" class="' + (it.v === cur ? "on" : "") + '">' + CRM.esc(it.label) + "</button>"; }).join("") + "</div>";
    el.querySelectorAll("button").forEach(function (b) { b.onclick = function () { onChange(b.getAttribute("data-v")); }; });
  };

  /* ---------------- modules + router ---------------- */
  CRM.register = function (name, mod) { mod.name = name; modules[name] = mod; if (booted) drawTabs(); };
  CRM.go = function (hash) { if (location.hash === "#" + hash) render(); else location.hash = hash; };
  CRM.refresh = function () { render(); };
  function parseHash() {
    var h = decodeURIComponent((location.hash || "").replace(/^#/, ""));
    var parts = h.split("/").filter(Boolean);
    return { name: parts[0] || "today", args: parts.slice(1) };
  }
  function drawTabs() {
    var el = $("crmTabs"); if (!el) return;
    var tabs = Object.keys(modules).map(function (k) { return modules[k]; })
      .filter(function (m) { return m.tab && (!m.visible || m.visible()); })
      .sort(function (a, b) { return (a.order || 99) - (b.order || 99); });
    var cur = CRM.route.name, curMod = modules[cur];
    var curTab = curMod && curMod.parent ? curMod.parent : cur;
    el.innerHTML = tabs.map(function (m) { return '<a href="#' + m.name + '" class="crm-tab' + (m.name === curTab ? " on" : "") + '">' + CRM.esc(m.tab) + "</a>"; }).join("");
  }
  function render() {
    if (!CRM.installed) return;
    var r = parseHash();
    CRM.route = r;
    var mod = modules[r.name] || modules.today;
    drawTabs();
    var main = $("crmMain");
    main.innerHTML = '<div class="crm-loading">Loading…</div>';
    main.scrollTop = 0; window.scrollTo(0, 0);
    document.title = "Vantage — " + (mod && (mod.tab || mod.title) ? (mod.tab || mod.title) : "CRM");
    if (!mod) { main.innerHTML = CRM.empty("This part of the CRM is still being built."); return; }
    try {
      var p = mod.render(main, r.args);
      if (p && p.catch) p.catch(function (e) { console.error(e); main.innerHTML = CRM.empty("Something went wrong loading this page: " + CRM.esc(e.message || e)); });
    } catch (e) { console.error(e); main.innerHTML = CRM.empty("Something went wrong loading this page: " + CRM.esc(e.message || e)); }
  }
  window.addEventListener("hashchange", render);

  /* ---------------- global search ---------------- */
  function bindSearch() {
    var inp = $("crmSearch"), res = $("crmSearchRes");
    if (!inp) return;
    var run = CRM.debounce(function () {
      var s = inp.value.trim();
      if (s.length < 2) { res.classList.remove("show"); return; }
      var pat = "%" + s.replace(/[%_,()]/g, " ") + "%";
      Promise.all([
        CRM.q(CRM.sb.from("prospect_companies").select("id,name,role,industry").ilike("name", pat).limit(6)),
        CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name,title,work_email,company_id").or("full_name.ilike." + pat + ",work_email.ilike." + pat).limit(8))
      ]).then(function (r) {
        var h = "";
        r[0].forEach(function (c) { h += '<a href="#company/' + c.id + '"><b>' + CRM.esc(c.name) + "</b><span>Company" + (c.industry ? " · " + CRM.esc(c.industry) : "") + "</span></a>"; });
        r[1].forEach(function (p) { h += '<a href="#person/' + p.id + '"><b>' + CRM.esc(p.full_name) + "</b><span>" + CRM.esc(p.title || p.work_email || "Person") + "</span></a>"; });
        res.innerHTML = h || '<div class="none">No matches</div>';
        res.classList.add("show");
      }).catch(function () { res.classList.remove("show"); });
    }, 220);
    inp.addEventListener("input", run);
    inp.addEventListener("focus", run);
    document.addEventListener("click", function (e) { if (!e.target.closest(".crm-search")) res.classList.remove("show"); });
    res.addEventListener("click", function (e) { if (e.target.closest("a")) { res.classList.remove("show"); inp.value = ""; } });
  }

  /* ---------------- boot ---------------- */
  function showNotInstalled(msg) {
    $("crmMain").innerHTML = '<div class="crm-setup"><h1>The CRM is almost ready</h1>' +
      "<p>Its database tables haven't been created yet. In Supabase, open the SQL editor and run these files from the repo's <code>supabase</code> folder, in this order:</p>" +
      "<ol><li><code>crm-core.sql</code></li><li><code>crm-sequences.sql</code></li><li><code>crm-marketing.sql</code></li><li><code>crm-forms.sql</code></li></ol>" +
      "<p>Then reload this page. Nothing else in Vantage changes until you do.</p>" +
      (msg ? '<p class="crm-faint">Details: ' + CRM.esc(msg) + "</p>" : "") + "</div>";
  }
  function start(session) {
    $("authGate").style.display = "none";
    var chip = $("userChip"); chip.style.display = "inline-flex"; $("userEmail").textContent = session.user.email || "";
    if (booted) return;
    booted = true;
    setTimeout(function () {
      var uid = session.user.id;
      CRM.q(CRM.sb.rpc("crm_installed")).then(function () {
        return Promise.all([
          CRM.q(CRM.sb.from("profiles").select("id,email,full_name,role,org_id,active").eq("id", uid).single()),
          CRM.q(CRM.sb.rpc("crm_team")),
          CRM.reloadSettings()
        ]);
      }).then(function (r) {
        CRM.me = r[0]; CRM.team = r[1] || [];
        if (!CRM.me || CRM.me.role === "client" || !CRM.me.org_id) { $("crmMain").innerHTML = CRM.empty("The CRM is for the firm's team only."); return; }
        CRM.installed = true;
        drawTabs(); render();
        CRM.emit("ready");
      }).catch(function (e) { showNotInstalled(e && e.message); });
    }, 0);
  }
  CRM.boot = function () {
    if (!window.supabase) { $("authGate").style.display = "flex"; $("agErr").textContent = "Could not reach the login service. Check your connection and refresh."; return; }
    var sb = CRM.sb = window.vantageSB = window.supabase.createClient(SUPA_URL, SUPA_ANON);
    function login() {
      var email = ($("agEmail").value || "").trim(), pass = $("agPass").value || "", err = $("agErr"), btn = $("agBtn");
      if (!email || !pass) { err.textContent = "Enter your email and password."; return; }
      btn.disabled = true; btn.textContent = "Signing in…"; err.textContent = "";
      sb.auth.signInWithPassword({ email: email, password: pass }).then(function (res) {
        btn.disabled = false; btn.textContent = "Sign in";
        if (res.error) err.textContent = res.error.message || "Sign-in failed.";
      });
    }
    $("agBtn").addEventListener("click", login);
    $("agPass").addEventListener("keydown", function (e) { if (e.key === "Enter") login(); });
    $("signOutBtn").addEventListener("click", function () { sb.auth.signOut().then(function () { location.reload(); }); });
    sb.auth.onAuthStateChange(function (evt, session) {
      if (evt === "SIGNED_OUT") { booted = false; $("authGate").style.display = "flex"; return; }
      if (session) start(session);
    });
    sb.auth.getSession().then(function (r) { if (r && r.data && r.data.session) start(r.data.session); else $("authGate").style.display = "flex"; });
    bindSearch();
  };
})();
