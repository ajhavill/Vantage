/* Vantage CRM — Reports: outreach activity, pipeline + forecast, campaign results,
 * lease expirations. Every number is worked out by the pure functions in
 * CRM.reportsLib (tested in tools/crm-forms.test.js); charts are inline SVG.
 */
(function (root) {
  "use strict";

  /* ---------------- pure helpers (no DOM) ---------------- */
  function iso(d) { return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0"); }
  function parse(s) { return new Date(String(s).slice(0, 10) + "T00:00:00Z"); }
  function addDays(s, n) { var d = parse(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); }

  // {start, end} (inclusive ISO dates) for a preset, relative to `today`
  function rangeFor(preset, today) {
    var t = parse(today), y = t.getUTCFullYear(), m = t.getUTCMonth();
    if (preset === "90") return { start: addDays(today, -89), end: today };
    if (preset === "quarter") return { start: iso(new Date(Date.UTC(y, Math.floor(m / 3) * 3, 1))), end: today };
    if (preset === "year") return { start: y + "-01-01", end: today };
    return { start: addDays(today, -29), end: today };
  }
  // Monday of the week containing the date
  function weekStart(s) { var d = parse(s); var wd = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - wd); return iso(d); }
  function weeksBetween(start, end) { var out = [], w = weekStart(start); while (w <= end) { out.push(w); w = addDays(w, 7); } return out; }
  function quarterKey(s) { if (!s) return null; var d = parse(s); return d.getUTCFullYear() + " Q" + (Math.floor(d.getUTCMonth() / 3) + 1); }
  function quartersAhead(today, n) {
    var d = parse(today), y = d.getUTCFullYear(), q = Math.floor(d.getUTCMonth() / 3), out = [];
    for (var i = 0; i < n; i++) { out.push(y + " Q" + (q + 1)); q++; if (q > 3) { q = 0; y++; } }
    return out;
  }
  function touchOwner(t) {
    return t.created_by || (t.prospect_contacts && t.prospect_contacts.owner_id) || (t.prospect_companies && t.prospect_companies.owner_id) || null;
  }
  function isSeqEmail(t) { return t.touch_type === "email" && t.direction !== "inbound" && (t.source === "sequence" || !!t.bd_queue_id); }
  var CHANNELS = ["email", "call", "mail", "linkedin", "meeting"];
  var CHANNEL_LABEL = { email: "Emails", call: "Calls", mail: "Letters", linkedin: "LinkedIn", meeting: "Meetings" };
  var REPLIED = { responded: 1, meeting: 1, client: 1 };

  // touches: [{touch_type, direction, occurred_at, source, bd_queue_id, contact_id, created_by, ...}]
  // enrollments: [{contact_id, program, status, owner_id}]
  function outreachSummary(touches, enrollments, start, end) {
    var weeks = weeksBetween(start, end).map(function (w) { var o = { week: w }; CHANNELS.forEach(function (c) { o[c] = 0; }); return o; });
    var wIdx = {}; weeks.forEach(function (w, i) { wIdx[w.week] = i; });
    var tot = { seqEmails: 0, oneOffEmails: 0, replies: 0, meetings: 0 };
    var seqEmailed = {}, inbound = {}, met = {}, broker = {};
    function b(id) { var k = id || "none"; return broker[k] || (broker[k] = { owner_id: id || null, email: 0, call: 0, mail: 0, linkedin: 0, meeting: 0, replies: 0, emailed: 0, replied: 0 }); }
    touches.forEach(function (t) {
      var day = String(t.occurred_at || "").slice(0, 10);
      if (!day || day < start || day > end) return;
      var outbound = t.direction !== "inbound";
      var own = b(touchOwner(t));
      if (t.touch_type === "email" && !outbound) { tot.replies++; own.replies++; if (t.contact_id) inbound[t.contact_id] = true; return; }
      if (CHANNELS.indexOf(t.touch_type) >= 0) {
        var wi = wIdx[weekStart(day)]; if (wi != null) weeks[wi][t.touch_type]++;
        own[t.touch_type]++;
      }
      if (t.touch_type === "email") { if (isSeqEmail(t)) { tot.seqEmails++; if (t.contact_id) seqEmailed[t.contact_id] = true; } else tot.oneOffEmails++; }
      if (t.touch_type === "meeting") { tot.meetings++; if (t.contact_id) met[t.contact_id] = true; }
    });
    var seqs = {};
    (enrollments || []).forEach(function (e) {
      if (!seqEmailed[e.contact_id]) return;       // reply rate counts only people who got an email
      var replied = !!inbound[e.contact_id] || !!REPLIED[e.status];
      var s = seqs[e.program || "Sequence"] || (seqs[e.program || "Sequence"] = { name: e.program || "Sequence", emailed: 0, replied: 0, meetings: 0 });
      s.emailed++; if (replied) s.replied++; if (met[e.contact_id] || e.status === "meeting") s.meetings++;
      var o = b(e.owner_id); o.emailed++; if (replied) o.replied++;
    });
    function rate(x) { x.rate = x.emailed ? x.replied / x.emailed : null; return x; }
    var bySequence = Object.keys(seqs).map(function (k) { return rate(seqs[k]); }).sort(function (a, c) { return c.emailed - a.emailed; });
    var byBroker = Object.keys(broker).map(function (k) { return rate(broker[k]); }).sort(function (a, c) { return (c.email + c.call + c.mail + c.linkedin + c.meeting) - (a.email + a.call + a.mail + a.linkedin + a.meeting); });
    var emailed = bySequence.reduce(function (n, s) { return n + s.emailed; }, 0), replied = bySequence.reduce(function (n, s) { return n + s.replied; }, 0);
    tot.replyRate = emailed ? replied / emailed : null; tot.emailed = emailed; tot.replied = replied;
    return { weeks: weeks, totals: tot, bySequence: bySequence, byBroker: byBroker };
  }

  var DEAL_STAGES = [["needs", "Needs"], ["touring", "Touring"], ["evaluating", "Evaluating"], ["proposals", "Proposals"], ["negotiation", "Negotiation"], ["executed", "Executed"]];
  function pipelineByStage(deals) {
    var hasMoney = deals.some(function (d) { return d.commission_amount != null && d.commission_amount !== ""; });
    return {
      hasMoney: hasMoney,
      stages: DEAL_STAGES.map(function (s) {
        var ds = deals.filter(function (d) { return d.stage === s[0]; });
        return { stage: s[0], label: s[1], count: ds.length, value: ds.reduce(function (n, d) { return n + (+d.commission_amount || 0); }, 0) };
      })
    };
  }
  // group rows by the quarter of row[dateKey]; rows with no date land in "No date" (last)
  function byQuarter(rows, dateKey, valueKey) {
    var g = {};
    rows.forEach(function (r) {
      var q = quarterKey(r[dateKey]) || "No date";
      var x = g[q] || (g[q] = { q: q, count: 0, value: 0 });
      x.count++; x.value += +r[valueKey] || 0;
    });
    return Object.keys(g).sort(function (a, b) { return a === "No date" ? 1 : b === "No date" ? -1 : a.localeCompare(b); }).map(function (k) { return g[k]; });
  }
  function sfBand(sf) { if (sf == null || sf === "" || !isFinite(+sf)) return "unknown"; sf = +sf; return sf >= 20000 ? "20k" : sf >= 5000 ? "5k" : "small"; }
  var BANDS = { "": "Any size", small: "Under 5,000 SF", "5k": "5,000-20,000 SF", "20k": "20,000+ SF" };
  // tenancies: [{lease_expiration, sf, place}] -> {quarters:[{q,count,sf}], rows}
  function leaseExpiry(tenancies, opts) {
    opts = opts || {};
    var end = addDays(opts.today, Math.round(365.25 * (opts.years || 3)));
    var rows = tenancies.filter(function (t) {
      var d = t.lease_expiration && String(t.lease_expiration).slice(0, 10);
      if (!d || d < opts.today || d > end) return false;
      if (opts.band && sfBand(t.sf) !== opts.band) return false;
      if (opts.place && t.place !== opts.place) return false;
      return true;
    }).sort(function (a, b) { return String(a.lease_expiration).localeCompare(String(b.lease_expiration)); });
    var qs = quartersAhead(opts.today, Math.ceil((opts.years || 3) * 4) + 1).map(function (q) { return { q: q, count: 0, sf: 0 }; });
    var idx = {}; qs.forEach(function (q, i) { idx[q.q] = i; });
    rows.forEach(function (t) { var i = idx[quarterKey(t.lease_expiration)]; if (i != null) { qs[i].count++; qs[i].sf += +t.sf || 0; } });
    return { quarters: qs, rows: rows };
  }
  function pick(o, keys) { for (var i = 0; i < keys.length; i++) { var v = keys[i].split(".").reduce(function (x, k) { return x == null ? x : x[k]; }, o); if (v != null && v !== "") return +v; } return null; }
  // a crm_campaigns row, whatever the marketing tables call their counters
  function campaignRow(c) {
    var sent = pick(c, ["sent_count", "stats.sent", "recipients_count", "recipient_count"]);
    var delivered = pick(c, ["delivered_count", "stats.delivered"]);
    var opened = pick(c, ["opened_count", "unique_opens", "stats.opened", "stats.opens"]);
    var clicked = pick(c, ["clicked_count", "unique_clicks", "stats.clicked", "stats.clicks"]);
    var base = delivered || sent;
    return {
      id: c.id, name: c.name || c.subject || "Campaign", status: c.status || "", sent_at: c.sent_at || c.scheduled_at || c.created_at || null,
      sent: sent, delivered: delivered, opened: opened, clicked: clicked,
      unsubscribes: pick(c, ["unsubscribed_count", "unsubscribe_count", "stats.unsubscribed", "stats.unsubscribes"]),
      replies: pick(c, ["replied_count", "reply_count", "stats.replied", "stats.replies"]),
      openRate: base && opened != null ? opened / base : null, clickRate: base && clicked != null ? clicked / base : null
    };
  }
  // stacked bar chart as an SVG string. series: [{label, values:{key:n}}], keys: [[key, label, color]]
  function barChart(series, keys, opts) {
    opts = opts || {};
    var W = 640, H = opts.height || 200, pad = { l: 46, r: 8, t: 10, b: 30 };
    var max = Math.max(1, Math.max.apply(null, series.map(function (s) { return keys.reduce(function (n, k) { return n + (+s.values[k[0]] || 0); }, 0); })));
    var step = Math.pow(10, Math.floor(Math.log10(max))); var top = Math.max(2, Math.ceil(max / step) * step);
    var bw = (W - pad.l - pad.r) / Math.max(1, series.length), ih = H - pad.t - pad.b;
    var out = '<svg viewBox="0 0 ' + W + " " + H + '" width="100%" role="img" aria-label="' + esc0(opts.title || "Chart") + '" style="max-width:100%;height:auto;display:block">';
    [0, 0.5, 1].forEach(function (f) {
      var y = pad.t + ih * (1 - f);
      out += '<line x1="' + pad.l + '" x2="' + (W - pad.r) + '" y1="' + y + '" y2="' + y + '" stroke="#E5E7EB"/>' +
        '<text x="' + (pad.l - 6) + '" y="' + (y + 4) + '" font-size="10" text-anchor="end" fill="#8A93A0">' + axisNum(top * f, opts.money) + "</text>";
    });
    var every = Math.ceil(series.length / 8);
    series.forEach(function (s, i) {
      var x = pad.l + i * bw + bw * 0.15, w = Math.max(2, bw * 0.7), y = pad.t + ih;
      keys.forEach(function (k) {
        var v = +s.values[k[0]] || 0; if (!v) return;
        var h = ih * v / top; y -= h;
        out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" fill="' + k[2] + '"><title>' + esc0(s.label + " " + k[1] + ": " + v) + "</title></rect>";
      });
      if (i % every === 0) out += '<text x="' + (x + w / 2).toFixed(1) + '" y="' + (H - 10) + '" font-size="10" text-anchor="middle" fill="#8A93A0">' + esc0(s.label) + "</text>";
    });
    return out + "</svg>";
  }
  function axisNum(v, money) {
    var a = Math.abs(v), t = a >= 1e6 ? (Math.round(v / 1e5) / 10) + "M" : a >= 1000 ? (Math.round(v / 100) / 10) + "K" : String(Math.round(v * 10) / 10);
    return (money ? "$" : "") + t;
  }
  function esc0(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function pct(x) { return x == null ? "—" : Math.round(x * 1000) / 10 + "%"; }

  var lib = { rangeFor: rangeFor, weekStart: weekStart, weeksBetween: weeksBetween, quarterKey: quarterKey, quartersAhead: quartersAhead, touchOwner: touchOwner, isSeqEmail: isSeqEmail,
    outreachSummary: outreachSummary, pipelineByStage: pipelineByStage, byQuarter: byQuarter, sfBand: sfBand, leaseExpiry: leaseExpiry, campaignRow: campaignRow, barChart: barChart, pct: pct, addDays: addDays, axisNum: axisNum };
  if (typeof module !== "undefined" && module.exports) module.exports = lib;
  var CRM = root.CRM;
  if (!CRM || !CRM.register) return;
  CRM.reportsLib = lib;

  /* ---------------- UI ---------------- */
  var esc = CRM.esc;
  var COLORS = [["email", "Emails", "#3B6FD8"], ["call", "Calls", "#1E7A4C"], ["mail", "Letters", "#B08D57"], ["linkedin", "LinkedIn", "#0A66C2"], ["meeting", "Meetings", "#8A3FFC"]];
  var view = { preset: "30", owner: "", band: "", place: "" };

  function css() {
    if (document.getElementById("crmReportsCss")) return;
    var s = document.createElement("style"); s.id = "crmReportsCss";
    s.textContent = ".rp-legend{display:flex;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--ink-soft);margin:8px 0 12px}.rp-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}" +
      ".rp-sec{margin-bottom:26px}.rp-sec>h2{font-size:17px;margin:0 0 10px}.rp-note{font-size:12.5px;color:var(--ink-faint);margin:6px 0 10px}" +
      // minmax(0,1fr): a wide table can't stretch its column past the page; it scrolls inside its card
      ".rp-two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px}@media(max-width:900px){.rp-two{grid-template-columns:minmax(0,1fr)}}" +
      ".rp-two>*,.rp-sec .crm-card{min-width:0}.rp-sec .crm-card,.rp-two .crm-card{overflow-x:auto}.rp-sec .crm-tblwrap{max-width:100%}";
    document.head.appendChild(s);
  }
  function legend() { return '<div class="rp-legend">' + COLORS.map(function (c) { return '<span><i style="background:' + c[2] + '"></i>' + esc(c[1]) + "</span>"; }).join("") + "</div>"; }
  function stat(l, n, d) { return '<div class="crm-stat"><div class="l">' + esc(l) + '</div><div class="n">' + n + "</div>" + (d ? '<div class="d">' + esc(d) + "</div>" : "") + "</div>"; }
  function fetchAll(build, cap) {
    var out = [], size = 1000; cap = cap || 20000;
    function page(from) {
      return CRM.q(build().range(from, from + size - 1)).then(function (rows) {
        out = out.concat(rows || []);
        if (rows && rows.length === size && out.length < cap) return page(from + size);
        return out;
      });
    }
    return page(0);
  }
  function missing(e) { return /does not exist|schema cache|relation/i.test(String(e && e.message || e)); }

  function render(el) {
    css();
    el.innerHTML = '<div class="crm-head"><div><h1>Reports</h1><div class="sub">Outreach, pipeline, campaigns and lease expirations.</div></div>' +
      '<div class="crm-actions"><div id="rpRange"></div><select id="rpOwner" aria-label="Broker" style="width:auto">' + CRM.ownerOptions(view.owner, true) + "</select></div></div>" +
      '<div class="rp-sec" id="rpOut"><div class="crm-loading">Loading outreach…</div></div>' +
      (CRM.canSeeMoney() ? '<div class="rp-sec" id="rpPipe"></div>' : "") +
      '<div class="rp-sec" id="rpCamp"></div>' +
      '<div class="rp-sec" id="rpLease"></div>';
    function drawRange() {
      CRM.seg(el.querySelector("#rpRange"), [{ v: "30", label: "30 days" }, { v: "90", label: "90 days" }, { v: "quarter", label: "This quarter" }, { v: "year", label: "This year" }], view.preset, function (v) { view.preset = v; drawRange(); load(); });
    }
    el.querySelector("#rpOwner").value = view.owner;
    el.querySelector("#rpOwner").onchange = function () { view.owner = this.value; load(); };
    drawRange();
    function load() {
      var r = rangeFor(view.preset, CRM.today());
      return Promise.all([
        outreach(el.querySelector("#rpOut"), r),
        CRM.canSeeMoney() ? pipeline(el.querySelector("#rpPipe")) : null,
        campaigns(el.querySelector("#rpCamp"), r),
        leases(el.querySelector("#rpLease"))
      ]);
    }
    return load();
  }
  function ownerOk(id) { return !view.owner || id === view.owner; }

  function outreach(box, r) {
    box.innerHTML = '<h2>Outreach activity</h2><div class="crm-loading">Loading…</div>';
    var endEx = addDays(r.end, 1);
    return Promise.all([
      fetchAll(function () {
        return CRM.sb.from("prospect_touches").select("id,touch_type,direction,occurred_at,source,bd_queue_id,contact_id,created_by,prospect_contacts(owner_id),prospect_companies(owner_id)")
          .gte("occurred_at", r.start).lt("occurred_at", endEx).order("occurred_at");
      }),
      fetchAll(function () { return CRM.sb.from("prospect_enrollments").select("contact_id,program,status,created_by,prospect_contacts(owner_id)").order("id"); })
    ]).then(function (d) {
      var touches = d[0].filter(function (t) { return ownerOk(touchOwner(t)); });
      var enr = d[1].map(function (e) { return { contact_id: e.contact_id, program: e.program, status: e.status, owner_id: (e.prospect_contacts && e.prospect_contacts.owner_id) || e.created_by }; })
        .filter(function (e) { return ownerOk(e.owner_id); });
      var s = outreachSummary(touches, enr, r.start, r.end);
      var series = s.weeks.map(function (w) { return { label: CRM.fmtDate(w.week), values: w }; });
      var T = s.totals;
      box.innerHTML = "<h2>Outreach activity</h2>" +
        '<div class="crm-stats">' + stat("Sequence emails", CRM.num(T.seqEmails)) + stat("One-off emails", CRM.num(T.oneOffEmails)) + stat("Replies", CRM.num(T.replies)) +
        stat("Reply rate", pct(T.replyRate), T.emailed ? T.replied + " of " + T.emailed + " emailed" : "No sequence emails yet") + stat("Meetings", CRM.num(T.meetings)) + "</div>" +
        '<div class="crm-card"><h3>Touches per week</h3>' + legend() + barChart(series, COLORS, { title: "Touches per week by type" }) + '<div id="rpWeeks" style="margin-top:12px"></div></div>' +
        '<div class="rp-two"><div class="crm-card"><h3>By sequence</h3><div id="rpSeq"></div></div><div class="crm-card"><h3>By broker</h3><div id="rpBroker"></div></div></div>' +
        '<p class="rp-note">Reply rate = people who replied (or moved to responded / meeting / client) out of the people in a sequence who got at least one email in this period.</p>';
      CRM.table(box.querySelector("#rpWeeks"), [{ key: "week", label: "Week of", render: function (w) { return esc(CRM.fmtDate(w.week)); } }].concat(COLORS.map(function (c) {
        return { key: c[0], label: c[1], cls: "num" };
      })), s.weeks.slice().reverse(), { empty: CRM.empty("No touches in this period.") });
      CRM.table(box.querySelector("#rpSeq"), [
        { key: "name", label: "Sequence" }, { key: "emailed", label: "Emailed", cls: "num" }, { key: "replied", label: "Replied", cls: "num" },
        { key: "rate", label: "Rate", cls: "num", render: function (x) { return pct(x.rate); } }, { key: "meetings", label: "Meetings", cls: "num" }
      ], s.bySequence, { empty: CRM.empty("No sequence emails in this period.") });
      CRM.table(box.querySelector("#rpBroker"), [
        { key: "owner_id", label: "Broker", render: function (x) { return esc(x.owner_id ? CRM.teamName(x.owner_id) : "Automatic"); }, sort: function (x) { return CRM.teamName(x.owner_id); } },
        { key: "email", label: "Emails", cls: "num" }, { key: "call", label: "Calls", cls: "num" }, { key: "mail", label: "Letters", cls: "num" },
        { key: "linkedin", label: "LinkedIn", cls: "num" }, { key: "meeting", label: "Meetings", cls: "num" }, { key: "replies", label: "Replies", cls: "num" },
        { key: "rate", label: "Reply rate", cls: "num", render: function (x) { return pct(x.rate); } }
      ], s.byBroker, { empty: CRM.empty("No activity in this period.") });
    }).catch(function (e) { box.innerHTML = "<h2>Outreach activity</h2>" + CRM.empty("Couldn't load outreach: " + esc(e.message)); });
  }

  function pipeline(box) {
    box.innerHTML = '<h2>Pipeline + forecast</h2><div class="crm-loading">Loading…</div>';
    var deals = CRM.q(CRM.sb.from("deals").select("id,stage,client_name,owner_id,commission_amount")).catch(function () {
      return CRM.q(CRM.sb.from("deals").select("id,stage,client_name,owner_id"));
    });
    return Promise.all([
      deals,
      CRM.q(CRM.sb.from("crm_opportunities").select("id,pipeline,stage,title,est_value,expected_close,owner_id")),
      CRM.q(CRM.sb.from("crm_stages").select("pipeline,key,outcome")),
      CRM.q(CRM.sb.from("prospect_pipeline").select("tenancy_id,company_id,company,outreach_status,est_commission,lease_expiration").in("outreach_status", ["in_program", "responded", "meeting"]).limit(5000)),
      fetchAll(function () { return CRM.sb.from("prospect_companies").select("id,owner_id").order("id"); })
    ]).then(function (d) {
      var dl = (d[0] || []).filter(function (x) { return ownerOk(x.owner_id); });
      var closed = {}; (d[2] || []).forEach(function (s) { if (s.outcome) closed[s.pipeline + ":" + s.key] = true; });
      var opps = (d[1] || []).filter(function (o) { return !closed[o.pipeline + ":" + o.stage] && ownerOk(o.owner_id); });
      var owners = {}; (d[4] || []).forEach(function (c) { owners[c.id] = c.owner_id; });
      var pros = (d[3] || []).filter(function (p) { return ownerOk(owners[p.company_id]); });
      var ps = pipelineByStage(dl);
      var html = "<h2>Pipeline + forecast</h2><div class=\"crm-card\"><h3>Active deals by stage</h3>" +
        barChart(ps.stages.map(function (s) { return { label: s.label, values: { n: ps.hasMoney ? s.value : s.count } }; }), [["n", ps.hasMoney ? "Commission" : "Deals", "#3B6FD8"]], { title: "Deals by stage", height: 170, money: ps.hasMoney }) +
        '<div id="rpStages" style="margin-top:12px"></div>' +
        (ps.hasMoney ? "" : '<p class="rp-note">No commission amounts are filled in on deals yet, so this shows counts. Add a commission on a deal to see dollars here.</p>') + "</div>" +
        '<div class="rp-two"><div class="crm-card"><h3>Renewals + referral partners by expected close</h3><div id="rpOpps"></div></div>' +
        '<div class="crm-card"><h3>Prospecting by lease expiry</h3><div id="rpPros"></div><p class="rp-note">Companies in a sequence, replied or meeting. Value = estimated commission from SF, rent and term; it\'s grouped by when the lease ends.</p></div></div>';
      box.innerHTML = html;
      CRM.table(box.querySelector("#rpStages"), [
        { key: "label", label: "Stage" }, { key: "count", label: "Deals", cls: "num" }
      ].concat(ps.hasMoney ? [{ key: "value", label: "Commission", cls: "num", render: function (s) { return esc(CRM.money(s.value)); } }] : []), ps.stages);
      var qcols = [{ key: "q", label: "Quarter" }, { key: "count", label: "Cards", cls: "num" }, { key: "value", label: "Est. value", cls: "num", render: function (x) { return esc(CRM.money(x.value)); } }];
      CRM.table(box.querySelector("#rpOpps"), qcols, byQuarter(opps, "expected_close", "est_value"), { empty: CRM.empty("No open renewal or partner cards.") });
      CRM.table(box.querySelector("#rpPros"), qcols, byQuarter(pros, "lease_expiration", "est_commission"), { empty: CRM.empty("No companies in active outreach.") });
    }).catch(function (e) { box.innerHTML = "<h2>Pipeline + forecast</h2>" + CRM.empty("Couldn't load the pipeline: " + esc(e.message)); });
  }

  function campaigns(box, r) {
    box.innerHTML = "";
    return CRM.q(CRM.sb.from("crm_campaigns").select("*").order("created_at", { ascending: false }).limit(300)).then(function (rows) {
      var list = (rows || []).map(campaignRow).filter(function (c) { var d = String(c.sent_at || "").slice(0, 10); return c.sent != null && d >= r.start && d <= r.end; });
      box.innerHTML = '<h2>Campaign results</h2><div id="rpCampT"></div>';
      CRM.table(box.querySelector("#rpCampT"), [
        { key: "name", label: "Campaign", render: function (c) { return "<b>" + esc(c.name) + '</b><span class="sub">' + esc(CRM.fmtDate(c.sent_at)) + "</span>"; } },
        { key: "sent", label: "Sent", cls: "num", render: function (c) { return CRM.num(c.sent); } },
        { key: "delivered", label: "Delivered", cls: "num", render: function (c) { return CRM.num(c.delivered); } },
        { key: "openRate", label: "Open rate", cls: "num", render: function (c) { return pct(c.openRate); } },
        { key: "clickRate", label: "Click rate", cls: "num", render: function (c) { return pct(c.clickRate); } },
        { key: "unsubscribes", label: "Unsubscribes", cls: "num", render: function (c) { return CRM.num(c.unsubscribes); } },
        { key: "replies", label: "Replies", cls: "num", render: function (c) { return CRM.num(c.replies); } }
      ], list, { empty: CRM.empty("No campaigns went out in this period.") });
    }).catch(function (e) { if (!missing(e)) box.innerHTML = "<h2>Campaign results</h2>" + CRM.empty("Couldn't load campaigns: " + esc(e.message)); });
  }

  function leases(box) {
    box.innerHTML = '<h2>Lease expirations</h2><div class="crm-loading">Loading…</div>';
    var today = CRM.today(), end = addDays(today, 1096);
    return Promise.all([
      fetchAll(function () {
        return CRM.sb.from("prospect_tenancies").select("id,company_id,suite,sf_actual,sf_estimated,lease_expiration,outreach_status,classification,prospect_buildings(address,city,submarket),prospect_companies(name,owner_id)")
          .gte("lease_expiration", today).lte("lease_expiration", end).neq("classification", "not_at_building").order("lease_expiration");
      }),
      CRM.q(CRM.sb.from("crm_opportunities").select("tenancy_id,pipeline").not("tenancy_id", "is", null))
    ]).then(function (d) {
      var inOpp = {}; (d[1] || []).forEach(function (o) { inOpp[o.tenancy_id] = o.pipeline; });
      var all = d[0].map(function (t) {
        var b = t.prospect_buildings || {}, c = t.prospect_companies || {};
        var pipe = inOpp[t.id] ? (inOpp[t.id] === "renewals" ? "Renewals" : "Partners") : (["in_program", "responded", "meeting", "client"].indexOf(t.outreach_status) >= 0 ? "Prospecting" : "");
        return { id: t.id, company_id: t.company_id, company: c.name || "", owner_id: c.owner_id, building: b.address || "", suite: t.suite, place: b.submarket || b.city || "", sf: t.sf_actual || t.sf_estimated, lease_expiration: t.lease_expiration, pipeline: pipe };
      }).filter(function (t) { return ownerOk(t.owner_id); });
      var places = {}; all.forEach(function (t) { if (t.place) places[t.place] = 1; });
      var res = leaseExpiry(all, { today: today, years: 3, band: view.band, place: view.place });
      box.innerHTML = '<h2>Lease expirations</h2><p class="rp-note">Internal only: lease dates and sizes may come from CoStar. Never put them in an email or on a public page.</p>' +
        '<div class="crm-filters"><select id="rpBand" aria-label="Size">' + Object.keys(BANDS).map(function (k) { return '<option value="' + k + '"' + (view.band === k ? " selected" : "") + ">" + esc(BANDS[k]) + "</option>"; }).join("") + "</select>" +
        '<select id="rpPlace" aria-label="Area"><option value="">Every area</option>' + Object.keys(places).sort().map(function (p) { return '<option' + (view.place === p ? " selected" : "") + ">" + esc(p) + "</option>"; }).join("") + "</select></div>" +
        '<div class="crm-card"><h3>Leases ending by quarter (next 3 years)</h3>' + barChart(res.quarters.map(function (q) { return { label: q.q, values: { n: q.count } }; }), [["n", "Leases", "#B08D57"]], { title: "Leases ending by quarter", height: 170 }) + "</div>" +
        '<div id="rpLeaseT"></div>';
      box.querySelector("#rpBand").onchange = function () { view.band = this.value; leases(box); };
      box.querySelector("#rpPlace").onchange = function () { view.place = this.value; leases(box); };
      CRM.table(box.querySelector("#rpLeaseT"), [
        { key: "company", label: "Company", render: function (t) { return '<a href="#company/' + esc(t.company_id) + '"><b>' + esc(t.company) + "</b></a>"; } },
        { key: "building", label: "Building", render: function (t) { return esc(t.building) + (t.suite ? '<span class="sub">Suite ' + esc(t.suite) + "</span>" : "") + (t.place ? '<span class="sub">' + esc(t.place) + "</span>" : ""); } },
        { key: "sf", label: "SF", cls: "num", render: function (t) { return CRM.num(t.sf); } },
        { key: "lease_expiration", label: "Lease ends", render: function (t) { return esc(CRM.fmtDate(t.lease_expiration)); } },
        { key: "owner_id", label: "Owner", render: function (t) { return esc(CRM.teamName(t.owner_id)); }, sort: function (t) { return CRM.teamName(t.owner_id); } },
        { key: "pipeline", label: "In a pipeline", render: function (t) { return t.pipeline ? CRM.badge(t.pipeline, "blue") : '<span class="crm-faint">No</span>'; } }
      ], res.rows, { empty: CRM.empty("No known leases end in the next 3 years with these filters.") });
    }).catch(function (e) { box.innerHTML = "<h2>Lease expirations</h2>" + CRM.empty("Couldn't load leases: " + esc(e.message)); });
  }

  CRM.register("reports", { tab: "Reports", order: 80, render: render });
})(typeof window !== "undefined" ? window : globalThis);
