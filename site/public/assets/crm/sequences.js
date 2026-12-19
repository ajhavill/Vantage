/* Vantage CRM — sequences, one-off email and the Gmail + Calendar connection.
 *
 * A sequence is an outreach program: ordered steps (email, call, printed mail,
 * LinkedIn reminder) on set days. Its steps are bd_templates rows sharing a
 * `program` key, exactly what the outreach engine (bd-cadence) reads, and who is
 * in it is prospect_enrollments. crm_sequences holds its name and approval.
 *
 * Approve once, then it runs: the engine drafts each step on its day, and an
 * APPROVED sequence's emails go out on their own from the person's owner's
 * Gmail (crm-autosend: weekdays 8-6, up to the daily cap). Calls, letters and
 * LinkedIn steps always wait on Today. Any change to the steps sends it back to
 * draft until someone approves it again.
 *
 * Routes:  #sequences             every sequence with its numbers
 *          #sequence/<program>    the builder + who is enrolled
 * Exports: CRM.enrollInSequence({contactIds} | [ids])  the Enroll modal
 *          CRM.composeEmail({contactId, to, subject, body})  one-off Gmail email
 *          CRM.renderMailboxSettings(el)  Connect Gmail and Calendar (Settings)
 *          CRM.sequenceMergeFields  the {{fields}} the engine fills
 */
