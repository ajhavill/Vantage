/* Vantage CRM — marketing email: campaigns, lists + smart segments, templates,
 * automations (quarterly nurture, lease-date triggers) and the email brand kit.
 *
 * Routes (all keep the Campaigns tab lit):
 *   #campaigns  #campaign/<id>  #lists  #list/<id>  #templates  #template/<id>  #automations  #brand
 *
 * Exports for other modules:
 *   CRM.listsAvailable = true
 *   CRM.addToList(contactIds)       -> Promise<list id | null>; opens a "pick or create a list" window
 *   CRM.getListContactIds(listId)   -> Promise<[contact id]>; smart lists are evaluated now
 *   CRM.renderBrandSettings(el)     -> draws the brand kit form (also used on the settings page)
 *
 * Drafts are written straight to the database (RLS); approving, sending, scheduling,
 * previews, audience counts and segment counts go through crm-campaign.js. Claude only
 * ever fills a draft (crm-newsletter-draft-background.js); it never sends.
 */
(function () {
  "use strict";
  var esc = CRM.esc;
  function q(p) { return CRM.q(p); }
  function sb() { return CRM.sb; }
  function api(action, body) { return CRM.api("crm-campaign", Object.assign({ action: action }, body || {})); }
  function uid() { return Math.random().toString(36).slice(2, 10); }

  var KIND = { newsletter: "Newsletter", one_off: "One-off", nurture: "Nurture", lease_trigger: "Lease trigger" };
  var STATUS = { draft: ["Draft", ""], approved: ["Approved", "blue"], scheduled: ["Scheduled", "blue"], sending: ["Sending", "amber"],
    sent: ["Sent", "green"], paused: ["Paused", "amber"], cancelled: ["Cancelled", "red"] };
  function isAuto(c) { return c.kind === "nurture" || c.kind === "lease_trigger"; }
  function statusBadge(c) {
    if (isAuto(c)) {
      if (c.status === "approved") return CRM.badge("On", "green");
      if (c.status === "paused") return CRM.badge("Off", "amber");
      return CRM.badge("Draft");
    }
    var s = STATUS[c.status] || [c.status, ""]; return CRM.badge(s[0], s[1]);
  }
  function pct(a, b) { a = +a || 0; b = +b || 0; return b ? Math.round((100 * a) / b) + "%" : "—"; }
  function canSend() { return !CRM.isAssistant(); }

  /* ------------------------------------------------------------ styles */
  function css() {
    if (document.getElementById("cmkStyle")) return;
    var s = document.createElement("style"); s.id = "cmkStyle";
    s.textContent = [
      ".cmk-sub{margin-bottom:16px;overflow-x:auto}",
      ".cmk-banner{background:#FFF4DE;border:1px solid #F3D9A4;color:#6B4A00;border-radius:12px;padding:12px 14px;margin-bottom:14px;font-size:13px}",
      ".cmk-banner ul{margin:6px 0 0 18px;padding:0}",
      ".cmk-ed{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:start}",
      ".cmk-ed>*{min-width:0}",
      ".cmk-pv{position:sticky;top:12px}",
      ".cmk-frame{background:#E9E6DF;border:1px solid var(--line);border-radius:12px;overflow:auto;height:72vh;display:flex;justify-content:center}",
      ".cmk-frame iframe{border:0;background:#fff;height:100%;width:100%;max-width:640px;transition:max-width .2s}",
      ".cmk-frame.phone iframe{max-width:375px}",
      ".cmk-block{background:var(--paper);border:1px solid var(--line-2);border-radius:10px;margin-bottom:10px}",
      ".cmk-bh{display:flex;justify-content:space-between;align-items:center;padding:7px 10px;border-bottom:1px solid var(--line);font-size:12px;color:var(--ink-faint);text-transform:uppercase;letter-spacing:.05em}",
      ".cmk-bh b{font-weight:700;color:var(--ink-soft)}",
      ".cmk-bact button{border:0;background:none;cursor:pointer;font-size:13px;padding:2px 6px;color:var(--ink-faint);border-radius:6px}",
      ".cmk-bact button:hover{background:var(--paper-2);color:var(--ink)}",
      ".cmk-bb{padding:10px}",
      ".cmk-bb .crm-field{margin-bottom:8px}",
      ".cmk-row{display:flex;gap:8px;align-items:center;margin-bottom:6px}",
      ".cmk-row input{flex:1}",
      ".cmk-add{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 18px}",
      ".cmk-hint{font-size:12px;color:var(--ink-faint);margin-top:4px}",
      ".cmk-ph{border:2px dashed #D97706;color:#92400E;border-radius:8px;padding:10px;text-align:center;font-size:13px}",
      ".cmk-aud{font-size:13px;line-height:1.5}",
      ".cmk-aud .big{font:800 20px Hanken Grotesk}",
      ".cmk-aud details{margin-top:6px}",
      ".cmk-chips{display:flex;flex-wrap:wrap;gap:6px}",
      ".cmk-chips label{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;border:1px solid var(--line-2);border-radius:999px;padding:4px 10px;cursor:pointer;background:var(--paper)}",
      ".cmk-rule{display:grid;grid-template-columns:200px 130px minmax(0,1fr) 34px;gap:8px;align-items:start;padding:10px 0;border-bottom:1px solid var(--line)}",
      ".cmk-rule:last-child{border-bottom:0}",
      ".cmk-check li{list-style:none;margin:0 0 6px;font-size:13px;overflow-wrap:anywhere}",
      ".cmk-check{padding:0;margin:0}",
      ".cmk-logo{max-height:48px;max-width:min(200px,100%);display:block;margin:6px 0}",
      ".cmk-colors{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 12px}",
      ".cmk-colors input[type=color]{width:100%;height:36px;border:1px solid var(--line-2);border-radius:8px;padding:2px;background:var(--paper)}",
      ".cmk-saved{font-size:12px;color:var(--ink-faint)}",
      "@media(max-width:900px){.cmk-ed{grid-template-columns:minmax(0,1fr)}.cmk-frame iframe{min-width:0}.cmk-pv .cmk-row{flex-wrap:wrap}.cmk-pv{position:static}.cmk-frame{height:60vh}.cmk-rule{grid-template-columns:1fr 1fr}.cmk-colors{grid-template-columns:repeat(2,minmax(0,1fr))}}"
    ].join("\n");
    document.head.appendChild(s);
  }

  /* ------------------------------------------------------------ page frame */
  var SUBS = [{ v: "campaigns", label: "Campaigns" }, { v: "lists", label: "Lists" }, { v: "templates", label: "Templates" }, { v: "automations", label: "Automations" }, { v: "brand", label: "Brand kit" }];
  function frame(el, cur, title, sub, actions, back) {
    css();
    el.innerHTML = '<div class="cmk-sub"></div>' + (back ? '<a class="crm-back" href="#' + back[0] + '">&larr; ' + esc(back[1]) + "</a>" : "") +
      '<div class="crm-head"><div><h1>' + esc(title) + "</h1>" + (sub ? '<div class="sub">' + sub + "</div>" : "") + '</div><div class="crm-actions"></div></div><div class="cmk-body"></div>';
    CRM.seg(el.querySelector(".cmk-sub"), SUBS, cur, function (v) { CRM.go(v); });
    if (actions) el.querySelector(".crm-actions").innerHTML = actions;
    return { body: el.querySelector(".cmk-body"), actions: el.querySelector(".crm-actions") };
  }
  function readinessBanner(host) {
    api("readiness").then(function (r) {
      if (r.ready || !host.isConnected) return;
      host.innerHTML = '<div class="cmk-banner"><b>Sending isn\'t set up yet.</b> You can build and approve campaigns now; they can\'t go out until these are done (in the <a href="#brand">Brand kit</a>):<ul>' +
        r.problems.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("") + "</ul></div>";
    }).catch(function () { /* the function may not be deployed yet */ });
  }

  /* ------------------------------------------------------------ catalog buildings (public catalog only; never rents) */
  var catalogP = null;
  function catalog() {
    if (!catalogP) catalogP = fetch("vantage-data.json", { cache: "force-cache" }).then(function (r) { return r.json(); }).then(function (j) {
      return ((j && j.buildings) || []).filter(function (b) { return b && b.id && b.name; }).map(function (b) {
        return { id: String(b.id), name: String(b.name), address: String(b.addr || ""), photo: (b.photos && b.photos[0] && b.photos[0].url) || "" };
      }).sort(function (a, b) { return a.name.localeCompare(b.name); });
    }).catch(function () { catalogP = null; return []; });
    return catalogP;
  }

  /* ------------------------------------------------------------ uploads (public brand bucket, own firm folder) */
  function upload(file, kind) {
    if (!file) return Promise.reject(new Error("Pick a file."));
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.type)) return Promise.reject(new Error("Use a PNG, JPG, GIF or WebP picture."));
    if (file.size > 3 * 1024 * 1024) return Promise.reject(new Error("That picture is over 3 MB. Use a smaller one."));
    var ext = file.type.split("/")[1].replace("jpeg", "jpg");
    var path = CRM.me.org_id + "/" + kind + "-" + Date.now() + "-" + uid() + "." + ext;
    var bucket = sb().storage.from("crm-brand");
    return bucket.upload(path, file, { contentType: file.type, upsert: false }).then(function (r) {
      if (r.error) throw new Error(r.error.message || "Upload failed.");
      return bucket.getPublicUrl(path).data.publicUrl;
    });
  }

  /* ------------------------------------------------------------ block editor */
  var TYPES = [["heading", "Heading"], ["text", "Text"], ["image", "Image"], ["button", "Button"], ["stats", "Stat row"], ["building", "Building"], ["divider", "Divider"], ["spacer", "Spacer"], ["signature", "Signature"]];
  var TYPE_LABEL = { placeholder: "Placeholder" }; TYPES.forEach(function (t) { TYPE_LABEL[t[0]] = t[1]; });
  function newBlock(type) {
    var b = { id: uid(), type: type };
    if (type === "heading") { b.text = ""; b.level = 1; }
    if (type === "text") b.text = "";
    if (type === "image") { b.url = ""; b.alt = ""; b.link = ""; }
    if (type === "button") { b.label = "Learn more"; b.url = "https://"; }
    if (type === "stats") b.items = [{ value: "", label: "" }, { value: "", label: "" }, { value: "", label: "" }];
    if (type === "spacer") b.size = 24;
    if (type === "signature") { b.name = (CRM.me && CRM.me.full_name) || ""; b.title = ""; b.email = (CRM.me && CRM.me.email) || ""; b.phone = ""; }
    return b;
  }
  // blockEditor(host, getBlocks, setBlocks, {readOnly, onChange})
  function blockEditor(host, state, opts) {
    var ro = !!opts.readOnly;
    function dis() { return ro ? " disabled" : ""; }
    function f(i, key, val, ph, tag) {
      if (tag === "textarea") return '<textarea data-i="' + i + '" data-f="' + key + '" placeholder="' + esc(ph || "") + '"' + dis() + ">" + esc(val) + "</textarea>";
      return '<input type="text" data-i="' + i + '" data-f="' + key + '" value="' + esc(val) + '" placeholder="' + esc(ph || "") + '"' + dis() + ">";
    }
    function fields(b, i) {
      switch (b.type) {
        case "heading": return '<div class="cmk-row">' + f(i, "text", b.text, "Heading") + '<select data-i="' + i + '" data-f="level"' + dis() + ' style="width:110px"><option value="1"' + (b.level !== 2 ? " selected" : "") + '>Large</option><option value="2"' + (b.level === 2 ? " selected" : "") + ">Small</option></select></div>";
        case "text": return f(i, "text", b.text, "Write here…", "textarea") + '<div class="cmk-hint">**bold**, *italic*, [link text](https://…). {{first_name|there}} puts in the first name.</div>';
        case "image": return (b.url ? '<img src="' + esc(CRM.safeUrl(b.url)) + '" alt="" style="max-width:100%;max-height:140px;display:block;margin-bottom:8px;border-radius:6px">' : "") +
          (ro ? "" : '<div class="crm-field"><input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-upload="' + i + '"></div>') +
          '<div class="crm-field"><label>Describe the picture (alt text)</label>' + f(i, "alt", b.alt, "e.g. Lobby of 100 Main St") + "</div>" +
          '<div class="crm-field"><label>Link (optional)</label>' + f(i, "link", b.link, "https://") + "</div>";
        case "button": return '<div class="crm-grid2"><div class="crm-field"><label>Label</label>' + f(i, "label", b.label) + '</div><div class="crm-field"><label>Web address</label>' + f(i, "url", b.url, "https://") + "</div></div>";
        case "stats": return (b.items || []).map(function (x, si) {
          return '<div class="cmk-row"><input type="text" data-i="' + i + '" data-si="' + si + '" data-f="value" value="' + esc(x.value) + '" placeholder="18.4%" style="max-width:120px"' + dis() + '><input type="text" data-i="' + i + '" data-si="' + si + '" data-f="label" value="' + esc(x.label) + '" placeholder="Office vacancy (CBRE Q3)"' + dis() + ">" +
            (ro ? "" : '<button class="crm-btn sm ghost" data-act="delstat" data-i="' + i + '" data-si="' + si + '" title="Remove">&times;</button>') + "</div>";
        }).join("") + (ro || (b.items || []).length >= 4 ? "" : '<button class="crm-btn sm" data-act="addstat" data-i="' + i + '">+ Figure</button>') + '<div class="cmk-hint">2 to 4 figures. Label rents per year ($/SF/yr). Never use CoStar figures.</div>';
        case "building": return '<select data-i="' + i + '" data-f="building_id" data-building="1"' + dis() + '><option value="">' + (b.name ? esc(b.name) : "Pick a building…") + "</option></select>" +
          (b.name ? '<div class="cmk-hint">' + esc(b.name) + (b.address ? " · " + esc(b.address) : "") + ". Shows the name, address, photo and a link. Never rents.</div>" : "");
        case "divider": return '<div class="cmk-hint">A thin line.</div>';
        case "spacer": return '<div class="cmk-row"><span class="cmk-hint">Height</span><input type="number" min="4" max="80" data-i="' + i + '" data-f="size" value="' + esc(b.size || 24) + '"' + dis() + ' style="max-width:90px"> px</div>';
        case "signature": return '<div class="crm-grid2"><div class="crm-field"><label>Name</label>' + f(i, "name", b.name) + '</div><div class="crm-field"><label>Title</label>' + f(i, "title", b.title) + "</div>" +
          '<div class="crm-field"><label>Email</label>' + f(i, "email", b.email) + '</div><div class="crm-field"><label>Phone</label>' + f(i, "phone", b.phone) + "</div></div>";
        case "placeholder": return '<div class="cmk-ph">' + esc(b.text || "Add a figure here") + "</div>" + (ro ? "" : '<div style="margin-top:8px"><button class="crm-btn sm" data-act="tostats" data-i="' + i + '">Replace with a stat row</button></div><div class="cmk-hint">A campaign can\'t be approved while a placeholder is left.</div>');
      }
      return "";
    }
    function draw() {
      var bs = state.blocks;
      host.innerHTML = (bs.length ? bs.map(function (b, i) {
        return '<div class="cmk-block"><div class="cmk-bh"><b>' + esc(TYPE_LABEL[b.type] || b.type) + "</b>" + (ro ? "" : '<span class="cmk-bact">' +
          '<button data-act="up" data-i="' + i + '" title="Move up">&uarr;</button><button data-act="down" data-i="' + i + '" title="Move down">&darr;</button>' +
          '<button data-act="dup" data-i="' + i + '" title="Duplicate">&#x2398;</button><button data-act="del" data-i="' + i + '" title="Delete">&times;</button></span>') +
          '</div><div class="cmk-bb">' + fields(b, i) + "</div></div>";
      }).join("") : CRM.empty("No content yet. Add a block below" + (opts.emptyHint || "") + ".")) +
        (ro ? "" : '<div class="cmk-add">' + TYPES.map(function (t) { return '<button class="crm-btn sm" data-add="' + t[0] + '">+ ' + esc(t[1]) + "</button>"; }).join("") + "</div>");
      var sels = host.querySelectorAll("select[data-building]");
      if (sels.length) catalog().then(function (list) {
        sels.forEach(function (sel) {
          var cur = state.blocks[+sel.getAttribute("data-i")] || {};
          sel.innerHTML = '<option value="">Pick a building…</option>' + list.map(function (b) { return '<option value="' + esc(b.id) + '"' + (b.id === cur.building_id ? " selected" : "") + ">" + esc(b.name) + (b.address ? " — " + esc(b.address) : "") + "</option>"; }).join("");
        });
      });
    }
    function set(el) {
      var i = +el.getAttribute("data-i"), key = el.getAttribute("data-f"), b = state.blocks[i];
      if (!b || !key) return;
      var v = el.value;
      if (el.hasAttribute("data-si")) { b.items[+el.getAttribute("data-si")][key] = v; }
      else if (key === "level") b.level = +v;
      else if (key === "size") b.size = Math.max(4, Math.min(80, +v || 24));
      else if (key === "building_id") {
        catalog().then(function (list) {
          var hit = list.filter(function (x) { return x.id === v; })[0];
          b.building_id = hit ? hit.id : ""; b.name = hit ? hit.name : ""; b.address = hit ? hit.address : ""; b.photo = hit ? hit.photo : "";
          draw(); opts.onChange();
        });
        return;
      } else b[key] = v;
      opts.onChange();
    }
    host.addEventListener("input", function (e) { if (e.target.getAttribute("data-f") && e.target.tagName !== "SELECT") set(e.target); });
    host.addEventListener("change", function (e) {
      var t = e.target;
      if (t.getAttribute("data-upload") != null) {
        var i = +t.getAttribute("data-upload");
        t.disabled = true;
        upload(t.files[0], "image").then(function (url) { state.blocks[i].url = url; draw(); opts.onChange(); CRM.toast("Picture uploaded."); })
          .catch(function (err) { t.disabled = false; CRM.toast(err.message, "err"); });
        return;
      }
      if (t.tagName === "SELECT" || t.type === "number") set(t);
    });
    host.addEventListener("click", function (e) {
      var add = e.target.closest("[data-add]");
      if (add) {
        // new blocks go above a closing signature
        var nb = newBlock(add.getAttribute("data-add")), last = state.blocks[state.blocks.length - 1];
        if (last && last.type === "signature" && nb.type !== "signature") state.blocks.splice(state.blocks.length - 1, 0, nb); else state.blocks.push(nb);
        draw(); opts.onChange(); return;
      }
      var a = e.target.closest("[data-act]"); if (!a) return;
      var i = +a.getAttribute("data-i"), bs = state.blocks, act = a.getAttribute("data-act");
      if (act === "up" && i > 0) { bs.splice(i - 1, 0, bs.splice(i, 1)[0]); }
      else if (act === "down" && i < bs.length - 1) { bs.splice(i + 1, 0, bs.splice(i, 1)[0]); }
      else if (act === "dup") { var c = JSON.parse(JSON.stringify(bs[i])); c.id = uid(); bs.splice(i + 1, 0, c); }
      else if (act === "del") { bs.splice(i, 1); }
      else if (act === "addstat") { bs[i].items.push({ value: "", label: "" }); }
      else if (act === "delstat") { bs[i].items.splice(+a.getAttribute("data-si"), 1); }
      else if (act === "tostats") { bs[i] = newBlock("stats"); }
      else return;
      draw(); opts.onChange();
    });
    draw();
    return { redraw: draw };
  }

  /* ------------------------------------------------------------ live preview */
  function previewPane(host) {
    host.innerHTML = '<div class="cmk-row" style="justify-content:space-between"><span class="crm-lbl" style="margin:0">Preview</span><span class="cmk-pvseg"></span></div><div class="cmk-frame"><iframe sandbox="" title="Email preview"></iframe></div>';
    var fr = host.querySelector(".cmk-frame"), ifr = host.querySelector("iframe"), mode = "desktop";
    function seg() { CRM.seg(host.querySelector(".cmk-pvseg"), [{ v: "desktop", label: "Desktop" }, { v: "phone", label: "Phone" }], mode, function (v) { mode = v; fr.classList.toggle("phone", v === "phone"); seg(); }); }
    seg();
    var t, seq = 0;
    return {
      html: function (h) { ifr.srcdoc = h || ""; },
      // body: {blocks, subject, preheader} or {campaign_id}; extra: brand overrides
      refresh: function (body, immediate) {
        clearTimeout(t);
        t = setTimeout(function () {
          var my = ++seq;
          api("preview", body).then(function (r) { if (my === seq) ifr.srcdoc = r.html; }).catch(function (e) {
            if (my === seq) ifr.srcdoc = "<p style='font:14px sans-serif;padding:20px;color:#888'>Preview unavailable: " + esc(e.message) + "</p>";
          });
        }, immediate ? 0 : 600);
      }
    };
  }

  /* ------------------------------------------------------------ CAMPAIGNS list */
  function renderCampaigns(el) {
    var fr = frame(el, "campaigns", "Campaigns", "Newsletters and one-off emails to a list. Approve once, then send or schedule.",
      '<button class="crm-btn primary" id="cmkNew">New campaign</button>');
    fr.body.innerHTML = '<div id="cmkReady"></div><div id="cmkList"><div class="crm-loading">Loading…</div></div>';
    readinessBanner(fr.body.querySelector("#cmkReady"));
    fr.actions.querySelector("#cmkNew").onclick = newCampaign;
    return Promise.all([
      q(sb().from("crm_campaigns").select("id,name,kind,status,list_id,stats,created_at,sent_at,scheduled_at").in("kind", ["newsletter", "one_off"]).order("created_at", { ascending: false }).limit(300)),
      q(sb().from("crm_lists").select("id,name"))
    ]).then(function (r) {
      var lists = {}; r[1].forEach(function (l) { lists[l.id] = l.name; });
      CRM.table(fr.body.querySelector("#cmkList"), [
        { key: "name", label: "Campaign", render: function (c) { return "<b>" + esc(c.name) + '</b><span class="sub">' + esc(KIND[c.kind]) + "</span>"; } },
        { key: "status", label: "Status", render: function (c) { return statusBadge(c) + (c.status === "scheduled" ? '<span class="sub">' + esc(CRM.fmtDateTime(c.scheduled_at)) + "</span>" : ""); } },
        { key: "list", label: "Audience", render: function (c) { return esc(lists[c.list_id] || "—"); }, sort: function (c) { return lists[c.list_id] || ""; } },
        { key: "sent", label: "Sent", cls: "num", render: function (c) { return CRM.num((c.stats || {}).sent || 0); }, sort: function (c) { return +(c.stats || {}).sent || 0; } },
        { key: "open", label: "Opened", cls: "num", render: function (c) { return pct((c.stats || {}).opens, (c.stats || {}).sent); }, sort: function (c) { var s = c.stats || {}; return s.sent ? s.opens / s.sent : -1; } },
        { key: "click", label: "Clicked", cls: "num", render: function (c) { return pct((c.stats || {}).clicks, (c.stats || {}).sent); }, sort: function (c) { var s = c.stats || {}; return s.sent ? s.clicks / s.sent : -1; } },
        { key: "unsub", label: "Unsubscribed", cls: "num", render: function (c) { return CRM.num((c.stats || {}).unsubscribes || 0); }, sort: function (c) { return +(c.stats || {}).unsubscribes || 0; } },
        { key: "replies", label: "Replies", cls: "num", render: function (c) { return CRM.num((c.stats || {}).replies || 0); }, sort: function (c) { return +(c.stats || {}).replies || 0; } },
        { key: "created_at", label: "Date", render: function (c) { return esc(CRM.fmtDate(c.sent_at || c.created_at)); }, sort: function (c) { return c.sent_at || c.created_at; } }
      ], r[0], { onRow: function (c) { CRM.go("campaign/" + c.id); }, empty: CRM.empty("No campaigns yet. Start with the monthly newsletter or a one-off email.") });
    });
  }
  function newCampaign() {
    var m = CRM.modal({
      title: "New campaign",
      body: '<div class="crm-field"><label>Name (only your team sees it)</label><input type="text" name="name" placeholder="December market update"></div>' +
        '<div class="crm-field"><label>Kind</label><select name="kind"><option value="newsletter">Monthly newsletter (Claude can write the first draft)</option><option value="one_off">One-off email</option></select></div>',
      actions: [{ label: "Cancel" }, { label: "Create", primary: true, onClick: function (close, wrap) {
        var d = CRM.formData(wrap);
        if (!d.name) { CRM.toast("Give it a name.", "err"); return false; }
        var sig = newBlock("signature");
        return q(sb().from("crm_campaigns").insert({ name: d.name, kind: d.kind, sender_id: CRM.me.id, blocks: [newBlock("heading"), newBlock("text"), sig] }).select("id").single())
          .then(function (row) { close(); CRM.go("campaign/" + row.id); });
      } }]
    });
    return m;
  }

  /* ------------------------------------------------------------ CAMPAIGN editor */
  function renderCampaign(el, args) {
    var id = args[0];
    return Promise.all([
      q(sb().from("crm_campaigns").select("*").eq("id", id).maybeSingle()),
      q(sb().from("crm_lists").select("id,name,kind").order("name"))
    ]).then(function (r) {
      var c = r[0], lists = r[1];
      if (!c) { el.innerHTML = CRM.empty("That campaign wasn't found."); return; }
      if (isAuto(c)) { CRM.go("automations"); return; }
      var ro = c.status !== "draft";
      var fr = frame(el, "campaigns", c.name, esc(KIND[c.kind]) + " · " + statusBadge(c) + (c.last_error ? ' <span class="crm-badge red">' + esc(c.last_error) + "</span>" : ""), "", ["campaigns", "Campaigns"]);
      var state = { blocks: Array.isArray(c.blocks) ? JSON.parse(JSON.stringify(c.blocks)) : [] };
      fr.body.innerHTML = '<div id="cmkReady"></div><div class="cmk-ed"><div>' +
        (c.status === "sent" || c.status === "sending" || c.status === "paused" ? '<div id="cmkStats"></div>' : "") +
        '<div class="crm-card"><h3>Details <span class="cmk-saved" id="cmkSaved"></span></h3>' +
        '<div class="crm-field"><label>Name</label><input type="text" id="cName" value="' + esc(c.name) + '"' + (ro ? " disabled" : "") + "></div>" +
        '<div class="crm-field"><label>Subject line</label><input type="text" id="cSubject" maxlength="200" value="' + esc(c.subject || "") + '"' + (ro ? " disabled" : "") + "></div>" +
        '<div class="crm-field"><label>Preview text (shows after the subject in the inbox)</label><input type="text" id="cPre" maxlength="200" value="' + esc(c.preheader || "") + '"' + (ro ? " disabled" : "") + "></div>" +
        '<div class="crm-field"><label>Send to</label><select id="cList"' + (ro ? " disabled" : "") + '><option value="">Pick a list…</option>' +
        lists.map(function (l) { return '<option value="' + l.id + '"' + (l.id === c.list_id ? " selected" : "") + ">" + esc(l.name) + (l.kind === "smart" ? " (smart)" : "") + "</option>"; }).join("") + "</select></div>" +
        '<label class="crm-check"><input type="checkbox" id="cOnly"' + (c.only_subscribed ? " checked" : "") + (ro ? " disabled" : "") + "> Only people who signed up</label>" +
        '<div class="cmk-aud" id="cAud"></div></div>' +
        '<div class="crm-card"><h3>Content <span id="cAi"></span></h3><div id="cBlocks"></div></div>' +
        '<div id="cRecips"></div>' +
        '</div><div class="cmk-pv" id="cPv"></div></div>';
      readinessBanner(fr.body.querySelector("#cmkReady"));
      var pv = previewPane(fr.body.querySelector("#cPv"));
      var $ = function (s) { return fr.body.querySelector(s); };
      function current() { return { blocks: state.blocks, subject: $("#cSubject").value, preheader: $("#cPre").value }; }
      function refreshPreview(now) { if (ro && c.html && c.status !== "approved") pv.html(c.html); else pv.refresh(ro ? { campaign_id: c.id } : current(), now); }

      var saveT = null, saving = null;
      function save() {
        clearTimeout(saveT); saveT = null;
        if (ro) return Promise.resolve();
        var row = { name: $("#cName").value.trim() || c.name, subject: $("#cSubject").value, preheader: $("#cPre").value, list_id: $("#cList").value || null, only_subscribed: $("#cOnly").checked, blocks: state.blocks };
        $("#cmkSaved").textContent = "Saving…";
        saving = q(sb().from("crm_campaigns").update(row).eq("id", c.id)).then(function () { Object.assign(c, row); $("#cmkSaved").textContent = "Saved"; })
          .catch(function (e) { $("#cmkSaved").textContent = ""; CRM.toast(e.message, "err"); throw e; });
        return saving;
      }
      function changed() { if (ro) return; $("#cmkSaved").textContent = "Unsaved"; clearTimeout(saveT); saveT = setTimeout(save, 800); refreshPreview(); }
      function flush() { return saveT ? save() : (saving || Promise.resolve()); }

      function audience() {
        var box = $("#cAud"), listId = $("#cList").value;
        if (!listId) { box.innerHTML = '<span class="crm-faint">Pick a list to see who will get it.</span>'; return; }
        box.innerHTML = '<span class="crm-faint">Counting…</span>';
        var body = ro ? { campaign_id: c.id } : { list_id: listId, only_subscribed: $("#cOnly").checked };
        api("audience", body).then(function (a) {
          var ex = Object.keys(a.excluded || {});
          var nEx = ex.reduce(function (s, k) { return s + a.excluded[k]; }, 0);
          box.innerHTML = '<div><span class="big">' + CRM.num(a.count) + "</span> " + (a.count === 1 ? "person" : "people") + " will get this" + (nEx ? ", " + CRM.num(nEx) + " left out" : "") + ".</div>" +
            (nEx ? "<details><summary>Who is left out and why</summary><ul>" + ex.map(function (k) { return "<li>" + esc(a.labels[k] || k) + ": " + CRM.num(a.excluded[k]) + "</li>"; }).join("") + "</ul>" +
              (a.excludedPeople && a.excludedPeople.length ? '<div class="crm-faint">' + a.excludedPeople.slice(0, 15).map(function (p) { return esc(p.name || p.email) + " (" + esc(p.reason) + ")"; }).join(", ") + "</div>" : "") + "</details>" : "");
        }).catch(function (e) { box.innerHTML = '<span class="crm-faint">' + esc(e.message) + "</span>"; });
      }

      var editor = blockEditor($("#cBlocks"), state, { readOnly: ro, onChange: changed });
      ["#cName", "#cSubject", "#cPre"].forEach(function (s) { $(s).addEventListener("input", changed); });
      $("#cList").addEventListener("change", function () { changed(); audience(); });
      $("#cOnly").addEventListener("change", function () { changed(); audience(); });
      audience(); refreshPreview(true);

      // ---- AI draft status
      function aiLine() {
        var a = $("#cAi");
        if (c.ai_status === "working") a.innerHTML = CRM.badge("Claude is writing…", "blue");
        else if (c.ai_status === "error") a.innerHTML = CRM.badge("Draft failed: " + (c.ai_error || ""), "red");
        else a.innerHTML = "";
      }
      aiLine();
      function pollAi(started) {
        setTimeout(function () {
          if (!el.isConnected || CRM.route.args[0] !== c.id) return;
          q(sb().from("crm_campaigns").select("ai_status,ai_error").eq("id", c.id).single()).then(function (x) {
            if (x.ai_status === "working" && Date.now() - started < 4 * 60000) return pollAi(started);
            if (x.ai_status === "done") { CRM.toast("Claude's draft is in. Read it through before approving."); CRM.refresh(); }
            else { c.ai_status = x.ai_status; c.ai_error = x.ai_status === "working" ? "Still working. Reload in a minute." : x.ai_error; aiLine(); }
          });
        }, 3000);
      }
      if (c.ai_status === "working") pollAi(Date.now());
      function startAi(prompt) {
        return flush().then(function () { return CRM.token(); }).then(function (tok) {
          return fetch("/.netlify/functions/crm-newsletter-draft-background", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ campaign_id: c.id, prompt: prompt || "" }) });
        }).then(function (res) {
          if (res.status !== 202 && !res.ok) throw new Error("Couldn't start the draft (" + res.status + ").");
          c.ai_status = "working"; aiLine(); pollAi(Date.now());
        });
      }
      function draftWithClaude() {
        if (c.kind === "newsletter") {
          CRM.confirm("Claude will write this month's update from your market reports, your own comps, news notes and the building catalog. It replaces the current content. Nothing is sent.", "Write the draft").then(function (yes) { if (yes) startAi("").catch(function (e) { CRM.toast(e.message, "err"); }); });
          return;
        }
        CRM.modal({ title: "Draft with Claude", body: '<div class="crm-field"><label>What should the email say?</label><textarea name="prompt" placeholder="Invite clients to our Q1 market breakfast on Jan 22 at the Fairmont, RSVP link https://…"></textarea></div><p class="crm-faint">It replaces the current content. Nothing is sent.</p>',
          actions: [{ label: "Cancel" }, { label: "Write the draft", primary: true, onClick: function (close, wrap) {
            var p = CRM.formData(wrap).prompt; if (!p) { CRM.toast("Write a sentence or two first.", "err"); return false; }
            return startAi(p);
          } }] });
      }

      // ---- actions
      function act(action, body, okMsg) {
        return flush().then(function () { return api(action, Object.assign({ campaign_id: c.id }, body || {})); })
          .then(function (r) { CRM.toast(r.message || okMsg || "Done."); CRM.refresh(); })
          .catch(function (e) { CRM.toast(e.message, "err"); });
      }
      var A = fr.actions, h = "";
      if (c.status === "draft") {
        h += '<button class="crm-btn" data-a="ai">Draft with Claude</button><button class="crm-btn" data-a="tpl">Start from template</button><button class="crm-btn" data-a="savetpl">Save as template</button>' +
          '<button class="crm-btn" data-a="test">Send test to me</button>' + (canSend() ? '<button class="crm-btn primary" data-a="approve">Approve</button>' : "") + '<button class="crm-btn danger" data-a="delete">Delete</button>';
      } else if (c.status === "approved") {
        h += '<button class="crm-btn" data-a="test">Send test to me</button>' + (canSend() ? '<button class="crm-btn" data-a="unapprove">Back to draft</button><button class="crm-btn" data-a="schedule">Schedule</button><button class="crm-btn primary" data-a="send">Send now</button>' : "");
      } else if (c.status === "scheduled") {
        h += '<span class="crm-faint">Goes out ' + esc(CRM.fmtDateTime(c.scheduled_at)) + "</span>" + (canSend() ? '<button class="crm-btn" data-a="cancel">Cancel schedule</button><button class="crm-btn" data-a="unapprove">Back to draft</button>' : "");
      } else if (c.status === "sending") {
        h += (canSend() ? '<button class="crm-btn" data-a="cancel">Pause</button>' : "") + '<button class="crm-btn" data-a="reload">Refresh</button>';
      } else if (c.status === "paused") {
        h += canSend() ? '<button class="crm-btn primary" data-a="resume">Resume</button>' : "";
      }
      h += '<button class="crm-btn" data-a="dup">Duplicate</button>';
      A.innerHTML = h;
      A.addEventListener("click", function (e) {
        var b = e.target.closest("[data-a]"); if (!b) return;
        var a = b.getAttribute("data-a");
        if (a === "ai") return draftWithClaude();
        if (a === "reload") return CRM.refresh();
        if (a === "test") return act("test_send");
        if (a === "approve") return flush().then(function () { return CRM.confirm("Approve this campaign? After approval it can't be edited unless you move it back to draft.", "Approve"); }).then(function (y) { if (y) act("approve"); });
        if (a === "unapprove") return act("unapprove");
        if (a === "cancel") return act("cancel");
        if (a === "resume") return act("resume");
        if (a === "send") return api("audience", { campaign_id: c.id }).then(function (au) {
          return CRM.confirm("Send this to " + CRM.num(au.count) + " people now? This can't be undone.", "Send now");
        }).then(function (y) { if (y) act("send_now"); }).catch(function (err) { CRM.toast(err.message, "err"); });
        if (a === "schedule") return schedule();
        if (a === "delete") return CRM.confirm("Delete this draft?", "Delete", true).then(function (y) {
          if (y) q(sb().from("crm_campaigns").delete().eq("id", c.id)).then(function () { CRM.go("campaigns"); }).catch(function (err) { CRM.toast(err.message, "err"); });
        });
        if (a === "dup") return flush().then(function () {
          return q(sb().from("crm_campaigns").insert({ name: c.name + " (copy)", kind: c.kind, subject: c.subject, preheader: c.preheader, blocks: c.blocks, list_id: c.list_id, only_subscribed: c.only_subscribed, sender_id: CRM.me.id }).select("id").single());
        }).then(function (row) { CRM.go("campaign/" + row.id); }).catch(function (err) { CRM.toast(err.message, "err"); });
        if (a === "savetpl") return saveAsTemplate(current());
        if (a === "tpl") return startFromTemplate(function (t) {
          state.blocks = JSON.parse(JSON.stringify(t.blocks || []));
          if (t.subject) $("#cSubject").value = t.subject;
          if (t.preheader) $("#cPre").value = t.preheader;
          editor.redraw(); changed();
        });
      });
      function schedule() {
        var tz = (CRM.settings && CRM.settings.timezone) || "America/Los_Angeles";
        CRM.modal({ title: "Schedule", body: '<div class="crm-field"><label>Date and time (' + esc(tz.replace(/_/g, " ")) + ' time)</label><input type="datetime-local" name="at" style="width:100%"></div>',
          actions: [{ label: "Cancel" }, { label: "Schedule", primary: true, onClick: function (close, wrap) {
            var at = CRM.formData(wrap).at; if (!at) { CRM.toast("Pick a date and time.", "err"); return false; }
            return api("schedule", { campaign_id: c.id, at: at }).then(function (r) { CRM.toast(r.message); CRM.refresh(); });
          } }] });
      }

      // ---- sent: stats + recipients
      if ($("#cmkStats")) {
        var s = c.stats || {};
        $("#cmkStats").innerHTML = '<div class="crm-stats">' + [
          ["Sent", CRM.num(s.sent || 0), s.queued ? CRM.num(s.queued) + " still to go" : (s.failed ? CRM.num(s.failed) + " failed" : "")],
          ["Opened", pct(s.opens, s.sent), CRM.num(s.opens || 0) + " people"], ["Clicked", pct(s.clicks, s.sent), CRM.num(s.clicks || 0) + " people"],
          ["Unsubscribed", CRM.num(s.unsubscribes || 0), ""], ["Bounced", CRM.num(s.bounces || 0), s.complaints ? CRM.num(s.complaints) + " spam reports" : ""], ["Replies", CRM.num(s.replies || 0), "within 30 days"]
        ].map(function (x) { return '<div class="crm-stat"><div class="l">' + x[0] + '</div><div class="n">' + x[1] + '</div><div class="d">' + esc(x[2]) + "</div></div>"; }).join("") + "</div>" +
          '<p class="crm-faint">Opens are approximate: some inboxes block the tracking image, others open every email automatically.</p>';
        q(sb().from("crm_campaign_recipients").select("email,status,sent_at,opened_at,clicked_at,unsubscribed_at,bounced_at,error,contact_id").eq("campaign_id", c.id).order("created_at").limit(1000)).then(function (rows) {
          var host = $("#cRecips"); host.className = "crm-card"; host.innerHTML = "<h3>Recipients</h3><div></div>";
          CRM.table(host.querySelector("div"), [
            { key: "email", label: "Email", render: function (x) { return x.contact_id ? '<a href="#person/' + x.contact_id + '">' + esc(x.email) + "</a>" : esc(x.email); } },
            { key: "status", label: "Status", render: function (x) { return CRM.badge(x.status, x.status === "sent" ? "green" : x.status === "failed" ? "red" : "") + (x.error ? '<span class="sub">' + esc(x.error) + "</span>" : ""); } },
            { key: "opened_at", label: "Opened", render: function (x) { return x.opened_at ? esc(CRM.ago(x.opened_at)) : "—"; } },
            { key: "clicked_at", label: "Clicked", render: function (x) { return x.clicked_at ? esc(CRM.ago(x.clicked_at)) : "—"; } },
            { key: "flag", label: "", render: function (x) { return x.unsubscribed_at ? CRM.badge("Unsubscribed", "amber") : x.bounced_at ? CRM.badge("Bounced", "red") : ""; } }
          ], rows, { empty: CRM.empty("Nobody yet.") });
        });
      }
    });
  }

  /* ------------------------------------------------------------ templates */
  function saveAsTemplate(content) {
    CRM.modal({ title: "Save as template", body: '<div class="crm-field"><label>Template name</label><input type="text" name="name" placeholder="Monthly update layout"></div>',
      actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, wrap) {
        var n = CRM.formData(wrap).name; if (!n) { CRM.toast("Give it a name.", "err"); return false; }
        return q(sb().from("crm_templates").insert({ name: n, subject: content.subject || null, preheader: content.preheader || null, blocks: content.blocks })).then(function () { CRM.toast("Template saved."); });
      } }] });
  }
  function startFromTemplate(onPick) {
    q(sb().from("crm_templates").select("id,name,subject,preheader,blocks").order("name")).then(function (ts) {
      if (!ts.length) { CRM.toast("No templates yet. Save one from any campaign first."); return; }
      CRM.modal({ title: "Start from a template", body: '<div class="crm-field"><label>Template</label><select name="t">' + ts.map(function (t) { return '<option value="' + t.id + '">' + esc(t.name) + "</option>"; }).join("") + '</select></div><p class="crm-faint">This replaces the current content.</p>',
        actions: [{ label: "Cancel" }, { label: "Use it", primary: true, onClick: function (close, wrap) { var id = CRM.formData(wrap).t; onPick(ts.filter(function (t) { return t.id === id; })[0]); } }] });
    }).catch(function (e) { CRM.toast(e.message, "err"); });
  }
  function renderTemplates(el) {
    var fr = frame(el, "templates", "Templates", "Saved layouts for campaigns and automations.", '<button class="crm-btn primary" id="tNew">New template</button>');
    fr.actions.querySelector("#tNew").onclick = function () {
      CRM.modal({ title: "New template", body: '<div class="crm-field"><label>Name</label><input type="text" name="name"></div>',
        actions: [{ label: "Cancel" }, { label: "Create", primary: true, onClick: function (close, wrap) {
          var n = CRM.formData(wrap).name; if (!n) { CRM.toast("Give it a name.", "err"); return false; }
          return q(sb().from("crm_templates").insert({ name: n, blocks: [newBlock("heading"), newBlock("text"), newBlock("signature")] }).select("id").single()).then(function (r) { close(); CRM.go("template/" + r.id); });
        } }] });
    };
    return q(sb().from("crm_templates").select("id,name,subject,updated_at").order("updated_at", { ascending: false })).then(function (rows) {
      CRM.table(fr.body, [
        { key: "name", label: "Template", render: function (t) { return "<b>" + esc(t.name) + "</b>"; } },
        { key: "subject", label: "Subject" },
        { key: "updated_at", label: "Changed", render: function (t) { return esc(CRM.ago(t.updated_at)); } }
      ], rows, { onRow: function (t) { CRM.go("template/" + t.id); }, empty: CRM.empty("No templates yet. Make one here, or save any campaign as a template.") });
    });
  }
  function renderTemplate(el, args) {
    return q(sb().from("crm_templates").select("*").eq("id", args[0]).maybeSingle()).then(function (t) {
      if (!t) { el.innerHTML = CRM.empty("That template wasn't found."); return; }
      var fr = frame(el, "templates", t.name, "Template", '<span class="cmk-saved" id="tSaved"></span><button class="crm-btn danger" id="tDel">Delete</button>', ["templates", "Templates"]);
      var state = { blocks: Array.isArray(t.blocks) ? t.blocks : [] };
      fr.body.innerHTML = '<div class="cmk-ed"><div><div class="crm-card"><h3>Details</h3>' +
        '<div class="crm-field"><label>Name</label><input type="text" id="tName" value="' + esc(t.name) + '"></div>' +
        '<div class="crm-field"><label>Subject line</label><input type="text" id="tSubject" maxlength="200" value="' + esc(t.subject || "") + '"></div>' +
        '<div class="crm-field"><label>Preview text</label><input type="text" id="tPre" maxlength="200" value="' + esc(t.preheader || "") + '"></div>' +
        '<p class="crm-faint">Automations that already use this template keep the version that was approved. Approve them again to pick up changes.</p></div>' +
        '<div class="crm-card"><h3>Content</h3><div id="tBlocks"></div></div></div><div class="cmk-pv" id="tPv"></div></div>';
      var $ = function (s) { return fr.body.querySelector(s); };
      var pv = previewPane($("#tPv")), saveT;
      function cur() { return { blocks: state.blocks, subject: $("#tSubject").value, preheader: $("#tPre").value }; }
      function changed() {
        el.querySelector("#tSaved").textContent = "Unsaved"; pv.refresh(cur());
        clearTimeout(saveT); saveT = setTimeout(function () {
          q(sb().from("crm_templates").update({ name: $("#tName").value.trim() || t.name, subject: $("#tSubject").value, preheader: $("#tPre").value, blocks: state.blocks }).eq("id", t.id))
            .then(function () { el.querySelector("#tSaved").textContent = "Saved"; }).catch(function (e) { CRM.toast(e.message, "err"); });
        }, 800);
      }
      blockEditor($("#tBlocks"), state, { onChange: changed });
      ["#tName", "#tSubject", "#tPre"].forEach(function (s) { $(s).addEventListener("input", changed); });
      pv.refresh(cur(), true);
      el.querySelector("#tDel").onclick = function () {
        CRM.confirm("Delete this template? Campaigns made from it keep their content.", "Delete", true).then(function (y) {
          if (y) q(sb().from("crm_templates").delete().eq("id", t.id)).then(function () { CRM.go("templates"); }).catch(function (e) { CRM.toast(e.message, "err"); });
        });
      };
    });
  }

  /* ------------------------------------------------------------ lists */
  function csvCell(v) {
    var s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;          // never a spreadsheet formula
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportCsv(name, ids) {
    if (!ids.length) { CRM.toast("Nobody on this list yet."); return Promise.resolve(); }
    var chunks = []; for (var i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
    return Promise.all(chunks.map(function (ch) { return q(sb().from("crm_contact_list").select("full_name,title,company_name,work_email,marketing_status,owner_id").in("id", ch)); })).then(function (parts) {
      var rows = [].concat.apply([], parts);
      var out = [["Name", "Title", "Company", "Email", "Marketing", "Owner"]].concat(rows.map(function (r) { return [r.full_name, r.title, r.company_name, r.work_email, r.marketing_status, CRM.teamName(r.owner_id)]; }))
        .map(function (r) { return r.map(csvCell).join(","); }).join("\n");
      var a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([out], { type: "text/csv" }));
      a.download = String(name || "list").replace(/[^a-z0-9 _-]/gi, "").trim() + ".csv";
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    });
  }
  function renderLists(el) {
    var fr = frame(el, "lists", "Lists", "Static lists you add people to, and smart segments that keep themselves up to date.", '<button class="crm-btn primary" id="lNew">New list</button>');
    fr.actions.querySelector("#lNew").onclick = function () { newList(); };
    // one exact count per static list (reading member rows would stop at the API's row cap)
    return q(sb().from("crm_lists").select("id,name,kind,description,owner_id,updated_at").order("name")).then(function (lists) {
      return Promise.all(lists.map(function (l) {
        if (l.kind === "smart") return Promise.resolve(null);
        return sb().from("crm_list_members").select("id", { count: "exact", head: true }).eq("list_id", l.id).then(function (res) { return res && !res.error ? res.count : null; }, function () { return null; });
      })).then(function (ns) { var counts = {}; lists.forEach(function (l, i) { counts[l.id] = ns[i]; }); return [lists, counts]; });
    }).then(function (r) {
      var counts = r[1];
      CRM.table(fr.body, [
        { key: "name", label: "List", render: function (l) { return "<b>" + esc(l.name) + "</b>" + (l.description ? '<span class="sub">' + esc(l.description) + "</span>" : ""); } },
        { key: "kind", label: "Kind", render: function (l) { return l.kind === "smart" ? CRM.badge("Smart", "blue") : CRM.badge("Static"); } },
        { key: "n", label: "People", cls: "num", render: function (l) { return l.kind === "smart" ? '<span class="crm-faint">updates itself</span>' : CRM.num(counts[l.id] || 0); }, sort: function (l) { return counts[l.id] || 0; } },
        { key: "owner_id", label: "Owner", render: function (l) { return esc(CRM.teamName(l.owner_id)); } },
        { key: "updated_at", label: "Changed", render: function (l) { return esc(CRM.ago(l.updated_at)); } }
      ], r[0], { onRow: function (l) { CRM.go("list/" + l.id); }, empty: CRM.empty("No lists yet. A smart segment like \"tenants 5,000+ SF with a lease ending in 2028\" is a good first one.") });
    });
  }
  function newList(kind) {
    return new Promise(function (resolve) {
      CRM.modal({ title: "New list", onClose: function () { resolve(null); },
        body: '<div class="crm-field"><label>Name</label><input type="text" name="name"></div>' +
          '<div class="crm-field"><label>Kind</label><select name="kind"><option value="smart"' + (kind === "static" ? "" : " selected") + '>Smart segment: everyone who matches rules, kept up to date</option><option value="static"' + (kind === "static" ? " selected" : "") + ">Static list: people you add by hand</option></select></div>" +
          '<div class="crm-field"><label>Description (optional)</label><input type="text" name="description"></div>',
        actions: [{ label: "Cancel" }, { label: "Create", primary: true, onClick: function (close, wrap) {
          var d = CRM.formData(wrap); if (!d.name) { CRM.toast("Give it a name.", "err"); return false; }
          return q(sb().from("crm_lists").insert({ name: d.name, kind: d.kind, description: d.description, owner_id: CRM.me.id }).select("id").single()).then(function (r) { resolve(r.id); if (!kind) CRM.go("list/" + r.id); });
        } }] });
    });
  }

  // ---- smart segment rules
  var OPT = {
    company_role: [["tenant", "Tenant"], ["landlord", "Landlord"], ["partner", "Referral partner"], ["other", "Other"]],
    company_status: [["prospect", "Prospect"], ["active_client", "Current client"], ["past_client", "Past client"], ["nurture", "Nurture"], ["do_not_contact", "Do not contact"]],
    partner_type: [["broker", "Broker"], ["lawyer", "Lawyer"], ["cpa", "CPA"], ["lender", "Lender"], ["vc", "VC"], ["vendor", "Vendor"], ["other", "Other"]],
    contact_role: [["decision_maker", "Decision maker"], ["influencer", "Influencer"], ["champion", "Champion"], ["gatekeeper", "Gatekeeper"], ["referral_source", "Referral source"], ["other", "Other"]],
    marketing_status: [["none", "Not asked"], ["subscribed", "Signed up"], ["unsubscribed", "Unsubscribed"], ["bounced", "Bounced"], ["complained", "Marked spam"]]
  };
  var FIELDS = [
    ["company_role", "Company type", "in"], ["company_status", "Company status", "in"], ["partner_type", "Partner type", "in"], ["industry", "Industry", "text"],
    ["owner", "Owner", "in"], ["tags", "Tags", "text"], ["contact_role", "Person's role", "in"], ["is_lease_dm", "Lease decision maker", "bool"],
    ["marketing_status", "Marketing status", "in"], ["has_email", "Has an email", "bool"], ["city", "City", "text"], ["submarket", "Submarket", "text"],
    ["sf", "Square feet", "range"], ["lease_end", "Lease ends between", "daterange"], ["in_sequence", "In a sequence", "bool"], ["list", "On a static list", "in"], ["custom", "Custom field", "custom"]
  ];
  function fieldKind(k) { var f = FIELDS.filter(function (x) { return x[0] === k; })[0]; return f ? f[2] : "text"; }
  function ruleEditor(host, filters, ctx, onChange) {
    filters.rules = filters.rules || [];
    function optsFor(field) {
      if (field === "owner") return CRM.team.map(function (p) { return [p.id, CRM.teamName(p.id)]; });
      if (field === "list") return ctx.staticLists.map(function (l) { return [l.id, l.name]; });
      return OPT[field] || [];
    }
    function valueHtml(r, i) {
      var k = fieldKind(r.field), v = r.value;
      if (k === "in") return '<div class="cmk-chips">' + optsFor(r.field).map(function (o) {
        return '<label><input type="checkbox" data-ri="' + i + '" data-v="' + esc(o[0]) + '"' + ((v || []).indexOf(o[0]) >= 0 ? " checked" : "") + ">" + esc(o[1]) + "</label>";
      }).join("") + "</div>";
      if (k === "bool") return '<select data-ri="' + i + '" data-k="bool"><option value="true"' + (v !== false ? " selected" : "") + '>Yes</option><option value="false"' + (v === false ? " selected" : "") + ">No</option></select>";
      if (k === "range") return '<div class="cmk-row"><input type="number" placeholder="Min" data-ri="' + i + '" data-k="min" value="' + esc(v && v.min != null ? v.min : "") + '"><input type="number" placeholder="Max" data-ri="' + i + '" data-k="max" value="' + esc(v && v.max != null ? v.max : "") + '"></div>';
      if (k === "daterange") return '<div class="cmk-row"><input type="date" data-ri="' + i + '" data-k="from" value="' + esc(v && v.from || "") + '"><input type="date" data-ri="' + i + '" data-k="to" value="' + esc(v && v.to || "") + '"></div>';
      if (k === "custom") {
        v = v || {};
        return '<div class="cmk-row"><select data-ri="' + i + '" data-k="key"><option value="">Field…</option>' + ctx.customFields.map(function (cf) {
          return '<option value="' + esc(cf.entity + ":" + cf.key) + '"' + (cf.entity === v.entity && cf.key === v.key ? " selected" : "") + ">" + esc(cf.label) + " (" + (cf.entity === "company" ? "company" : "person") + ")</option>";
        }).join("") + '</select><input type="text" placeholder="Value" data-ri="' + i + '" data-k="text" value="' + esc(v.text || "") + '"></div>';
      }
      return '<input type="text" data-ri="' + i + '" data-k="text" value="' + esc(typeof v === "string" ? v : "") + '" placeholder="' + (r.field === "tags" ? "vip, biotech" : "") + '">';
    }
    function opHtml(r, i) {
      var k = fieldKind(r.field), ops;
      if (k === "in") ops = [["in", "is any of"], ["not_in", "is none of"]];
      else if (k === "text") ops = [["contains", r.field === "tags" ? "has any of" : "contains"], ["not_contains", r.field === "tags" ? "has none of" : "doesn't contain"]];
      else if (k === "custom") ops = [["eq", "is"], ["contains", "contains"], ["empty", "is empty"], ["not_empty", "is filled in"]];
      else return '<span class="crm-faint" style="padding-top:8px">' + (k === "bool" ? "is" : "between") + "</span>";
      return '<select data-ri="' + i + '" data-k="op">' + ops.map(function (o) { return '<option value="' + o[0] + '"' + (r.op === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("") + "</select>";
    }
    function draw() {
      host.innerHTML = '<div class="cmk-row" style="margin-bottom:8px">People who match <select id="sMatch" style="width:auto"><option value="all"' + (filters.match !== "any" ? " selected" : "") + '>all</option><option value="any"' + (filters.match === "any" ? " selected" : "") + ">any</option></select> of these rules:</div>" +
        filters.rules.map(function (r, i) {
          return '<div class="cmk-rule"><select data-ri="' + i + '" data-k="field">' + FIELDS.map(function (f) { return '<option value="' + f[0] + '"' + (f[0] === r.field ? " selected" : "") + ">" + esc(f[1]) + "</option>"; }).join("") + "</select>" +
            opHtml(r, i) + "<div>" + valueHtml(r, i) + '</div><button class="crm-btn sm ghost" data-del="' + i + '" title="Remove rule">&times;</button></div>';
        }).join("") + '<div style="margin-top:10px"><button class="crm-btn sm" id="sAdd">+ Rule</button></div>';
    }
    host.addEventListener("change", function (e) {
      var t = e.target;
      if (t.id === "sMatch") { filters.match = t.value; onChange(); return; }
      var i = t.getAttribute("data-ri"); if (i == null) return;
      var r = filters.rules[+i], k = t.getAttribute("data-k");
      if (k === "field") { r.field = t.value; r.op = null; r.value = fieldKind(t.value) === "in" ? [] : fieldKind(t.value) === "bool" ? true : null; draw(); onChange(); return; }
      if (t.hasAttribute("data-v")) { var v = t.getAttribute("data-v"); r.value = (r.value || []).filter(function (x) { return x !== v; }); if (t.checked) r.value.push(v); if (!r.op) r.op = "in"; }
      else if (k === "op") { r.op = t.value; }
      else if (k === "bool") { r.value = t.value === "true"; }
      else if (k === "min" || k === "max" || k === "from" || k === "to") { r.value = Object.assign({}, r.value || {}); r.value[k] = t.value; }
      else if (k === "key") { var p = t.value.split(":"); r.value = Object.assign({}, r.value || {}, { entity: p[0], key: p[1] || "" }); }
      else if (k === "text") { if (fieldKind(r.field) === "custom") { r.value = Object.assign({}, r.value || {}, { text: t.value }); } else r.value = t.value; }
      onChange();
    });
    host.addEventListener("input", function (e) { if (e.target.getAttribute("data-k") === "text" || e.target.type === "number") e.target.dispatchEvent(new Event("change", { bubbles: true })); });
    host.addEventListener("click", function (e) {
      if (e.target.id === "sAdd") { filters.rules.push({ field: "company_role", op: "in", value: ["tenant"] }); draw(); onChange(); }
      var d = e.target.closest("[data-del]"); if (d) { filters.rules.splice(+d.getAttribute("data-del"), 1); draw(); onChange(); }
    });
    draw();
  }

  function renderList(el, args) {
    return Promise.all([
      q(sb().from("crm_lists").select("*").eq("id", args[0]).maybeSingle()),
      q(sb().from("crm_lists").select("id,name").eq("kind", "static").order("name")),
      q(sb().from("crm_custom_fields").select("entity,key,label").order("sort_order")).catch(function () { return []; })
    ]).then(function (r) {
      var l = r[0];
      if (!l) { el.innerHTML = CRM.empty("That list wasn't found."); return; }
      var fr = frame(el, "lists", l.name, (l.kind === "smart" ? CRM.badge("Smart segment", "blue") : CRM.badge("Static list")) + (l.description ? " · " + esc(l.description) : ""),
        '<button class="crm-btn" data-a="csv">Export CSV</button><button class="crm-btn" data-a="rename">Rename</button><button class="crm-btn danger" data-a="delete">Delete</button>', ["lists", "Lists"]);
      fr.actions.addEventListener("click", function (e) {
        var b = e.target.closest("[data-a]"); if (!b) return;
        var a = b.getAttribute("data-a");
        if (a === "csv") CRM.getListContactIds(l.id).then(function (ids) { return exportCsv(l.name, ids); }).catch(function (err) { CRM.toast(err.message, "err"); });
        if (a === "rename") CRM.modal({ title: "Rename list", body: '<div class="crm-field"><label>Name</label><input type="text" name="name" value="' + esc(l.name) + '"></div><div class="crm-field"><label>Description</label><input type="text" name="description" value="' + esc(l.description || "") + '"></div>',
          actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, wrap) { var d = CRM.formData(wrap); if (!d.name) return false; return q(sb().from("crm_lists").update({ name: d.name, description: d.description }).eq("id", l.id)).then(function () { CRM.refresh(); }); } }] });
        if (a === "delete") CRM.confirm("Delete this list? Campaigns that used it keep their history, and nobody is removed from the CRM.", "Delete", true).then(function (y) {
          if (y) q(sb().from("crm_lists").delete().eq("id", l.id)).then(function () { CRM.go("lists"); }).catch(function (err) { CRM.toast(err.message, "err"); });
        });
      });
      if (l.kind === "smart") return smartList(fr.body, l, { staticLists: r[1], customFields: r[2] || [] });
      return staticList(fr.body, l);
    });
  }
  function smartList(host, l, ctx) {
    var filters = JSON.parse(JSON.stringify(l.filters || { match: "all", rules: [] }));
    host.innerHTML = '<div class="crm-card"><h3>Rules <span><span class="cmk-saved" id="sSaved"></span></span></h3><div id="sRules"></div></div>' +
      '<div class="crm-card"><h3>Who matches <span class="crm-faint" id="sCount"></span></h3><div id="sSample"></div></div>';
    var saveT, countT, seq = 0;
    function count() {
      clearTimeout(countT);
      countT = setTimeout(function () {
        var my = ++seq; host.querySelector("#sCount").textContent = "Counting…";
        api("segment_preview", { filters: filters }).then(function (r) {
          if (my !== seq) return;
          host.querySelector("#sCount").textContent = CRM.num(r.count) + " people · " + CRM.num(r.emailable) + " can get marketing email";
          CRM.table(host.querySelector("#sSample"), [
            { key: "name", label: "Name", render: function (p) { return '<a href="#person/' + p.id + '">' + esc(p.name) + "</a>" + (p.title ? '<span class="sub">' + esc(p.title) + "</span>" : ""); } },
            { key: "company", label: "Company" }, { key: "email", label: "Email" }
          ], r.sample, { empty: CRM.empty("Nobody matches yet.") });
          if (r.count > r.sample.length) host.querySelector("#sSample").insertAdjacentHTML("beforeend", '<p class="crm-faint">Showing ' + r.sample.length + " of " + CRM.num(r.count) + ". Export CSV for everyone.</p>");
        }).catch(function (e) { if (my === seq) host.querySelector("#sCount").textContent = e.message; });
      }, 450);
    }
    function changed() {
      host.querySelector("#sSaved").textContent = "Unsaved"; count();
      clearTimeout(saveT); saveT = setTimeout(function () {
        q(sb().from("crm_lists").update({ filters: filters }).eq("id", l.id)).then(function () { host.querySelector("#sSaved").textContent = "Saved"; }).catch(function (e) { CRM.toast(e.message, "err"); });
      }, 900);
    }
    ruleEditor(host.querySelector("#sRules"), filters, ctx, changed);
    count();
  }
  function staticList(host, l) {
    host.innerHTML = '<div class="crm-card"><h3>People <span><button class="crm-btn sm" id="mAdd">Add people</button></span></h3><div id="mTbl"><div class="crm-loading">Loading…</div></div></div>';
    function load() {
      return q(sb().from("crm_list_members").select("id,contact_id,added_at").eq("list_id", l.id).limit(5000)).then(function (ms) {
        var ids = ms.map(function (m) { return m.contact_id; });
        var chunks = []; for (var i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
        return Promise.all(chunks.map(function (ch) { return q(sb().from("crm_contact_list").select("id,full_name,title,company_name,company_id,work_email,marketing_status").in("id", ch)); })).then(function (parts) {
          var rows = [].concat.apply([], parts);
          CRM.table(host.querySelector("#mTbl"), [
            { key: "full_name", label: "Name", render: function (p) { return '<a href="#person/' + p.id + '">' + esc(p.full_name) + "</a>" + (p.title ? '<span class="sub">' + esc(p.title) + "</span>" : ""); } },
            { key: "company_name", label: "Company", render: function (p) { return '<a href="#company/' + p.company_id + '">' + esc(p.company_name) + "</a>"; } },
            { key: "work_email", label: "Email" },
            { key: "marketing_status", label: "Marketing", render: function (p) { var o = (OPT.marketing_status.filter(function (x) { return x[0] === p.marketing_status; })[0] || [0, p.marketing_status])[1]; return CRM.badge(o, p.marketing_status === "subscribed" ? "green" : p.marketing_status === "none" ? "" : "red"); } },
            { key: "x", label: "", render: function (p) { return '<button class="crm-btn sm ghost" data-rm="' + p.id + '">Remove</button>'; } }
          ], rows, { sortKey: "full_name", empty: CRM.empty("Nobody on this list yet. Add people here, or tick people on the People page and choose Add to list.") });
        });
      });
    }
    host.addEventListener("click", function (e) {
      var rm = e.target.closest("[data-rm]");
      if (rm) q(sb().from("crm_list_members").delete().eq("list_id", l.id).eq("contact_id", rm.getAttribute("data-rm"))).then(load).catch(function (err) { CRM.toast(err.message, "err"); });
      if (e.target.id === "mAdd") addPeople(l.id).then(load);
    });
    return load();
  }
  function addPeople(listId) {
    return new Promise(function (resolve) {
      var picked = {};
      var m = CRM.modal({ title: "Add people", wide: true, onClose: function () { resolve(); },
        body: '<div class="crm-field"><input type="text" id="apQ" placeholder="Search by name, email or company"></div><div id="apRes" class="crm-faint">Type at least two letters.</div>',
        actions: [{ label: "Done" }, { label: "Add ticked people", primary: true, onClick: function () {
          var ids = Object.keys(picked); if (!ids.length) { CRM.toast("Tick someone first.", "err"); return false; }
          return addMembers(listId, ids).then(function (n) { CRM.toast("Added " + n + "."); });
        } }] });
      var inp = m.el.querySelector("#apQ"), res = m.el.querySelector("#apRes");
      inp.addEventListener("input", CRM.debounce(function () {
        var s = inp.value.trim(); if (s.length < 2) { res.textContent = "Type at least two letters."; return; }
        var pat = "%" + s.replace(/[%_,()]/g, " ") + "%";
        q(sb().from("crm_contact_list").select("id,full_name,company_name,work_email").or("full_name.ilike." + pat + ",work_email.ilike." + pat + ",company_name.ilike." + pat).limit(40)).then(function (rows) {
          res.className = "";
          res.innerHTML = rows.length ? rows.map(function (p) { return '<label class="crm-check"><input type="checkbox" data-id="' + p.id + '"' + (picked[p.id] ? " checked" : "") + "> <b>" + esc(p.full_name) + "</b> <span class=\"crm-faint\">" + esc(p.company_name) + (p.work_email ? " · " + esc(p.work_email) : "") + "</span></label>"; }).join("") : '<span class="crm-faint">No matches.</span>';
        }).catch(function (e) { res.textContent = e.message; });
      }, 250));
      res.addEventListener("change", function (e) { var id = e.target.getAttribute("data-id"); if (id) { if (e.target.checked) picked[id] = 1; else delete picked[id]; } });
    });
  }
  function addMembers(listId, ids) {
    var rows = ids.map(function (id) { return { list_id: listId, contact_id: id }; });
    var chunks = []; for (var i = 0; i < rows.length; i += 500) chunks.push(rows.slice(i, i + 500));
    return Promise.all(chunks.map(function (ch) { return q(sb().from("crm_list_members").upsert(ch, { onConflict: "list_id,contact_id", ignoreDuplicates: true })); })).then(function () { return ids.length; });
  }

  /* ------------------------------------------------------------ exports for other modules */
  CRM.listsAvailable = true;
  CRM.getListContactIds = function (listId) { return api("list_ids", { list_id: listId }).then(function (r) { return r.ids || []; }); };
  CRM.addToList = function (contactIds) {
    contactIds = (contactIds || []).filter(Boolean);
    if (!contactIds.length) { CRM.toast("Pick some people first."); return Promise.resolve(null); }
    return q(sb().from("crm_lists").select("id,name").eq("kind", "static").order("name")).then(function (lists) {
      return new Promise(function (resolve) {
        var done = false;
        CRM.modal({ title: "Add " + contactIds.length + (contactIds.length === 1 ? " person" : " people") + " to a list", onClose: function () { if (!done) resolve(null); },
          body: (lists.length ? '<label class="crm-check"><input type="radio" name="mode" value="existing" checked> An existing list</label><div class="crm-field"><select name="list">' +
            lists.map(function (l) { return '<option value="' + l.id + '">' + esc(l.name) + "</option>"; }).join("") + "</select></div>" : "") +
            '<label class="crm-check"><input type="radio" name="mode" value="new"' + (lists.length ? "" : " checked") + '> A new list</label><div class="crm-field"><input type="text" name="name" placeholder="New list name"></div>' +
            '<p class="crm-faint">Smart segments fill themselves, so people are added to static lists only.</p>',
          actions: [{ label: "Cancel" }, { label: "Add", primary: true, onClick: function (close, wrap) {
            var d = CRM.formData(wrap);
            var p = d.mode === "new" || !lists.length
              ? (d.name ? q(sb().from("crm_lists").insert({ name: d.name, kind: "static", owner_id: CRM.me.id }).select("id").single()).then(function (r) { return r.id; }) : Promise.reject(new Error("Name the new list.")))
              : Promise.resolve(d.list);
            return p.then(function (listId) {
              return addMembers(listId, contactIds).then(function () { done = true; CRM.toast("Added to the list."); resolve(listId); });
            });
          } }] });
      });
    }).catch(function (e) { CRM.toast(e.message, "err"); return null; });
  };

  /* ------------------------------------------------------------ automations */
  function renderAutomations(el) {
    var fr = frame(el, "automations", "Automations", "Quarterly nurture and lease-date emails. Each is off until approved, then sends on weekday mornings by the same rules as campaigns.");
    fr.body.innerHTML = '<div id="cmkReady"></div><div class="crm-card"><h3>Quarterly nurture <button class="crm-btn" data-new="nurture">New nurture</button></h3><p class="crm-faint">Each person gets at most one email per cadence (every ' +
      esc((CRM.settings && CRM.settings.nurture_every_days) || 91) + ' days), rotating through the templates you choose. It stops for anyone who replies, starts a sequence, unsubscribes or becomes a client.</p><div id="aN"></div></div>' +
      '<div class="crm-card"><h3>Lease-date triggers <button class="crm-btn" data-new="lease_trigger">New trigger</button></h3><p class="crm-faint">Email the decision maker a set number of months before their lease ends. Fires once per lease. The email never mentions the lease date or size.</p><div id="aL"></div></div>';
    readinessBanner(fr.body.querySelector("#cmkReady"));
    return Promise.all([
      q(sb().from("crm_campaigns").select("*").in("kind", ["nurture", "lease_trigger"]).order("created_at")),
      q(sb().from("crm_templates").select("id,name").order("name")),
      q(sb().from("crm_lists").select("id,name").order("name"))
    ]).then(function (r) {
      var rows = r[0], tpls = r[1], lists = r[2];
      var tname = function (id) { return (tpls.filter(function (t) { return t.id === id; })[0] || {}).name || "(deleted template)"; };
      function summary(c) {
        var a = c.automation || {};
        if (c.kind === "nurture") return esc(c.list_id ? "List: " + ((lists.filter(function (l) { return l.id === c.list_id; })[0] || {}).name || "?") : "Companies marked Nurture") + " · " + esc((a.template_ids || []).map(tname).join(", ") || "no templates");
        return esc((a.months_before || "?") + " months before · " + tname(a.template_id) + (a.min_sf || a.max_sf ? " · " + (a.min_sf ? CRM.num(a.min_sf) : "0") + "–" + (a.max_sf ? CRM.num(a.max_sf) : "any") + " SF" : "") + ((a.company_roles || []).length ? " · " + a.company_roles.join(", ") : ""));
      }
      function draw(host, kind) {
        CRM.table(host, [
          { key: "name", label: "Name", render: function (c) { return "<b>" + esc(c.name) + '</b><span class="sub">' + summary(c) + "</span>" + (c.last_error && c.status === "approved" ? '<span class="sub" style="color:#B42318">' + esc(c.last_error) + "</span>" : ""); } },
          { key: "status", label: "Status", render: statusBadge },
          { key: "sent", label: "Sent", cls: "num", render: function (c) { return CRM.num((c.stats || {}).sent || 0); } },
          { key: "open", label: "Opened", cls: "num", render: function (c) { return pct((c.stats || {}).opens, (c.stats || {}).sent); } },
          { key: "x", label: "", render: function (c) {
            var b = '<button class="crm-btn sm" data-x="preview" data-id="' + c.id + '">Next 30 days</button> ';
            if (c.status === "draft") b += '<button class="crm-btn sm" data-x="edit" data-id="' + c.id + '">Edit</button> <button class="crm-btn sm" data-x="test" data-id="' + c.id + '">Test to me</button> ' + (canSend() ? '<button class="crm-btn sm primary" data-x="approve" data-id="' + c.id + '">Approve + turn on</button> ' : "") + '<button class="crm-btn sm danger" data-x="delete" data-id="' + c.id + '">Delete</button>';
            else if (canSend() && c.status === "approved") b += '<button class="crm-btn sm" data-x="cancel" data-id="' + c.id + '">Turn off</button>';
            else if (canSend() && c.status === "paused") b += '<button class="crm-btn sm" data-x="resume" data-id="' + c.id + '">Turn on</button> <button class="crm-btn sm" data-x="unapprove" data-id="' + c.id + '">Back to draft</button>';
            return b;
          } }
        ], rows.filter(function (c) { return c.kind === kind; }), { empty: CRM.empty(kind === "nurture" ? "No nurture yet." : "No lease triggers yet.") });
      }
      draw(fr.body.querySelector("#aN"), "nurture"); draw(fr.body.querySelector("#aL"), "lease_trigger");
      fr.body.addEventListener("click", function (e) {
        var nb = e.target.closest("[data-new]"); if (nb) return editAutomation({ kind: nb.getAttribute("data-new"), automation: {} }, tpls, lists);
        var b = e.target.closest("[data-x]"); if (!b) return;
        var c = rows.filter(function (x) { return x.id === b.getAttribute("data-id"); })[0]; if (!c) return;
        var x = b.getAttribute("data-x");
        if (x === "edit") return editAutomation(c, tpls, lists);
        if (x === "preview") return previewAutomation(c);
        if (x === "delete") return CRM.confirm("Delete this automation?", "Delete", true).then(function (y) { if (y) q(sb().from("crm_campaigns").delete().eq("id", c.id)).then(CRM.refresh).catch(function (err) { CRM.toast(err.message, "err"); }); });
        var map = { test: "test_send", approve: "approve", cancel: "cancel", resume: "resume", unapprove: "unapprove" };
        var go = function () { api(map[x], { campaign_id: c.id }).then(function (r2) { CRM.toast(r2.message || "Done."); if (x !== "test") CRM.refresh(); }).catch(function (err) { CRM.toast(err.message, "err"); }); };
        if (x === "approve") return CRM.confirm("Turn this on? It approves the chosen templates as they are now and sends on weekday mornings once sending is set up. Check \"Next 30 days\" first.", "Approve + turn on").then(function (y) { if (y) go(); });
        go();
      });
    });
  }
  function editAutomation(c, tpls, lists) {
    var a = c.automation || {}, nurture = c.kind === "nurture";
    if (!tpls.length) { CRM.toast("Make a template first (Templates tab)."); return; }
    var roles = a.company_roles || ["tenant"];
    var body = '<div class="crm-field"><label>Name</label><input type="text" name="name" value="' + esc(c.name || (nurture ? "Quarterly nurture" : "24 months before lease end")) + '"></div>' +
      (nurture
        ? '<div class="crm-field"><label>Who</label><select name="list_id"><option value="">Everyone at companies marked Nurture</option>' + lists.map(function (l) { return '<option value="' + l.id + '"' + (l.id === c.list_id ? " selected" : "") + ">List: " + esc(l.name) + "</option>"; }).join("") + "</select></div>" +
          '<div class="crm-field"><label>Templates to rotate (in order)</label><div class="cmk-chips">' + tpls.map(function (t) { return '<label><input type="checkbox" name="t_' + t.id + '"' + ((a.template_ids || []).indexOf(t.id) >= 0 ? " checked" : "") + ">" + esc(t.name) + "</label>"; }).join("") + "</div></div>"
        : '<div class="crm-grid2"><div class="crm-field"><label>Months before the lease ends</label><input type="number" name="months_before" min="1" max="60" value="' + esc(a.months_before || 24) + '"></div>' +
          '<div class="crm-field"><label>Template</label><select name="template_id">' + tpls.map(function (t) { return '<option value="' + t.id + '"' + (t.id === a.template_id ? " selected" : "") + ">" + esc(t.name) + "</option>"; }).join("") + "</select></div>" +
          '<div class="crm-field"><label>Smallest space (SF)</label><input type="number" name="min_sf" value="' + esc(a.min_sf == null ? "" : a.min_sf) + '"></div><div class="crm-field"><label>Largest space (SF)</label><input type="number" name="max_sf" value="' + esc(a.max_sf == null ? "" : a.max_sf) + '"></div></div>' +
          '<div class="crm-field"><label>Company types</label><div class="cmk-chips">' + OPT.company_role.map(function (o) { return '<label><input type="checkbox" name="r_' + o[0] + '"' + (roles.indexOf(o[0]) >= 0 ? " checked" : "") + ">" + esc(o[1]) + "</label>"; }).join("") + "</div></div>" +
          '<p class="crm-faint">Goes to the person marked as the lease decision maker. Current clients and do-not-contact companies are skipped.</p>') +
      '<label class="crm-check"><input type="checkbox" name="only_subscribed"' + (c.only_subscribed ? " checked" : "") + "> Only people who signed up</label>";
    CRM.modal({ title: (c.id ? "Edit " : "New ") + (nurture ? "nurture" : "lease trigger"), body: body, actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, wrap) {
      var d = CRM.formData(wrap), auto = {};
      if (nurture) { auto.template_ids = tpls.filter(function (t) { return d["t_" + t.id]; }).map(function (t) { return t.id; }); if (!d.list_id) auto.company_status = "nurture"; }
      else {
        auto.months_before = Math.max(1, Math.min(60, parseInt(d.months_before, 10) || 24)); auto.template_id = d.template_id;
        auto.min_sf = d.min_sf ? +d.min_sf : null; auto.max_sf = d.max_sf ? +d.max_sf : null;
        auto.company_roles = OPT.company_role.filter(function (o) { return d["r_" + o[0]]; }).map(function (o) { return o[0]; });
      }
      var row = { name: d.name || "Automation", kind: c.kind, list_id: nurture ? d.list_id || null : null, only_subscribed: !!d.only_subscribed, automation: auto };
      var p = c.id ? q(sb().from("crm_campaigns").update(row).eq("id", c.id)) : q(sb().from("crm_campaigns").insert(Object.assign({ sender_id: CRM.me.id }, row)));
      return p.then(function () { CRM.toast("Saved. It stays off until approved."); CRM.refresh(); });
    } }] });
  }
  function previewAutomation(c) {
    var m = CRM.modal({ title: "Next 30 days: " + c.name, wide: true, body: '<div class="crm-loading">Working it out…</div>' });
    api("automation_preview", { campaign_id: c.id }).then(function (r) {
      var b = m.el.querySelector(".crm-modal-b");
      var sk = Object.keys(r.skipped || {}).filter(function (k) { return r.skipped[k]; });
      b.innerHTML = "<p><b>" + CRM.num(r.count) + "</b> email" + (r.count === 1 ? "" : "s") + " would go out in the next 30 days" + (c.status === "approved" ? "." : " once this is approved.") + "</p>" +
        (sk.length ? '<p class="crm-faint">Left out: ' + sk.map(function (k) { return esc(k) + " (" + CRM.num(r.skipped[k]) + ")"; }).join(", ") + "</p>" : "") + '<div id="apT"></div>';
      CRM.table(b.querySelector("#apT"), [
        { key: "date", label: "Date", render: function (x) { return esc(CRM.fmtDate(x.date)); } }, { key: "name", label: "Person" }, { key: "company", label: "Company" }, { key: "email", label: "Email" }, { key: "template", label: "Template" }
      ], r.rows, { empty: CRM.empty("Nothing in the next 30 days.") });
    }).catch(function (e) { m.el.querySelector(".crm-modal-b").innerHTML = CRM.empty(esc(e.message)); });
  }

  /* ------------------------------------------------------------ brand kit */
  var FONTS = [["Georgia, serif", "Georgia (serif)"], ["'Times New Roman', Times, serif", "Times (serif)"], ["Palatino, 'Palatino Linotype', serif", "Palatino (serif)"],
    ["Helvetica, Arial, sans-serif", "Helvetica / Arial (sans)"], ["Verdana, Geneva, sans-serif", "Verdana (sans)"], ["Tahoma, Geneva, sans-serif", "Tahoma (sans)"], ["'Trebuchet MS', Helvetica, sans-serif", "Trebuchet (sans)"]];
  var SAMPLE = [
    { type: "heading", level: 1, text: "December market update" },
    { type: "text", text: "Hi {{first_name|there}},\n\nHere is what moved in the office market this month, and what it means if your lease is coming up. [Read the full report](https://example.com)." },
    { type: "stats", items: [{ value: "18.4%", label: "Office vacancy" }, { value: "$54.00", label: "Avg asking, $/SF/yr" }, { value: "1.2M SF", label: "Leased this quarter" }] },
    { type: "button", label: "Talk to us", url: "https://example.com" },
    { type: "signature", name: "Your name", title: "Principal" }
  ];
  CRM.renderBrandSettings = function (host) {
    css();
    // a fresh inner box each time, so re-drawing never stacks event handlers
    host.innerHTML = "<div></div>";
    var el = host.firstChild;
    var s = CRM.settings || {}, b = Object.assign({}, s.brand || {}), admin = CRM.isAdmin(), d = admin ? "" : " disabled";
    el.innerHTML = '<div class="cmk-ed"><div>' +
      (admin ? "" : '<div class="cmk-banner">Only an admin can change the brand kit.</div>') +
      '<div class="crm-card"><h3>Look</h3>' +
      '<div class="crm-field"><label>Logo</label>' + (b.logo_url ? '<img class="cmk-logo" src="' + esc(CRM.safeUrl(b.logo_url)) + '" alt="Logo">' : '<div class="crm-faint">No logo yet: the firm name is shown instead.</div>') +
      (admin ? '<input type="file" id="bLogo" accept="image/png,image/jpeg,image/gif,image/webp">' + (b.logo_url ? ' <button class="crm-btn sm ghost" id="bLogoX">Remove</button>' : "") : "") + "</div>" +
      '<div class="cmk-colors"><div class="crm-field"><label>Main colour</label><input type="color" name="primary" value="' + esc(b.primary || "#1F2937") + '"' + d + '></div><div class="crm-field"><label>Accent</label><input type="color" name="accent" value="' + esc(b.accent || "#B08D57") + '"' + d + '></div><div class="crm-field"><label>Background</label><input type="color" name="background" value="' + esc(b.background || "#F7F5F0") + '"' + d + "></div></div>" +
      '<div class="crm-grid2"><div class="crm-field"><label>Heading font</label><select name="font_heading"' + d + ">" + FONTS.map(function (f) { return '<option value="' + esc(f[0]) + '"' + (f[0] === b.font_heading ? " selected" : "") + ">" + esc(f[1]) + "</option>"; }).join("") + "</select></div>" +
      '<div class="crm-field"><label>Body font</label><select name="font_body"' + d + ">" + FONTS.map(function (f) { return '<option value="' + esc(f[0]) + '"' + (f[0] === (b.font_body || "Helvetica, Arial, sans-serif") ? " selected" : "") + ">" + esc(f[1]) + "</option>"; }).join("") + "</select></div></div>" +
      '<div class="crm-field"><label>Footer note (optional)</label><input type="text" name="footer_note" value="' + esc(b.footer_note || "") + '" maxlength="300"' + d + "></div></div>" +
      '<div class="crm-card"><h3>Sending</h3>' +
      '<div class="crm-field"><label>Mailing address (shown in every email; required by law)</label><textarea name="mailing_address" rows="2"' + d + ">" + esc(s.mailing_address || "") + "</textarea></div>" +
      '<div class="crm-field"><label>Sending domain</label><input type="text" name="sending_domain" placeholder="news.yourfirm.com" value="' + esc(s.sending_domain || "") + '"' + d + "></div>" +
      '<div class="crm-grid2"><div class="crm-field"><label>From name</label><input type="text" name="from_name" placeholder="Your firm\'s name" value="' + esc(s.from_name || "") + '"' + d + "></div>" +
      '<div class="crm-field"><label>From email (on the sending domain)</label><input type="email" name="from_email" placeholder="hello@news.yourfirm.com" value="' + esc(s.from_email || "") + '"' + d + "></div></div>" +
      '<div class="crm-field"><label>Reply-to (where replies go)</label><input type="email" name="reply_to" value="' + esc(s.reply_to || "") + '"' + d + "></div>" +
      (admin ? '<button class="crm-btn primary" id="bSave">Save brand kit</button>' : "") + "</div>" +
      '<div class="crm-card"><h3>Ready to send <button class="crm-btn sm" id="bCheck">Check domain</button></h3><ul class="cmk-check" id="bList"></ul></div>' +
      '</div><div class="cmk-pv" id="bPv"></div></div>';
    var pv = previewPane(el.querySelector("#bPv"));
    function vals() {
      var f = {}; el.querySelectorAll("[name]").forEach(function (x) { f[x.name] = x.value.trim(); }); return f;
    }
    function brandOf(f) { return Object.assign({}, b, { primary: f.primary, accent: f.accent, background: f.background, font_heading: f.font_heading, font_body: f.font_body, footer_note: f.footer_note || null }); }
    function checklist(domainState) {
      var f = vals(), dom = f.sending_domain.toLowerCase(), from = f.from_email.toLowerCase();
      var fromOk = !!from && !!dom && from.split("@")[1] === dom;
      var rows = [
        [!!dom && domainState === "verified", "Sending domain verified in Resend", !dom ? "Add the sending domain above." : domainState === "verified" ? "Verified." : domainState ? "Resend says: " + domainState : "Andrew to verify " + dom + " in Resend (add its DNS records), then press Check domain."],
        [!!f.mailing_address, "Mailing address", f.mailing_address ? "Shown in every email footer." : "Add the firm's mailing address."],
        [fromOk, "From address on the sending domain", fromOk ? f.from_email : from ? "Must end in @" + (dom || "the sending domain") : "Add the From email."]
      ];
      el.querySelector("#bList").innerHTML = rows.map(function (r) { return "<li>" + (r[0] ? "&#9989; " : "&#9744; ") + "<b>" + esc(r[1]) + '</b> <span class="crm-faint">' + esc(r[2]) + "</span></li>"; }).join("");
    }
    var domainState = null;
    function refresh() { var f = vals(); pv.refresh({ blocks: SAMPLE, subject: "Sample", preheader: "A look at this month", brand: brandOf(f), mailing_address: f.mailing_address }); checklist(domainState); }
    el.addEventListener("input", CRM.debounce(refresh, 300));
    el.addEventListener("change", function (e) { if (e.target.tagName === "SELECT" || e.target.type === "color") refresh(); });
    refresh();
    el.querySelector("#bCheck").onclick = function () {
      api("check_domain").then(function (r) { domainState = r.status || null; CRM.toast(r.message); checklist(domainState); }).catch(function (e) { CRM.toast(e.message, "err"); });
    };
    function save(extra) {
      var f = vals();
      var dom = f.sending_domain.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (f.from_email && dom && f.from_email.toLowerCase().split("@")[1] !== dom) { CRM.toast("The From email must be on " + dom + ".", "err"); return Promise.resolve(); }
      var row = { brand: Object.assign(brandOf(f), extra || {}), mailing_address: f.mailing_address || null, sending_domain: dom || null, from_name: f.from_name || null,
        from_email: f.from_email ? f.from_email.toLowerCase() : null, reply_to: f.reply_to || null, updated_by: CRM.me.id, updated_at: new Date().toISOString() };
      return q(sb().from("crm_settings").update(row).eq("org_id", CRM.me.org_id)).then(function () { return CRM.reloadSettings(); }).then(function () { CRM.toast("Brand kit saved."); });
    }
    if (admin) {
      el.querySelector("#bSave").onclick = function () { save().catch(function (e) { CRM.toast(e.message, "err"); }); };
      el.querySelector("#bLogo").onchange = function (e) {
        upload(e.target.files[0], "logo").then(function (url) { b.logo_url = url; return save({ logo_url: url }); }).then(function () { CRM.renderBrandSettings(host); }).catch(function (err) { CRM.toast(err.message, "err"); });
      };
      var x = el.querySelector("#bLogoX");
      if (x) x.onclick = function () { b.logo_url = null; save({ logo_url: null }).then(function () { CRM.renderBrandSettings(host); }).catch(function (err) { CRM.toast(err.message, "err"); }); };
    }
  };
  function renderBrand(el) {
    var fr = frame(el, "brand", "Brand kit", "How marketing emails look and where they come from. Separate from the website brand.");
    return CRM.reloadSettings().then(function () { CRM.renderBrandSettings(fr.body); });
  }

  /* ------------------------------------------------------------ register */
  CRM.register("campaigns", { tab: "Campaigns", order: 60, render: renderCampaigns });
  CRM.register("campaign", { parent: "campaigns", title: "Campaign", render: renderCampaign });
  CRM.register("lists", { parent: "campaigns", title: "Lists", render: renderLists });
  CRM.register("list", { parent: "campaigns", title: "List", render: renderList });
  CRM.register("templates", { parent: "campaigns", title: "Templates", render: renderTemplates });
  CRM.register("template", { parent: "campaigns", title: "Template", render: renderTemplate });
  CRM.register("automations", { parent: "campaigns", title: "Automations", render: renderAutomations });
  CRM.register("brand", { parent: "campaigns", title: "Brand kit", render: renderBrand });
})();
