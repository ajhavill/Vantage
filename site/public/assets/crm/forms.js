/* Vantage CRM — Forms: newsletter signups, landing pages and inquiry forms.
 *
 *   #forms        every form with its status and submissions
 *   #form/<id>    the builder: fields, consent wording, what happens after, landing
 *                 page copy, publish / copy link / copy embed code, and submissions
 *
 * Visitors see published forms at f.html?s=<slug> or through assets/crm/embed.js.
 * Submissions are processed by the crm-form function (find-or-create the person,
 * consent, timeline, list, inquiry task). Pure helpers live in CRM.formsLib (tested
 * in tools/crm-forms.test.js).
 */
(function (root) {
  "use strict";

  /* ---------------- pure helpers (no DOM) ---------------- */
  var KINDS = { newsletter: "Newsletter signup", landing: "Landing page", inquiry: "Inquiry" };
  var TYPES = { text: "Short text", email: "Email", phone: "Phone", textarea: "Long text", select: "Dropdown", checkbox: "Tick box" };
  var MAPS = [
    ["", "Keep on the submission only"], ["full_name", "Person: full name"], ["first_name", "Person: first name"],
    ["last_name", "Person: last name"], ["work_email", "Person: email"], ["phone", "Person: phone"],
    ["title", "Person: job title"], ["linkedin_url", "Person: LinkedIn"], ["company", "Company name"], ["notes", "Add to the timeline note"]
  ];

  function keyFromLabel(label) {
    var k = String(label || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    if (!k) k = "field";
    if (!/^[a-z]/.test(k)) k = "f_" + k;
    return k;
  }
  function slugify(name, suffix) {
    var s = String(name || "form").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "form";
    if (s.length < 3) s = s + "-form";
    return suffix ? s + "-" + suffix : s;
  }
  // checks a form before save/publish. Returns a list of plain-English problems.
  function validateFormDef(f, forPublish) {
    var errs = [];
    if (!String(f.name || "").trim()) errs.push("Give the form a name.");
    if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(f.slug || "")) errs.push("The link name can use only lower-case letters, numbers and dashes (3-60).");
    var fields = f.fields || [], seen = {};
    if (!fields.length) errs.push("Add at least one field.");
    fields.forEach(function (x, i) {
      if (!String(x.label || "").trim()) errs.push("Field " + (i + 1) + " needs a label.");
      if (seen[x.key]) errs.push("Two fields share the name \u201c" + x.key + "\u201d. Rename one.");
      seen[x.key] = true;
      if (x.type === "select" && !(x.options || []).length) errs.push("\u201c" + (x.label || x.key) + "\u201d is a dropdown with no choices.");
    });
    if (!fields.some(function (x) { return x.type === "email"; })) errs.push("Add an email field: it's how a visitor becomes a person in the CRM.");
    var maps = {};
    fields.forEach(function (x) { if (x.maps_to && x.maps_to !== "notes") { if (maps[x.maps_to]) errs.push("Two fields both fill \u201c" + x.maps_to + "\u201d."); maps[x.maps_to] = true; } });
    if (f.redirect_url && !/^https?:\/\/\S+$/i.test(f.redirect_url)) errs.push("The page to send people to must start with https://");
    if (forPublish) {
      if (f.kind === "newsletter" && !String(f.consent_text || "").trim()) errs.push("A newsletter signup needs the opt-in wording people tick.");
      if (f.kind === "landing" && !String((f.landing || {}).headline || "").trim()) errs.push("Add a headline for the landing page.");
    }
    return errs;
  }
  function F(label, type, required, maps_to, options) {
    return { key: keyFromLabel(label), label: label, type: type, required: !!required, maps_to: maps_to || "", options: options || [] };
  }
  var TEMPLATES = {
    newsletter: {
      name: "Newsletter signup", kind: "newsletter",
      fields: [F("Full name", "text", true, "full_name"), F("Work email", "email", true, "work_email"), F("Company", "text", false, "company")],
      consent_text: "Yes, send me the monthly office market newsletter. I can unsubscribe at any time.",
      success_message: "Thanks for subscribing. Your first issue arrives next month.",
      submit_label: "Subscribe", landing: {}
    },
    report: {
      name: "Market report download", kind: "landing",
      fields: [F("Full name", "text", true, "full_name"), F("Work email", "email", true, "work_email"), F("Company", "text", true, "company"), F("Job title", "text", false, "title")],
      consent_text: "Also send me the monthly market newsletter. I can unsubscribe at any time.",
      success_message: "Thanks. Your report is on its way.",
      redirect_url: "", submit_label: "Download the report",
      landing: { headline: "The latest office market report", body: "What tenants are paying, where space is opening up, and what it means for your next lease.\n\nFill in the form for an instant download.", image: "", bullets: ["Asking rents and concessions by submarket", "Where sublease space is coming back", "What to do 18-36 months before your lease ends"] }
    },
    inquiry: {
      name: "Tell us about your space needs", kind: "inquiry",
      fields: [F("Full name", "text", true, "full_name"), F("Work email", "email", true, "work_email"), F("Phone", "phone", false, "phone"),
        F("Company", "text", true, "company"), F("Current square feet", "text", false, "notes"), F("When does your lease end?", "text", false, "notes"),
        F("Timing", "select", false, "notes", ["Within 6 months", "6-12 months", "12-24 months", "Just exploring"]), F("Anything else we should know?", "textarea", false, "notes")],
      consent_text: "", success_message: "Thanks. A broker will be in touch within one business day.",
      submit_label: "Send", landing: {}
    },
    blank: { name: "New form", kind: "inquiry", fields: [F("Full name", "text", true, "full_name"), F("Work email", "email", true, "work_email")], consent_text: "", success_message: "", submit_label: "", landing: {} }
  };
  function linkFor(origin, slug) { return origin + "/f.html?s=" + encodeURIComponent(slug); }
  function embedFor(origin, slug) { return '<script src="' + origin + '/assets/crm/embed.js" data-form="' + slug + '" async></script>'; }

  var lib = { KINDS: KINDS, TYPES: TYPES, MAPS: MAPS, TEMPLATES: TEMPLATES, keyFromLabel: keyFromLabel, slugify: slugify, validateFormDef: validateFormDef, linkFor: linkFor, embedFor: embedFor };
  if (typeof module !== "undefined" && module.exports) module.exports = lib;
  var CRM = root.CRM;
  if (!CRM || !CRM.register) return;
  CRM.formsLib = lib;

  /* ---------------- UI ---------------- */
  var esc = CRM.esc;
  function css() {
    if (document.getElementById("crmFormsCss")) return;
    var s = document.createElement("style"); s.id = "crmFormsCss";
    s.textContent = ".fm-row{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) minmax(0,1.4fr) auto auto;gap:8px;align-items:center;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--paper);margin-bottom:8px}" +
      ".fm-row .fm-opts{grid-column:1/-1}.fm-row .fm-btns{display:flex;gap:4px}.fm-row label.crm-check{margin:0;white-space:nowrap;font-size:12.5px}" +
      ".fm-code{font:12px JetBrains Mono,monospace;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:8px 10px;word-break:break-all;margin:6px 0 10px}" +
      ".fm-prev{background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px}.fm-prev .pl{font:600 13px Hanken Grotesk;margin:0 0 4px}.fm-prev .pi{height:34px;border:1px solid var(--line-2);border-radius:8px;margin:0 0 10px;background:var(--paper)}" +
      ".fm-prev .pb{background:var(--accent);color:#fff;border-radius:9px;text-align:center;padding:9px;font-weight:700;font-size:13px}" +
      "@media(max-width:760px){.fm-row{grid-template-columns:1fr 1fr}.fm-row .fm-btns{grid-column:1/-1}}";
    document.head.appendChild(s);
  }
  function copy(text, what) {
    var done = function () { CRM.toast(what + " copied"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { window.prompt("Copy this:", text); });
    else window.prompt("Copy this:", text);
  }
  function loadLists() {
    var la = CRM.listsAvailable;
    if (!la) return Promise.resolve(null);
    // a form can only add people to a static list (smart lists are filters, not members)
    var p = typeof la === "function" ? Promise.resolve(la()) : CRM.q(CRM.sb.from("crm_lists").select("id,name,kind").eq("kind", "static").order("name"));
    return p.then(function (r) { return Array.isArray(r) ? r.filter(function (l) { return !l.kind || l.kind === "static"; }) : null; }, function () { return null; });
  }
  function loadCustomMaps() {
    return CRM.q(CRM.sb.from("crm_custom_fields").select("key,label").eq("entity", "contact").order("sort_order"))
      .then(function (r) { return (r || []).map(function (c) { return ["custom:" + c.key, "Person: " + c.label]; }); }, function () { return []; });
  }

  function newForm(tplKey) {
    var t = JSON.parse(JSON.stringify(TEMPLATES[tplKey] || TEMPLATES.blank));
    var row = {
      name: t.name, kind: t.kind, slug: slugify(t.name, Math.random().toString(36).slice(2, 6)),
      fields: t.fields, consent_text: t.consent_text || null, success_message: t.success_message || null,
      redirect_url: t.redirect_url || null, submit_label: t.submit_label || null, landing: t.landing || {},
      owner_id: CRM.me.id, status: "draft"
    };
    return CRM.q(CRM.sb.from("crm_forms").insert(row).select("id").single()).then(function (r) { CRM.go("form/" + r.id); });
  }
  function pickTemplate() {
    CRM.modal({
      title: "New form", body: "<p>Start from:</p>" + ["newsletter", "report", "inquiry", "blank"].map(function (k) {
        var t = TEMPLATES[k];
        return '<label class="crm-check"><input type="radio" name="tpl" value="' + k + '"' + (k === "newsletter" ? " checked" : "") + "> <b>" + esc(k === "blank" ? "A blank form" : t.name) + "</b>&nbsp;<span class=\"crm-faint\">" + esc(KINDS[t.kind]) + "</span></label>";
      }).join(""),
      actions: [{ label: "Cancel" }, { label: "Create", primary: true, onClick: function (close, el) { return newForm(CRM.formData(el).tpl || "blank"); } }]
    });
  }

  function renderList(el) {
    css();
    el.innerHTML = '<div class="crm-head"><div><h1>Forms</h1><div class="sub">Newsletter signups, landing pages and inquiry forms for your website. Every submission becomes a person in the CRM.</div></div>' +
      '<div class="crm-actions"><button class="crm-btn primary" id="fmNew">New form</button></div></div><div id="fmList"></div>';
    el.querySelector("#fmNew").onclick = pickTemplate;
    return CRM.q(CRM.sb.from("crm_forms").select("id,name,kind,status,slug,submissions_count,last_submission_at,owner_id,updated_at").order("updated_at", { ascending: false })).then(function (rows) {
      CRM.table(el.querySelector("#fmList"), [
        { key: "name", label: "Form", render: function (r) { return "<b>" + esc(r.name) + '</b><span class="sub">' + esc(KINDS[r.kind] || r.kind) + "</span>"; } },
        { key: "status", label: "Status", render: function (r) { return r.status === "published" ? CRM.badge("Live", "green") : CRM.badge("Draft"); } },
        { key: "submissions_count", label: "Submissions", cls: "num", render: function (r) { return CRM.num(r.submissions_count || 0); } },
        { key: "last_submission_at", label: "Last submission", render: function (r) { return r.last_submission_at ? esc(CRM.ago(r.last_submission_at)) : '<span class="crm-faint">None yet</span>'; } },
        { key: "owner_id", label: "Leads go to", render: function (r) { return esc(CRM.teamName(r.owner_id)); }, sort: function (r) { return CRM.teamName(r.owner_id); } }
      ], rows || [], {
        onRow: function (r) { CRM.go("form/" + r.id); },
        empty: CRM.empty("No forms yet. Start with a newsletter signup, a market report landing page or a space-needs inquiry.", '<button class="crm-btn primary" onclick="document.getElementById(\'fmNew\').click()">New form</button>')
      });
    });
  }

  /* ---------------- builder ---------------- */
  function renderBuilder(el, args) {
    css();
    var id = args[0];
    return Promise.all([
      CRM.q(CRM.sb.from("crm_forms").select("*").eq("id", id).single()),
      loadLists(), loadCustomMaps()
    ]).then(function (r) {
      var form = r[0], lists = r[1], customMaps = r[2];
      if (!form) { el.innerHTML = CRM.empty("That form wasn't found."); return; }
      var state = JSON.parse(JSON.stringify(form));
      state.fields = Array.isArray(state.fields) ? state.fields : [];
      state.landing = state.landing || {};
      var maps = MAPS.concat(customMaps);
      var origin = location.origin;

      el.innerHTML = '<a class="crm-back" href="#forms">&larr; All forms</a>' +
        '<div class="crm-head"><div><h1 id="fmTitle"></h1><div class="sub" id="fmSub"></div></div>' +
        '<div class="crm-actions"><button class="crm-btn" id="fmDelete">Delete</button><button class="crm-btn primary" id="fmSave">Save</button></div></div>' +
        '<div class="crm-cols"><div>' +
        '<div class="crm-card"><h3>Basics</h3><div class="crm-grid2">' +
        '<div class="crm-field"><label>Form name</label><input type="text" id="fmName"></div>' +
        '<div class="crm-field"><label>Type</label><select id="fmKind">' + Object.keys(KINDS).map(function (k) { return '<option value="' + k + '">' + esc(KINDS[k]) + "</option>"; }).join("") + "</select></div>" +
        '<div class="crm-field"><label>Leads go to</label><select id="fmOwner">' + CRM.ownerOptions(state.owner_id) + "</select></div>" +
        '<div class="crm-field"><label>Link name</label><input type="text" id="fmSlug" autocapitalize="off" spellcheck="false"></div>' +
        "</div>" +
        '<label class="crm-check"><input type="checkbox" id="fmNotify"> Email the lead owner when someone fills it in</label>' +
        (lists ? '<div class="crm-field"><label>Add everyone who fills it in to this list</label><select id="fmList"><option value="">No list</option>' + lists.map(function (l) { return '<option value="' + esc(l.id) + '">' + esc(l.name) + "</option>"; }).join("") + "</select></div>" : "") +
        "</div>" +
        '<div class="crm-card"><h3>Fields <button class="crm-btn sm" id="fmAdd">Add field</button></h3><div id="fmFields"></div>' +
        '<p class="crm-faint">"Fills" decides where an answer goes in the CRM. Answers that fill nothing stay on the submission and the timeline note.</p></div>' +
        '<div class="crm-card"><h3>Email opt-in</h3><div class="crm-field"><label>Tick-box wording</label><textarea id="fmConsent" placeholder="Leave empty for no opt-in box"></textarea></div>' +
        '<p class="crm-faint" id="fmConsentHelp"></p></div>' +
        '<div class="crm-card"><h3>After they send it</h3>' +
        '<div class="crm-field"><label>Button text</label><input type="text" id="fmSubmit" placeholder="Send"></div>' +
        '<div class="crm-field"><label>Thank-you message</label><input type="text" id="fmSuccess" placeholder="Thank you. We\'ll be in touch soon."></div>' +
        '<div class="crm-field"><label>Or send them to a page (e.g. the report file)</label><input type="url" id="fmRedirect" placeholder="https://"></div></div>' +
        '<div class="crm-card" id="fmLandCard"><h3>Landing page</h3>' +
        '<div class="crm-field"><label>Headline</label><input type="text" id="fmHead"></div>' +
        '<div class="crm-field"><label>Text (a blank line starts a new paragraph)</label><textarea id="fmBody"></textarea></div>' +
        '<div class="crm-field"><label>Image address</label><input type="url" id="fmImg" placeholder="https://"></div>' +
        '<div class="crm-field"><label>Bullet points (one per line)</label><textarea id="fmBullets"></textarea></div>' +
        '<p class="crm-faint">This page is public. Don\'t put CoStar figures or a client\'s lease details on it.</p></div>' +
        '</div><div>' +
        '<div class="crm-card"><h3>Publish</h3><div id="fmPub"></div></div>' +
        '<div class="crm-card"><h3>Preview</h3><div id="fmPrev"></div></div>' +
        "</div></div>" +
        '<div class="crm-card"><h3>Submissions</h3><div id="fmSubs"></div></div>';

      var $ = function (s) { return el.querySelector(s); };
      $("#fmName").value = state.name || "";
      $("#fmKind").value = state.kind;
      $("#fmSlug").value = state.slug || "";
      $("#fmNotify").checked = state.notify !== false;
      if ($("#fmList")) $("#fmList").value = state.add_to_list_id || "";
      $("#fmConsent").value = state.consent_text || "";
      $("#fmSubmit").value = state.submit_label || "";
      $("#fmSuccess").value = state.success_message || "";
      $("#fmRedirect").value = state.redirect_url || "";
      $("#fmHead").value = state.landing.headline || "";
      $("#fmBody").value = state.landing.body || "";
      $("#fmImg").value = state.landing.image || "";
      $("#fmBullets").value = (state.landing.bullets || []).join("\n");

      function collect() {
        state.name = $("#fmName").value.trim();
        state.kind = $("#fmKind").value;
        state.slug = $("#fmSlug").value.trim().toLowerCase();
        state.owner_id = $("#fmOwner").value || null;
        state.notify = $("#fmNotify").checked;
        if ($("#fmList")) state.add_to_list_id = $("#fmList").value || null;
        state.consent_text = $("#fmConsent").value.trim() || null;
        state.submit_label = $("#fmSubmit").value.trim() || null;
        state.success_message = $("#fmSuccess").value.trim() || null;
        state.redirect_url = $("#fmRedirect").value.trim() || null;
        state.landing = { headline: $("#fmHead").value.trim(), body: $("#fmBody").value.trim(), image: $("#fmImg").value.trim(), bullets: $("#fmBullets").value.split("\n").map(function (s) { return s.trim(); }).filter(Boolean) };
        return state;
      }
      function head() {
        $("#fmTitle").textContent = state.name || "Untitled form";
        $("#fmSub").innerHTML = esc(KINDS[state.kind]) + " &middot; " + (form.status === "published" ? CRM.badge("Live", "green") : CRM.badge("Draft")) + " &middot; " + CRM.num(form.submissions_count || 0) + " submissions";
        $("#fmLandCard").style.display = state.kind === "landing" ? "" : "none";
        $("#fmConsentHelp").textContent = state.kind === "inquiry"
          ? "On an inquiry form the box is optional and doesn't sign anyone up for marketing email."
          : state.kind === "newsletter" ? "People must tick it to sign up. Ticking it subscribes them to marketing email (anyone who unsubscribed before stays unsubscribed)."
          : "Optional. Ticking it subscribes them to marketing email (anyone who unsubscribed before stays unsubscribed).";
      }
      function drawFields() {
        var box = $("#fmFields");
        box.innerHTML = state.fields.map(function (f, i) {
          return '<div class="fm-row" data-i="' + i + '">' +
            '<input type="text" data-k="label" value="' + esc(f.label) + '" aria-label="Label">' +
            '<select data-k="type" aria-label="Type">' + Object.keys(TYPES).map(function (t) { return '<option value="' + t + '"' + (f.type === t ? " selected" : "") + ">" + esc(TYPES[t]) + "</option>"; }).join("") + "</select>" +
            '<select data-k="maps_to" aria-label="Fills">' + maps.map(function (m) { return '<option value="' + esc(m[0]) + '"' + ((f.maps_to || "") === m[0] ? " selected" : "") + ">Fills: " + esc(m[1]) + "</option>"; }).join("") + "</select>" +
            '<label class="crm-check"><input type="checkbox" data-k="required"' + (f.required ? " checked" : "") + "> Required</label>" +
            '<div class="fm-btns"><button class="crm-btn sm ghost" data-a="up" aria-label="Move up"' + (i === 0 ? " disabled" : "") + ">&uarr;</button>" +
            '<button class="crm-btn sm ghost" data-a="down" aria-label="Move down"' + (i === state.fields.length - 1 ? " disabled" : "") + ">&darr;</button>" +
            '<button class="crm-btn sm ghost" data-a="del" aria-label="Remove">&times;</button></div>' +
            (f.type === "select" ? '<div class="fm-opts"><input type="text" data-k="options" placeholder="Choices, separated by commas" value="' + esc((f.options || []).join(", ")) + '"></div>' : "") +
            "</div>";
        }).join("") || '<p class="crm-faint">No fields yet.</p>';
        box.querySelectorAll(".fm-row").forEach(function (row) {
          var i = +row.getAttribute("data-i"), f = state.fields[i];
          row.querySelectorAll("[data-k]").forEach(function (inp) {
            var k = inp.getAttribute("data-k");
            inp.addEventListener("change", function () {
              if (k === "required") f.required = inp.checked;
              else if (k === "options") f.options = inp.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
              else if (k === "label") {
                f.label = inp.value.trim();
                // a field keeps its key once it has submissions, so old answers still line up
                if (!form.submissions_count) {
                  var base = keyFromLabel(f.label), key = base, n = 2;
                  while (state.fields.some(function (o, j) { return j !== i && o.key === key; })) key = base + "_" + n++;
                  f.key = key;
                }
              } else f[k] = inp.value;
              if (k === "type") {
                if (f.type === "email" && !f.maps_to && !state.fields.some(function (o) { return o.maps_to === "work_email"; })) f.maps_to = "work_email";
                drawFields();
              }
              preview();
            });
          });
          row.querySelectorAll("[data-a]").forEach(function (b) {
            b.onclick = function () {
              var a = b.getAttribute("data-a");
              if (a === "del") state.fields.splice(i, 1);
              else { var j = a === "up" ? i - 1 : i + 1; var tmp = state.fields[j]; state.fields[j] = f; state.fields[i] = tmp; }
              drawFields(); preview();
            };
          });
        });
      }
      function preview() {
        collect();
        var p = '<div class="fm-prev">' + (state.kind === "landing" && state.landing.headline ? '<div style="font:800 18px Hanken Grotesk;margin-bottom:8px">' + esc(state.landing.headline) + "</div>" : "") +
          state.fields.map(function (f) {
            if (f.type === "checkbox") return '<div class="crm-check" style="font-size:12.5px">&#9744; ' + esc(f.label) + (f.required ? " *" : "") + "</div>";
            return '<div class="pl">' + esc(f.label) + (f.required ? " *" : "") + '</div><div class="pi"' + (f.type === "textarea" ? ' style="height:60px"' : "") + "></div>";
          }).join("") +
          (state.consent_text ? '<div class="crm-check" style="font-size:12.5px">&#9744; ' + esc(state.consent_text) + "</div>" : "") +
          '<div class="pb">' + esc(state.submit_label || "Send") + "</div></div>";
        $("#fmPrev").innerHTML = p;
      }
      function drawPub() {
        var live = form.status === "published";
        var link = linkFor(origin, form.slug);
        $("#fmPub").innerHTML = (live
          ? "<p>" + CRM.badge("Live", "green") + " Anyone with the link can fill it in.</p>" +
            '<div class="crm-lbl">Link</div><div class="fm-code">' + esc(link) + "</div>" +
            '<div class="crm-lbl">Embed on a website</div><div class="fm-code">' + esc(embedFor(origin, form.slug)) + "</div>" +
            '<div class="crm-actions"><button class="crm-btn sm" id="fmCopyLink">Copy link</button><button class="crm-btn sm" id="fmCopyEmbed">Copy embed code</button>' +
            '<a class="crm-btn sm" href="' + esc(CRM.safeUrl(link)) + '" target="_blank" rel="noopener">Open</a><button class="crm-btn sm danger" id="fmUnpub">Unpublish</button></div>'
          : "<p>Draft: nobody outside the team can see it.</p><button class=\"crm-btn primary\" id=\"fmPublish\">Publish</button>");
        if (live) {
          $("#fmCopyLink").onclick = function () { copy(link, "Link"); };
          $("#fmCopyEmbed").onclick = function () { copy(embedFor(origin, form.slug), "Embed code"); };
          $("#fmUnpub").onclick = function () {
            CRM.confirm("Unpublish this form? The link and any embedded copies stop working until you publish again.", "Unpublish", true).then(function (ok) { if (ok) setStatus("draft"); });
          };
        } else $("#fmPublish").onclick = function () { save(true).then(function (ok) { if (ok) setStatus("published"); }); };
      }
      function setStatus(st) {
        return CRM.q(CRM.sb.from("crm_forms").update({ status: st }).eq("id", form.id).select("*").single()).then(function (r) {
          form = r; drawPub(); head(); CRM.toast(st === "published" ? "Published. Copy the link or embed code." : "Unpublished");
        }).catch(function (e) { CRM.toast(e.message, "err"); });
      }
      function save(forPublish) {
        collect();
        var errs = validateFormDef(state, forPublish || form.status === "published");
        if (errs.length) { CRM.toast(errs[0], "err"); return Promise.resolve(false); }
        var row = {
          name: state.name, kind: state.kind, slug: state.slug, owner_id: state.owner_id, notify: state.notify,
          fields: state.fields, consent_text: state.consent_text, submit_label: state.submit_label,
          success_message: state.success_message, redirect_url: state.redirect_url, landing: state.landing
        };
        if ($("#fmList")) row.add_to_list_id = state.add_to_list_id;
        return CRM.q(CRM.sb.from("crm_forms").update(row).eq("id", form.id).select("*").single()).then(function (r) {
          form = r; head(); drawPub(); if (!forPublish) CRM.toast("Saved"); return true;
        }).catch(function (e) {
          CRM.toast(/crm_forms_slug_key|duplicate/.test(e.message) ? "Another form already uses that link name." : e.message, "err"); return false;
        });
      }
      $("#fmSave").onclick = function () { save(false); };
      $("#fmAdd").onclick = function () {
        var n = state.fields.length + 1, key = "field_" + n;
        while (state.fields.some(function (o) { return o.key === key; })) key = "field_" + ++n;
        state.fields.push({ key: key, label: "", type: "text", required: false, maps_to: "", options: [] });
        drawFields(); var rows = el.querySelectorAll(".fm-row input[data-k=label]"); if (rows.length) rows[rows.length - 1].focus();
      };
      $("#fmKind").onchange = function () { collect(); head(); preview(); };
      $("#fmName").oninput = function () { collect(); head(); };
      ["#fmConsent", "#fmSubmit", "#fmHead"].forEach(function (s) { $(s).addEventListener("input", preview); });
      $("#fmDelete").onclick = function () {
        CRM.confirm("Delete \u201c" + (form.name || "this form") + "\u201d and its " + (form.submissions_count || 0) + " submissions? The people it created stay in the CRM. This can't be undone.", "Delete", true).then(function (ok) {
          if (!ok) return;
          CRM.q(CRM.sb.from("crm_forms").delete().eq("id", form.id)).then(function () { CRM.toast("Deleted"); CRM.go("forms"); }, function (e) { CRM.toast(e.message, "err"); });
        });
      };

      head(); drawFields(); preview(); drawPub();
      return drawSubs($("#fmSubs"), form, state);
    });
  }

  function drawSubs(box, form, state) {
    return CRM.q(CRM.sb.from("crm_form_submissions").select("id,created_at,data,consent,contact_id,company_id,prospect_contacts(full_name,work_email),prospect_companies(name)")
      .eq("form_id", form.id).order("created_at", { ascending: false }).limit(300)).then(function (rows) {
      var labels = {}; (state.fields || []).forEach(function (f) { labels[f.key] = f.label; });
      CRM.table(box, [
        { key: "created_at", label: "When", render: function (r) { return esc(CRM.fmtDateTime(r.created_at)); } },
        { key: "person", label: "Person", sort: function (r) { return (r.prospect_contacts || {}).full_name || ""; }, render: function (r) {
          var p = r.prospect_contacts || {};
          return r.contact_id ? '<a href="#person/' + esc(r.contact_id) + '"><b>' + esc(p.full_name || "Person") + '</b></a><span class="sub">' + esc(p.work_email || "") + "</span>" : '<span class="crm-faint">Removed</span>';
        } },
        { key: "company", label: "Company", sort: function (r) { return (r.prospect_companies || {}).name || ""; }, render: function (r) {
          return r.company_id ? '<a href="#company/' + esc(r.company_id) + '">' + esc((r.prospect_companies || {}).name || "Company") + "</a>" : "";
        } },
        { key: "data", label: "Answers", render: function (r) {
          return Object.keys(r.data || {}).map(function (k) { var v = r.data[k]; return '<span class="sub">' + esc(labels[k] || k) + ": " + esc(v === true ? "Yes" : String(v).slice(0, 160)) + "</span>"; }).join("");
        } },
        { key: "consent", label: "Opt-in", render: function (r) { return r.consent ? CRM.badge("Yes", "green") : ""; } },
        { key: "x", label: "", render: function (r) { return '<button class="crm-btn sm ghost" data-del="' + esc(r.id) + '" title="Remove (spam)">&times;</button>'; } }
      ], rows || [], { empty: CRM.empty("No submissions yet.") });
      box.querySelectorAll("[data-del]").forEach(function (b) {
        b.onclick = function () {
          CRM.confirm("Remove this submission? The person stays in the CRM.", "Remove", true).then(function (ok) {
            if (!ok) return;
            CRM.q(CRM.sb.from("crm_form_submissions").delete().eq("id", b.getAttribute("data-del"))).then(function () { CRM.toast("Removed"); drawSubs(box, form, state); }, function (e) { CRM.toast(e.message, "err"); });
          });
        };
      });
    });
  }

  CRM.register("forms", { tab: "Forms", order: 70, render: renderList });
  CRM.register("form", { parent: "forms", title: "Form", render: renderBuilder });
})(typeof window !== "undefined" ? window : globalThis);
