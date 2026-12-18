/* Vantage CRM — Today: the morning list (tasks, warm replies, sequence steps
 * waiting for approval, deal tasks, what's coming up), plus the shared task form.
 *
 * Exports: CRM.openTaskForm(prefill), CRM.completeTask(id), CRM.snoozeTask(id, date),
 * CRM.linkPicker(el, opts) (company/person typeahead).
 * Sequence steps go through the existing bd-queue-act function, exactly like the
 * BD Command Center: POST {token, id, action} with action save | send | done | skip
 * | send_all. Nothing on this page sends an email without a click.
 */
(function () {
  "use strict";

  var KINDS = [
    { v: "todo", label: "To-do", ic: "✓" },
    { v: "call", label: "Call", ic: "☎" },
    { v: "email", label: "Email", ic: "✉" },
    { v: "linkedin", label: "LinkedIn", ic: "in" },
    { v: "mail", label: "Letter", ic: "✎" },
    { v: "meeting", label: "Meeting", ic: "◷" },
    { v: "follow_up", label: "Follow-up", ic: "↻" }
  ];
  var PRIORITIES = [{ v: "high", label: "High" }, { v: "normal", label: "Normal" }, { v: "low", label: "Low" }];
  var PRI_RANK = { high: 0, normal: 1, low: 2 };
  var CALL_OUTCOMES = ["Talked", "Left voicemail", "No answer", "Meeting booked", "Not interested", "Wrong number"];

  function kindOf(v) { return KINDS.filter(function (k) { return k.v === v; })[0] || KINDS[0]; }

  /* ---------------- pure helpers (tested in tools/crm-pipelines.test.js) ---------------- */
  // priority first (high, normal, low), then due date, then title
  function sortTasks(list) {
    return list.slice().sort(function (a, b) {
      var p = (PRI_RANK[a.priority] == null ? 1 : PRI_RANK[a.priority]) - (PRI_RANK[b.priority] == null ? 1 : PRI_RANK[b.priority]);
      if (p) return p;
      var da = a.due_date || "9999", db = b.due_date || "9999";
      if (da !== db) return da < db ? -1 : 1;
      return String(a.title || "").localeCompare(String(b.title || ""));
    });
  }
  // split open tasks into "due now" (overdue + today) and "coming up" (next 7 days)
  function splitTasks(list, today, addDays) {
    var horizon = addDays(today, 7), now = [], soon = [];
    list.forEach(function (t) {
      if (t.done || !t.due_date) return;
      var d = String(t.due_date).slice(0, 10);
      if (d <= today) now.push(t); else if (d <= horizon) soon.push(t);
    });
    return { now: sortTasks(now), soon: soon.sort(function (a, b) { return a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0; }) };
  }
  // the date "next week" snoozes to: the coming Monday
  function nextMonday(today) {
    var d = new Date(today + "T12:00:00"), add = (8 - d.getDay()) % 7 || 7;
    d.setDate(d.getDate() + add);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  CRM._today = { sortTasks: sortTasks, splitTasks: splitTasks, nextMonday: nextMonday };

  /* ---------------- styles ---------------- */
  function css() {
    if (document.getElementById("tdCss")) return;
    var s = document.createElement("style"); s.id = "tdCss";
    s.textContent =
      ".td-wrap{max-width:860px;margin:0 auto}" +
      ".td-sec{margin-bottom:16px}" +
      ".td-sec>h2{font:700 12px Hanken Grotesk;text-transform:uppercase;letter-spacing:.09em;color:var(--ink-faint);margin:0 0 8px;display:flex;justify-content:space-between;align-items:center;gap:8px}" +
      ".td-list{background:var(--paper);border:1px solid var(--line);border-radius:14px;overflow:hidden}" +
      ".td-row{display:flex;gap:10px;align-items:flex-start;padding:11px 14px;border-bottom:1px solid var(--line)}" +
      ".td-row:last-child{border-bottom:0}" +
      ".td-row.busy{opacity:.5;pointer-events:none}" +
      ".td-tick{width:22px;height:22px;border:1.5px solid var(--line-2);border-radius:50%;background:var(--paper);cursor:pointer;flex:none;margin-top:1px;display:flex;align-items:center;justify-content:center;font-size:12px;color:transparent;padding:0}" +
      ".td-tick:hover{border-color:var(--accent);color:var(--accent)}" +
      ".td-ic{width:26px;height:26px;border-radius:50%;background:#EEF0F3;flex:none;display:flex;align-items:center;justify-content:center;font:700 11px Hanken Grotesk;color:var(--ink-soft)}" +
      ".td-main{flex:1 1 auto;min-width:0}" +
      ".td-t{font-size:14px;font-weight:600;line-height:1.35;word-wrap:break-word}" +
      ".td-m{font-size:12.5px;color:var(--ink-faint);margin-top:2px}" +
      ".td-m a{color:var(--ink-soft);text-decoration:none;font-weight:600}.td-m a:hover{color:var(--accent)}" +
      ".td-m .od{color:#B42318;font-weight:600}" +
      ".td-acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;align-items:center}" +
      ".td-prev{font-size:13px;color:var(--ink-soft);margin-top:6px;white-space:pre-wrap;background:var(--paper-2);border:1px solid var(--line);border-radius:9px;padding:8px 10px;max-height:150px;overflow:hidden}" +
      ".td-prev b{display:block;color:var(--ink);margin-bottom:4px}" +
      ".td-err{font-size:12px;color:#B42318;margin-top:4px}" +
      ".td-note{font-size:12.5px;color:var(--ink-faint);margin:-4px 0 12px}" +
      ".td-ta{position:relative}" +
      ".td-ta-res{position:absolute;left:0;right:0;top:calc(100% + 4px);background:var(--paper);border:1px solid var(--line-2);border-radius:10px;box-shadow:0 8px 24px rgba(20,23,28,.12);z-index:10;max-height:240px;overflow:auto;display:none}" +
      ".td-ta-res.show{display:block}" +
      ".td-ta-res button{display:block;width:100%;text-align:left;border:0;background:none;padding:8px 10px;font:500 13px Hanken Grotesk;cursor:pointer}" +
      ".td-ta-res button:hover{background:var(--paper-2)}" +
      ".td-ta-res span{color:var(--ink-faint);font-size:12px;margin-left:6px}" +
      ".td-chip{display:inline-flex;gap:6px;align-items:center;background:var(--paper-2);border:1px solid var(--line-2);border-radius:999px;padding:4px 10px;font-size:13px}" +
      ".td-chip button{border:0;background:none;cursor:pointer;color:var(--ink-faint);font-size:15px;line-height:1}" +
      "@media(max-width:760px){.td-row{padding:11px 12px}.td-acts .crm-btn{flex:1 1 auto;justify-content:center}}";
    document.head.appendChild(s);
  }

  /* ---------------- task actions (exported) ---------------- */
  CRM.completeTask = function (id) {
    return CRM.q(CRM.sb.from("crm_tasks").update({ done: true }).eq("id", id).select().single())
      .then(function (r) { CRM.emit("task:changed", r); return r; });
  };
  CRM.snoozeTask = function (id, date) {
    return CRM.q(CRM.sb.from("crm_tasks").update({ due_date: date }).eq("id", id).select().single())
      .then(function (r) { CRM.emit("task:changed", r); return r; });
  };

  // Company / person typeahead inside a form. opts: {companiesOnly, company_id, contact_id,
  // label, onPick(sel)}. sel = {company_id, contact_id, label}. Returns {get()}.
  CRM.linkPicker = function (box, opts) {
    css();
    opts = opts || {};
    var sel = { company_id: opts.company_id || null, contact_id: opts.contact_id || null, label: opts.label || "" };
    function draw() {
      if (sel.company_id || sel.contact_id) {
        box.innerHTML = '<span class="td-chip">' + CRM.esc(sel.label || "Linked") + ' <button type="button" aria-label="Remove link">&times;</button></span>';
        box.querySelector("button").onclick = function () { sel = { company_id: null, contact_id: null, label: "" }; draw(); if (opts.onPick) opts.onPick(sel); };
        return;
      }
      box.innerHTML = '<div class="td-ta"><input type="text" autocomplete="off" placeholder="' + (opts.companiesOnly ? "Search companies" : "Search companies or people") + '"><div class="td-ta-res"></div></div>';
      var inp = box.querySelector("input"), res = box.querySelector(".td-ta-res");
      var run = CRM.debounce(function () {
        var s = inp.value.trim();
        if (s.length < 2) { res.classList.remove("show"); return; }
        var pat = "%" + s.replace(/[%_,()]/g, " ") + "%";
        Promise.all([
          CRM.q(CRM.sb.from("prospect_companies").select("id,name").ilike("name", pat).order("name").limit(6)),
          opts.companiesOnly ? Promise.resolve([]) :
            CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name,company_id,company:prospect_companies(name)").ilike("full_name", pat).limit(6))
        ]).then(function (r) {
          var items = [];
          r[0].forEach(function (c) { items.push({ company_id: c.id, contact_id: null, label: c.name, sub: "Company" }); });
          r[1].forEach(function (p) { items.push({ company_id: p.company_id, contact_id: p.id, label: p.full_name + (p.company && p.company.name ? " · " + p.company.name : ""), sub: "Person" }); });
          res.innerHTML = items.length ? items.map(function (it, i) { return '<button type="button" data-i="' + i + '">' + CRM.esc(it.label) + "<span>" + it.sub + "</span></button>"; }).join("")
            : '<div class="crm-faint" style="padding:8px 10px">No matches</div>';
          res.classList.add("show");
          res.querySelectorAll("button").forEach(function (b) {
            b.onclick = function () { var it = items[+b.getAttribute("data-i")]; sel = { company_id: it.company_id, contact_id: it.contact_id, label: it.label }; draw(); if (opts.onPick) opts.onPick(sel); };
          });
        }).catch(function () { res.classList.remove("show"); });
      }, 220);
      inp.addEventListener("input", run);
    }
    draw();
    return { get: function () { return sel; } };
  };

  // The one task form. prefill may carry id (edit), company_id, contact_id,
  // opportunity_id, deal_id, title, kind, due_date, owner_id, priority, notes, link_label.
  CRM.openTaskForm = function (prefill) {
    css();
    var p = Object.assign({}, prefill || {});
    var editing = !!p.id;
    var body =
      '<div class="crm-field"><label>What needs doing</label><input type="text" name="title" maxlength="300" value="' + CRM.esc(p.title || "") + '" placeholder="Call Jane about the renewal"></div>' +
      '<div class="crm-grid2">' +
      '<div class="crm-field"><label>Type</label><select name="kind">' + KINDS.map(function (k) { return '<option value="' + k.v + '"' + ((p.kind || "todo") === k.v ? " selected" : "") + ">" + k.label + "</option>"; }).join("") + "</select></div>" +
      '<div class="crm-field"><label>Due</label><input type="date" name="due_date" value="' + CRM.esc(p.due_date || CRM.today()) + '"></div>' +
      '<div class="crm-field"><label>Priority</label><select name="priority">' + PRIORITIES.map(function (k) { return '<option value="' + k.v + '"' + ((p.priority || "normal") === k.v ? " selected" : "") + ">" + k.label + "</option>"; }).join("") + "</select></div>" +
      '<div class="crm-field"><label>Whose list</label><select name="owner_id">' + CRM.ownerOptions(p.owner_id || CRM.me.id) + "</select></div>" +
      "</div>" +
      '<div class="crm-field"><label>Company or person</label><div class="td-link"></div></div>' +
      '<div class="crm-field"><label>Notes</label><textarea name="notes" maxlength="4000">' + CRM.esc(p.notes || "") + "</textarea></div>";
    var picker;
    var m = CRM.modal({
      title: editing ? "Edit task" : "Add task", body: body,
      actions: [{ label: "Cancel" }, { label: editing ? "Save" : "Add task", primary: true, onClick: function (close, el) {
        var f = CRM.formData(el.querySelector(".crm-modal-b"));
        if (!f.title || !String(f.title).trim()) { CRM.toast("Give the task a name.", "err"); return false; }
        var link = picker.get();
        var row = {
          title: String(f.title).trim(), kind: f.kind || "todo", due_date: f.due_date || null, priority: f.priority || "normal",
          owner_id: f.owner_id || CRM.me.id, notes: f.notes, company_id: link.company_id || null, contact_id: link.contact_id || null
        };
        if (!editing) {
          if (p.opportunity_id) row.opportunity_id = p.opportunity_id;
          if (p.deal_id) row.deal_id = p.deal_id;
        }
        var q = editing ? CRM.sb.from("crm_tasks").update(row).eq("id", p.id).select().single() : CRM.sb.from("crm_tasks").insert(row).select().single();
        return CRM.q(q).then(function (r) { CRM.toast(editing ? "Task saved." : "Task added."); CRM.emit("task:changed", r); });
      } }]
    });
    var box = m.el.querySelector(".td-link");
    var lb = p.link_label || "";
    picker = CRM.linkPicker(box, { company_id: p.company_id, contact_id: p.contact_id, label: lb || (p.company_id || p.contact_id ? "Linked record" : "") });
    // fill in the linked record's name when the caller only passed ids
    if (!lb && (p.contact_id || p.company_id)) {
      var lookup = p.contact_id
        ? CRM.q(CRM.sb.from("prospect_contacts").select("full_name,company:prospect_companies(name)").eq("id", p.contact_id).single()).then(function (r) { return r.full_name + (r.company && r.company.name ? " · " + r.company.name : ""); })
        : CRM.q(CRM.sb.from("prospect_companies").select("name").eq("id", p.company_id).single()).then(function (r) { return r.name; });
      lookup.then(function (name) {
        var cur = picker.get();
        if (cur.company_id === (p.company_id || null) && cur.contact_id === (p.contact_id || null)) {
          picker = CRM.linkPicker(box, { company_id: p.company_id, contact_id: p.contact_id, label: name });
        }
      }).catch(function () { /* keep the generic label */ });
    }
    return m;
  };

  /* ---------------- the page ---------------- */
  var S = { scope: "mine" };

  function settle(p) { return Promise.resolve(p).then(function (v) { return { ok: true, v: v }; }, function (e) { return { ok: false, e: e }; }); }

  function load() {
    var me = CRM.me.id, today = CRM.today(), mine = !(CRM.isAdmin() && S.scope === "all");
    var since14 = new Date(Date.now() - 14 * 86400000).toISOString();
    var since7 = new Date(Date.now() - 7 * 86400000).toISOString();

    var tq = CRM.sb.from("crm_tasks")
      .select("id,title,kind,priority,due_date,done,notes,owner_id,company_id,contact_id,opportunity_id,deal_id,source," +
        "company:prospect_companies(id,name),contact:prospect_contacts(id,full_name,company_id,mobile_phone,direct_phone)")
      .eq("done", false).not("due_date", "is", null).lte("due_date", CRM.addDays(today, 7))
      .order("due_date", { ascending: true }).limit(500);
    if (mine) tq = tq.eq("owner_id", me);

    var eq = CRM.sb.from("prospect_enrollments")
      .select("id,status,warm,warm_reason,warm_at,updated_at,contact:prospect_contacts(id,full_name,title,owner_id),company:prospect_companies(id,name,owner_id)")
      .or("warm.eq.true,status.in.(responded,meeting)").gte("updated_at", since14)
      .order("updated_at", { ascending: false }).limit(100);

    var sq = CRM.sb.from("prospect_signals")
      .select("id,title,url,source,created_at,company:prospect_companies(id,name,owner_id)")
      .eq("status", "new").gte("created_at", since7).order("created_at", { ascending: false }).limit(60);

    var qq = CRM.sb.from("bd_queue").select("*").eq("status", "pending").lte("due_date", today)
      .order("due_date", { ascending: true }).limit(200);

    var dq = null;
    if (CRM.canSeeMoney()) {
      dq = CRM.sb.from("deal_tasks").select("id,title,due_date,priority,done,owner_id,deal_id,deal:deals(id,client_name)")
        .eq("done", false).not("due_date", "is", null).lte("due_date", CRM.addDays(today, 2)).order("due_date", { ascending: true }).limit(100);
      if (mine) dq = dq.eq("owner_id", me);
    }

    return Promise.all([settle(CRM.q(tq)), settle(CRM.q(eq)), settle(CRM.q(sq)), settle(CRM.q(qq)), dq ? settle(CRM.q(dq)) : Promise.resolve({ ok: true, v: [] })])
      .then(function (r) {
        if (!r[0].ok) throw r[0].e;   // tasks are the page; everything else degrades quietly
        var data = {
          tasks: r[0].v || [],
          warm: (r[1].ok ? r[1].v : []) || [],
          signals: (r[2].ok ? r[2].v : []) || [],
          queue: (r[3].ok ? r[3].v : []) || [],
          dealTasks: (r[4].ok ? r[4].v : []) || [],
          queueErr: r[3].ok ? null : r[3].e
        };
        if (mine) {
          data.warm = data.warm.filter(function (e) {
            var o = (e.contact && e.contact.owner_id) || (e.company && e.company.owner_id);
            return !o || o === me;
          });
          data.signals = data.signals.filter(function (s) { return s.company && s.company.owner_id === me; });
        }
        // who each sequence step is for (owner, LinkedIn, phone, company)
        var ids = data.queue.map(function (q) { return q.prospect_contact_id; }).filter(Boolean);
        ids = ids.filter(function (x, i) { return ids.indexOf(x) === i; });
        if (!ids.length) return data;
        return settle(CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name,owner_id,company_id,linkedin_url,mobile_phone,direct_phone").in("id", ids.slice(0, 300))))
          .then(function (cr) {
            var map = {}; (cr.ok ? cr.v : []).forEach(function (c) { map[c.id] = c; });
            data.queue.forEach(function (q) { q._c = map[q.prospect_contact_id] || null; });
            // "Mine": steps for people I own, plus steps nobody owns
            if (mine) data.queue = data.queue.filter(function (q) { return !q._c || !q._c.owner_id || q._c.owner_id === me; });
            return data;
          });
      });
  }

  function greeting() {
    var h = new Date().getHours();
    var first = String((CRM.me && (CRM.me.full_name || CRM.me.email)) || "").split(/[\s@]/)[0];
    return (h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening") + (first ? ", " + first : "");
  }

  function linkHtml(t) {
    var bits = [];
    if (t.contact && t.contact.id) bits.push('<a href="#person/' + CRM.esc(t.contact.id) + '">' + CRM.esc(t.contact.full_name) + "</a>");
    if (t.company && t.company.id) bits.push('<a href="#company/' + CRM.esc(t.company.id) + '">' + CRM.esc(t.company.name) + "</a>");
    return bits.join(" · ");
  }
  function dueHtml(d) {
    if (!d) return "";
    var today = CRM.today();
    if (d < today) return '<span class="od">Overdue · ' + CRM.esc(CRM.fmtDate(d)) + "</span>";
    if (d === today) return "Today";
    if (d === CRM.addDays(today, 1)) return "Tomorrow";
    return CRM.esc(CRM.fmtDate(d));
  }
  function phoneOf(c) { return c ? (c.direct_phone || c.mobile_phone || null) : null; }
  function telLink(phone) { return CRM.esc(CRM.safeUrl("tel:" + String(phone).replace(/[^\d+]/g, ""))); }

  function taskRow(t, showOwner) {
    var k = kindOf(t.kind), phone = phoneOf(t.contact);
    var meta = [dueHtml(t.due_date), linkHtml(t)];
    if (t.priority === "high") meta.unshift('<span class="od">High</span>');
    if (showOwner && t.owner_id !== CRM.me.id) meta.push(CRM.esc(CRM.teamName(t.owner_id)));
    var acts = "";
    if (t.kind === "call") {
      if (phone) acts += '<a class="crm-btn sm" href="' + telLink(phone) + '">Call ' + CRM.esc(phone) + "</a>";
      acts += '<button class="crm-btn sm" data-a="outcome">How did it go?</button>';
    }
    acts += '<button class="crm-btn sm" data-a="snooze">Snooze</button><button class="crm-btn sm ghost" data-a="edit">Edit</button>';
    return '<div class="td-row" data-task="' + CRM.esc(t.id) + '">' +
      '<button class="td-tick" data-a="done" title="Mark done" aria-label="Mark done">✓</button>' +
      '<div class="td-ic" title="' + CRM.esc(k.label) + '">' + k.ic + "</div>" +
      '<div class="td-main"><div class="td-t">' + CRM.esc(t.title) + '</div><div class="td-m">' + meta.filter(Boolean).join(" · ") + "</div>" +
      (t.notes ? '<div class="td-m">' + CRM.esc(String(t.notes).slice(0, 200)) + "</div>" : "") +
      '<div class="td-acts">' + acts + "</div></div></div>";
  }

  function warmRow(e) {
    var st = e.status === "meeting" ? CRM.badge("Meeting", "green") : e.status === "responded" ? CRM.badge("Replied", "blue") : CRM.badge("Warm", "amber");
    var who = e.contact ? '<a href="#person/' + CRM.esc(e.contact.id) + '">' + CRM.esc(e.contact.full_name) + "</a>" : "";
    var co = e.company ? '<a href="#company/' + CRM.esc(e.company.id) + '">' + CRM.esc(e.company.name) + "</a>" : "";
    return '<div class="td-row"><div class="td-ic">★</div><div class="td-main"><div class="td-t">' + (who || co || "Someone") + " " + st + "</div>" +
      '<div class="td-m">' + [who ? co : "", e.warm_reason ? CRM.esc(e.warm_reason) : "", CRM.esc(CRM.ago(e.warm_at || e.updated_at))].filter(Boolean).join(" · ") + "</div></div></div>";
  }
  function signalRow(s) {
    return '<div class="td-row"><div class="td-ic">N</div><div class="td-main"><div class="td-t"><a href="' + CRM.esc(CRM.safeUrl(s.url)) + '" target="_blank" rel="noopener" style="color:inherit">' + CRM.esc(s.title) + "</a></div>" +
      '<div class="td-m">' + (s.company ? '<a href="#company/' + CRM.esc(s.company.id) + '">' + CRM.esc(s.company.name) + "</a> · " : "") + "News · " + CRM.esc(CRM.ago(s.created_at)) + "</div></div></div>";
  }

  var QTYPE = { email: { label: "Email", ic: "✉" }, call: { label: "Call", ic: "☎" }, mail: { label: "Letter", ic: "✎" }, linkedin: { label: "LinkedIn", ic: "in" } };
  function queueRow(q) {
    var t = QTYPE[q.touch_type] || { label: q.touch_type, ic: "•" };
    var c = q._c || {};
    var who = c.id ? '<a href="#person/' + CRM.esc(c.id) + '">' + CRM.esc(q.contact_name || c.full_name) + "</a>" : CRM.esc(q.contact_name || "");
    var co = c.company_id ? '<a href="#company/' + CRM.esc(c.company_id) + '">' + CRM.esc(q.company_name || "Company") + "</a>" : CRM.esc(q.company_name || "");
    var meta = [CRM.esc(t.label + (q.step_label ? ": " + q.step_label : "")), [who, co].filter(Boolean).join(" · "),
      q.due_date < CRM.today() ? '<span class="od">Due ' + CRM.esc(CRM.fmtDate(q.due_date)) + "</span>" : ""];
    var prev = "", acts = "", body = String(q.body || "");
    if (q.touch_type === "email") {
      prev = '<div class="td-prev"><b>' + CRM.esc(q.subject || "(no subject)") + "</b>" + CRM.esc(body.slice(0, 320)) + (body.length > 320 ? "…" : "") + "</div>";
      acts = '<button class="crm-btn sm primary" data-q="send">Approve &amp; send</button><button class="crm-btn sm" data-q="edit">Edit</button><button class="crm-btn sm ghost" data-q="skip">Skip</button>';
    } else if (q.touch_type === "call") {
      var phone = q.phone || phoneOf(c);
      prev = body ? '<div class="td-prev">' + CRM.esc(body.slice(0, 500)) + "</div>" : "";
      acts = (phone ? '<a class="crm-btn sm" href="' + telLink(phone) + '">Call ' + CRM.esc(phone) + "</a>" : '<span class="crm-faint">No phone number on file</span>') +
        '<button class="crm-btn sm primary" data-q="call">Log the call</button><button class="crm-btn sm ghost" data-q="skip">Skip</button>';
    } else if (q.touch_type === "mail") {
      prev = body ? '<div class="td-prev">' + CRM.esc(body.slice(0, 400)) + "</div>" : "";
      acts = '<button class="crm-btn sm primary" data-q="done">Mark printed and sent</button><button class="crm-btn sm ghost" data-q="skip">Skip</button>';
    } else if (q.touch_type === "linkedin") {
      prev = body ? '<div class="td-prev">' + CRM.esc(body.slice(0, 400)) + "</div>" : "";
      acts = (c.linkedin_url ? '<a class="crm-btn sm" target="_blank" rel="noopener" href="' + CRM.esc(CRM.safeUrl(c.linkedin_url)) + '">Open LinkedIn</a>' : '<span class="crm-faint">No LinkedIn link on file</span>') +
        '<button class="crm-btn sm primary" data-q="done">Done</button><button class="crm-btn sm ghost" data-q="skip">Skip</button>';
    } else {
      acts = '<button class="crm-btn sm primary" data-q="done">Done</button><button class="crm-btn sm ghost" data-q="skip">Skip</button>';
    }
    return '<div class="td-row" data-queue="' + CRM.esc(q.id) + '"><div class="td-ic">' + t.ic + '</div><div class="td-main">' +
      '<div class="td-t">' + CRM.esc(q.contact_name || q.company_name || t.label) + "</div>" +
      '<div class="td-m">' + meta.filter(Boolean).join(" · ") + "</div>" + prev +
      (q.error ? '<div class="td-err">' + CRM.esc(q.error) + "</div>" : "") +
      '<div class="td-acts">' + acts + "</div></div></div>";
  }
  function dealTaskRow(t) {
    return '<div class="td-row"><div class="td-ic">$</div><div class="td-main"><div class="td-t">' + CRM.esc(t.title) + "</div>" +
      '<div class="td-m">' + [t.priority === "high" ? '<span class="od">High</span>' : "", dueHtml(t.due_date),
        t.deal ? '<a href="deals.html?deal=' + encodeURIComponent(t.deal.id) + '">' + CRM.esc(t.deal.client_name || "Deal") + "</a>" : ""].filter(Boolean).join(" · ") + "</div></div></div>";
  }

  function section(title, rows, extra) {
    if (!rows.length) return "";
    return '<div class="td-sec"><h2><span>' + title + " · " + rows.length + "</span>" + (extra || "") + '</h2><div class="td-list">' + rows.join("") + "</div></div>";
  }

  /* ---------- bd-queue-act, the same way the BD Command Center calls it ---------- */
  function queueAct(id, action, extra) {
    return CRM.token().then(function (t) {
      if (!t) throw new Error("You're signed out. Sign in again and retry.");
      return fetch("/.netlify/functions/bd-queue-act", { method: "POST", body: JSON.stringify(Object.assign({ token: t, id: id, action: action }, extra || {})) });
    }).then(function (res) {
      return res.text().then(function (txt) {
        var j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) { /* not json */ }
        if (!res.ok) throw new Error((j && j.error) || (res.status === 401 ? "You're signed out. Sign in again and retry." : "Request failed (" + res.status + ")"));
        if (j && j.error) throw new Error(j.error);
        return j || {};
      });
    });
  }
  function approveAll(count, done) {
    CRM.confirm("Send every drafted sequence email now? " + count + " " + (count === 1 ? "is" : "are") + " waiting on this list (the send covers the whole team's drafted sequence emails). Notes on the news and other one-off emails stay here for you to read one at a time.", "Send them").then(function (yes) {
      if (!yes) { done(); return; }
      var started = null, tried = [], sent = 0, failures = 0;
      CRM.toast("Sending…");
      (function pass() {
        queueAct(null, "send_all", { started: started, tried: tried }).then(function (d) {
          if (d.started) started = d.started;
          sent += d.sent || 0;
          (d.failed || []).forEach(function (f) { failures++; tried.push(f.id); });
          if (d.remaining > 0) return pass();
          CRM.toast(sent + " sent" + (failures ? ", " + failures + " failed (the reason is shown on each one)" : "") + ".", failures ? "err" : "");
          done();
        }).catch(function (e) { CRM.toast(e.message, "err"); done(); });
      })();
    });
  }

  function callOutcomeModal(title, onSave) {
    CRM.modal({
      title: title,
      body: '<div class="crm-field"><label>How did it go?</label><select name="outcome">' + CALL_OUTCOMES.map(function (o) { return "<option>" + CRM.esc(o) + "</option>"; }).join("") + "</select></div>" +
        '<div class="crm-field"><label>Notes</label><textarea name="notes" placeholder="What did you learn? Any next step?"></textarea></div>',
      actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, el) { return onSave(CRM.formData(el.querySelector(".crm-modal-b"))); } }]
    });
  }

  function snoozeModal(t) {
    var today = CRM.today();
    var m = CRM.modal({
      title: "Snooze until",
      body: '<div class="crm-actions" style="margin-bottom:12px"><button class="crm-btn" type="button" data-d="' + CRM.addDays(today, 1) + '">Tomorrow</button><button class="crm-btn" type="button" data-d="' + nextMonday(today) + '">Next week</button></div>' +
        '<div class="crm-field"><label>Or pick a date</label><input type="date" name="d" min="' + today + '" value="' + CRM.addDays(today, 3) + '"></div>',
      actions: [{ label: "Cancel" }, { label: "Snooze", primary: true, onClick: function (close, el) {
        var d = el.querySelector("[name=d]").value;
        if (!d) { CRM.toast("Pick a date.", "err"); return false; }
        return CRM.snoozeTask(t.id, d).then(function () { CRM.toast("Snoozed to " + CRM.fmtDate(d) + "."); });
      } }]
    });
    m.el.querySelectorAll("[data-d]").forEach(function (b) {
      b.onclick = function () {
        var d = b.getAttribute("data-d");
        b.disabled = true;
        CRM.snoozeTask(t.id, d).then(function () { CRM.toast("Snoozed to " + CRM.fmtDate(d) + "."); m.close(); }, function (e) { b.disabled = false; CRM.toast(e.message, "err"); });
      };
    });
  }

  function editQueueModal(q, after) {
    CRM.modal({
      title: "Edit email to " + (q.contact_name || "contact"), wide: true,
      body: '<div class="crm-field"><label>Subject</label><input type="text" name="subject" value="' + CRM.esc(q.subject || "") + '"></div>' +
        '<div class="crm-field"><label>Message</label><textarea name="body" style="min-height:260px">' + CRM.esc(q.body || "") + "</textarea></div>",
      actions: [{ label: "Cancel" }, { label: "Save", onClick: function (close, el) {
        var f = CRM.formData(el.querySelector(".crm-modal-b"));
        return queueAct(q.id, "save", { subject: f.subject || "", body: f.body || "" }).then(function () { CRM.toast("Saved."); after(); });
      } }, { label: "Save and send", primary: true, onClick: function (close, el) {
        var f = CRM.formData(el.querySelector(".crm-modal-b"));
        return queueAct(q.id, "save", { subject: f.subject || "", body: f.body || "" })
          .then(function () { return queueAct(q.id, "send"); })
          .then(function () { CRM.toast("Sent."); after(); }, function (e) { after(); throw e; });
      } }]
    });
  }

  var current = null;   // {el} of the Today page on screen

  function draw(el, data) {
    css();
    var split = splitTasks(data.tasks, CRM.today(), CRM.addDays);
    var showOwner = CRM.isAdmin() && S.scope === "all";
    var emails = data.queue.filter(function (q) { return q.touch_type === "email" && q.source === "cadence"; }).length;
    var counts = [];
    if (split.now.length) counts.push(split.now.length + " task" + (split.now.length === 1 ? "" : "s") + " due");
    if (data.queue.length) counts.push(data.queue.length + " sequence step" + (data.queue.length === 1 ? "" : "s") + " waiting");
    var warmN = data.warm.length + data.signals.length;
    if (warmN) counts.push(warmN + " warm");

    var h = '<div class="td-wrap"><div class="crm-head"><div><h1>' + CRM.esc(greeting()) + '</h1><div class="sub">' +
      CRM.esc(new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })) + (counts.length ? " · " + counts.join(" · ") : "") + "</div></div>" +
      '<div class="crm-actions">' + (CRM.isAdmin() ? '<span class="td-scope"></span>' : "") + '<button class="crm-btn primary" data-act="add">+ Add task</button></div></div>';

    var body = "";
    body += section("Overdue and due today", split.now.map(function (t) { return taskRow(t, showOwner); }));
    body += section("Replies and warm leads", data.warm.map(warmRow).concat(data.signals.map(signalRow)));
    body += section("Sequence steps waiting for you", data.queue.map(queueRow),
      emails ? '<button class="crm-btn sm" data-act="approveall">Approve all emails</button>' : "");
    if (data.queueErr && !data.queue.length) body += '<p class="td-note">Sequence steps couldn\'t be loaded right now.</p>';
    if (CRM.canSeeMoney()) body += section("Deal tasks due", data.dealTasks.map(dealTaskRow));
    body += section("Coming up this week", split.soon.map(function (t) { return taskRow(t, showOwner); }));
    if (!body) body = CRM.empty("You're all caught up. Nothing is due and nothing is waiting.");
    el.innerHTML = h + body + "</div>";

    if (CRM.isAdmin()) CRM.seg(el.querySelector(".td-scope"), [{ v: "mine", label: "Mine" }, { v: "all", label: "Everyone" }], S.scope, function (v) { S.scope = v; reload(); });
    el.querySelectorAll('[data-act="add"]').forEach(function (b) { b.onclick = function () { CRM.openTaskForm({}); }; });
    var ab = el.querySelector('[data-act="approveall"]');
    if (ab) ab.onclick = function () { ab.disabled = true; approveAll(emails, function () { ab.disabled = false; reload(); }); };

    var byId = {}; data.tasks.forEach(function (t) { byId[t.id] = t; });
    el.querySelectorAll("[data-task]").forEach(function (row) {
      var t = byId[row.getAttribute("data-task")];
      row.querySelectorAll("[data-a]").forEach(function (b) {
        b.onclick = function () {
          var a = b.getAttribute("data-a");
          if (a === "done") {
            row.classList.add("busy");
            CRM.completeTask(t.id).then(function () { CRM.toast("Done."); }, function (e) { row.classList.remove("busy"); CRM.toast(e.message, "err"); });
          } else if (a === "snooze") snoozeModal(t);
          else if (a === "edit") CRM.openTaskForm(Object.assign({}, t, { link_label: [t.contact && t.contact.full_name, t.company && t.company.name].filter(Boolean).join(" · ") }));
          else if (a === "outcome") callOutcomeModal("Call: " + t.title, function (f) {
            var companyId = t.company_id || (t.contact && t.contact.company_id);
            var log = companyId ? CRM.logTouch({ company_id: companyId, contact_id: t.contact_id || null, touch_type: "call", outcome: f.outcome, notes: f.notes, meta: { task_id: t.id } })
              : Promise.resolve(null);
            return log.then(function () { return CRM.completeTask(t.id); })
              .then(function () { CRM.toast(companyId ? "Call logged and task done." : "Task done. No company is linked, so nothing went on a timeline."); });
          });
        };
      });
    });

    var qById = {}; data.queue.forEach(function (q) { qById[q.id] = q; });
    el.querySelectorAll("[data-queue]").forEach(function (row) {
      var q = qById[row.getAttribute("data-queue")];
      function run(p, msg) {
        row.classList.add("busy");
        return p.then(function () { CRM.toast(msg); reload(); }, function (e) { row.classList.remove("busy"); CRM.toast(e.message, "err"); reload(); });
      }
      row.querySelectorAll("[data-q]").forEach(function (b) {
        b.onclick = function () {
          var a = b.getAttribute("data-q");
          if (a === "send") run(queueAct(q.id, "send"), "Sent.");
          else if (a === "skip") run(queueAct(q.id, "skip"), "Skipped.");
          else if (a === "done") run(queueAct(q.id, "done"), q.touch_type === "mail" ? "Marked printed and sent." : "Done.");
          else if (a === "edit") editQueueModal(q, reload);
          else if (a === "call") callOutcomeModal("Call " + (q.contact_name || ""), function (f) {
            return queueAct(q.id, "done").then(function () {
              // bd-queue-act already put the call on the timeline; add how it went to that entry
              return CRM.q(CRM.sb.from("prospect_touches").update({ outcome: f.outcome, notes: f.notes }).eq("bd_queue_id", q.id).eq("touch_type", "call"))
                .catch(function () { /* the call itself is logged; the note is a nice-to-have */ });
            }).then(function () { CRM.toast("Call logged."); reload(); }, function (e) { reload(); throw e; });
          });
        };
      });
    });
  }

  function reload() {
    if (!current || !CRM.route || CRM.route.name !== "today") return;
    var el = current.el;
    return load().then(function (d) { if (CRM.route.name === "today" && current && current.el === el) draw(el, d); })
      .catch(function (e) { CRM.toast(e.message || String(e), "err"); });
  }

  CRM.on("task:changed", function () { reload(); });

  CRM.register("today", {
    tab: "Today", order: 10,
    render: function (el) {
      current = { el: el };
      return load().then(function (d) { if (current && current.el === el) draw(el, d); });
    }
  });
})();
