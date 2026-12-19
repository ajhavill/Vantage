/* Vantage CRM — Settings. Each section loads and saves on its own.
 *   Team & roles · Email accounts · Brand kit + marketing sending · Sending limits ·
 *   Morning digest · Renewal rules · Pipeline stages · Custom fields
 * Admins edit; everyone else sees the settings read-only. Pure checks live in
 * CRM.settingsLib (tested in tools/crm-forms.test.js).
 */
(function (root) {
  "use strict";

  /* ---------------- pure helpers (no DOM) ---------------- */
  // rows: [{min_sf, months}] as typed. Returns {ok, rules (largest SF first)} or {ok:false, error}
  function validateRenewalRules(rows) {
    var rules = [], seen = {};
    for (var i = 0; i < (rows || []).length; i++) {
      var r = rows[i];
      var blank = (r.min_sf === "" || r.min_sf == null) && (r.months === "" || r.months == null);
      if (blank) continue;
      var sf = Number(String(r.min_sf).replace(/[,\s]/g, "")), m = Number(r.months);
      if (!isFinite(sf) || sf < 0 || Math.floor(sf) !== sf) return { ok: false, error: "Square feet must be a whole number, 0 or more (row " + (i + 1) + ")." };
      if (!isFinite(m) || m < 1 || m > 120 || Math.floor(m) !== m) return { ok: false, error: "Months must be a whole number from 1 to 120 (row " + (i + 1) + ")." };
      if (seen[sf]) return { ok: false, error: "Two rules start at " + sf.toLocaleString("en-US") + " SF." };
      seen[sf] = true;
      rules.push({ min_sf: sf, months: m });
    }
    if (!rules.length) return { ok: false, error: "Add at least one rule." };
    if (!seen[0]) return { ok: false, error: "Add a rule starting at 0 SF so every size is covered." };
    rules.sort(function (a, b) { return b.min_sf - a.min_sf; });
    return { ok: true, rules: rules };
  }
  // months-before-expiry for a given size under a rule set
  function renewalMonths(rules, sf) {
    var r = (rules || []).slice().sort(function (a, b) { return b.min_sf - a.min_sf; });
    for (var i = 0; i < r.length; i++) if ((+sf || 0) >= r[i].min_sf) return r[i].months;
    return null;
  }
  function keyFromLabel(label, taken) {
    var k = String(label || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 36);
    if (!k) k = "field";
    if (!/^[a-z]/.test(k)) k = "f_" + k;
    var base = k, n = 2;
    while (taken && taken.indexOf(k) >= 0) k = base + "_" + n++;
    return k;
  }
  function validateStages(stages) {
    if (!stages.length) return "Keep at least one stage.";
    var seen = {};
    for (var i = 0; i < stages.length; i++) {
      var l = String(stages[i].label || "").trim();
      if (!l) return "Every stage needs a name.";
      if (seen[l.toLowerCase()]) return "Two stages are called \u201c" + l + "\u201d.";
      seen[l.toLowerCase()] = true;
    }
    if (!stages.some(function (s) { return !s.outcome; })) return "Keep at least one open stage (not won or lost).";
    return null;
  }
  function hourLabel(h) { h = +h; return (h % 12 === 0 ? 12 : h % 12) + ":00 " + (h < 12 ? "AM" : "PM"); }
  var TIMEZONES = ["America/Los_Angeles", "America/Denver", "America/Phoenix", "America/Chicago", "America/New_York", "America/Anchorage", "Pacific/Honolulu", "UTC"];

  var lib = { validateRenewalRules: validateRenewalRules, renewalMonths: renewalMonths, keyFromLabel: keyFromLabel, validateStages: validateStages, hourLabel: hourLabel, TIMEZONES: TIMEZONES };
  if (typeof module !== "undefined" && module.exports) module.exports = lib;
  var CRM = root.CRM;
  if (!CRM || !CRM.register) return;
  CRM.settingsLib = lib;

  /* ---------------- UI ---------------- */
  var esc = CRM.esc;
  var ROLE_LABEL = { broker: "Broker", assistant: "Assistant", org_admin: "Admin", platform_admin: "Platform admin" };
  function css() {
    if (document.getElementById("crmSettingsCss")) return;
    var s = document.createElement("style"); s.id = "crmSettingsCss";
    s.textContent = ".st-nav{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 16px}.st-nav a{font:600 12.5px Hanken Grotesk;color:var(--ink-soft);text-decoration:none;padding:5px 10px;border:1px solid var(--line-2);border-radius:999px}" +
      ".st-row{display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap}.st-row input[type=text],.st-row select{width:auto;flex:1 1 140px}.st-row input[type=number]{width:110px;flex:0 0 110px}" +
      ".st-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}.st-ro{font-size:12.5px;color:var(--ink-faint);margin:0 0 10px}";
    document.head.appendChild(s);
  }
  function card(id, title, sub) {
    return '<div class="crm-card" id="' + id + '"><h3>' + esc(title) + "</h3>" + (sub ? '<p class="crm-faint" style="margin:-4px 0 12px">' + esc(sub) + "</p>" : "") + '<div class="st-body"><div class="crm-loading">Loading…</div></div></div>';
  }
  function body(el, id) { return el.querySelector("#" + id + " .st-body"); }
  function saveSettings(patch) {
    var orgId = CRM.me.org_id;
    var p = CRM.settings
      ? CRM.q(CRM.sb.from("crm_settings").update(Object.assign({ updated_by: CRM.me.id }, patch)).eq("org_id", orgId).select("*"))
      : CRM.q(CRM.sb.from("crm_settings").insert(Object.assign({ org_id: orgId, updated_by: CRM.me.id }, patch)).select("*"));
    return p.then(function (rows) {
      if (!rows || !rows.length) throw new Error("Only an admin can change this.");
      return CRM.reloadSettings();
    });
  }
  function dis(admin) { return admin ? "" : " disabled"; }

  function render(el) {
    css();
    var admin = CRM.isAdmin();
    var secs = [["stFirm", "Firm profile"], ["stMe", "Your details"], ["stTeam", "Team & roles"], ["stMail", "Email accounts"], ["stBrand", "Brand kit & marketing"], ["stLimits", "Sending limits"], ["stDigest", "Morning digest"], ["stRenew", "Renewal rules"], ["stStages", "Pipeline stages"], ["stFields", "Custom fields"]];
    el.innerHTML = '<div class="crm-head"><div><h1>Settings</h1><div class="sub">' + (admin ? "Each section saves on its own." : "Only an admin can change these. You can see how things are set up.") + "</div></div></div>" +
      '<nav class="st-nav">' + secs.map(function (s) { return '<a href="javascript:void 0" data-go="' + s[0] + '">' + esc(s[1]) + "</a>"; }).join("") + "</nav>" +
      card("stFirm", "Firm profile", "The firm's name, website and market. Pages, PDFs, emails and Van's drafts all read from here, so changing firms later is one edit.") +
      card("stMe", "Your details", "How your name and sign-off appear on drafts, emails and PDFs.") +
      card("stTeam", "Team & roles", "Brokers see every company and person and their own deals. Assistants never see deals or commissions. Admins can change firm settings.") +
      card("stMail", "Email accounts", "Each broker connects their own Gmail and Calendar.") +
      card("stBrand", "Brand kit & marketing sending") +
      card("stLimits", "Sending limits") +
      card("stDigest", "Morning digest", "A short weekday email to each teammate: tasks, approvals, replies, meetings and new renewal windows.") +
      card("stRenew", "Renewal rules", "When a known tenant's lease is this close to ending, it's added to the Renewals pipeline.") +
      card("stStages", "Pipeline stages", "Stages for the Renewals and Referral-partner boards. Prospecting and Active deals use fixed stages.") +
      card("stFields", "Custom fields", "Extra fields on companies and people.");
    el.querySelectorAll("[data-go]").forEach(function (a) { a.onclick = function () { var t = el.querySelector("#" + a.getAttribute("data-go")); if (t) t.scrollIntoView({ behavior: "smooth", block: "start" }); }; });
    var run = function (fn, id) { return Promise.resolve().then(function () { return fn(body(el, id), admin); }).catch(function (e) { body(el, id).innerHTML = CRM.empty("Couldn't load this section: " + esc(e.message || e)); }); };
    return Promise.all([
      run(firm, "stFirm"), run(myDetails, "stMe"), run(team, "stTeam"), run(mailboxes, "stMail"), run(brand, "stBrand"), run(limits, "stLimits"),
      run(digest, "stDigest"), run(renewals, "stRenew"), run(stages, "stStages"), run(fields, "stFields")
    ]);
  }

  /* ---- team ---- */
  function team(box, admin) {
    return CRM.q(CRM.sb.rpc("crm_team")).then(function (rows) {
      CRM.team = rows || CRM.team;
      box.innerHTML = '<div id="stTeamT"></div>' + (admin ? '<h3 style="margin-top:16px">Invite a teammate</h3><div class="st-row">' +
        '<input type="email" id="stInvEmail" placeholder="Email" aria-label="Email" style="flex:2 1 200px">' +
        '<input type="text" id="stInvName" placeholder="Full name" aria-label="Full name">' +
        '<select id="stInvRole" aria-label="Role"><option value="broker">Broker</option><option value="assistant">Assistant</option><option value="org_admin">Admin</option></select>' +
        '<button class="crm-btn primary" id="stInvBtn">Send invite</button></div><p class="crm-faint">They get an email to set a password, then land in the CRM.</p>' : "");
      CRM.table(box.querySelector("#stTeamT"), [
        { key: "full_name", label: "Name", render: function (p) { return "<b>" + esc(p.full_name || p.email) + '</b><span class="sub">' + esc(p.email || "") + "</span>"; } },
        { key: "role", label: "Role", render: function (p) {
          if (!admin || p.role === "platform_admin") return esc(ROLE_LABEL[p.role] || p.role);
          return '<select data-role="' + esc(p.id) + '" aria-label="Role">' + ["broker", "assistant", "org_admin"].map(function (r) { return '<option value="' + r + '"' + (p.role === r ? " selected" : "") + ">" + ROLE_LABEL[r] + "</option>"; }).join("") + "</select>";
        } },
        { key: "active", label: "Active", render: function (p) {
          if (!admin || p.role === "platform_admin") return p.active === false ? CRM.badge("Off", "red") : CRM.badge("Active", "green");
          return '<label class="crm-check" style="margin:0"><input type="checkbox" data-active="' + esc(p.id) + '"' + (p.active === false ? "" : " checked") + "> Active</label>";
        } }
      ], rows || []);
      function setRole(id) {
        var sel = box.querySelector('[data-role="' + id + '"]'), act = box.querySelector('[data-active="' + id + '"]');
        return CRM.q(CRM.sb.rpc("crm_set_role", { p_user: id, p_role: sel.value, p_active: act.checked }))
          .then(function () { CRM.toast("Saved"); return team(box, admin); })
          .catch(function (e) { CRM.toast(e.message, "err"); return team(box, admin); });
      }
      box.querySelectorAll("[data-role]").forEach(function (s) { s.onchange = function () { setRole(s.getAttribute("data-role")); }; });
      box.querySelectorAll("[data-active]").forEach(function (c) {
        c.onchange = function () {
          var id = c.getAttribute("data-active");
          if (c.checked) return setRole(id);
          CRM.confirm("Switch this teammate off? They can't sign in to the CRM until you switch them back on. Their companies and people stay.", "Switch off", true).then(function (ok) { if (ok) setRole(id); else c.checked = true; });
        };
      });
      var btn = box.querySelector("#stInvBtn");
      if (btn) btn.onclick = function () {
        var email = box.querySelector("#stInvEmail").value.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { CRM.toast("Enter a valid email address.", "err"); return; }
        btn.disabled = true;
        CRM.api("crm-invite", { email: email, full_name: box.querySelector("#stInvName").value.trim(), role: box.querySelector("#stInvRole").value })
          .then(function (r) { CRM.toast(r.message || "Invite sent"); return team(box, admin); })
          .catch(function (e) { btn.disabled = false; CRM.toast(e.message, "err"); });
      };
    });
  }

  /* ---- hooks other parts of the CRM provide ---- */
  function mailboxes(box) {
    if (typeof CRM.renderMailboxSettings === "function") return CRM.renderMailboxSettings(box);
    box.innerHTML = '<p class="st-ro">Gmail and Calendar connections will appear here once sequences are set up.</p>';
  }
  function brand(box) {
    if (typeof CRM.renderBrandSettings === "function") return CRM.renderBrandSettings(box);
    var s = CRM.settings || {};
    box.innerHTML = '<p class="st-ro">The email brand kit and marketing sending settings will appear here once marketing is set up.</p>' +
      '<div class="crm-kv"><div class="k">Sending domain</div><div>' + esc(s.sending_domain || "Not set") + '</div><div class="k">Mailing address</div><div>' + esc(s.mailing_address || "Not set") + "</div></div>";
  }

  /* ---- firm profile ---- */
  function firm(box, admin) {
    var orgId = CRM.me.org_id;
    return CRM.q(CRM.sb.from("orgs").select("name").eq("id", orgId).limit(1)).then(function (rows) {
      var s = CRM.settings || {}, name = (rows && rows[0] && rows[0].name) || "";
      var f = function (id, label, val, ph) { return '<div class="crm-field"><label>' + label + '</label><input type="text" id="' + id + '" value="' + esc(val || "") + '" placeholder="' + esc(ph) + '"' + dis(admin) + "></div>"; };
      box.innerHTML = '<div class="crm-grid2">' + f("stFirmName", "Firm name", name, "e.g. Acme Realty") + f("stFirmWeb", "Website", s.firm_website, "e.g. acmerealty.com") +
        f("stFirmPhone", "Main phone", s.firm_phone, "Optional") + f("stFirmMkt", "Market you cover", s.firm_market, "e.g. Greater Los Angeles") + "</div>" +
        (admin ? '<div class="st-foot"><button class="crm-btn primary" id="stFirmSave">Save</button></div>' : "");
      var b = box.querySelector("#stFirmSave");
      if (b) b.onclick = function () {
        var v = function (id) { return box.querySelector("#" + id).value.trim(); };
        if (!v("stFirmName")) { CRM.toast("The firm needs a name.", "err"); return; }
        b.disabled = true;
        CRM.q(CRM.sb.rpc("crm_set_firm_profile", { p_name: v("stFirmName"), p_website: v("stFirmWeb"), p_phone: v("stFirmPhone"), p_market: v("stFirmMkt") }))
          .then(function () { if (window.VFirm) window.VFirm.forget(); return CRM.reloadSettings(); })
          .then(function () { b.disabled = false; CRM.toast("Firm profile saved"); }, function (e) { b.disabled = false; CRM.toast(e.message, "err"); });
      };
    });
  }

  /* ---- your details (every teammate edits their own) ---- */
  function myDetails(box) {
    return CRM.q(CRM.sb.from("profiles").select("full_name,title,phone,email").eq("id", CRM.me.id).limit(1)).then(function (rows) {
      var p = (rows && rows[0]) || {};
      var f = function (id, label, val, ph) { return '<div class="crm-field"><label>' + label + '</label><input type="text" id="' + id + '" value="' + esc(val || "") + '" placeholder="' + esc(ph) + '"></div>'; };
      box.innerHTML = '<div class="crm-grid2">' + f("stMeName", "Your name", p.full_name, "First and last") + f("stMeTitle", "Title", p.title, "e.g. Principal") +
        f("stMePhone", "Direct phone", p.phone, "Optional") + '<div class="crm-field"><label>Sign-in email</label><input type="text" value="' + esc(p.email || "") + '" disabled></div></div>' +
        '<div class="st-foot"><button class="crm-btn primary" id="stMeSave">Save</button></div>';
      var b = box.querySelector("#stMeSave");
      b.onclick = function () {
        var v = function (id) { return box.querySelector("#" + id).value.trim().slice(0, 120); };
        if (!v("stMeName")) { CRM.toast("Add your name.", "err"); return; }
        b.disabled = true;
        CRM.q(CRM.sb.from("profiles").update({ full_name: v("stMeName"), title: v("stMeTitle") || null, phone: v("stMePhone") || null }).eq("id", CRM.me.id).select("id"))
          .then(function (r) { if (!r || !r.length) throw new Error("Couldn't save your details."); CRM.me.full_name = v("stMeName"); if (window.VFirm) window.VFirm.forget(); b.disabled = false; CRM.toast("Your details saved"); },
            function (e) { b.disabled = false; CRM.toast(e.message, "err"); });
      };
    });
  }

  /* ---- limits ---- */
  function limits(box, admin) {
    var s = CRM.settings || {};
    box.innerHTML = '<div class="crm-field" style="max-width:320px"><label>Most sequence emails per broker per day (Gmail)</label><input type="number" id="stCap" min="1" max="500" step="1" value="' + esc(s.gmail_daily_cap || 50) + '"' + dis(admin) + "></div>" +
      '<p class="crm-faint">Anything over the limit waits for the next business day. Gmail allows far more, but a small number protects your address.</p>' +
      (admin ? '<div class="st-foot"><button class="crm-btn primary" id="stCapSave">Save</button></div>' : "");
    var b = box.querySelector("#stCapSave");
    if (b) b.onclick = function () {
      var n = Number(box.querySelector("#stCap").value);
      if (!isFinite(n) || n < 1 || n > 500 || Math.floor(n) !== n) { CRM.toast("Pick a whole number from 1 to 500.", "err"); return; }
      b.disabled = true;
      saveSettings({ gmail_daily_cap: n }).then(function () { b.disabled = false; CRM.toast("Sending limit saved"); }, function (e) { b.disabled = false; CRM.toast(e.message, "err"); });
    };
  }

  /* ---- digest ---- */
  function digest(box, admin) {
    var s = CRM.settings || {};
    var tz = s.timezone || "America/Los_Angeles";
    var zones = TIMEZONES.indexOf(tz) >= 0 ? TIMEZONES : [tz].concat(TIMEZONES);
    var hours = []; for (var h = 4; h <= 11; h++) hours.push(h);
    if (hours.indexOf(+s.digest_hour) < 0 && s.digest_hour != null) hours.push(+s.digest_hour);
    box.innerHTML = '<label class="crm-check"><input type="checkbox" id="stDigOn"' + (s.digest_enabled ? " checked" : "") + dis(admin) + "> Send the morning digest on weekdays</label>" +
      '<div class="crm-grid2" style="max-width:520px"><div class="crm-field"><label>Time</label><select id="stDigHour"' + dis(admin) + ">" + hours.map(function (x) { return '<option value="' + x + '"' + (+s.digest_hour === x ? " selected" : "") + ">" + hourLabel(x) + "</option>"; }).join("") + "</select></div>" +
      '<div class="crm-field"><label>Time zone</label><select id="stDigTz"' + dis(admin) + ">" + zones.map(function (z) { return '<option value="' + esc(z) + '"' + (z === tz ? " selected" : "") + ">" + esc(z.replace(/_/g, " ")) + "</option>"; }).join("") + "</select></div></div>" +
      '<p class="crm-faint">Each person gets it at their own login address, and only when there\'s something to report.</p>' +
      (admin ? '<div class="st-foot"><button class="crm-btn primary" id="stDigSave">Save</button></div>' : "");
    var b = box.querySelector("#stDigSave");
    if (b) b.onclick = function () {
      b.disabled = true;
      saveSettings({ digest_enabled: box.querySelector("#stDigOn").checked, digest_hour: +box.querySelector("#stDigHour").value, timezone: box.querySelector("#stDigTz").value })
        .then(function () { b.disabled = false; CRM.toast(box.querySelector("#stDigOn").checked ? "Digest is on" : "Digest saved (off)"); }, function (e) { b.disabled = false; CRM.toast(e.message, "err"); });
    };
  }

  /* ---- renewal rules ---- */
  function renewals(box, admin) {
    var rows = ((CRM.settings && CRM.settings.renewal_rules) || [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }]).map(function (r) { return { min_sf: r.min_sf, months: r.months }; });
    function draw() {
      box.innerHTML = rows.map(function (r, i) {
        return '<div class="st-row" data-i="' + i + '"><span>From</span><input type="number" min="0" step="500" data-k="min_sf" value="' + esc(r.min_sf) + '" aria-label="Minimum square feet"' + dis(admin) + '><span>SF:</span>' +
          '<input type="number" min="1" max="120" data-k="months" value="' + esc(r.months) + '" aria-label="Months before expiry"' + dis(admin) + "><span>months before the lease ends</span>" +
          (admin ? '<button class="crm-btn sm ghost" data-del aria-label="Remove rule">&times;</button>' : "") + "</div>";
      }).join("") +
        (admin ? '<div class="st-foot"><button class="crm-btn" id="stRAdd">Add rule</button><button class="crm-btn primary" id="stRSave">Save</button></div>' : "");
      box.querySelectorAll(".st-row").forEach(function (row) {
        var i = +row.getAttribute("data-i");
        row.querySelectorAll("[data-k]").forEach(function (inp) { inp.oninput = function () { rows[i][inp.getAttribute("data-k")] = inp.value; }; });
        var d = row.querySelector("[data-del]"); if (d) d.onclick = function () { rows.splice(i, 1); draw(); };
      });
      var add = box.querySelector("#stRAdd"); if (add) add.onclick = function () { rows.push({ min_sf: "", months: "" }); draw(); };
      var sv = box.querySelector("#stRSave");
      if (sv) sv.onclick = function () {
        var v = validateRenewalRules(rows);
        if (!v.ok) { CRM.toast(v.error, "err"); return; }
        sv.disabled = true;
        saveSettings({ renewal_rules: v.rules }).then(function () { rows = v.rules.slice(); draw(); CRM.toast("Renewal rules saved"); }, function (e) { sv.disabled = false; CRM.toast(e.message, "err"); });
      };
    }
    draw();
  }

  /* ---- stages ---- */
  function stages(box, admin) {
    return Promise.all([
      CRM.q(CRM.sb.from("crm_stages").select("*").order("sort_order")),
      CRM.q(CRM.sb.from("crm_opportunities").select("pipeline,stage"))
    ]).then(function (d) {
      var counts = {}; (d[1] || []).forEach(function (o) { var k = o.pipeline + ":" + o.stage; counts[k] = (counts[k] || 0) + 1; });
      var cur = "renewals";
      var byPipe = { renewals: [], partners: [] };
      (d[0] || []).forEach(function (s) { if (byPipe[s.pipeline]) byPipe[s.pipeline].push({ id: s.id, key: s.key, label: s.label, outcome: s.outcome || "" }); });
      function draw() {
        var list = byPipe[cur];
        box.innerHTML = '<div id="stPipeSeg" style="margin-bottom:12px"></div>' + list.map(function (s, i) {
          var n = counts[cur + ":" + s.key] || 0;
          return '<div class="st-row" data-i="' + i + '"><input type="text" data-k="label" value="' + esc(s.label) + '" aria-label="Stage name"' + dis(admin) + ">" +
            '<select data-k="outcome" aria-label="Kind"' + dis(admin) + '><option value="">Open</option><option value="won"' + (s.outcome === "won" ? " selected" : "") + '>Won</option><option value="lost"' + (s.outcome === "lost" ? " selected" : "") + ">Lost</option></select>" +
            '<span class="crm-faint" style="min-width:60px">' + n + " card" + (n === 1 ? "" : "s") + "</span>" +
            (admin ? '<button class="crm-btn sm ghost" data-a="up"' + (i === 0 ? " disabled" : "") + ' aria-label="Move up">&uarr;</button><button class="crm-btn sm ghost" data-a="down"' + (i === list.length - 1 ? " disabled" : "") + ' aria-label="Move down">&darr;</button>' +
              '<button class="crm-btn sm ghost" data-a="del" aria-label="Delete stage"' + (n ? ' disabled title="Move its cards first"' : "") + ">&times;</button>" : "") + "</div>";
        }).join("") + (admin ? '<div class="st-foot"><button class="crm-btn" id="stSAdd">Add stage</button><button class="crm-btn primary" id="stSSave">Save</button></div>' : "");
        CRM.seg(box.querySelector("#stPipeSeg"), [{ v: "renewals", label: "Renewals" }, { v: "partners", label: "Referral partners" }], cur, function (v) { cur = v; draw(); });
        box.querySelectorAll(".st-row").forEach(function (row) {
          var i = +row.getAttribute("data-i"), s = list[i];
          row.querySelectorAll("[data-k]").forEach(function (inp) { inp.onchange = function () { s[inp.getAttribute("data-k")] = inp.value; }; });
          row.querySelectorAll("[data-a]").forEach(function (b) {
            b.onclick = function () {
              var a = b.getAttribute("data-a");
              if (a === "del") {
                if (counts[cur + ":" + s.key]) { CRM.toast("Move this stage's cards first.", "err"); return; }
                if (!s.id) { list.splice(i, 1); draw(); return; }
                CRM.confirm("Delete the stage \u201c" + s.label + "\u201d?", "Delete", true).then(function (ok) {
                  if (!ok) return;
                  CRM.q(CRM.sb.from("crm_stages").delete().eq("id", s.id)).then(function () { list.splice(i, 1); draw(); CRM.toast("Stage deleted"); }, function (e) { CRM.toast(e.message, "err"); });
                });
                return;
              }
              var j = a === "up" ? i - 1 : i + 1; list[i] = list[j]; list[j] = s; draw();
            };
          });
        });
        var add = box.querySelector("#stSAdd"); if (add) add.onclick = function () { list.push({ id: null, key: null, label: "", outcome: "" }); draw(); };
        var sv = box.querySelector("#stSSave");
        if (sv) sv.onclick = function () {
          var err = validateStages(list); if (err) { CRM.toast(err, "err"); return; }
          var taken = list.filter(function (s) { return s.key; }).map(function (s) { return s.key; });
          sv.disabled = true;
          Promise.all(list.map(function (s, i) {
            var row = { label: s.label.trim(), outcome: s.outcome || null, sort_order: i + 1 };
            if (s.id) return CRM.q(CRM.sb.from("crm_stages").update(row).eq("id", s.id));
            s.key = keyFromLabel(s.label, taken); taken.push(s.key);
            return CRM.q(CRM.sb.from("crm_stages").insert(Object.assign({ pipeline: cur, key: s.key }, row)).select("id").single()).then(function (r) { s.id = r.id; });
          })).then(function () { sv.disabled = false; CRM.toast("Stages saved"); CRM.emit("stages:changed", cur); draw(); }, function (e) { sv.disabled = false; CRM.toast(e.message, "err"); });
        };
      }
      draw();
    });
  }

  /* ---- custom fields ---- */
  var FTYPES = { text: "Text", number: "Number", date: "Date", select: "Dropdown", boolean: "Yes / no", url: "Web address" };
  function fields(box, admin) {
    return CRM.q(CRM.sb.from("crm_custom_fields").select("*").order("sort_order")).then(function (rows) {
      var cur = "company";
      var by = { company: [], contact: [] };
      (rows || []).forEach(function (f) { if (by[f.entity]) by[f.entity].push({ id: f.id, key: f.key, label: f.label, field_type: f.field_type, options: f.options || [] }); });
      function draw() {
        var list = by[cur];
        box.innerHTML = '<div id="stFSeg" style="margin-bottom:12px"></div>' + (list.length ? "" : '<p class="st-ro">No custom fields on ' + (cur === "company" ? "companies" : "people") + " yet.</p>") + list.map(function (f, i) {
          return '<div class="st-row" data-i="' + i + '"><input type="text" data-k="label" value="' + esc(f.label) + '" placeholder="Field name" aria-label="Field name"' + dis(admin) + ">" +
            '<select data-k="field_type" aria-label="Type"' + dis(admin) + ">" + Object.keys(FTYPES).map(function (t) { return '<option value="' + t + '"' + (f.field_type === t ? " selected" : "") + ">" + FTYPES[t] + "</option>"; }).join("") + "</select>" +
            (f.field_type === "select" ? '<input type="text" data-k="options" value="' + esc((f.options || []).join(", ")) + '" placeholder="Choices, separated by commas" aria-label="Choices"' + dis(admin) + ">" : "") +
            '<span class="crm-faint">' + esc(f.key || "new") + "</span>" +
            (admin ? '<button class="crm-btn sm ghost" data-a="up"' + (i === 0 ? " disabled" : "") + ' aria-label="Move up">&uarr;</button><button class="crm-btn sm ghost" data-a="down"' + (i === list.length - 1 ? " disabled" : "") + ' aria-label="Move down">&darr;</button><button class="crm-btn sm ghost" data-a="del" aria-label="Delete field">&times;</button>' : "") + "</div>";
        }).join("") + (admin ? '<div class="st-foot"><button class="crm-btn" id="stFAdd">Add field</button><button class="crm-btn primary" id="stFSave">Save</button></div>' : "");
        CRM.seg(box.querySelector("#stFSeg"), [{ v: "company", label: "Companies" }, { v: "contact", label: "People" }], cur, function (v) { cur = v; draw(); });
        box.querySelectorAll(".st-row").forEach(function (row) {
          var i = +row.getAttribute("data-i"), f = list[i];
          row.querySelectorAll("[data-k]").forEach(function (inp) {
            inp.onchange = function () {
              var k = inp.getAttribute("data-k");
              if (k === "options") f.options = inp.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
              else f[k] = inp.value;
              if (k === "field_type") draw();
            };
          });
          row.querySelectorAll("[data-a]").forEach(function (b) {
            b.onclick = function () {
              var a = b.getAttribute("data-a");
              if (a === "del") {
                if (!f.id) { list.splice(i, 1); draw(); return; }
                CRM.confirm("Delete the field \u201c" + f.label + "\u201d? It disappears from every " + (cur === "company" ? "company" : "person") + ". Values already typed in are kept but hidden.", "Delete", true).then(function (ok) {
                  if (!ok) return;
                  CRM.q(CRM.sb.from("crm_custom_fields").delete().eq("id", f.id)).then(function () { list.splice(i, 1); draw(); CRM.toast("Field deleted"); }, function (e) { CRM.toast(e.message, "err"); });
                });
                return;
              }
              var j = a === "up" ? i - 1 : i + 1; list[i] = list[j]; list[j] = f; draw();
            };
          });
        });
        var add = box.querySelector("#stFAdd"); if (add) add.onclick = function () { list.push({ id: null, key: null, label: "", field_type: "text", options: [] }); draw(); };
        var sv = box.querySelector("#stFSave");
        if (sv) sv.onclick = function () {
          for (var i = 0; i < list.length; i++) {
            if (!String(list[i].label || "").trim()) { CRM.toast("Every field needs a name.", "err"); return; }
            if (list[i].field_type === "select" && !(list[i].options || []).length) { CRM.toast("\u201c" + list[i].label + "\u201d needs at least one choice.", "err"); return; }
          }
          var taken = list.filter(function (f) { return f.key; }).map(function (f) { return f.key; });
          sv.disabled = true;
          Promise.all(list.map(function (f, i) {
            var row = { label: f.label.trim(), field_type: f.field_type, options: f.field_type === "select" ? f.options : [], sort_order: i + 1 };
            if (f.id) return CRM.q(CRM.sb.from("crm_custom_fields").update(row).eq("id", f.id));
            f.key = keyFromLabel(f.label, taken); taken.push(f.key);
            return CRM.q(CRM.sb.from("crm_custom_fields").insert(Object.assign({ entity: cur, key: f.key }, row)).select("id").single()).then(function (r) { f.id = r.id; });
          })).then(function () { sv.disabled = false; CRM.toast("Custom fields saved"); CRM.emit("customfields:changed", cur); draw(); }, function (e) { sv.disabled = false; CRM.toast(e.message, "err"); });
        };
      }
      draw();
    });
  }

  CRM.register("settings", { tab: "Settings", order: 90, render: render });
})(typeof window !== "undefined" ? window : globalThis);