(function () {
  "use strict";
  var E = CRM.esc;

  // the {{fields}} the outreach engine fills (functions/_bd.js MERGE_FIELDS)
  var MERGE = [
    ["first_name", "First name"], ["last_name", "Last name"], ["company", "Company"], ["title", "Job title"],
    ["submarket", "Submarket (or city)"], ["building", "Building address"], ["suite", "Suite"]
  ];
  CRM.sequenceMergeFields = MERGE.map(function (m) { return { key: m[0], label: m[1] }; });
  var TYPES = [["email", "Email"], ["call", "Call"], ["mail", "Printed mail"], ["linkedin", "LinkedIn"]];
  var TYPE_ICON = { email: "✉", call: "☎", mail: "✎", linkedin: "in" };
  function typeLabel(t) { var f = TYPES.filter(function (x) { return x[0] === t; })[0]; return f ? f[1] : "Email"; }
  var PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/;

  /* ---------------- styles ---------------- */
  (function css() {
    if (document.getElementById("sqCss")) return;
    var s = document.createElement("style"); s.id = "sqCss";
    s.textContent = [
      ".sq-banner{border-radius:12px;padding:11px 14px;font-size:13px;margin-bottom:14px;border:1px solid var(--line)}",
      ".sq-banner.amber{background:#FFF4DE;border-color:#F3D9A4;color:#6B4500}",
      ".sq-banner.green{background:#E6F4EC;border-color:#BFE3CD;color:#14532D}",
      ".sq-banner.grey{background:var(--paper-2)}",
      ".sq-steps{list-style:none;margin:0;padding:0}",
      ".sq-step{background:var(--paper);border:1px solid var(--line-2);border-radius:12px;padding:12px 14px;margin-bottom:10px}",
      ".sq-step.del{opacity:.45}",
      ".sq-step-h{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}",
      ".sq-step-h .pos{font:700 12px JetBrains Mono;color:var(--ink-faint);min-width:22px}",
      ".sq-step-h .ic{width:26px;height:26px;border-radius:50%;background:#EEF0F3;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700}",
      ".sq-step-h .sp{flex:1}",
      ".sq-row{display:grid;grid-template-columns:90px 150px 1fr;gap:10px}",
      ".sq-merge{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 12px}",
      ".sq-merge button{font:500 11.5px JetBrains Mono;border:1px solid var(--line-2);background:var(--paper);border-radius:6px;padding:3px 7px;cursor:pointer}",
      ".sq-merge button:hover{border-color:var(--accent)}",
      ".sq-more{font-size:12.5px;color:var(--ink-faint);margin-top:18px}",
      ".sq-more a{color:var(--ink-soft)}",
      ".sq-pick{max-height:300px;overflow-y:auto;border:1px solid var(--line);border-radius:10px;margin-top:8px}",
      ".sq-pick label{display:flex;gap:8px;align-items:flex-start;padding:7px 10px;border-bottom:1px solid var(--line);font-size:13px;cursor:pointer}",
      ".sq-pick label:last-child{border-bottom:0}",
      ".sq-pick .sub{display:block;font-size:12px;color:var(--ink-faint)}",
      ".sq-skip{font-size:12.5px;margin:8px 0 0;padding-left:18px}",
      ".sq-mb .row{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center}",
      "@media(max-width:760px){.sq-row{grid-template-columns:1fr 1fr}.sq-row .lbl{grid-column:1/-1}}"
    ].join("\n");
    document.head.appendChild(s);
  })();

  /* ---------------- data ---------------- */
  function loadAll() {
    return Promise.all([
      CRM.q(CRM.sb.from("crm_sequences").select("*").order("name")),
      CRM.q(CRM.sb.from("bd_templates").select("id,program,step,day_offset,touch_type,label,subject,body,attachment_path,asset_id")),
      CRM.q(CRM.sb.from("crm_sequence_counts").select("program,status,people"))
    ]).then(function (r) {
      var seqs = {}, steps = {}, counts = {};
      r[0].forEach(function (s) { seqs[s.program] = s; });
      r[1].forEach(function (t) { var p = t.program || "10-step"; (steps[p] = steps[p] || []).push(t); });
      r[2].forEach(function (c) { var o = counts[c.program] = counts[c.program] || {}; o[c.status] = (o[c.status] || 0) + c.people; });
      var programs = Object.keys(seqs);
      Object.keys(steps).forEach(function (p) { if (programs.indexOf(p) < 0) programs.push(p); });
      return programs.map(function (p) {
        return { program: p, seq: seqs[p] || null, steps: ordered(steps[p] || []), counts: counts[p] || {} };
      }).sort(function (a, b) { return nameOf(a).localeCompare(nameOf(b)); });
    });
  }
  // the sequences tables come from crm-sequences.sql, run after crm-core.sql
  function notInstalled(e) { return /crm_sequence|crm_mailbox|does not exist|schema cache/i.test(String(e && e.message || e)); }
  function installMsg(el) { el.innerHTML = CRM.empty("Sequences need one more database step: run <code>crm-sequences.sql</code> in Supabase, then reload."); }
  function nameOf(x) { return (x.seq && x.seq.name) || x.program; }
  // the order the engine uses: day, then position (functions/_bd.js stepsFrom)
  function ordered(rows) {
    return rows.slice().sort(function (a, b) {
      var da = a.day_offset != null ? a.day_offset : 1000 + (a.step || 0);
      var db = b.day_offset != null ? b.day_offset : 1000 + (b.step || 0);
      return da !== db ? da - db : (a.step || 0) - (b.step || 0);
    });
  }
  // approval state in words
  function state(x) {
    var s = x.seq;
    if (!s) return { key: "none", label: "Not set up", tone: "" };
    if (s.status === "approved") return { key: "approved", label: "Approved · running", tone: "green" };
    if (s.status === "paused") return { key: "paused", label: "Paused", tone: "" };
    if (s.approved_at) return { key: "changed", label: "Changed since approval", tone: "amber" };
    return { key: "draft", label: "Draft", tone: "blue" };
  }
  function canApprove(x) { return CRM.isAdmin() || !!(x.seq && x.seq.created_by && x.seq.created_by === CRM.me.id); }
  function stepSummary(steps) {
    if (!steps.length) return "No steps yet";
    var by = {}; steps.forEach(function (s) { by[s.touch_type] = (by[s.touch_type] || 0) + 1; });
    var last = steps[steps.length - 1].day_offset;
    return steps.length + " step" + (steps.length === 1 ? "" : "s") + (last ? " over " + last + " days" : "") + " · " +
      TYPES.filter(function (t) { return by[t[0]]; }).map(function (t) { var n = by[t[0]], w = { email: "email", call: "call", mail: "letter", linkedin: "LinkedIn step" }[t[0]]; return n + " " + w + (n > 1 ? "s" : ""); }).join(", ");
  }
  function sum(c, keys) { return keys.reduce(function (n, k) { return n + (c[k] || 0); }, 0); }
  // today in the firm's time zone
  function orgToday() {
    try {
      var p = {}; new Intl.DateTimeFormat("en-US", { timeZone: (CRM.settings && CRM.settings.timezone) || "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
        .formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
      return p.year + "-" + p.month + "-" + p.day;
    } catch (e) { return CRM.today(); }
  }
  function myMailbox() {
    return CRM.q(CRM.sb.from("crm_mailboxes").select("*").eq("owner_id", CRM.me.id).limit(1)).then(function (r) { return r[0] || null; }).catch(function () { return null; });
  }
  function slug(name) {
    var s = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return PROGRAM_RE.test(s) ? s : "sequence";
  }

  /* ---------------- list ---------------- */
  CRM.register("sequences", {
    tab: "Sequences", order: 50,
    render: function (el) {
      return Promise.all([loadAll(), myMailbox()]).then(function (r) {
        var all = r[0], mb = r[1];
        var cap = (CRM.settings && CRM.settings.gmail_daily_cap) || 50;
        var h = '<div class="crm-head"><div><h1>Sequences</h1><div class="sub">Approve a sequence once and its emails go out on their own from each person\'s owner\'s Gmail, weekdays 8am to 6pm, up to ' +
          E(cap) + ' a day per person sending. Calls, letters and LinkedIn steps wait on Today. A reply stops it.</div></div>' +
          '<div class="crm-actions"><button class="crm-btn primary" id="sqNew">New sequence</button></div></div>';
        if (!mb || mb.status !== "connected") {
          h += '<div class="sq-banner grey">' + (mb && mb.status === "error" ? "Your Gmail connection needs attention. " : "Your Gmail isn't connected, so approved sequences won't send for the people you own. ") +
            '<a href="#settings">Connect Gmail and Calendar in Settings</a>.</div>';
        }
        h += '<div id="sqTbl"></div>';
        h += '<p class="sq-more">More outreach tools still live in the BD Command Center: newsletter issues, signal feeds, the asset library and Directory Scan. ' +
          '<a href="index.html?m=bd">Open BD tools</a></p>';
        el.innerHTML = h;
        el.querySelector("#sqNew").onclick = function () { newSequence(all); };
        CRM.table(el.querySelector("#sqTbl"), [
          { key: "name", label: "Sequence", sort: nameOf, render: function (x) { return "<b>" + E(nameOf(x)) + "</b>" + (x.seq && x.seq.description ? '<span class="sub">' + E(x.seq.description) + "</span>" : ""); } },
          { key: "steps", label: "Steps", sort: function (x) { return x.steps.length; }, render: function (x) { return E(stepSummary(x.steps)); } },
          { key: "enrolled", label: "Enrolled", cls: "num", sort: function (x) { return sum(x.counts, Object.keys(x.counts)); }, render: function (x) { return CRM.num(sum(x.counts, Object.keys(x.counts))); } },
          { key: "active", label: "Active", cls: "num", sort: function (x) { return sum(x.counts, ["active"]); }, render: function (x) { return CRM.num(sum(x.counts, ["active"])) + (x.counts.paused ? '<span class="sub">' + x.counts.paused + " paused</span>" : ""); } },
          { key: "replied", label: "Replied", cls: "num", sort: function (x) { return sum(x.counts, ["responded", "meeting", "client"]); }, render: function (x) { return CRM.num(sum(x.counts, ["responded", "meeting", "client"])); } },
          { key: "finished", label: "Finished", cls: "num", sort: function (x) { return sum(x.counts, ["complete"]); }, render: function (x) { return CRM.num(sum(x.counts, ["complete"])); } },
          { key: "status", label: "Status", sort: function (x) { return state(x).label; }, render: function (x) { var s = state(x); return CRM.badge(s.label, s.tone); } }
        ], all, { onRow: function (x) { CRM.go("sequence/" + encodeURIComponent(x.program)); },
          empty: CRM.empty("No sequences yet.", '<button class="crm-btn primary" onclick="document.getElementById(\'sqNew\').click()">New sequence</button>') });
      }).catch(function (e) { if (notInstalled(e)) return installMsg(el); throw e; });
    }
  });

  function newSequence(all, from) {
    var opts = '<option value="">Start blank</option>' + all.filter(function (x) { return x.steps.length; }).map(function (x) {
      return '<option value="' + E(x.program) + '"' + (from === x.program ? " selected" : "") + ">Copy of " + E(nameOf(x)) + "</option>";
    }).join("");
    CRM.modal({
      title: "New sequence",
      body: '<div class="crm-field"><label>Name</label><input type="text" name="name" maxlength="80" placeholder="e.g. Renewal outreach, 24 months out"></div>' +
        '<div class="crm-field"><label>What it\'s for</label><input type="text" name="description" maxlength="200"></div>' +
        '<div class="crm-field"><label>Steps</label><select name="from">' + opts + "</select></div>" +
        '<p class="crm-faint">It starts as a draft. Nothing goes out on its own until it is approved.</p>',
      actions: [{ label: "Cancel" }, { label: "Create", primary: true, onClick: function (close, w) {
        var f = CRM.formData(w);
        var name = String(f.name || "").trim();
        if (!name) { CRM.toast("Give it a name.", "err"); return false; }
        var taken = {}; all.forEach(function (x) { taken[x.program.toLowerCase()] = true; });
        var key = slug(name), k = key, n = 2;
        while (taken[k.toLowerCase()]) k = key.slice(0, 36) + "-" + (n++);
        var src = all.filter(function (x) { return x.program === f.from; })[0];
        return CRM.q(CRM.sb.from("crm_sequences").insert({ program: k, name: name, description: f.description || null, status: "draft" })).then(function () {
          if (!src || !src.steps.length) return null;
          return CRM.q(CRM.sb.from("bd_templates").insert(src.steps.map(function (s, i) {
            return { program: k, step: i + 1, day_offset: s.day_offset, touch_type: s.touch_type, label: s.label, subject: s.subject, body: s.body || "", attachment_path: s.attachment_path, asset_id: s.asset_id || null };
          })));
        }).then(function () { CRM.toast("Sequence created"); close(); CRM.go("sequence/" + encodeURIComponent(k)); return false; });
      } }]
    });
  }

  /* ---------------- detail: builder + people ---------------- */
  CRM.register("sequence", {
    parent: "sequences", title: "Sequence",
    render: function (el, args) {
      var program = args[0] || "";
      if (!PROGRAM_RE.test(program)) { el.innerHTML = CRM.empty("Unknown sequence."); return; }
      return Promise.all([
        loadAll(),
        CRM.q(CRM.sb.from("bd_assets").select("id,name,file_path,kind").eq("kind", "collateral").order("name")).catch(function () { return []; })
      ]).then(function (r) {
        var x = r[0].filter(function (y) { return y.program === program; })[0];
        if (!x) { el.innerHTML = '<a class="crm-back" href="#sequences">← Sequences</a>' + CRM.empty("This sequence doesn't exist."); return; }
        drawDetail(el, x, r[0], r[1]);
      }).catch(function (e) { if (notInstalled(e)) return installMsg(el); throw e; });
    }
  });

  function drawDetail(el, x, all, assets) {
    var st = state(x), s = x.seq;
    var approver = canApprove(x);
    var cap = (CRM.settings && CRM.settings.gmail_daily_cap) || 50;
    var h = '<a class="crm-back" href="#sequences">← Sequences</a>' +
      '<div class="crm-head"><div><h1>' + E(nameOf(x)) + " " + CRM.badge(st.label, st.tone) + "</h1>" +
      '<div class="sub">' + E((s && s.description) || stepSummary(x.steps)) + "</div></div>" +
      '<div class="crm-actions">' +
      (s ? '<button class="crm-btn" id="sqRename">Rename</button>' : '<button class="crm-btn" id="sqSetup">Set up</button>') +
      '<button class="crm-btn" id="sqCopy">Copy as new</button>' +
      '<button class="crm-btn" id="sqEnroll">Enroll people</button>' +
      (st.key === "approved" && approver ? '<button class="crm-btn" id="sqPause">Pause</button>' : "") +
      (st.key !== "approved" && approver ? '<button class="crm-btn primary" id="sqApprove">' + (st.key === "changed" || st.key === "paused" ? "Approve again" : "Approve sequence") + "</button>" : "") +
      "</div></div>";
    if (st.key === "changed") h += '<div class="sq-banner amber"><b>Changed since approval — approve again to keep it running.</b> Until then its emails wait on Today for someone to send them.</div>';
    else if (st.key === "approved") h += '<div class="sq-banner green">Approved by ' + E(CRM.teamName(s.approved_by)) + " on " + E(CRM.fmtDate(s.approved_at)) +
      ". Its emails go out on their own from each person's owner's Gmail, weekdays 8am to 6pm, up to " + E(cap) + " a day per mailbox; the rest roll to the next business day. Editing a step stops it until it's approved again.</div>";
    else if (st.key === "paused") h += '<div class="sq-banner grey">Paused. Steps are still drafted onto Today, but no email goes out on its own until it is approved again.</div>';
    else if (st.key === "draft") h += '<div class="sq-banner grey">Draft. Steps are drafted onto Today for someone to send. ' +
      (approver ? "Approve it and its emails go out on their own." : "An admin or " + E(CRM.teamName(s && s.created_by)) + " can approve it so its emails go out on their own.") + "</div>";
    else h += '<div class="sq-banner grey">This program has steps but isn\'t set up as a sequence yet. Set it up to name it and approve it.</div>';

    h += '<div class="crm-card"><h3>Steps <span><button class="crm-btn sm" id="sqAdd">+ Add step</button> <button class="crm-btn sm primary" id="sqSave" disabled>Save changes</button></span></h3>' +
      '<p class="crm-faint">Day = how many days after someone is enrolled the step happens. Steps run in day order; weekend days roll to Monday. ' +
      "An email with no text of its own, or with a [placeholder] left in it, is never sent on its own.</p>" +
      '<div class="crm-lbl">Fields you can use in a subject or body</div><div class="sq-merge">' +
      MERGE.map(function (m) { return '<button type="button" data-f="' + m[0] + '" title="' + E(m[1]) + '">{{' + m[0] + "}}</button>"; }).join("") +
      '</div><ul class="sq-steps" id="sqSteps"></ul></div>';
    h += '<div class="crm-card"><h3>People in this sequence <span id="sqPeopleSeg"></span></h3><div id="sqPeople"><div class="crm-loading">Loading…</div></div></div>';
    el.innerHTML = h;

    // ---- builder state: a working copy of the step rows
    var draft = x.steps.map(function (r) { return Object.assign({}, r); });
    var orig = {}; x.steps.forEach(function (r) { orig[r.id] = r; });
    var removed = [];
    var dirty = false, lastField = null;
    var stepsEl = el.querySelector("#sqSteps"), saveBtn = el.querySelector("#sqSave");
    function mark() { dirty = true; saveBtn.disabled = false; }
    function assetOpts(sel) {
      return '<option value="">No attachment</option>' + assets.map(function (a) { return '<option value="' + E(a.id) + '"' + (a.id === sel ? " selected" : "") + ">" + E(a.name) + "</option>"; }).join("");
    }
    function drawSteps() {
      if (!draft.length) { stepsEl.innerHTML = '<li class="crm-faint">No steps yet. Add the first one.</li>'; return; }
      stepsEl.innerHTML = draft.map(function (r, i) {
        var t = r.touch_type || "email";
        return '<li class="sq-step" data-i="' + i + '"><div class="sq-step-h"><span class="pos">' + (i + 1) + '</span><span class="ic">' + TYPE_ICON[t] + "</span>" +
          "<b>" + E(r.label || "Untitled step") + '</b><span class="sp"></span>' +
          '<button class="crm-btn sm ghost" data-a="up" title="Move earlier"' + (i ? "" : " disabled") + ">↑</button>" +
          '<button class="crm-btn sm ghost" data-a="down" title="Move later"' + (i < draft.length - 1 ? "" : " disabled") + ">↓</button>" +
          '<button class="crm-btn sm danger" data-a="del">Remove</button></div>' +
          '<div class="sq-row"><div class="crm-field"><label>Day</label><input type="number" min="1" step="1" data-k="day_offset" value="' + E(r.day_offset == null ? "" : r.day_offset) + '"></div>' +
          '<div class="crm-field"><label>Type</label><select data-k="touch_type">' + TYPES.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === t ? " selected" : "") + ">" + o[1] + "</option>"; }).join("") + "</select></div>" +
          '<div class="crm-field lbl"><label>Label</label><input type="text" maxlength="120" data-k="label" value="' + E(r.label || "") + '"></div></div>' +
          (t === "email" ? '<div class="crm-field"><label>Subject</label><input type="text" maxlength="200" data-k="subject" value="' + E(r.subject || "") + '"></div>' : "") +
          '<div class="crm-field"><label>' + (t === "email" ? "Email text" : t === "call" ? "Talking points" : t === "mail" ? "What to print and send" : "What to do on LinkedIn") + "</label>" +
          '<textarea data-k="body" rows="' + (t === "email" ? 7 : 3) + '">' + E(r.body || "") + "</textarea></div>" +
          (t === "mail" || t === "email" ? '<div class="crm-grid2"><div class="crm-field"><label>Attachment from the asset library</label><select data-k="asset_id">' + assetOpts(r.asset_id) + "</select></div>" +
            '<div class="crm-field"><label>Or a file path</label><input type="text" data-k="attachment_path" placeholder="folder/file.pdf" value="' + E(r.attachment_path || "") + '"></div></div>' +
            (t === "email" && (r.asset_id || r.attachment_path) ? '<p class="crm-faint">Emails go out as plain text without attachments (better for delivery); the file is shown on Today for reference.</p>' : "") : "") +
          "</li>";
      }).join("");
      stepsEl.querySelectorAll(".sq-step").forEach(function (li) {
        var i = +li.getAttribute("data-i");
        li.querySelectorAll("[data-k]").forEach(function (f) {
          var k = f.getAttribute("data-k");
          f.addEventListener(f.tagName === "SELECT" ? "change" : "input", function () {
            var v = f.value;
            if (k === "day_offset") v = v === "" ? null : parseInt(v, 10);
            draft[i][k] = v === "" && k !== "body" ? null : v;
            mark();
            if (k === "touch_type") { if (v !== "email") draft[i].subject = null; drawSteps(); }
          });
          if (f.tagName === "TEXTAREA" || (f.tagName === "INPUT" && (k === "subject"))) f.addEventListener("focus", function () { lastField = { el: f, i: i, k: k }; });
        });
        li.querySelectorAll("[data-a]").forEach(function (b) {
          b.onclick = function () {
            var a = b.getAttribute("data-a");
            if (a === "del") { var gone = draft.splice(i, 1)[0]; if (gone.id) removed.push(gone.id); }
            else {
              var j = a === "up" ? i - 1 : i + 1, tmp = draft[j];
              // swap places and days, so the engine's day order matches what you see
              var d = tmp.day_offset; tmp.day_offset = draft[i].day_offset; draft[i].day_offset = d;
              draft[j] = draft[i]; draft[i] = tmp;
            }
            mark(); drawSteps();
          };
        });
      });
    }
    drawSteps();
    el.querySelectorAll(".sq-merge button").forEach(function (b) {
      b.onclick = function () {
        if (!lastField || !document.body.contains(lastField.el)) { CRM.toast("Click into a subject or text box first."); return; }
        var f = lastField.el, tag = "{{" + b.getAttribute("data-f") + "}}";
        var s0 = f.selectionStart == null ? f.value.length : f.selectionStart, s1 = f.selectionEnd == null ? s0 : f.selectionEnd;
        f.value = f.value.slice(0, s0) + tag + f.value.slice(s1);
        draft[lastField.i][lastField.k] = f.value; mark();
        f.focus(); f.selectionStart = f.selectionEnd = s0 + tag.length;
      };
    });
    el.querySelector("#sqAdd").onclick = function () {
      var last = draft[draft.length - 1];
      draft.push({ program: x.program, day_offset: last && last.day_offset ? last.day_offset + 7 : 1, touch_type: "email", label: "New step", subject: "", body: "", attachment_path: null, asset_id: null });
      mark(); drawSteps();
      var lis = stepsEl.querySelectorAll(".sq-step"); if (lis.length) lis[lis.length - 1].scrollIntoView({ block: "center" });
    };
    saveBtn.onclick = function () {
      for (var i = 0; i < draft.length; i++) {
        var d = draft[i].day_offset;
        if (!(d >= 1 && Math.floor(d) === d)) { CRM.toast("Step " + (i + 1) + ": the day must be a whole number, 1 or more.", "err"); return; }
      }
      var blank = draft.filter(function (r) { return (r.touch_type || "email") === "email" && !String(r.body || "").trim(); }).length;
      var go = blank ? CRM.confirm(blank + " email step" + (blank > 1 ? "s have" : " has") + " no text yet and will be left out until written. Save anyway?", "Save") : Promise.resolve(true);
      go.then(function (ok) { if (ok) save(); });
    };
    function save() {
      saveBtn.disabled = true; saveBtn.textContent = "Saving…";
      // the order on screen is the truth: number by position, days as entered
      var rows = draft.map(function (r, i) { return Object.assign({}, r, { step: i + 1 }); });
      rows.sort(function (a, b) { return a.day_offset !== b.day_offset ? a.day_offset - b.day_offset : a.step - b.step; });
      rows.forEach(function (r, i) { r.step = i + 1; });
      var fields = ["step", "day_offset", "touch_type", "label", "subject", "body", "attachment_path", "asset_id"];
      function clean(r) {
        var t = r.touch_type || "email";
        return { step: r.step, day_offset: r.day_offset, touch_type: t, label: String(r.label || "").trim() || "Untitled step",
          subject: t === "email" ? (r.subject || null) : null, body: r.body || "", attachment_path: r.attachment_path || null, asset_id: r.asset_id || null };
      }
      var jobs = [];
      if (removed.length) jobs.push(CRM.q(CRM.sb.from("bd_templates").delete().in("id", removed)));
      rows.forEach(function (r) {
        var c = clean(r);
        if (!r.id) { jobs.push(CRM.q(CRM.sb.from("bd_templates").insert(Object.assign({ program: x.program }, c)))); return; }
        var o = orig[r.id] || {}, changed = fields.some(function (k) { return (o[k] == null ? null : o[k]) !== (c[k] == null ? null : c[k]); });
        if (changed) jobs.push(CRM.q(CRM.sb.from("bd_templates").update(c).eq("id", r.id)));
      });
      Promise.all(jobs).then(function () {
        CRM.toast(st.key === "approved" ? "Saved. The sequence needs approving again before it sends on its own." : "Saved");
        dirty = false; CRM.refresh();
      }, function (e) { saveBtn.disabled = false; saveBtn.textContent = "Save changes"; CRM.toast("Couldn't save: " + e.message, "err"); });
    }
    // leaving with unsaved edits
    var onHash = function () {
      window.removeEventListener("hashchange", onHash, true);
      if (dirty) CRM.toast("Your unsaved step changes were left behind.", "err");
    };
    window.addEventListener("hashchange", onHash, true);

    // ---- header actions
    var b;
    var bApprove = el.querySelector("#sqApprove");
    if (bApprove) bApprove.onclick = function () {
      if (dirty) { CRM.toast("Save your changes first.", "err"); return; }
      var emails = x.steps.filter(function (r) { return r.touch_type === "email"; }).length;
      CRM.confirm("Approve “" + nameOf(x) + "”? From now on its " + emails + " email step" + (emails === 1 ? "" : "s") + " go out on their own from each person's owner's Gmail, weekdays 8am to 6pm, until someone replies. Calls, letters and LinkedIn steps still wait on Today.", "Approve").then(function (ok) {
        if (!ok) return;
        bApprove.disabled = true;
        CRM.api("crm-sequences", { action: "approve", program: x.program }).then(function (res) {
          if (res.skipped) { CRM.toast(res.skipped, "err"); bApprove.disabled = false; return; }
          CRM.toast(res.unfinished && res.unfinished.length ? "Approved. Still unfinished, so held for a person: " + res.unfinished.join(", ") : "Approved. It's running.");
          CRM.refresh();
        }, function (e) { bApprove.disabled = false; CRM.toast(e.message, "err"); });
      });
    };
    if ((b = el.querySelector("#sqPause"))) b.onclick = function () {
      CRM.api("crm-sequences", { action: "pause", program: x.program }).then(function () { CRM.toast("Paused. Nothing goes out on its own."); CRM.refresh(); }, function (e) { CRM.toast(e.message, "err"); });
    };
    if ((b = el.querySelector("#sqRename"))) b.onclick = function () {
      CRM.modal({ title: "Rename sequence",
        body: '<div class="crm-field"><label>Name</label><input type="text" name="name" maxlength="80" value="' + E(s.name) + '"></div>' +
          '<div class="crm-field"><label>What it\'s for</label><input type="text" name="description" maxlength="200" value="' + E(s.description || "") + '"></div>',
        actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, w) {
          var f = CRM.formData(w); if (!f.name) { CRM.toast("Give it a name.", "err"); return false; }
          return CRM.q(CRM.sb.from("crm_sequences").update({ name: f.name, description: f.description }).eq("id", s.id)).then(function () { close(); CRM.refresh(); return false; });
        } }] });
    };
    if ((b = el.querySelector("#sqSetup"))) b.onclick = function () {
      CRM.q(CRM.sb.from("crm_sequences").insert({ program: x.program, name: x.program, status: "draft" })).then(function () { CRM.refresh(); }, function (e) { CRM.toast(e.message, "err"); });
    };
    el.querySelector("#sqCopy").onclick = function () { newSequence(all, x.program); };
    el.querySelector("#sqEnroll").onclick = function () { enrollModal({ program: x.program }).then(function (n) { if (n) CRM.refresh(); }); };

    drawPeople(el.querySelector("#sqPeople"), el.querySelector("#sqPeopleSeg"), x);
  }

  var STATUS = { active: ["Active", "green"], paused: ["Paused", ""], responded: ["Replied", "blue"], meeting: ["Meeting", "blue"], client: ["Client", "dark"], complete: ["Finished", ""], stopped: ["Stopped", "red"] };
  function drawPeople(box, segEl, x) {
    var filter = "active";
    CRM.q(CRM.sb.from("prospect_enrollments").select("id,status,step,next_touch_date,enrolled_at,last_reply_at,contact_id,contact:prospect_contacts(full_name,owner_id,work_email),company:prospect_companies(name)")
      .eq("program", x.program).order("enrolled_at", { ascending: false }).limit(2000)).then(function (rows) {
      var total = x.steps.length;
      function draw() {
        CRM.seg(segEl, [{ v: "active", label: "In progress" }, { v: "all", label: "Everyone" }], filter, function (v) { filter = v; draw(); });
        var list = rows.filter(function (r) { return filter === "all" || r.status === "active" || r.status === "paused"; });
        CRM.table(box, [
          { key: "name", label: "Person", sort: function (r) { return (r.contact && r.contact.full_name) || ""; }, render: function (r) {
            return '<a href="#person/' + E(r.contact_id) + '"><b>' + E((r.contact && r.contact.full_name) || "Unnamed") + "</b></a>" + (r.contact && r.contact.work_email ? '<span class="sub">' + E(r.contact.work_email) + "</span>" : ""); } },
          { key: "company", label: "Company", sort: function (r) { return (r.company && r.company.name) || ""; }, render: function (r) { return E((r.company && r.company.name) || ""); } },
          { key: "owner", label: "Owner", sort: function (r) { return CRM.teamName(r.contact && r.contact.owner_id); }, render: function (r) { return E(CRM.teamName(r.contact && r.contact.owner_id)); } },
          { key: "step", label: "Step", cls: "num", render: function (r) { return E((r.step || 0) + " of " + total); } },
          { key: "next_touch_date", label: "Next", render: function (r) { return r.status === "active" ? E(CRM.fmtDate(r.next_touch_date)) : "—"; } },
          { key: "status", label: "Status", render: function (r) { var s = STATUS[r.status] || [r.status, ""]; return CRM.badge(s[0], s[1]); } },
          { key: "act", label: "", render: function (r) {
            var mine = CRM.isAdmin() || (r.contact && r.contact.owner_id === CRM.me.id);
            if (!mine) return "";
            var h = "";
            if (r.status === "active") h += '<button class="crm-btn sm" data-e="pause" data-id="' + E(r.id) + '">Pause</button> ';
            if (r.status === "paused") h += '<button class="crm-btn sm" data-e="resume" data-id="' + E(r.id) + '">Resume</button> ';
            if (r.status === "active" || r.status === "paused") h += '<button class="crm-btn sm danger" data-e="stop" data-id="' + E(r.id) + '">Stop</button>';
            return h;
          } }
        ], list, { sortKey: "next_touch_date", empty: CRM.empty(filter === "all" ? "Nobody has been in this sequence yet." : "Nobody is in progress right now.") });
        box.querySelectorAll("[data-e]").forEach(function (btn) {
          btn.onclick = function () {
            var to = btn.getAttribute("data-e"), id = btn.getAttribute("data-id");
            var go = to === "stop" ? CRM.confirm("Stop the sequence for this person? Anything waiting to go out for them is skipped.", "Stop", true) : Promise.resolve(true);
            go.then(function (ok) {
              if (!ok) return;
              btn.disabled = true;
              CRM.api("crm-sequences", { action: "enrollment", id: id, to: to }).then(function (res) {
                if (res.skipped) { CRM.toast(res.skipped, "err"); btn.disabled = false; return; }
                rows.forEach(function (r) { if (r.id === id) r.status = res.enrollment.status; });
                CRM.toast(to === "pause" ? "Paused" : to === "resume" ? "Resumed" : "Stopped"); draw();
              }, function (e) { btn.disabled = false; CRM.toast(e.message, "err"); });
            });
          };
        });
      }
      draw();
    }).catch(function (e) { box.innerHTML = CRM.empty("Couldn't load who is enrolled: " + E(e.message)); });
  }

  /* ---------------- Enroll people ---------------- */
  // Resolves with how many people were enrolled (0 when cancelled).
  function enrollModal(o) {
    o = o || {};
    var preset = (o.contactIds || []).slice(0, 500);
    return new Promise(function (resolve) {
      var done = 0;
      loadAll().then(function (all) {
        var usable = all.filter(function (x) { return x.steps.length; });
        if (!usable.length) { CRM.toast("There are no sequences with steps yet. Build one under Sequences first.", "err"); resolve(0); return; }
        var lists = CRM.listsAvailable && typeof CRM.getListContactIds === "function";
        var picked = {}; preset.forEach(function (id) { picked[id] = true; });
        var body = '<div class="crm-field"><label>Sequence</label><select name="program">' + usable.map(function (x) {
            var st = state(x);
            return '<option value="' + E(x.program) + '"' + (x.program === o.program ? " selected" : "") + ">" + E(nameOf(x)) + " (" + E(st.label.toLowerCase()) + ")</option>";
          }).join("") + "</select></div>" +
          (preset.length ? '<p id="sqPre">' + preset.length + " " + (preset.length === 1 ? "person" : "people") + " selected.</p>" :
            '<div class="crm-field"><label>Find people</label><input type="text" id="sqFind" placeholder="Name, email or company"></div>' +
            (lists ? '<div class="crm-field"><label>Or add everyone on a list</label><select id="sqList"><option value="">Choose a list…</option></select></div>' : "") +
            '<div class="sq-pick" id="sqPick"><p class="crm-faint" style="padding:10px">Search to find people. Only people you own (or anyone, if you\'re an admin) can be enrolled.</p></div><p class="crm-faint" id="sqCount"></p>') +
          '<p class="crm-faint">Starts are spread out, up to 25 people a day. People already in a sequence, at a company marked do not contact, or whose email bounced are skipped. ' +
          "Opting out of the newsletter doesn't stop a personal sequence.</p><div id=\"sqResult\"></div>";
        var m = CRM.modal({ title: "Enroll people in a sequence", wide: true, body: body, onClose: function () { resolve(done); },
          actions: [{ label: "Close" }, { label: "Enroll", primary: true, onClick: function (close, w) {
            var ids = Object.keys(picked).filter(function (k) { return picked[k]; });
            if (!ids.length) { CRM.toast("Pick at least one person.", "err"); return false; }
            var program = w.querySelector("[name=program]").value;
            return CRM.api("crm-sequences", { action: "enroll", program: program, contactIds: ids }).then(function (res) {
              if (res.skipped && !Array.isArray(res.skipped)) { CRM.toast(res.skipped, "err"); return false; }
              done += res.enrolled || 0;
              var sk = res.skipped || [], wn = res.warnings || [];
              var out = w.querySelector("#sqResult");
              out.innerHTML = '<div class="sq-banner ' + (res.enrolled ? "green" : "amber") + '"><b>' + (res.enrolled || 0) + " enrolled.</b>" +
                (sk.length ? " " + sk.length + " skipped:<ul class=\"sq-skip\">" + sk.slice(0, 40).map(function (s) { return "<li>" + E(s.name) + " — " + E(s.why) + "</li>"; }).join("") +
                  (sk.length > 40 ? "<li>…and " + (sk.length - 40) + " more</li>" : "") + "</ul>" : "") +
                (wn.length ? " Note:<ul class=\"sq-skip\">" + wn.slice(0, 40).map(function (s) { return "<li>" + E(s.name) + " — " + E(s.why) + "</li>"; }).join("") +
                  (wn.length > 40 ? "<li>…and " + (wn.length - 40) + " more</li>" : "") + "</ul>" : "") + "</div>";
              if (res.enrolled) CRM.toast(res.enrolled + " enrolled");
              picked = {}; var c = w.querySelector("#sqCount"); if (c) c.textContent = "";
              w.querySelectorAll("#sqPick input").forEach(function (i) { i.checked = false; });
              return false;   // keep it open to show who was skipped
            });
          } }] });
        if (preset.length) return;
        var w = m.el, pick = w.querySelector("#sqPick"), count = w.querySelector("#sqCount");
        function updateCount() { var n = Object.keys(picked).filter(function (k) { return picked[k]; }).length; count.textContent = n ? n + " selected" : ""; }
        function showRows(rows) {
          if (!rows.length) { pick.innerHTML = '<p class="crm-faint" style="padding:10px">No matches.</p>'; return; }
          pick.innerHTML = rows.map(function (p) {
            var mine = CRM.isAdmin() || p.owner_id === CRM.me.id;
            var note = !mine ? "owned by " + CRM.teamName(p.owner_id) : p.sequence_status === "active" || p.sequence_status === "paused" ? "already in a sequence" : "";
            return '<label><input type="checkbox" data-id="' + E(p.id) + '"' + (picked[p.id] ? " checked" : "") + (!mine ? " disabled" : "") + "><span><b>" + E(p.full_name) + "</b>" +
              '<span class="sub">' + E([p.title, p.company_name, p.work_email].filter(Boolean).join(" · ")) + (note ? " — " + E(note) : "") + "</span></span></label>";
          }).join("");
          pick.querySelectorAll("input[data-id]").forEach(function (cb) { cb.onchange = function () { picked[cb.getAttribute("data-id")] = cb.checked; updateCount(); }; });
        }
        var find = w.querySelector("#sqFind");
        find.addEventListener("input", CRM.debounce(function () {
          var q = find.value.trim();
          if (q.length < 2) return;
          var pat = "%" + q.replace(/[%_,()]/g, " ") + "%";
          CRM.q(CRM.sb.from("crm_contact_list").select("id,full_name,title,work_email,company_name,owner_id,sequence_status")
            .or("full_name.ilike." + pat + ",work_email.ilike." + pat + ",company_name.ilike." + pat).order("full_name").limit(60))
            .then(showRows, function (e) { pick.innerHTML = '<p class="crm-faint" style="padding:10px">' + E(e.message) + "</p>"; });
        }, 250));
        var listSel = w.querySelector("#sqList");
        if (listSel) {
          CRM.q(CRM.sb.from("crm_lists").select("id,name").order("name")).then(function (ls) {
            listSel.innerHTML += ls.map(function (l) { return '<option value="' + E(l.id) + '">' + E(l.name) + "</option>"; }).join("");
          }).catch(function () { listSel.parentNode.style.display = "none"; });
          listSel.onchange = function () {
            if (!listSel.value) return;
            Promise.resolve(CRM.getListContactIds(listSel.value)).then(function (ids) {
              ids = (ids || []).slice(0, 2000);
              if (!ids.length) { showRows([]); return; }
              var chunks = []; for (var i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
              return Promise.all(chunks.map(function (c) {
                return CRM.q(CRM.sb.from("crm_contact_list").select("id,full_name,title,work_email,company_name,owner_id,sequence_status").in("id", c));
              })).then(function (parts) {
                var rows = [].concat.apply([], parts);
                rows.forEach(function (p) { if (CRM.isAdmin() || p.owner_id === CRM.me.id) picked[p.id] = !(p.sequence_status === "active" || p.sequence_status === "paused"); });
                showRows(rows); updateCount();
              });
            }).catch(function (e) { CRM.toast(e.message, "err"); });
          };
        }
      }).catch(function (e) { CRM.toast(e.message, "err"); resolve(0); });
    });
  }
  CRM.enrollInSequence = function (o) {
    if (Array.isArray(o)) o = { contactIds: o };
    return enrollModal(o || {});
  };

  /* ---------------- one-off email from Gmail ---------------- */
  CRM.composeEmail = function (o) {
    o = o || {};
    return Promise.all([
      myMailbox(),
      o.contactId ? CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name,first_name,work_email,personal_email,company_id").eq("id", o.contactId).limit(1)).then(function (r) { return r[0] || null; }) : Promise.resolve(null)
    ]).then(function (r) {
      var mb = r[0], c = r[1];
      if (!mb || mb.status !== "connected") {
        CRM.modal({ title: "Connect Gmail first", body: "<p>Emails are sent from your own Gmail, so connect it once in Settings. Then this button sends from your address and logs the email here.</p>",
          actions: [{ label: "Not now" }, { label: "Go to Settings", primary: true, onClick: function () { CRM.go("settings"); } }] });
        return null;
      }
      var to = o.to || (c && (c.work_email || c.personal_email)) || "";
      return new Promise(function (resolve) {
        var sent = null;
        CRM.modal({ title: "Email" + (c ? " " + c.full_name : ""), wide: true, onClose: function () { resolve(sent); },
          body: '<p class="crm-faint">From ' + E(mb.address) + ". Sent as a plain, personal email (no tracking) and logged on the timeline.</p>" +
            '<div class="crm-field"><label>To</label><input type="email" name="to" value="' + E(to) + '"></div>' +
            '<div class="crm-field"><label>Subject</label><input type="text" name="subject" maxlength="300" value="' + E(o.subject || "") + '"></div>' +
            '<div class="crm-field"><label>Message</label><textarea name="body" rows="12">' + E(o.body != null ? o.body : (c && c.first_name ? "Hi " + c.first_name + ",\n\n" : "")) + "</textarea></div>",
          actions: [{ label: "Cancel" }, { label: "Send", primary: true, onClick: function (close, w) {
            var f = CRM.formData(w);
            if (!f.to || !f.subject || !f.body) { CRM.toast("Fill in the address, subject and message.", "err"); return false; }
            return CRM.api("crm-send-email", { contactId: c ? c.id : null, to: f.to, subject: f.subject, body: f.body, threadId: o.threadId || null }).then(function (res) {
              if (res.skipped) { CRM.toast(res.skipped, "err"); return false; }
              sent = res; CRM.toast("Sent from " + mb.address);
              CRM.emit("email:sent", { contactId: c ? c.id : null, result: res });
              CRM.emit("touch:added", { contact_id: c ? c.id : null, company_id: c ? c.company_id : null, touch_type: "email" });
              close(); return false;
            });
          } }] });
      });
    });
  };

  /* ---------------- Settings: Gmail + Calendar ---------------- */
  CRM.renderMailboxSettings = function (el) {
    el.innerHTML = '<div class="crm-loading">Loading…</div>';
    var q = new URLSearchParams(location.search).get("google");
    if (q) {
      var msg = { connected: "Gmail and Calendar are connected.", denied: "Google access wasn't allowed, so nothing was connected.", expired: "That took too long. Please connect again.",
        scopes: "Google didn't grant every permission (send, read mail, read calendar). Please connect again and allow all of them.",
        norefresh: "Google didn't give a lasting sign-in. Please connect again.",
        wrongaccount: "That Google account isn't your Vantage login email. Connect the Gmail you sign in to Vantage with.",
        browser: "Please finish connecting Google in the same browser you started in, then try again." }[q] || "Connecting Google didn't work. Please try again.";
      CRM.toast(msg, q === "connected" ? "" : "err");
      try { history.replaceState(null, "", location.pathname + location.hash); } catch (e) { /* fine */ }
    }
    var today = orgToday();
    return Promise.all([
      CRM.api("crm-google-connect", { action: "status" }).catch(function () { return { configured: false }; }),
      CRM.q(CRM.sb.from("crm_mailboxes").select("*").order("address")).catch(function () { return null; })
    ]).then(function (r) {
      var cfg = r[0] || {}, boxes = r[1];
      if (boxes === null) { el.innerHTML = '<p class="crm-faint">The mail tables aren\'t installed yet (crm-sequences.sql).</p>'; return; }
      var mine = boxes.filter(function (b) { return b.owner_id === CRM.me.id; })[0] || null;
      var ids = boxes.map(function (b) { return b.id; });
      return (ids.length ? CRM.q(CRM.sb.from("crm_send_counts").select("mailbox_id,sent").eq("day", today).in("mailbox_id", ids)) : Promise.resolve([])).catch(function () { return []; }).then(function (counts) {
        var sentBy = {}; counts.forEach(function (c) { sentBy[c.mailbox_id] = c.sent; });
        var cap = (CRM.settings && CRM.settings.gmail_daily_cap) || 50;
        var h = '<div class="sq-mb">';
        if (!cfg.configured) h += '<div class="sq-banner grey">Google isn\'t set up for the firm yet. Once the Google sign-in keys are added to the site, each person connects their own Gmail and Calendar here.</div>';
        if (mine && mine.status !== "disconnected") {
          var tone = mine.status === "connected" ? "green" : "red";
          h += '<div class="row"><div><b>' + E(mine.address || "Google account") + "</b> " + CRM.badge(mine.status === "connected" ? "Connected" : "Needs attention", tone) +
            '<div class="crm-faint">Mail checked ' + E(CRM.ago(mine.last_sync_at)) + " · calendar " + E(CRM.ago(mine.calendar_synced_at)) + "</div>" +
            '<div class="crm-faint">Sent from Gmail today: ' + E(sentBy[mine.id] || 0) + " of " + E(cap) + ". Sequence emails stop at " + E(cap) + " and roll to the next business day; emails you send yourself always go.</div>" +
            (mine.last_error ? '<div class="crm-faint" style="color:#B42318">' + E(mine.last_error) + "</div>" : "") +
            '</div><div class="crm-actions"><button class="crm-btn sm" id="sqSync">Check mail now</button>' +
            (mine.status !== "connected" && cfg.configured ? '<button class="crm-btn sm primary" id="sqConnect">Connect again</button>' : "") +
            '<button class="crm-btn sm danger" id="sqDisc">Disconnect</button></div></div>';
        } else {
          h += '<div class="row"><div>Connect your Google Workspace account so emails go out from your own address, your mail and replies show on timelines, and meetings with people in the CRM are logged from your calendar.</div>' +
            '<div class="crm-actions"><button class="crm-btn primary" id="sqConnect"' + (cfg.configured ? "" : " disabled") + ">Connect Gmail and Calendar</button></div></div>";
        }
        if (CRM.isAdmin()) {
          var others = boxes.filter(function (b) { return b.owner_id !== CRM.me.id; });
          if (others.length) h += '<div class="crm-lbl" style="margin-top:16px">The team</div><div class="crm-tblwrap"><table class="crm-tbl"><thead><tr><th>Person</th><th>Address</th><th>Status</th><th>Mail checked</th><th class="num">Sent today</th></tr></thead><tbody>' +
            others.map(function (b) {
              return "<tr><td>" + E(CRM.teamName(b.owner_id)) + "</td><td>" + E(b.address || "") + "</td><td>" + CRM.badge(b.status === "connected" ? "Connected" : b.status === "error" ? "Needs attention" : "Disconnected", b.status === "connected" ? "green" : b.status === "error" ? "red" : "") +
                "</td><td>" + E(CRM.ago(b.last_sync_at)) + '</td><td class="num">' + E(sentBy[b.id] || 0) + "</td></tr>";
            }).join("") + "</tbody></table></div>";
        }
        h += "</div>";
        el.innerHTML = h;
        // One variable per button: a shared `b` was reassigned to the later (missing) buttons,
        // so Connect's handler ran with b === null and crashed before reaching Google.
        var bConn = el.querySelector("#sqConnect"), bDisc = el.querySelector("#sqDisc"), bSync = el.querySelector("#sqSync");
        if (bConn) bConn.onclick = function () {
          bConn.disabled = true;
          CRM.api("crm-google-connect", { action: "connect" }).then(function (res) {
            if (res.url) { location.href = res.url; return; }
            bConn.disabled = false; CRM.toast(res.skipped || "Google isn't set up yet.", "err");
          }, function (e) { bConn.disabled = false; CRM.toast(e.message, "err"); });
        };
        if (bDisc) bDisc.onclick = function () {
          CRM.confirm("Disconnect " + (mine.address || "your Google account") + "? Approved sequences stop sending for the people you own, and your mail and calendar stop syncing.", "Disconnect", true).then(function (ok) {
            if (!ok) return;
            CRM.api("crm-google-connect", { action: "disconnect" }).then(function () { CRM.toast("Disconnected"); CRM.renderMailboxSettings(el); }, function (e) { CRM.toast(e.message, "err"); });
          });
        };
        if (bSync) bSync.onclick = function () {
          bSync.disabled = true; bSync.textContent = "Checking…";
          CRM.token().then(function (tok) {
            return fetch("/.netlify/functions/run-job", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job: "crm-mail-sync", token: tok }) });
          }).then(function (res) { return res.json().catch(function () { return {}; }); }).then(function (j) {
            var mineRes = (j.mailboxes || []).filter(function (x) { return x.mailbox === mine.address; })[0];
            CRM.toast(j.skipped ? j.skipped : mineRes ? (mineRes.error ? "Couldn't check: " + mineRes.error : mineRes.logged + " new email" + (mineRes.logged === 1 ? "" : "s") + " logged" + (mineRes.replies ? ", " + mineRes.replies + " repl" + (mineRes.replies === 1 ? "y" : "ies") : "")) : "Checked");
            CRM.renderMailboxSettings(el);
          }, function (e) { bSync.disabled = false; bSync.textContent = "Check mail now"; CRM.toast(e.message, "err"); });
        };
      });
    }).catch(function (e) { el.innerHTML = '<p class="crm-faint">' + E(e.message) + "</p>"; });
  };
})();
