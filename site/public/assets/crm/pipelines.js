/* Vantage CRM — Pipelines: four boards with stages.
 *
 *   #pipelines/prospecting  prospect_tenancies by outreach_status
 *   #pipelines/deals        deals by stage (never shown to assistants; cards open deals.html)
 *   #pipelines/renewals     crm_opportunities, stages from crm_stages
 *   #pipelines/partners     crm_opportunities, stages from crm_stages
 *
 * Desktop: drag a card to another column. Phone: each card has a stage menu.
 * Every move is optimistic (rolled back with a message if the save fails) and
 * writes a 'stage' entry to the company's timeline.
 */
(function () {
  "use strict";

  var PIPES = [
    { key: "prospecting", label: "Prospecting" },
    { key: "deals", label: "Active deals", money: true },
    { key: "renewals", label: "Renewals" },
    { key: "partners", label: "Referral partners" }
  ];
  var PROSPECT_STAGES = [
    { key: "not_started", label: "Not started" },
    { key: "in_program", label: "In sequence" },
    { key: "responded", label: "Replied" },
    { key: "meeting", label: "Meeting" },
    { key: "client", label: "Client" },
    { key: "program_complete", label: "Sequence finished" },
    { key: "stopped", label: "Stopped" }
  ];
  var DEAL_STAGES = [
    { key: "needs", label: "Needs" },
    { key: "touring", label: "Touring" },
    { key: "evaluating", label: "Evaluating" },
    { key: "proposals", label: "Proposals" },
    { key: "negotiation", label: "Negotiation" },
    { key: "executed", label: "Executed", outcome: "won" },
    { key: "dead", label: "Lost", outcome: "lost", collapsed: true }
  ];
  var MAX_CARDS = 120;   // per column on the board; the table shows everything

  /* ---------------- pure helpers (tested in tools/crm-pipelines.test.js) ---------------- */
  // open stages by sort_order, then won, then lost
  function orderStages(stages) {
    var rank = function (s) { return s.outcome === "won" ? 1 : s.outcome === "lost" ? 2 : 0; };
    return stages.slice().sort(function (a, b) { return (rank(a) - rank(b)) || ((a.sort_order || 0) - (b.sort_order || 0)); });
  }
  // items into columns; an item whose stage isn't a column goes in the first column
  function groupByStage(items, stages) {
    var g = {}; stages.forEach(function (s) { g[s.key] = []; });
    items.forEach(function (it) { (g[it.stage] ? g[it.stage] : g[stages[0].key]).push(it); });
    return g;
  }
  function sumValue(items) {
    var t = 0, any = false;
    items.forEach(function (it) { if (it.value != null && isFinite(+it.value)) { t += +it.value; any = true; } });
    return any ? t : null;
  }
  // estimated commission like the prospect_pipeline view: SF x rent x term x commission %
  function estCommission(t) {
    var sf = t.sf_actual != null ? +t.sf_actual : (t.sf_estimated != null ? +t.sf_estimated : null);
    var m = (t.building && t.building.market) || {};
    var rent = t.market_rent_psf != null ? +t.market_rent_psf : (m.market_rent_psf != null ? +m.market_rent_psf : null);
    var term = m.lease_term_years != null ? +m.lease_term_years : 5, pct = m.commission_pct != null ? +m.commission_pct : 4;
    if (!sf || !rent || !isFinite(sf) || !isFinite(rent)) return null;
    return Math.round(sf * rent * term * pct / 100);
  }
  // the patch for moving an opportunity into a stage
  function oppPatch(stage, extra) {
    var p = { stage: stage.key };
    if (stage.outcome) { p.closed_at = new Date().toISOString(); if (stage.outcome === "lost") p.lost_reason = (extra && extra.lost_reason) || null; }
    else { p.closed_at = null; p.lost_reason = null; }
    return p;
  }
  CRM._pipelines = { orderStages: orderStages, groupByStage: groupByStage, sumValue: sumValue, estCommission: estCommission, oppPatch: oppPatch, PROSPECT_STAGES: PROSPECT_STAGES, DEAL_STAGES: DEAL_STAGES };

  /* ---------------- styles ---------------- */
  function css() {
    if (document.getElementById("plCss")) return;
    var s = document.createElement("style"); s.id = "plCss";
    s.textContent =
      ".pl-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:14px}" +
      ".pl-bar .l,.pl-bar .r{display:flex;gap:8px;flex-wrap:wrap;align-items:center;min-width:0;max-width:100%}" +
      ".pl-bar select{width:auto;min-width:150px}" +
      ".pl-segwrap{overflow-x:auto;max-width:100%;scrollbar-width:none}" +
      ".pl-segwrap::-webkit-scrollbar{display:none}" +
      ".pl-segwrap .crm-seg button{white-space:nowrap}" +
      ".pl-col-h .v{font:600 11px JetBrains Mono;color:var(--ink-faint);margin-left:6px}" +
      ".crm-col.pl-collapsed{min-height:0;align-self:start}" +
      ".crm-cardlet.pl-moving{opacity:.45}" +
      ".crm-cardlet[draggable=true]{cursor:grab}" +
      ".pl-own{display:inline-flex;width:22px;height:22px;border-radius:50%;background:#EEF0F3;color:var(--ink-soft);font:700 10px Hanken Grotesk;align-items:center;justify-content:center;flex:none}" +
      ".pl-row{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}" +
      ".pl-val{font:600 12px JetBrains Mono;color:var(--ink-soft);margin-top:4px}" +
      ".pl-mv{display:none;margin-top:8px}" +
      ".pl-more{font-size:12px;color:var(--ink-faint);text-align:center;padding:6px}" +
      ".pl-empty-col{font-size:12px;color:var(--ink-faint);text-align:center;padding:14px 4px;border:1px dashed var(--line-2);border-radius:10px}" +
      "@media(max-width:760px){" +
      ".pl-mv{display:block}" +
      ".crm-cardlet[draggable=true]{cursor:pointer}" +
      ".pl-bar .l,.pl-bar .r{width:100%}" +
      ".pl-segwrap{width:100%}" +
      ".crm-board{grid-auto-columns:76vw;scroll-snap-type:x mandatory}" +
      ".crm-col{scroll-snap-align:start}" +
      ".pl-bar select{min-width:0;flex:1 1 auto}" +
      "}";
    document.head.appendChild(s);
  }

  var S = { view: null, owner: "", showLost: false };
  function view() {
    if (!S.view) { try { S.view = localStorage.getItem("crm.pipelines.view") || "board"; } catch (e) { S.view = "board"; } }
    return S.view;
  }
  function setView(v) { S.view = v; try { localStorage.setItem("crm.pipelines.view", v); } catch (e) { /* private mode */ } }

  function ownerChip(id) {
    if (!id) return "";
    return '<span class="pl-own" title="' + CRM.esc(CRM.teamName(id)) + '">' + CRM.esc(CRM.initials(CRM.teamName(id))) + "</span>";
  }
  function leaseText(d) {
    if (!d) return "";
    var m = CRM.monthsUntil(d);
    return "Lease ends " + CRM.fmtDate(d) + (m != null ? " · " + (m < 0 ? "expired" : m + " mo") : "");
  }
  function daysSince(iso) {
    if (!iso) return null;
    var d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    return isFinite(d) ? Math.max(0, d) : null;
  }
  // fetch every row of a query in pages of 1,000 (the API's page size)
  function all(build, cap) {
    var out = [];
    function page(off) {
      return CRM.q(build().range(off, off + 999)).then(function (rows) {
        rows = rows || [];
        out = out.concat(rows);
        if (rows.length === 1000 && out.length < (cap || 10000)) return page(off + 1000);
        return out;
      });
    }
    return page(0);
  }

  /* ---------------- adapters: one per pipeline ---------------- */
  function prospectingAdapter() {
    return {
      key: "prospecting", label: "Prospecting",
      load: function () {
        var sel = "id,company_id,suite,outreach_status,sf_actual,sf_estimated,lease_expiration,market_rent_psf,classification," +
          "company:prospect_companies(id,name,owner_id,status)," +
          "building:prospect_buildings(address,city,market:prospect_markets(market_rent_psf,lease_term_years,commission_pct))";
        return all(function () {
          return CRM.sb.from("prospect_tenancies").select(sel).neq("classification", "not_at_building").order("lease_expiration", { ascending: true, nullsFirst: false });
        }).then(function (rows) {
          return {
            stages: PROSPECT_STAGES,
            items: rows.map(function (t) {
              var sf = t.sf_actual != null ? t.sf_actual : t.sf_estimated;
              var b = t.building || {};
              return {
                id: t.id, stage: t.outreach_status, title: (t.company && t.company.name) || "Company",
                sub: [b.address ? b.address + (t.suite ? ", Ste " + t.suite : "") : "", b.city || ""].filter(Boolean).join(" · "),
                sf: sf, lease: t.lease_expiration, value: estCommission(t),
                owner_id: t.company && t.company.owner_id, company_id: t.company_id, contact_id: null, tenancy_id: t.id, raw: t
              };
            })
          };
        });
      },
      save: function (item, stage) {
        return CRM.q(CRM.sb.from("prospect_tenancies").update({ outreach_status: stage.key }).eq("id", item.id).select("id").single()).then(function (r) {
          // the company's people in a sequence follow the card (server side: stops sends, forward only)
          if (["responded", "meeting", "client", "stopped"].indexOf(stage.key) < 0) return r;
          return CRM.api("crm-sequences", { action: "tenancy_stage", tenancy_id: item.id, to: stage.key }).then(function (res) {
            if (res && res.ok === false) CRM.toast("The card moved, but their sequence wasn't changed: " + (res.error || "try again"), "err");
            return r;
          }, function () { CRM.toast("The card moved, but their sequence couldn't be updated. Stop it from their page.", "err"); return r; });
        });
      },
      open: function (item) { if (item.company_id) CRM.go("company/" + item.company_id); },
      valueLabel: "Est. commission"
    };
  }

  function dealsAdapter() {
    return {
      key: "deals", label: "Active deals",
      load: function () {
        return CRM.q(CRM.sb.from("deals").select("id,client_name,stage,owner_id,commission_amount,deal_value,updated_at,created_at").order("updated_at", { ascending: false }).limit(1000))
          .then(function (rows) {
            return {
              stages: DEAL_STAGES,
              items: (rows || []).map(function (d) {
                return { id: d.id, stage: d.stage, title: d.client_name || "Untitled deal", sub: "Updated " + CRM.ago(d.updated_at || d.created_at),
                  value: d.commission_amount, owner_id: d.owner_id, company_id: null, contact_id: null, raw: d };
              })
            };
          });
      },
      save: function (item, stage) {
        return CRM.q(CRM.sb.from("deals").update({ stage: stage.key }).eq("id", item.id).select("id").single());
      },
      // deals aren't tied to a CRM company: match one by name for the timeline entry
      companyFor: function (item) {
        var name = String(item.raw.client_name || "").trim();
        if (!name) return Promise.resolve(null);
        return CRM.q(CRM.sb.from("prospect_companies").select("id").ilike("name", name.replace(/[%_\\]/g, "\\$&")).limit(1))
          .then(function (r) { return r && r[0] ? r[0].id : null; }, function () { return null; });
      },
      open: function (item) { location.href = "deals.html?deal=" + encodeURIComponent(item.id); },
      valueLabel: "Commission"
    };
  }

  function oppAdapter(pipeline, label) {
    var stages = [];
    var ad = {
      key: pipeline, label: label, canNew: true,
      load: function () {
        return Promise.all([
          CRM.q(CRM.sb.from("crm_stages").select("key,label,sort_order,outcome").eq("pipeline", pipeline).order("sort_order")),
          all(function () {
            return CRM.sb.from("crm_opportunities")
              .select("*,company:prospect_companies(id,name),contact:prospect_contacts(id,full_name)")
              .eq("pipeline", pipeline).order("lease_expiration", { ascending: true, nullsFirst: false }).order("created_at", { ascending: true });
          })
        ]).then(function (r) {
          stages = orderStages(r[0] || []);
          ad.stages = stages;
          return { stages: stages, items: (r[1] || []).map(ad.norm) };
        });
      },
      norm: function (o) {
        var d = daysSince(o.entered_stage_at);
        return {
          id: o.id, stage: o.stage, title: o.title,
          sub: [o.company && o.company.name !== o.title ? o.company.name : "", o.contact ? o.contact.full_name : ""].filter(Boolean).join(" · "),
          sf: o.sf, lease: o.lease_expiration, value: o.est_value, owner_id: o.owner_id,
          company_id: o.company_id, contact_id: o.contact_id, days: d, raw: o
        };
      },
      save: function (item, stage, extra) {
        return CRM.q(CRM.sb.from("crm_opportunities").update(oppPatch(stage, extra)).eq("id", item.id).select("*,company:prospect_companies(id,name),contact:prospect_contacts(id,full_name)").single())
          .then(function (row) { var n = ad.norm(row); Object.keys(n).forEach(function (k) { item[k] = n[k]; }); return row; });
      },
      // moving into a "lost" stage asks why first; null cancels the move
      before: function (item, stage) {
        if (stage.outcome !== "lost") return Promise.resolve({});
        return askReason(item.title);
      },
      after: function (item, stage) {
        if (pipeline === "renewals" && stage.outcome === "won" && CRM.canSeeMoney()) offerDeal(item);   // assistants never reach Deals
      },
      open: function (item, board) { oppEditor(ad, item.raw, board); },
      valueLabel: "Est. value"
    };
    return ad;
  }
  function adapterFor(key) {
    if (key === "deals") return dealsAdapter();
    if (key === "renewals") return oppAdapter("renewals", "Renewals");
    if (key === "partners") return oppAdapter("partners", "Referral partners");
    return prospectingAdapter();
  }

  function askReason(title) {
    return new Promise(function (resolve) {
      var done = false;
      CRM.modal({
        title: "Why was it lost?",
        body: "<p>" + CRM.esc(title || "") + '</p><div class="crm-field"><label>Reason</label><input type="text" name="lost_reason" maxlength="300" placeholder="Renewed direct with the landlord"></div>',
        onClose: function () { if (!done) resolve(null); },
        actions: [{ label: "Cancel" }, { label: "Mark lost", danger: true, onClick: function (close, el) {
          done = true; resolve({ lost_reason: el.querySelector("[name=lost_reason]").value.trim() || null });
        } }]
      });
    });
  }
  function offerDeal(item) {
    var m = CRM.modal({
      title: "Renewal won",
      body: "<p>" + CRM.esc(item.title) + " is marked won. Start a deal to run the renewal (tours, proposals, lease) from Deals.</p>" +
        '<p><a class="crm-btn primary" href="deals.html">Start a deal</a></p>',
      actions: [{ label: "Not now" }]
    });
    return m;
  }

  /* ---------------- the opportunity editor (new card + open card) ---------------- */
  function oppEditor(ad, o, board) {
    o = o || {};
    var isNew = !o.id, pipeline = ad.key, money = CRM.canSeeMoney();
    var stages = ad.stages || [];
    var firstOpen = (stages.filter(function (s) { return !s.outcome; })[0] || stages[0] || {}).key;
    var cur = stages.filter(function (s) { return s.key === o.stage; })[0];
    var body =
      (!isNew && o.company_id ? '<p style="margin:0 0 10px"><a href="#company/' + CRM.esc(o.company_id) + '" class="crm-back" style="margin:0">Open company page →</a>' +
        (o.source === "auto" ? ' <span class="crm-faint">Added automatically when the lease entered the renewal window.</span>' : "") + "</p>" : "") +
      '<div class="crm-field"><label>Company</label><div class="pl-co"></div></div>' +
      '<div class="crm-field"><label>Title</label><input type="text" name="title" maxlength="200" value="' + CRM.esc(o.title || "") + '" placeholder="' + (pipeline === "renewals" ? "Acme renewal" : "Jane Smith, real estate lawyer") + '"></div>' +
      '<div class="crm-grid2">' +
      '<div class="crm-field"><label>Person</label><select name="contact_id"><option value="">No one yet</option></select></div>' +
      '<div class="crm-field"><label>Stage</label><select name="stage">' + stages.map(function (s) { return '<option value="' + CRM.esc(s.key) + '"' + ((o.stage || firstOpen) === s.key ? " selected" : "") + ">" + CRM.esc(s.label) + "</option>"; }).join("") + "</select></div>" +
      '<div class="crm-field"><label>Owner</label><select name="owner_id">' + CRM.ownerOptions(o.owner_id || CRM.me.id) + "</select></div>" +
      (money ? '<div class="crm-field"><label>Est. value ($)</label><input type="number" name="est_value" min="0" step="100" value="' + CRM.esc(o.est_value != null ? o.est_value : "") + '"></div>' : "") +
      '<div class="crm-field"><label>Expected close</label><input type="date" name="expected_close" value="' + CRM.esc(o.expected_close || "") + '"></div>' +
      (pipeline === "renewals" ?
        '<div class="crm-field"><label>Lease ends</label><input type="date" name="lease_expiration" value="' + CRM.esc(o.lease_expiration || "") + '"></div>' +
        '<div class="crm-field"><label>Square feet</label><input type="number" name="sf" min="0" step="1" value="' + CRM.esc(o.sf != null ? o.sf : "") + '"></div>' : "") +
      "</div>" +
      (!isNew && cur && cur.outcome === "lost" ? '<div class="crm-field"><label>Why it was lost</label><input type="text" name="lost_reason" maxlength="300" value="' + CRM.esc(o.lost_reason || "") + '"></div>' : "") +
      '<div class="crm-field"><label>Notes</label><textarea name="notes" maxlength="5000">' + CRM.esc(o.notes || "") + "</textarea></div>" +
      (!isNew && pipeline === "renewals" && cur && cur.outcome === "won" && CRM.canSeeMoney() ? '<p><a class="crm-btn" href="deals.html">Start a deal</a></p>' : "") +
      (!isNew ? '<p><button type="button" class="crm-btn sm" data-x="task">+ Add a task for this</button></p>' : "");

    var wonStage = stages.filter(function (s) { return s.outcome === "won"; })[0];
    var lostStage = stages.filter(function (s) { return s.outcome === "lost"; })[0];
    var picker, modal;

    function collect(el) {
      var f = CRM.formData(el.querySelector(".crm-modal-b"));
      var co = picker.get();
      if (!co.company_id) throw new Error("Pick the company first.");
      var row = {
        company_id: co.company_id, contact_id: f.contact_id || null, owner_id: f.owner_id || CRM.me.id,
        expected_close: f.expected_close || null, notes: f.notes,
        title: (f.title && String(f.title).trim()) || (co.label + (pipeline === "renewals" ? " renewal" : ""))
      };
      if (money) row.est_value = f.est_value != null && f.est_value !== "" ? +f.est_value : null;
      if (pipeline === "renewals") { row.lease_expiration = f.lease_expiration || null; row.sf = f.sf != null && f.sf !== "" ? Math.round(+f.sf) : null; }
      if ("lost_reason" in f) row.lost_reason = f.lost_reason;
      return { row: row, stageKey: f.stage || firstOpen };
    }
    function persist(el, forceStage, extra) {
      var c;
      try { c = collect(el); } catch (e) { CRM.toast(e.message, "err"); return false; }
      var toKey = forceStage ? forceStage.key : c.stageKey;
      var to = stages.filter(function (s) { return s.key === toKey; })[0] || { key: toKey };
      var from = o.stage || null;
      var row = c.row;
      if (isNew || from !== toKey) Object.assign(row, oppPatch(to, extra || (row.lost_reason ? { lost_reason: row.lost_reason } : null)));
      if (extra && extra.lost_reason) row.lost_reason = extra.lost_reason;
      var q;
      if (isNew) { row.pipeline = pipeline; row.source = "manual"; q = CRM.sb.from("crm_opportunities").insert(row).select().single(); }
      else q = CRM.sb.from("crm_opportunities").update(row).eq("id", o.id).select().single();
      return CRM.q(q).then(function (saved) {
        if (!isNew && from !== toKey) {
          logStage(ad, { company_id: saved.company_id, contact_id: saved.contact_id }, from, to);
          if (ad.after) ad.after({ title: saved.title }, to);
        }
        CRM.toast(isNew ? "Card added." : "Saved.");
        if (board) board.reload();
      });
    }

    var actions = [];
    if (isNew) actions.push({ label: "Cancel" });
    if (!isNew) actions.push({ label: "Delete", danger: true, onClick: function (close) {
      var msg = "Delete this card? Its tasks go with it." + (o.source === "auto" ? " The daily renewals check may add it again while the lease is in the renewal window; marking it Lost keeps it off the board for good." : "");
      CRM.confirm(msg, "Delete", true).then(function (yes) {
        if (!yes) return;
        CRM.q(CRM.sb.from("crm_opportunities").delete().eq("id", o.id)).then(function () { close(); CRM.toast("Deleted."); if (board) board.reload(); }, function (e) { CRM.toast(e.message, "err"); });
      });
      return false;
    } });
    if (!isNew && lostStage && (!cur || cur.outcome !== "lost")) actions.push({ label: "Mark lost", onClick: function (close, el) {
      askReason(o.title).then(function (extra) {
        if (!extra) return;
        var r = persist(el, lostStage, extra);
        if (r && r.then) r.then(close, function (e) { CRM.toast(e.message, "err"); });
      });
      return false;
    } });
    if (!isNew && wonStage && (!cur || cur.outcome !== "won")) actions.push({ label: "Mark won", onClick: function (close, el) { return persist(el, wonStage); } });
    actions.push({ label: isNew ? "Add card" : "Save", primary: true, onClick: function (close, el) { return persist(el, null); } });

    modal = CRM.modal({ title: isNew ? "New card: " + ad.label : (o.title || "Card"), wide: true, body: body, actions: actions });
    var sel = modal.el.querySelector("[name=contact_id]");
    function loadPeople(companyId, chosen) {
      sel.innerHTML = '<option value="">No one yet</option>';
      if (!companyId) return;
      CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name,title").eq("company_id", companyId).order("full_name").limit(200)).then(function (rows) {
        sel.innerHTML = '<option value="">No one yet</option>' + (rows || []).map(function (p) {
          return '<option value="' + CRM.esc(p.id) + '"' + (p.id === chosen ? " selected" : "") + ">" + CRM.esc(p.full_name + (p.title ? " · " + p.title : "")) + "</option>";
        }).join("");
      }).catch(function () { /* the list stays empty */ });
    }
    picker = CRM.linkPicker(modal.el.querySelector(".pl-co"), {
      companiesOnly: true, company_id: o.company_id, label: (o.company && o.company.name) || (o.company_id ? "Company" : ""),
      onPick: function (s) {
        loadPeople(s.company_id, null);
        var t = modal.el.querySelector("[name=title]");
        if (s.company_id && t && !t.value.trim()) t.value = s.label + (pipeline === "renewals" ? " renewal" : "");
      }
    });
    loadPeople(o.company_id, o.contact_id);
    var tb = modal.el.querySelector('[data-x="task"]');
    if (tb) tb.onclick = function () {
      CRM.openTaskForm({ company_id: o.company_id, contact_id: o.contact_id, opportunity_id: o.id, title: "Follow up: " + (o.title || ""), kind: "follow_up",
        link_label: [o.contact && o.contact.full_name, o.company && o.company.name].filter(Boolean).join(" · ") });
    };
  }

  function logStage(ad, ids, from, to) {
    var fromLabel = from;
    if (ad.stages) { var f = ad.stages.filter(function (s) { return s.key === from; })[0]; if (f) fromLabel = f.label; }
    if (!ids.company_id) return Promise.resolve(null);
    var row = { company_id: ids.company_id, contact_id: ids.contact_id || null, touch_type: "stage",
      notes: "Moved to " + to.label + " on " + ad.label, meta: { pipeline: ad.key, from: from, to: to.key, from_label: fromLabel } };
    if (ids.tenancy_id) row.tenancy_id = ids.tenancy_id;
    return CRM.logTouch(row).catch(function (e) { console.warn("timeline entry not written", e); });
  }

  /* ---------------- board + table ---------------- */
  function Board(host, ad) {
    var B = { ad: ad, stages: [], items: [] };
    var money = CRM.canSeeMoney();

    function visible() { return S.owner ? B.items.filter(function (it) { return it.owner_id === S.owner; }) : B.items; }
    function stageOf(key) { return B.stages.filter(function (s) { return s.key === key; })[0]; }

    function cardHtml(it) {
      var lines = [];
      if (it.sub) lines.push(CRM.esc(it.sub));
      var facts = [];
      if (it.sf) facts.push(CRM.num(it.sf) + " SF");
      if (it.lease) facts.push(leaseText(it.lease));
      if (facts.length) lines.push(CRM.esc(facts.join(" · ")));
      if (it.days != null) lines.push(it.days + " day" + (it.days === 1 ? "" : "s") + " in stage");
      var opts = B.stages.map(function (s) { return '<option value="' + CRM.esc(s.key) + '"' + (s.key === it.stage ? " selected" : "") + ">" + CRM.esc(s.label) + "</option>"; }).join("");
      return '<div class="crm-cardlet" draggable="true" data-id="' + CRM.esc(it.id) + '">' +
        '<div class="pl-row"><div class="nm">' + CRM.esc(it.title) + "</div>" + ownerChip(it.owner_id) + "</div>" +
        lines.map(function (l) { return '<div class="meta">' + l + "</div>"; }).join("") +
        (money && it.value != null ? '<div class="pl-val">' + CRM.esc(CRM.money(it.value)) + "</div>" : "") +
        '<select class="pl-mv" aria-label="Move to stage">' + opts + "</select></div>";
    }

    function drawBoard(el) {
      var items = visible(), g = groupByStage(items, B.stages);
      el.innerHTML = '<div class="crm-board">' + B.stages.map(function (s) {
        var list = g[s.key] || [], tot = money ? sumValue(list) : null;
        var collapsed = s.collapsed && !S.showLost;
        var head = '<div class="crm-col-h pl-col-h"><span class="t">' + CRM.esc(s.label) + (tot != null ? '<span class="v">' + CRM.esc(CRM.money(tot)) + "</span>" : "") + '</span><span class="c">' + list.length + "</span></div>";
        if (collapsed) {
          return '<div class="crm-col pl-collapsed" data-stage="' + CRM.esc(s.key) + '">' + head +
            '<button class="crm-btn sm ghost" data-x="showlost" style="width:100%;justify-content:center">' + (list.length ? "Show " + list.length : "Drop here to mark lost") + "</button></div>";
        }
        var cards = list.slice(0, MAX_CARDS).map(cardHtml).join("");
        if (list.length > MAX_CARDS) cards += '<div class="pl-more">' + (list.length - MAX_CARDS) + " more. Switch to Table to see them all.</div>";
        if (!list.length) cards = '<div class="pl-empty-col">Nothing here</div>';
        return '<div class="crm-col" data-stage="' + CRM.esc(s.key) + '">' + head + cards +
          (s.collapsed ? '<button class="crm-btn sm ghost" data-x="hidelost" style="width:100%;justify-content:center">Hide</button>' : "") + "</div>";
      }).join("") + "</div>";

      var byId = {}; B.items.forEach(function (it) { byId[it.id] = it; });
      el.querySelectorAll(".crm-cardlet").forEach(function (c) {
        var it = byId[c.getAttribute("data-id")];
        c.addEventListener("click", function (e) { if (e.target.closest("select")) return; ad.open(it, api); });
        c.addEventListener("dragstart", function (e) { e.dataTransfer.setData("text/plain", it.id); e.dataTransfer.effectAllowed = "move"; c.classList.add("pl-moving"); });
        c.addEventListener("dragend", function () { c.classList.remove("pl-moving"); });
        var mv = c.querySelector(".pl-mv");
        mv.addEventListener("click", function (e) { e.stopPropagation(); });
        mv.addEventListener("change", function () { move(it, mv.value); });
      });
      el.querySelectorAll(".crm-col").forEach(function (col) {
        col.addEventListener("dragover", function (e) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; col.classList.add("drop"); });
        col.addEventListener("dragleave", function (e) { if (!col.contains(e.relatedTarget)) col.classList.remove("drop"); });
        col.addEventListener("drop", function (e) {
          e.preventDefault(); col.classList.remove("drop");
          var it = byId[e.dataTransfer.getData("text/plain")];
          if (it) move(it, col.getAttribute("data-stage"));
        });
      });
      el.querySelectorAll('[data-x="showlost"]').forEach(function (b) { b.onclick = function () { S.showLost = true; redraw(); }; });
      el.querySelectorAll('[data-x="hidelost"]').forEach(function (b) { b.onclick = function () { S.showLost = false; redraw(); }; });
    }

    function drawTable(el) {
      var cols = [
        { key: "title", label: ad.key === "prospecting" ? "Company" : ad.key === "deals" ? "Client" : "Card", render: function (r) { return "<b>" + CRM.esc(r.title) + "</b>" + (r.sub ? '<span class="sub">' + CRM.esc(r.sub) + "</span>" : ""); } },
        { key: "stage", label: "Stage", render: function (r) { var s = stageOf(r.stage); return CRM.esc(s ? s.label : r.stage); }, sort: function (r) { return B.stages.indexOf(stageOf(r.stage)); } }
      ];
      if (ad.key !== "deals") {
        cols.push({ key: "sf", label: "SF", cls: "num", render: function (r) { return r.sf ? CRM.num(r.sf) : "—"; } });
        cols.push({ key: "lease", label: "Lease ends", render: function (r) { return r.lease ? CRM.esc(CRM.fmtDate(r.lease)) : "—"; } });
      }
      if (money) cols.push({ key: "value", label: ad.valueLabel || "Value", cls: "num", render: function (r) { return CRM.esc(CRM.money(r.value)); } });
      if (ad.key === "renewals" || ad.key === "partners") cols.push({ key: "days", label: "Days in stage", cls: "num", render: function (r) { return r.days == null ? "—" : String(r.days); } });
      cols.push({ key: "owner_id", label: "Owner", render: function (r) { return CRM.esc(r.owner_id ? CRM.teamName(r.owner_id) : "—"); }, sort: function (r) { return CRM.teamName(r.owner_id); } });
      CRM.table(el, cols, visible(), { onRow: function (r) { ad.open(r, api); }, empty: CRM.empty("Nothing on this board yet.") });
    }

    function redraw() {
      var el = host.querySelector(".pl-body"); if (!el) return;
      if (view() === "table") drawTable(el); else drawBoard(el);
      var sub = host.querySelector(".pl-count");
      if (sub) {
        var v = visible(), tot = money ? sumValue(v) : null;
        sub.textContent = v.length + " card" + (v.length === 1 ? "" : "s") + (tot != null ? " · " + CRM.money(tot) + " " + (ad.valueLabel || "value").toLowerCase() : "");
      }
    }

    function move(it, toKey) {
      if (!it || it.stage === toKey) return;
      var to = stageOf(toKey); if (!to) return;
      var from = it.stage;
      var pre = ad.before ? ad.before(it, to) : Promise.resolve({});
      pre.then(function (extra) {
        if (extra === null) { redraw(); return; }   // cancelled: put the phone menu back
        it.stage = toKey; redraw();
        return ad.save(it, to, extra).then(function () {
          var ids = { company_id: it.company_id, contact_id: it.contact_id, tenancy_id: it.tenancy_id };
          var who = ids.company_id || !ad.companyFor ? Promise.resolve(ids.company_id) : ad.companyFor(it);
          who.then(function (cid) { ids.company_id = cid; logStage(Object.assign({ stages: B.stages }, ad), ids, from, to); });
          CRM.toast("Moved to " + to.label + ".");
          if (ad.after) ad.after(it, to);
        }, function (e) {
          it.stage = from; redraw();
          CRM.toast("Couldn't move it: " + (e.message || e), "err");
        });
      });
    }

    var api = {
      reload: function () {
        return ad.load().then(function (d) { B.stages = d.stages; B.items = d.items; redraw(); })
          .catch(function (e) { var el = host.querySelector(".pl-body"); if (el) el.innerHTML = CRM.empty("This board couldn't be loaded: " + CRM.esc(e.message || e)); });
      },
      redraw: redraw
    };
    return api;
  }

  function render(el, args) {
    css();
    var key = (args && args[0]) || "prospecting";
    if (!PIPES.some(function (p) { return p.key === key; })) key = "prospecting";
    if (key === "deals" && !CRM.canSeeMoney()) key = "prospecting";
    var pipes = PIPES.filter(function (p) { return !p.money || CRM.canSeeMoney(); });
    var ad = adapterFor(key);

    el.innerHTML = '<div class="crm-head"><div><h1>Pipelines</h1><div class="sub pl-count">Loading…</div></div>' +
      '<div class="crm-actions">' + (ad.canNew ? '<button class="crm-btn primary" data-x="new">+ New card</button>' : "") +
      (key === "deals" ? '<a class="crm-btn" href="deals.html">Open Deals</a>' : "") + "</div></div>" +
      '<div class="pl-bar"><div class="l"><div class="pl-segwrap pl-pipes"></div></div>' +
      '<div class="r"><select class="pl-owner" aria-label="Owner">' + CRM.ownerOptions(S.owner, true) + '</select><span class="pl-view"></span></div></div>' +
      '<div class="pl-body"><div class="crm-loading">Loading…</div></div>';

    CRM.seg(el.querySelector(".pl-pipes"), pipes.map(function (p) { return { v: p.key, label: p.label }; }), key, function (v) { CRM.go("pipelines/" + v); });
    var board = Board(el, ad);
    function drawViewSeg() {
      CRM.seg(el.querySelector(".pl-view"), [{ v: "board", label: "Board" }, { v: "table", label: "Table" }], view(), function (v) { setView(v); drawViewSeg(); board.redraw(); });
    }
    drawViewSeg();
    el.querySelector(".pl-owner").onchange = function () { S.owner = this.value; board.redraw(); };
    var nb = el.querySelector('[data-x="new"]');
    if (nb) nb.onclick = function () {
      if (!ad.stages || !ad.stages.length) { CRM.toast("This board has no stages yet. An admin can add them in Settings.", "err"); return; }
      oppEditor(ad, null, board);
    };
    return board.reload();
  }

  CRM.register("pipelines", { tab: "Pipelines", order: 40, render: render });
})();
