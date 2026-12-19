/* Vantage — BD module (self-contained, market-spaces.js pattern).
 *
 * BD is a full module with a Market-style sub-menu:
 *   Today               — landing page: today's touch queue, pipeline, recent activity,
 *                         with automation status collapsed at the bottom
 *   Newsletter          — ISSUE PORTAL: clips + a working draft per monthly issue
 *                         (planning next month, months ahead queued, sent archive)
 *   Marketing Programs  — the programs we run (10-step cold outreach first; more
 *                         later) + a read-only board of everyone in them; click a
 *                         program to open the BUILDER — retitle steps, move them
 *                         to different days, change type, attach collateral,
 *                         add/remove steps (the program is bd_templates rows,
 *                         and the engine reads the same rows)
 *   Signals             — manage Google-Alert RSS feeds + review signal history
 *   Templates           — the asset library: COLLATERAL (brochure, letter, note
 *                         card — files you upload and attach to a cadence step)
 *                         and EMAILS (reusable one-off copy outside any cadence)
 *
 * Self-contained: injects its own .bdc- CSS, nav item + sub-menu + <section>,
 * and wraps window.showModule. index.html diff = one <script> tag.
 * Data: bd-overview / bd-queue-act / bd-cadence / bd-program functions, plus
 * direct Supabase reads/writes (RLS + stamp triggers) for clips/feeds/templates/issues.
 */
(function () {
  "use strict";
  if (window.__bdCenterLoaded) return; window.__bdCenterLoaded = true;

  /* ---------------- helpers ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) { return (s == null ? "" : String(s)).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function getSB() { return window.vantageSB || null; }
  function token(cb) {
    var sb = getSB();
    if (!sb || !sb.auth) return cb(null);
    sb.auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session;
      cb(s ? s.access_token : null, s ? s.user : null);
    }).catch(function () { cb(null); });
  }
  function ago(iso) {
    if (!iso) return "never";
    var ms = Date.now() - new Date(iso).getTime();
    if (!isFinite(ms)) return "never";
    var m = Math.round(ms / 60000);
    if (m < 2) return "just now";
    if (m < 90) return m + "m ago";
    var h = Math.round(m / 60);
    if (h < 36) return h + "h ago";
    return Math.round(h / 24) + "d ago";
  }
  function fmtDate(d) {
    if (!d) return "—";
    var dt = new Date(String(d).slice(0, 10) + "T00:00:00");
    return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  function overdue(d) {
    if (!d) return false;
    var t = new Date(); t.setHours(0, 0, 0, 0);
    return new Date(String(d).slice(0, 10) + "T00:00:00").getTime() < t.getTime();
  }

  // The Vantage CRM is installed (crm-nav.js found it, or bd-overview said so):
  // HubSpot is retired, so the screens below drop their HubSpot wording and
  // point at the CRM. False before the CRM's SQL has run -> everything as before.
  function crmOn() { return !!window.__vantageCRM || !!(S.data && S.data.config && S.data.config.crm); }
  var CRM_LINK = '<a href="crm.html#today">CRM</a>';

  /* ---- issue-month helpers ('YYYY-MM') ---- */
  function ymKey(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
  function nextIssueKey() {
    var d = new Date(), late = d.getDate() > 7;
    d.setDate(1); // before the month bump, so Jan 30 doesn't roll past February
    if (late) d.setMonth(d.getMonth() + 1);
    return ymKey(d);
  }
  function ymAdd(ym, n) {
    var p = String(ym).split("-");
    var d = new Date(Number(p[0]), Number(p[1]) - 1 + n, 1);
    return ymKey(d);
  }
  function ymLabel(ym) {
    var p = String(ym || "").split("-");
    if (p.length < 2) return String(ym || "");
    return new Date(Number(p[0]), Number(p[1]) - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  }

  /* ---- the cadence program, read from bd_templates ---- */
  // The program is DATA, not code: bd_templates rows carry label + day_offset +
  // touch type + copy + attached asset (supabase/bd-builder.sql). This mirrors
  // stepsFrom() in functions/_bd.js — the engine and this builder must agree on
  // ordering, or the cadence you see isn't the cadence that sends.
  // DEFAULT_PLAN is only the shape shown before rows load / if none exist.
  var DEFAULT_PLAN = [
    { day_offset: 1, touch_type: "mail", label: "Brochure + hand-written note" },
    { day_offset: 9, touch_type: "call", label: "Call #1 — reference the brochure (VM ok, bridge email after)" },
    { day_offset: 15, touch_type: "email", label: "Email #1 — submarket snapshot" },
    { day_offset: 28, touch_type: "email", label: "Email #2 — building-specific hook" },
    { day_offset: 35, touch_type: "mail", label: "Unique-value letter, hand-signed" },
    { day_offset: 41, touch_type: "call", label: "Call #2 — VM referencing the letter" },
    { day_offset: 48, touch_type: "email", label: "Email #3 — direct meeting ask" },
    { day_offset: 61, touch_type: "email", label: "Email #4 — professional breakup" }
  ];

  // Ordered steps for display. day_offset is the ordering truth (the stored
  // `step` number lags after edits); `pos` is the position the engine reports.
  function planSteps() {
    var rows = (S.templates && S.templates.length) ? S.templates : null;
    var list = (rows || DEFAULT_PLAN).slice();
    list.sort(function (a, b) {
      var da = a.day_offset != null ? a.day_offset : 1000 + (a.step || 0);
      var db = b.day_offset != null ? b.day_offset : 1000 + (b.step || 0);
      return da !== db ? da - db : (a.step || 0) - (b.step || 0);
    });
    return list.map(function (r, i) {
      return {
        pos: i + 1,
        day: r.day_offset != null ? r.day_offset : (i ? list[i - 1].day_offset + 7 : 1),
        type: ["email", "call", "mail"].indexOf(r.touch_type) >= 0 ? r.touch_type : "email",
        label: r.label || ("Step " + (i + 1)),
        row: rows ? r : null   // null = placeholder default, nothing to edit yet
      };
    });
  }
  function planDays() { var s = planSteps(); return s.length ? s[s.length - 1].day : 0; }

  var ASSET_CATS = {
    collateral: [
      ["brochure", "Brochure"], ["letter", "Letter"], ["note-card", "Note card"],
      ["case-study", "Case study"], ["one-pager", "One-pager"],
      ["newsletter-block", "Newsletter block"], ["other", "Other"]
    ],
    email: [["deal-email", "Deal email"], ["relationship-email", "Relationship email"], ["other", "Other"]]
  };
  function catLabel(kind, c) {
    var found = (ASSET_CATS[kind] || []).filter(function (p) { return p[0] === c; })[0];
    return found ? found[1] : (c || "—");
  }

  // Sub-menu order follows the funnel — find them (Directory Scan), hold them
  // (Prospects), time them (Renewal Window), work them (Marketing Programs) —
  // then the supporting library.
  var VIEWS = {
    overview: "Today", plist: "Prospects", directory: "Directory Scan", prospects: "Scan Results",
    renewals: "Renewal Window", program: "Marketing Programs",
    newsletter: "Newsletter", proposals: "Proposals", signals: "Signals", templates: "Templates"
  };
  var S = {
    pl: { meetingFor: null, rows: null, enr: {}, sel: {}, filter: "ready", q: "", loading: false, err: null, msg: null, missing: false, outreachReady: true },
    view: "overview",
    data: null, loading: false, err: null, editing: null,
    clips: null, clipsErr: null, issues: null, issue: null,
    feeds: null, sigHist: null, sigErr: null,
    program: null, programErr: null, progDetail: false,
    templates: null, tplErr: null, tplEditing: null,
    assets: null, assetErr: null, assetEditing: null, assetKind: "collateral",
    props: null, propErr: null, propEditing: null,
    scans: null, scanErr: null, scanId: null, scanBusy: false, scanOpenRow: null, scanPoll: null,
    bldgs: null,                                   // the building catalog, from vantage-data.json
    pq: "", pBldg: "", pFlag: "",                  // Prospects filters
    ten: null, tenErr: null, tenLoading: false     // tenants-list payload (renewal window)
  };

  /* ---- directory scan: the rent math (Andrew's standard, editable per scan) ---- */
  var DEF_ASSUMPTIONS = { sqft_low: 200, sqft_high: 250, psf_low: 100, psf_high: 125 };
  function assumptionsOf(scan) {
    var a = (scan && scan.assumptions) || {};
    return {
      sqft_low: Number(a.sqft_low) > 0 ? Number(a.sqft_low) : DEF_ASSUMPTIONS.sqft_low,
      sqft_high: Number(a.sqft_high) > 0 ? Number(a.sqft_high) : DEF_ASSUMPTIONS.sqft_high,
      psf_low: Number(a.psf_low) > 0 ? Number(a.psf_low) : DEF_ASSUMPTIONS.psf_low,
      psf_high: Number(a.psf_high) > 0 ? Number(a.psf_high) : DEF_ASSUMPTIONS.psf_high
    };
  }
  function money(n) {
    if (!isFinite(n)) return "—";
    return "$" + Math.round(n).toLocaleString("en-US");
  }
  function intFmt(n) { return isFinite(n) && n != null ? Number(n).toLocaleString("en-US") : "—"; }

  /* ---------------- CSS ---------------- */
  var css = "" +
    "#bdView{padding:26px 30px 60px;max-width:1180px;margin:0 auto}" +
    ".bdc-head{display:flex;align-items:flex-end;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:18px}" +
    ".bdc-head h1{font-size:26px;margin:0;color:var(--ink,#14171C)}" +
    ".bdc-head .sub{color:var(--ink-soft,#4E5661);font-size:13.5px;margin-top:4px}" +
    ".bdc-actions{display:flex;gap:8px}" +
    ".bdc-btn{border:1px solid var(--line-2,#D5D9DE);background:var(--paper-2,#FAFBFC);color:var(--ink,#14171C);border-radius:8px;padding:7px 13px;font-size:13px;cursor:pointer}" +
    ".bdc-btn:hover{border-color:var(--accent,#1F4FD8)}" +
    ".bdc-btn.pri{background:var(--accent,#1F4FD8);border-color:var(--accent,#1F4FD8);color:#fff}" +
    ".bdc-btn.dngr:hover{border-color:var(--dining,#C9543F);color:var(--dining,#C9543F)}" +
    ".bdc-btn[disabled]{opacity:.5;cursor:default}" +
    ".bdc-card{background:var(--paper-2,#FAFBFC);border:1px solid var(--line,#EBEDF0);border-radius:12px;box-shadow:var(--shadow,none);padding:16px 18px;margin-bottom:16px}" +
    ".bdc-card h3{margin:0 0 10px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-faint,#6B7480)}" +
    /* system map */
    ".bdc-map{display:flex;gap:0;align-items:stretch;overflow-x:auto}" +
    ".bdc-stage{flex:1 1 0;min-width:170px;display:flex;flex-direction:column;gap:8px}" +
    ".bdc-stage-t{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--ink-faint,#6B7480);margin-bottom:2px}" +
    ".bdc-arrow{align-self:center;padding:0 10px;color:var(--line-2,#D5D9DE);font-size:22px;flex:0 0 auto}" +
    ".bdc-node{border:1px solid var(--line,#EBEDF0);border-radius:10px;padding:9px 11px;background:var(--paper,#FFFFFF)}" +
    ".bdc-node .n{font-weight:600;font-size:13px;color:var(--ink,#14171C);display:flex;align-items:center;gap:7px}" +
    ".bdc-node .m{font-size:11.5px;color:var(--ink-soft,#4E5661);margin-top:3px;line-height:1.35}" +
    ".bdc-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto}" +
    ".bdc-dot.ok{background:#3F8F6B}.bdc-dot.warn{background:#C9913F}.bdc-dot.off{background:#B8B2A6}.bdc-dot.err{background:var(--dining,#C9543F)}" +
    ".bdc-node.pend{opacity:.62;border-style:dashed}" +
    /* funnel */
    ".bdc-funnel{display:flex;gap:8px;flex-wrap:wrap}" +
    ".bdc-fchip{border:1px solid var(--line,#EBEDF0);border-radius:9px;padding:8px 12px;background:var(--paper,#FFFFFF);min-width:90px}" +
    ".bdc-fchip .c{font-size:20px;font-weight:700;color:var(--ink,#14171C)}" +
    ".bdc-fchip .l{font-size:11px;color:var(--ink-soft,#4E5661);margin-top:2px}" +
    /* queue */
    ".bdc-q{display:flex;flex-direction:column;gap:10px}" +
    ".bdc-item{border:1px solid var(--line,#EBEDF0);border-left-width:4px;border-radius:10px;padding:11px 14px;background:var(--paper,#FFFFFF)}" +
    ".bdc-item.email{border-left-color:var(--accent,#1F4FD8)}.bdc-item.call{border-left-color:var(--fitness,#3F8F6B)}.bdc-item.mail{border-left-color:var(--coffee,#A56B3D)}" +
    ".bdc-item-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}" +
    ".bdc-tt{font-size:10.5px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;padding:2px 8px;border-radius:20px;background:var(--paper-2,#FAFBFC);border:1px solid var(--line,#EBEDF0);color:var(--ink-soft,#4E5661)}" +
    ".bdc-tt.email{border-color:var(--accent,#1F4FD8);color:var(--accent,#1F4FD8)}" +
    ".bdc-tt.call{border-color:var(--fitness,#3F8F6B);color:var(--fitness,#3F8F6B)}" +
    ".bdc-tt.mail{border-color:var(--coffee,#A56B3D);color:var(--coffee,#A56B3D)}" +
    ".bdc-who{font-weight:600;font-size:14px;color:var(--ink,#14171C)}" +
    ".bdc-co{color:var(--ink-soft,#4E5661);font-size:13px}" +
    ".bdc-due{margin-left:auto;font-size:12px;color:var(--ink-soft,#4E5661)}" +
    ".bdc-due.late{color:var(--dining,#C9543F);font-weight:600}" +
    ".bdc-step{font-size:12px;color:var(--ink-faint,#6B7480);margin-top:4px}" +
    ".bdc-prev{margin-top:8px;font-size:13px;color:var(--ink,#14171C);white-space:pre-wrap;background:var(--paper-2,#FAFBFC);border:1px solid var(--line,#EBEDF0);border-radius:8px;padding:9px 11px;max-height:150px;overflow:auto}" +
    ".bdc-prev .sj{font-weight:600;display:block;margin-bottom:5px}" +
    ".bdc-item-act{display:flex;gap:7px;margin-top:9px;flex-wrap:wrap}" +
    ".bdc-item-act .bdc-btn{padding:5px 11px;font-size:12.5px}" +
    ".bdc-edit input,.bdc-edit textarea,.bdc-edit select,.bdc-form input,.bdc-form textarea,.bdc-form select{width:100%;box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:8px;padding:8px 10px;font:inherit;font-size:13px;background:#fff;color:var(--ink,#14171C)}" +
    ".bdc-edit input,.bdc-edit textarea,.bdc-edit select{margin-top:8px}" +
    ".bdc-edit textarea{min-height:130px;resize:vertical}" +
    ".bdc-form{display:grid;gap:8px}" +
    ".bdc-form-row{display:grid;grid-template-columns:2fr 1fr 1fr auto;gap:8px;align-items:start}" +
    "@media(max-width:800px){.bdc-form-row{grid-template-columns:1fr}}" +
    /* issue chips */
    ".bdc-issues{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;align-items:center}" +
    ".bdc-ichip{border:1px solid var(--line,#EBEDF0);border-radius:20px;padding:6px 14px;background:var(--paper-2,#FAFBFC);cursor:pointer;font-size:13px;color:var(--ink,#14171C)}" +
    ".bdc-ichip:hover{border-color:var(--accent,#1F4FD8)}" +
    ".bdc-ichip.on{background:var(--accent,#1F4FD8);border-color:var(--accent,#1F4FD8);color:#fff}" +
    ".bdc-ichip .tag{font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;opacity:.75;margin-left:6px}" +
    ".bdc-idiv{color:var(--ink-faint,#6B7480);font-size:11px;letter-spacing:.08em;text-transform:uppercase;margin:0 4px}" +
    /* clips */
    ".bdc-clip{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line,#EBEDF0);border-radius:10px;padding:10px 13px;background:var(--paper,#FFFFFF);margin-bottom:8px}" +
    ".bdc-clip.killed{opacity:.5}" +
    ".bdc-clip .bdy{flex:1 1 auto;min-width:0}" +
    ".bdc-clip .t{font-weight:600;font-size:13.5px;color:var(--ink,#14171C)}" +
    ".bdc-clip .t a{color:var(--accent,#1F4FD8);text-decoration:none}" +
    ".bdc-clip .nt{font-size:12.5px;color:var(--ink-soft,#4E5661);margin-top:3px;white-space:pre-wrap}" +
    ".bdc-clip .mt{font-size:11px;color:var(--ink-faint,#6B7480);margin-top:4px}" +
    ".bdc-clip .acts{display:flex;gap:6px;flex:0 0 auto;flex-wrap:wrap;justify-content:flex-end}" +
    ".bdc-clip .acts .bdc-btn{padding:4px 9px;font-size:12px}" +
    ".bdc-src{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:1px 7px;border-radius:20px;border:1px solid var(--line,#EBEDF0);color:var(--ink-soft,#4E5661);background:var(--paper-2,#FAFBFC)}" +
    /* program cards + board */
    ".bdc-progcard{border:1px solid var(--line,#EBEDF0);border-radius:12px;padding:14px 16px;background:var(--paper,#FFFFFF);cursor:pointer;transition:border-color .12s}" +
    ".bdc-progcard:hover{border-color:var(--accent,#1F4FD8)}" +
    ".bdc-progcard .pn{font-weight:700;font-size:15px;color:var(--ink,#14171C)}" +
    ".bdc-progcard .pm{font-size:12.5px;color:var(--ink-soft,#4E5661);margin-top:4px;line-height:1.4}" +
    ".bdc-progcard .pv{font-size:12.5px;color:var(--accent,#1F4FD8);margin-top:8px;font-weight:600}" +
    ".bdc-proggrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}" +
    ".bdc-board{display:grid;grid-template-columns:repeat(auto-fill,minmax(215px,1fr));gap:12px;align-items:start}" +
    ".bdc-col{background:var(--paper,#FFFFFF);border:1px solid var(--line,#EBEDF0);border-radius:10px;padding:10px}" +
    ".bdc-col h4{margin:0 0 8px;font-size:11.5px;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-soft,#4E5661);display:flex;justify-content:space-between}" +
    ".bdc-pcard{background:var(--paper-2,#FAFBFC);border:1px solid var(--line,#EBEDF0);border-radius:8px;padding:8px 10px;margin-bottom:7px}" +
    ".bdc-pcard .nm{font-weight:600;font-size:13px;color:var(--ink,#14171C)}" +
    ".bdc-pcard .nm a{color:inherit;text-decoration:none}" +
    ".bdc-pcard .nm a:hover{color:var(--accent,#1F4FD8)}" +
    ".bdc-pcard .co{font-size:12px;color:var(--ink-soft,#4E5661)}" +
    ".bdc-pcard .st{font-size:11px;color:var(--ink-faint,#6B7480);margin-top:3px}" +
    ".bdc-stepchip{display:inline-block;font-size:10.5px;font-weight:700;border-radius:20px;padding:1px 7px;background:var(--accent,#1F4FD8);color:#fff;margin-right:5px}" +
    /* cadence timeline */
    ".bdc-tl{position:relative;margin:6px 0 0 10px;padding-left:26px;border-left:2px solid var(--line-2,#D5D9DE)}" +
    ".bdc-tlstep{position:relative;padding:0 0 6px}" +
    ".bdc-tlstep::before{content:\"\";position:absolute;left:-33px;top:6px;width:12px;height:12px;border-radius:50%;background:var(--paper-2,#FAFBFC);border:3px solid var(--accent,#1F4FD8)}" +
    ".bdc-tlstep.mail::before{border-color:var(--coffee,#A56B3D)}" +
    ".bdc-tlstep.call::before{border-color:var(--fitness,#3F8F6B)}" +
    ".bdc-tlhead{display:flex;align-items:center;gap:9px;flex-wrap:wrap}" +
    ".bdc-tlday{font-size:11px;font-weight:700;letter-spacing:.06em;color:var(--ink-faint,#6B7480);min-width:52px}" +
    ".bdc-tllabel{font-weight:600;font-size:13.5px;color:var(--ink,#14171C)}" +
    ".bdc-tlgap{display:flex;align-items:center;gap:8px;color:var(--ink-faint,#6B7480);font-size:11.5px;padding:8px 0 8px 2px;font-style:italic}" +
    ".bdc-tlgap::before{content:\"↓\";font-style:normal;color:var(--line-2,#D5D9DE);font-size:15px}" +
    ".bdc-tlbody{margin-top:7px}" +
    ".bdc-tlstep.dragging{opacity:.45}" +
    /* program builder */
    ".bdc-daybox{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--ink-faint,#6B7480)}" +
    ".bdc-daybox input{width:56px;box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:6px;padding:3px 6px;font:inherit;font-size:12px;background:#fff;color:var(--ink,#14171C)}" +
    ".bdc-bgrid{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px}" +
    ".bdc-bgrid select{width:auto;min-width:120px;margin-top:0;padding:7px 9px}" +
    ".bdc-attach{font-size:11.5px;color:var(--ink-soft,#4E5661);margin-top:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}" +
    ".bdc-attach a{color:var(--accent,#1F4FD8);text-decoration:none;cursor:pointer}" +
    ".bdc-clip-tag{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:1px 7px;border-radius:20px;border:1px solid var(--coffee,#A56B3D);color:var(--coffee,#A56B3D)}" +
    ".bdc-addstep{margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}" +
    /* asset library */
    ".bdc-kinds{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}" +
    ".bdc-agrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;align-items:start}" +
    ".bdc-asset{border:1px solid var(--line,#EBEDF0);border-radius:11px;padding:12px 14px;background:var(--paper,#FFFFFF)}" +
    ".bdc-asset .an{font-weight:700;font-size:14px;color:var(--ink,#14171C)}" +
    ".bdc-asset .ac{font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-faint,#6B7480);margin-top:2px}" +
    ".bdc-asset .ad{font-size:12.5px;color:var(--ink-soft,#4E5661);margin-top:6px;line-height:1.45}" +
    ".bdc-asset .af{font-size:12px;margin-top:8px;display:flex;align-items:center;gap:7px;flex-wrap:wrap}" +
    ".bdc-asset .af a{color:var(--accent,#1F4FD8);text-decoration:none;cursor:pointer}" +
    ".bdc-asset .af .none{color:var(--ink-faint,#6B7480)}" +
    ".bdc-file-in{font-size:11.5px;max-width:190px}" +
    /* two-col + tables */
    ".bdc-cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}" +
    "@media(max-width:900px){.bdc-cols{grid-template-columns:1fr}.bdc-map{flex-direction:column}.bdc-arrow{transform:rotate(90deg);padding:4px 0}}" +
    ".bdc-tbl{width:100%;border-collapse:collapse;font-size:12.5px}" +
    ".bdc-tbl td{padding:6px 8px;border-top:1px solid var(--line,#EBEDF0);color:var(--ink,#14171C);vertical-align:top}" +
    ".bdc-tbl td.mut{color:var(--ink-soft,#4E5661)}" +
    ".bdc-empty{color:var(--ink-faint,#6B7480);font-size:13px;padding:8px 2px}" +
    /* directory scan */
    ".bdc-scanform{display:grid;grid-template-columns:1fr 1fr;gap:8px}" +
    "@media(max-width:800px){.bdc-scanform{grid-template-columns:1fr}}" +
    ".bdc-scanform .wide{grid-column:1/-1}" +
    ".bdc-drop{grid-column:1/-1;border:1.5px dashed var(--line-2,#D5D9DE);border-radius:10px;padding:16px;text-align:center;background:var(--paper,#FFFFFF)}" +
    ".bdc-drop.on{border-color:var(--accent,#1F4FD8);background:var(--paper-2,#FAFBFC)}" +
    ".bdc-drop .hint{font-size:12.5px;color:var(--ink-soft,#4E5661);margin-top:6px}" +
    ".bdc-thumbs{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;justify-content:center}" +
    ".bdc-thumb{position:relative;width:78px;height:78px;border-radius:8px;overflow:hidden;border:1px solid var(--line,#EBEDF0)}" +
    ".bdc-thumb img{width:100%;height:100%;object-fit:cover;display:block}" +
    ".bdc-thumb button{position:absolute;top:2px;right:2px;border:none;border-radius:50%;width:18px;height:18px;line-height:16px;padding:0;cursor:pointer;background:rgba(0,0,0,.6);color:#fff;font-size:12px}" +
    ".bdc-scanlist{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;align-items:center}" +
    ".bdc-dtbl{width:100%;border-collapse:collapse;font-size:12.5px}" +
    ".bdc-dtbl th{text-align:left;font:600 10.5px Hanken Grotesk,inherit;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-faint,#6B7480);border-bottom:1px solid var(--line,#EBEDF0);padding:6px 7px;white-space:nowrap}" +
    ".bdc-dtbl td{padding:7px;border-bottom:1px solid var(--line,#EBEDF0);color:var(--ink,#14171C);vertical-align:top}" +
    ".bdc-dtbl td.num{text-align:right;white-space:nowrap}" +
    ".bdc-dtbl tr.off{opacity:.4}" +
    ".bdc-dtbl .co{font-weight:600}" +
    ".bdc-dtbl .sub{font-size:11.5px;color:var(--ink-soft,#4E5661);margin-top:2px}" +
    ".bdc-dtbl .rowbtn{border:none;background:none;color:var(--accent,#1F4FD8);cursor:pointer;font:inherit;font-size:11.5px;padding:0;margin-top:4px}" +
    ".bdc-wrap{overflow-x:auto}" +
    ".bdc-flag{font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;padding:2px 7px;border-radius:20px;border:1px solid var(--line,#EBEDF0);color:var(--ink-soft,#4E5661);white-space:nowrap;display:inline-block}" +
    ".bdc-flag.ok{border-color:var(--fitness,#3F8F6B);color:var(--fitness,#3F8F6B)}" +
    ".bdc-flag.out{border-color:var(--coffee,#A56B3D);color:var(--coffee,#A56B3D)}" +
    ".bdc-flag.intl{border-color:var(--dining,#C9543F);color:var(--dining,#C9543F)}" +
    ".bdc-conf{font-size:10.5px;color:var(--ink-faint,#6B7480)}" +
    ".bdc-conf.low{color:var(--dining,#C9543F)}" +
    ".bdc-rowedit{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:7px;padding:4px 0 2px}" +
    ".bdc-rowedit input,.bdc-rowedit select,.bdc-rowedit textarea{width:100%;box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:7px;padding:6px 8px;font:inherit;font-size:12.5px;background:#fff;color:var(--ink,#14171C)}" +
    ".bdc-rowedit textarea{grid-column:1/-1;min-height:52px;resize:vertical}" +
    ".bdc-rowedit label{font-size:10.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--ink-faint,#6B7480);display:block;margin-bottom:3px}" +
    ".bdc-assume{display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end}" +
    ".bdc-assume label{font-size:10.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--ink-faint,#6B7480);display:block;margin-bottom:3px}" +
    ".bdc-assume input{width:90px;box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:7px;padding:6px 8px;font:inherit;font-size:12.5px;background:#fff}" +
    /* prospects + renewal window */
    ".bdc-filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center}" +
    ".bdc-filters input,.bdc-filters select{box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:8px;padding:7px 10px;font:inherit;font-size:13px;background:#fff;color:var(--ink,#14171C)}" +
    ".bdc-filters input{flex:1 1 260px;min-width:200px}" +
    ".bdc-scanform input,.bdc-scanform select{box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:8px;padding:8px 10px;font:inherit;font-size:13px;background:#fff;color:var(--ink,#14171C)}" +
    ".bdc-head h1{font-size:28px;letter-spacing:-.02em}" +
    ".bdc-head .sub b{color:var(--ink,#14171C);font-weight:600}" +
    ".bdc-card h3{font-size:15px;letter-spacing:0;text-transform:none;color:var(--ink,#14171C)}" +
    ".bdc-btn{font-weight:600;background:#fff}" +
    ".bdc-mut{color:var(--ink-faint,#6B7480);font-size:13px}" +
    ".bdc-alert{border:1px solid #F0C9C2;background:#FDF3F1;color:#8A2A1B;border-radius:10px;padding:10px 14px;font-size:13px;margin-bottom:18px;display:grid;gap:3px}" +
    ".bdc-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1px solid var(--line,#EBEDF0);border-radius:10px;margin-bottom:24px;background:#fff}" +
    ".bdc-stat{padding:15px 18px;border-left:1px solid var(--line,#EBEDF0);min-width:0}.bdc-stat:first-child{border-left:0}" +
    ".bdc-stat small{display:block;font-size:12px;color:var(--ink-faint,#6B7480)}" +
    ".bdc-stat strong{display:block;font-size:26px;font-weight:600;line-height:1.15;margin-top:4px;color:var(--ink,#14171C);font-variant-numeric:tabular-nums}" +
    ".bdc-stat span{font-size:12.5px;color:var(--ink-faint,#6B7480)}.bdc-stat span.warn{color:#A25A00}" +
    ".bdc-today{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(0,1fr);gap:24px;align-items:start;margin-bottom:24px}" +
    ".bdc-side{display:grid;gap:24px}" +
    ".bdc-panel{border:1px solid var(--line,#EBEDF0);border-radius:10px;background:#fff}" +
    ".bdc-ph{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:14px 18px;border-bottom:1px solid var(--line,#EBEDF0)}" +
    ".bdc-ph h3{margin:0;font-size:15px;font-weight:600;color:var(--ink,#14171C)}" +
    ".bdc-ph a{font-size:13px;font-weight:500;color:var(--accent,#1F4FD8);text-decoration:none}" +
    ".bdc-pb{padding:12px 18px}" +
    ".bdc-row{border-bottom:1px solid var(--line,#EBEDF0)}.bdc-row:last-child{border-bottom:0}.bdc-row.open{background:var(--paper-2,#FAFBFC)}" +
    ".bdc-row-top{display:grid;grid-template-columns:58px minmax(0,1fr) minmax(0,1.25fr) 192px;gap:14px;align-items:center;padding:13px 18px}" +
    ".bdc-kind{font-size:11.5px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;text-align:center;padding:3px 0;border-radius:5px;background:#EEF0F2;color:#3F4752}" +
    ".bdc-kind.call{background:#E8EEFC;color:#1B3FA8}.bdc-kind.mail{background:#FBEFD9;color:#7A4A00}" +
    ".bdc-cell{min-width:0}.bdc-cell b{display:block;font-size:14px;font-weight:600;color:var(--ink,#14171C);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".bdc-cell b.why{font-weight:500;font-size:13.5px;white-space:normal}" +
    ".bdc-cell span{display:block;font-size:13px;color:var(--ink-faint,#6B7480);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".bdc-cell span span{display:inline}.bdc-cell .late{color:var(--dining,#C9543F);font-weight:600}" +
    ".bdc-row-acts{display:flex;gap:6px;justify-content:flex-end}.bdc-row-acts .bdc-btn{padding:6px 12px;white-space:nowrap}" +
    ".bdc-row-body{padding:0 18px 14px 90px}.bdc-row-body .bdc-prev{margin-top:0;background:#fff;max-height:260px}" +
    ".bdc-stage-row{display:flex;justify-content:space-between;gap:10px;font-size:13.5px;padding:6px 10px;border-radius:5px;background:#F3F4F6;margin-bottom:6px;color:var(--ink,#14171C)}" +
    ".bdc-stage-row:last-child{margin-bottom:0}.bdc-stage-row b{font-weight:600;font-variant-numeric:tabular-nums}" +
    ".bdc-act-row{display:flex;align-items:center;gap:8px;font-size:13px;padding:6px 0;color:var(--ink-soft,#4E5661)}" +
    ".bdc-act-row span.t{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bdc-act-row b{color:var(--ink,#14171C);font-weight:600}" +
    ".bdc-act-row em{font-style:normal;color:var(--ink-faint,#6B7480);font-size:12.5px;flex:none}" +
    ".bdc-auto{border-top:1px solid var(--line,#EBEDF0);padding-top:14px}" +
    ".bdc-auto summary{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink-soft,#4E5661);cursor:pointer;list-style:none}" +
    ".bdc-auto summary::-webkit-details-marker{display:none}.bdc-auto summary em{font-style:normal;color:var(--accent,#1F4FD8);font-weight:500;margin-left:6px}" +
    ".bdc-auto-body{margin-top:12px;max-width:760px}.bdc-auto-body h4{font-size:13px;margin:16px 0 4px;color:var(--ink,#14171C)}" +
    ".bdc-tbl td .bdc-dot{display:inline-block;margin-right:4px}" +
    "@media(max-width:900px){.bdc-today,.bdc-stats{grid-template-columns:1fr}.bdc-stat{border-left:0;border-top:1px solid var(--line,#EBEDF0)}.bdc-stat:first-child{border-top:0}.bdc-row-top{grid-template-columns:58px minmax(0,1fr);row-gap:8px}.bdc-row-top>.bdc-cell{grid-column:2}.bdc-row-acts{grid-column:2;justify-content:flex-start}.bdc-row-body{padding-left:18px}}" +
    ".bdc-plbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 12px}" +
    ".bdc-plq{margin-left:auto;min-width:240px;border:1px solid var(--line-2,#D5D9DE);border-radius:8px;padding:8px 12px;font:inherit;font-size:13px;color:var(--ink,#14171C);background:#fff}" +
    ".bdc-plmsg{border:1px solid var(--line,#EBEDF0);background:var(--paper-2,#FAFBFC);border-radius:10px;padding:11px 14px;font-size:13px;line-height:1.5;color:var(--ink,#14171C);margin:0 0 12px}" +
    ".bdc-pltbl{width:100%;border-collapse:collapse;font-size:13px}" +
    ".bdc-pltbl th{text-align:left;font-size:11px;font-weight:600;color:var(--ink-faint,#6B7480);padding:10px 12px;border-bottom:1px solid var(--line,#EBEDF0);white-space:nowrap}" +
    ".bdc-pltbl td{padding:10px 12px;border-bottom:1px solid var(--line,#EBEDF0);vertical-align:top;color:var(--ink,#14171C)}" +
    ".bdc-pltbl tr:last-child td{border-bottom:0}" +
    ".bdc-pltbl td b{display:block;font-weight:600}" +
    ".bdc-pltbl td b+span{display:block;font-size:12px;color:var(--ink-faint,#6B7480);margin-top:2px}" +
    ".bdc-pltbl .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}" +
    ".bdc-pltbl td a{font-size:12px;color:var(--accent,#1F4FD8);margin-left:6px}" +
    ".bdc-placts{margin-top:4px;display:flex;flex-wrap:wrap;gap:2px 10px}.bdc-pltbl .bdc-placts a{margin-left:0}" +
    ".bdc-pltbl td b a.bdc-brief{font-weight:500;margin-left:6px}" +
    ".bdc-chip{display:inline-block;font-size:11px;font-weight:600;padding:2px 8px;border-radius:20px;border:1px solid var(--line-2,#D5D9DE);color:var(--ink-soft,#4E5661);background:#fff;white-space:nowrap}" +
    ".bdc-chip.on{border-color:var(--accent,#1F4FD8);color:var(--accent,#1F4FD8)}" +
    ".bdc-chip.warn{border-color:#E3C58A;color:#8A5A00;background:#FFF9EC}" +
    "@media (max-width:820px){.bdc-pltbl th:nth-child(5),.bdc-pltbl td:nth-child(5),.bdc-pltbl th:nth-child(3),.bdc-pltbl td:nth-child(3){display:none}.bdc-plq{margin-left:0;flex:1 1 100%}}" +
    ".bdc-note{font-size:12px;color:var(--ink-faint,#6B7480);margin-top:10px;line-height:1.5}";
  var st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);

  /* ---------------- nav + section injection ---------------- */
  function inject() {
    var nav = $("vnav");
    var main = document.querySelector(".app-main");
    if (!nav || !main || $("bdView")) return false;

    var sec = document.createElement("section");
    sec.id = "bdView"; sec.style.display = "none";
    main.appendChild(sec);

    var btn = document.createElement("button");
    btn.className = "vnav-item has-sub"; btn.id = "bdNavBtn"; btn.setAttribute("data-m", "bd"); btn.title = "BD";
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1.6"/></svg><span>BD</span>' +
      '<svg class="vnav-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
    btn.onclick = function () { S.view = "overview"; window.showModule("bd"); };

    var sub = document.createElement("div");
    sub.className = "vnav-sub"; sub.id = "bdSub";
    sub.innerHTML = Object.keys(VIEWS).map(function (v) {
      return '<button class="vnav-subitem' + (v === "overview" ? " on" : "") + '" data-bsv="' + v + '">' + esc(VIEWS[v]) + "</button>";
    }).join("");
    sub.addEventListener("click", function (e) {
      var b = e.target.closest("[data-bsv]");
      if (!b) return;
      S.view = b.getAttribute("data-bsv");
      S.progDetail = false; S.tplEditing = null; S.assetEditing = null;
      window.showModule("bd");
    });

    var settings = nav.querySelector('.vnav-item[data-m="settings"]');
    if (settings) { nav.insertBefore(btn, settings); nav.insertBefore(sub, settings); }
    else { nav.appendChild(btn); nav.appendChild(sub); }
    return true;
  }

  function setSubState(onBd) {
    var btn = $("bdNavBtn"), sub = $("bdSub");
    if (btn) btn.classList.toggle("sub-open", !!onBd);
    if (sub) {
      sub.classList.toggle("open", !!onBd);
      sub.querySelectorAll(".vnav-subitem").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-bsv") === S.view); });
    }
  }

  function wrapShowModule() {
    if (!window.showModule || window.showModule.__bdWrapped) return !!window.showModule;
    var orig = window.showModule;
    var wrapped = function (m) {
      var bd = $("bdView");
      if (m === "bd") {
        ["homeView", "marketModule", "clientsView", "settingsView"].forEach(function (id) { var el = $(id); if (el) el.style.display = "none"; });
        var dv = $("detailView"); if (dv) dv.classList.remove("show");
        if (bd) bd.style.display = "";
        document.querySelectorAll("#vnav .vnav-item").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-m") === "bd"); });
        setSubState(true);
        render(); loadView();
        return;
      }
      if (bd) bd.style.display = "none";
      setSubState(false);
      return orig(m);
    };
    wrapped.__bdWrapped = true;
    window.showModule = wrapped;
    return true;
  }

  /* ---------------- data: overview ---------------- */
  function load() {
    if (S.loading) return;
    S.loading = true; S.err = null; render();
    token(function (t) {
      if (!t) { S.loading = false; S.err = "signin"; render(); return; }
      fetch("/.netlify/functions/bd-overview", { method: "POST", body: JSON.stringify({ token: t }) })
        .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(function (d) { S.data = d; S.loading = false; render(); })
        .catch(function (e) { S.loading = false; S.err = String(e.message || e); render(); });
    });
  }

  // A function can answer with plain text (a 401 "unauthorized", a 502 from
  // Netlify): turn that into { error } instead of a JSON parse failure.
  function jsonOrError(r) {
    return r.text().then(function (txt) {
      var d = null; try { d = txt ? JSON.parse(txt) : null; } catch (e) { d = null; }
      if (d && typeof d === "object") return d;
      if (r.status === 401) return { error: "You're signed out — sign in again and retry." };
      return { error: (txt ? String(txt).slice(0, 160) : "No answer") + " (HTTP " + r.status + ")" };
    });
  }

  function act(id, action, extra, btnEl) {
    var label = btnEl ? btnEl.textContent : null;
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = "…"; }
    token(function (t) {
      if (!t) {
        if (btnEl) { btnEl.disabled = false; btnEl.textContent = label; }
        alert("You're signed out — sign in again and retry.");
        return;
      }
      fetch("/.netlify/functions/bd-queue-act", { method: "POST", body: JSON.stringify(Object.assign({ token: t, id: id, action: action }, extra || {})) })
        .then(jsonOrError)
        .then(function (d) {
          if (d && d.error) { alert(d.error); load(); return; }
          S.editing = null; load();
        })
        .catch(function () { load(); });
    });
  }

  function runNow(btnEl) {
    var label = btnEl.textContent;
    btnEl.disabled = true; btnEl.textContent = "Running…";
    token(function (t) {
      if (!t) { btnEl.disabled = false; btnEl.textContent = label; alert("You're signed out — sign in again and retry."); return; }
      fetch("/.netlify/functions/run-job", { method: "POST", body: JSON.stringify({ job: "bd-cadence", token: t }) })
        .then(jsonOrError)
        .then(function (d) { if (d && d.error) alert(d.error); load(); })
        .catch(function () { load(); })
        .finally(function () { btnEl.disabled = false; btnEl.textContent = label; });
    });
  }

  function sendAll(btnEl) {
    if (!confirm("Send every drafted program email now?\n\nNotes on the news and meeting follow-ups are left for you to review one at a time.")) return;
    btnEl.disabled = true; btnEl.textContent = "Sending…";
    var failures = 0, started = null, tried = [];
    function pass() {
      token(function (t) {
        if (!t) { alert("You're signed out — sign in again and retry."); load(); return; }
        fetch("/.netlify/functions/bd-queue-act", { method: "POST", body: JSON.stringify({ token: t, action: "send_all", started: started, tried: tried }) })
          .then(jsonOrError)
          .then(function (d) {
            if (d && d.error) { alert(d.error); load(); return; }
            // emails that failed earlier are retried once per Approve-all, not in a loop
            if (d && d.started) started = d.started;
            failures += (d && d.failed && d.failed.length) || 0;
            ((d && d.failed) || []).forEach(function (f) { tried.push(f.id); });
            if (d && d.remaining > 0) { pass(); return; }
            if (failures) alert(failures + " email" + (failures === 1 ? "" : "s") + " failed to send — they're still in the list below, marked with the reason. Open one to retry.");
            load();
          })
          .catch(function () { load(); });
      });
    }
    pass();
  }

  /* ---------------- data: newsletter (clips + issues) ---------------- */
  function sbErr(e) { return (e && (e.message || e.error_description || e.hint)) || "database error"; }

  function loadClips(force) {
    var sb = getSB(); if (!sb || !sb.from) { S.clipsErr = "signin"; render(); return; }
    if (S.clips && !force) { render(); return; }
    if (!S.issue) S.issue = nextIssueKey();
    sb.from("bd_clips").select("*").order("created_at", { ascending: false }).limit(300)
      .then(function (r) {
        if (r.error) { S.clipsErr = sbErr(r.error); render(); return; }
        S.clips = r.data || []; S.clipsErr = null;
        sb.from("bd_newsletters").select("*").order("issue_month", { ascending: false })
          .then(function (n) { S.issues = (n && n.data) || []; render(); });
      });
  }
  function issueRow(ym) {
    return (S.issues || []).find(function (i) { return i.issue_month === ym; }) || null;
  }
  function selIssue(ym) { S.issue = ym; render(); }
  function addClip(btn) {
    var url = ($("bdcClipUrl") || {}).value || "", note = ($("bdcClipNote") || {}).value || "";
    url = url.trim(); note = note.trim();
    if (!url && !note) { alert("Paste a link or write a note first."); return; }
    var sb = getSB(); if (!sb) return;
    btn.disabled = true;
    var title = null;
    try { if (url) title = new URL(url).hostname.replace(/^www\./, ""); } catch (e) { if (url) { note = (note ? note + "\n" : "") + url; url = null; } }
    sb.from("bd_clips").insert({ url: url || null, title: title, note: note || null, source: "manual", issue_month: S.issue })
      .then(function (r) {
        btn.disabled = false;
        if (r.error) { alert("Couldn't save the clip: " + sbErr(r.error)); return; }
        if ($("bdcClipUrl")) $("bdcClipUrl").value = "";
        if ($("bdcClipNote")) $("bdcClipNote").value = "";
        loadClips(true);
      });
  }
  function clipStatus(id, status) {
    var sb = getSB(); if (!sb) return;
    sb.from("bd_clips").update({ status: status }).eq("id", id).then(function (r) {
      if (r.error) alert(sbErr(r.error));
      loadClips(true);
    });
  }
  function clipPush(id) {
    var sb = getSB(); if (!sb) return;
    var target = ymAdd(S.issue || nextIssueKey(), 1);
    sb.from("bd_clips").update({ issue_month: target }).eq("id", id).then(function () { loadClips(true); });
  }
  function uploadClip(input) {
    var f = input.files && input.files[0];
    if (!f) return;
    if (f.size > 15 * 1024 * 1024) { alert("Keep uploads under 15 MB."); return; }
    var sb = getSB(); if (!sb || !sb.storage) return;
    token(function (t, user) {
      if (!user) return;
      sb.from("profiles").select("org_id").eq("id", user.id).single().then(function (pr) {
        var org = pr && pr.data && pr.data.org_id;
        if (!org) { alert("No org on your profile."); return; }
        var path = org + "/" + Date.now() + "-" + f.name.replace(/[^A-Za-z0-9._-]/g, "_");
        sb.storage.from("bd-clips").upload(path, f).then(function (ur) {
          if (ur.error) { alert("Upload failed: " + sbErr(ur.error)); return; }
          sb.from("bd_clips").insert({ title: f.name, source: "upload", file_path: path, issue_month: S.issue }).then(function () { loadClips(true); });
        });
      });
    });
  }
  function openClipFile(path) {
    var sb = getSB(); if (!sb || !sb.storage) return;
    sb.storage.from("bd-clips").createSignedUrl(path, 3600).then(function (r) {
      var u = r && r.data && (r.data.signedUrl || r.data.signedURL);
      if (u) window.open(u, "_blank"); else alert("Couldn't open the file.");
    });
  }
  function issueSave(btn, markSent) {
    var sb = getSB(); if (!sb) return;
    var ym = S.issue;
    var subject = ($("bdcIssSj") || {}).value || "";
    var body = ($("bdcIssBo") || {}).value || "";
    if (markSent && !confirm("Mark the " + ymLabel(ym) + " issue as SENT? It moves to the archive, and its kept clips get stamped as used.")) return;
    btn.disabled = true;
    var row = issueRow(ym);
    var patch = { subject: subject || null, body: body || null };
    if (markSent) { patch.status = "sent"; patch.sent_at = new Date().toISOString(); }
    else if (!row || row.status !== "sent") { patch.status = (subject || body) ? "draft" : "planning"; }
    var op = row
      ? sb.from("bd_newsletters").update(patch).eq("id", row.id)
      : sb.from("bd_newsletters").insert(Object.assign({ issue_month: ym }, patch));
    op.then(function (r) {
      btn.disabled = false;
      if (r.error) { alert("Couldn't save the issue: " + sbErr(r.error)); return; }
      if (markSent) {
        // stamp this issue's kept clips as shipped
        // (clips with no month belong to the next issue, so they ship with it too)
        var q = sb.from("bd_clips").update({ status: "used", month_used: ym }).eq("status", "kept");
        q = ym === nextIssueKey() ? q.or("issue_month.eq." + ym + ",issue_month.is.null") : q.eq("issue_month", ym);
        q.then(function () { loadClips(true); });
      } else loadClips(true);
    });
  }

  /* ---------------- data: signals / program / templates ---------------- */
  function loadSignals(force) {
    var sb = getSB(); if (!sb || !sb.from) { S.sigErr = "signin"; render(); return; }
    if (S.feeds && !force) { render(); return; }
    sb.from("bd_alert_feeds").select("*").order("created_at", { ascending: false }).then(function (r) {
      if (r.error) { S.sigErr = sbErr(r.error); render(); return; }
      S.feeds = r.data || []; S.sigErr = null;
      sb.from("bd_queue").select("id,contact_name,company_name,subject,signal_note,status,created_at").eq("source", "signal").order("created_at", { ascending: false }).limit(30)
        .then(function (h) { S.sigHist = (h && h.data) || []; render(); });
    });
  }
  function addFeed(btn) {
    var url = ($("bdcFeedUrl") || {}).value || "", label = ($("bdcFeedLabel") || {}).value || "", kind = ($("bdcFeedKind") || {}).value || "company", co = ($("bdcFeedCo") || {}).value || "";
    url = url.trim(); label = label.trim(); co = co.trim();
    if (!/^https?:\/\/.+google\.com\/alerts\/feeds\//.test(url)) { alert("That doesn't look like a Google Alerts feed URL (google.com/alerts/feeds/…). In the alert's settings pick 'Deliver to: RSS feed', then copy the RSS link."); return; }
    if (!label) { alert("Give the feed a label — usually the alert query, e.g. \"Acme Studios\"."); return; }
    var sb = getSB(); if (!sb) return;
    btn.disabled = true;
    sb.from("bd_alert_feeds").insert({ feed_url: url, label: label, kind: kind, company_name: co || (kind === "company" ? label : null) })
      .then(function (r) {
        btn.disabled = false;
        if (r.error) { alert("Couldn't add the feed: " + sbErr(r.error)); return; }
        ["bdcFeedUrl", "bdcFeedLabel", "bdcFeedCo"].forEach(function (i) { if ($(i)) $(i).value = ""; });
        loadSignals(true);
      });
  }
  function feedActive(id, active) {
    var sb = getSB(); if (!sb) return;
    sb.from("bd_alert_feeds").update({ active: active }).eq("id", id).then(function () { loadSignals(true); });
  }
  function feedDelete(id) {
    if (!confirm("Remove this feed from the watcher? (The alert itself still exists in Google — delete it there too if you're done with it.)")) return;
    var sb = getSB(); if (!sb) return;
    sb.from("bd_alert_feeds").delete().eq("id", id).then(function () { loadSignals(true); });
  }

  function loadProgram(force) {
    if (S.program && !force) { render(); return; }
    token(function (t) {
      if (!t) { S.programErr = "signin"; render(); return; }
      fetch("/.netlify/functions/bd-program", { method: "POST", body: JSON.stringify({ token: t }) })
        .then(jsonOrError)
        .then(function (d) { S.program = d; S.programErr = d && d.error ? d.error : null; render(); })
        .catch(function (e) { S.programErr = String(e.message || e); render(); });
    });
  }

  function loadTemplates(force) {
    var sb = getSB(); if (!sb || !sb.from) { S.tplErr = "signin"; render(); return; }
    if (S.templates && !force) { render(); return; }
    sb.from("bd_templates").select("*").eq("program", "10-step").order("day_offset", { nullsFirst: false }).order("step").then(function (r) {
      if (r.error) { S.tplErr = sbErr(r.error); } else { S.templates = r.data || []; S.tplErr = null; }
      render();
    });
  }

  /* ---- program builder: a step is a bd_templates row ---- */
  function stepSave(id, btn) {
    var day = $("bdcTplDay-" + id), lb = $("bdcTplLb-" + id), tt = $("bdcTplTt-" + id);
    var sj = $("bdcTplSj-" + id), bo = $("bdcTplBo-" + id), as = $("bdcTplAs-" + id);
    var sb = getSB(); if (!sb) return;
    var d = parseInt(day && day.value, 10);
    if (!isFinite(d) || d < 1) { alert("Day must be 1 or greater — it's how far into the program the touch fires."); return; }
    var type = tt ? tt.value : "email";
    btn.disabled = true;
    sb.from("bd_templates").update({
      day_offset: d,
      label: (lb && lb.value.trim()) || "Untitled step",
      touch_type: type,
      subject: (type === "email" && sj) ? (sj.value || null) : null,
      body: bo ? bo.value : "",
      asset_id: (as && as.value) || null
    }).eq("id", id).then(function (r) {
      btn.disabled = false;
      if (r.error) { alert("Couldn't save: " + sbErr(r.error)); return; }
      S.tplEditing = null; loadTemplates(true);
    });
  }
  function stepAdd(btn) {
    var sb = getSB(); if (!sb) return;
    var steps = planSteps();
    var last = steps.length ? steps[steps.length - 1] : null;
    btn.disabled = true; btn.textContent = "Adding…";
    sb.from("bd_templates").insert({
      step: steps.length + 1,
      day_offset: last ? last.day + 7 : 1,
      touch_type: "email",
      label: "New step",
      body: "",
      program: "10-step"
    }).select().then(function (r) {
      btn.disabled = false; btn.textContent = "+ Add step";
      if (r.error) { alert("Couldn't add the step: " + sbErr(r.error)); return; }
      var row = r.data && r.data[0];
      S.tplEditing = row ? row.id : null;   // drop straight into editing it
      loadTemplates(true);
    });
  }
  function stepDelete(id) {
    var steps = planSteps();
    if (steps.length <= 1) { alert("A program needs at least one step."); return; }
    var s = steps.filter(function (x) { return x.row && x.row.id === id; })[0];
    if (!confirm("Remove " + (s ? "“" + s.label + "”" : "this step") + " from the program?\n\nContacts mid-program keep their position number, so the touch they get next may shift.")) return;
    var sb = getSB(); if (!sb) return;
    sb.from("bd_templates").delete().eq("id", id).then(function (r) {
      if (r.error) { alert("Couldn't remove it: " + sbErr(r.error)); return; }
      S.tplEditing = null; loadTemplates(true);
    });
  }

  /* ---- asset library (bd_assets + the bd-assets bucket) ---- */
  function loadAssets(force) {
    var sb = getSB(); if (!sb || !sb.from) { S.assetErr = "signin"; render(); return; }
    if (S.assets && !force) { render(); return; }
    sb.from("bd_assets").select("*").order("kind").order("category").order("name").then(function (r) {
      if (r.error) { S.assetErr = sbErr(r.error); } else { S.assets = r.data || []; S.assetErr = null; }
      render();
    });
  }
  function assetSave(id, btn) {
    var nm = $("bdcAsNm-" + id), ct = $("bdcAsCt-" + id), de = $("bdcAsDe-" + id);
    var sj = $("bdcAsSj-" + id), bo = $("bdcAsBo-" + id);
    var sb = getSB(); if (!sb) return;
    var name = nm ? nm.value.trim() : "";
    if (!name) { alert("Give the asset a name."); return; }
    var patch = { name: name, category: ct ? ct.value : null, description: de ? (de.value || null) : null };
    if (sj) patch.subject = sj.value || null;
    if (bo) patch.body = bo.value || null;
    btn.disabled = true;
    sb.from("bd_assets").update(patch).eq("id", id).then(function (r) {
      btn.disabled = false;
      if (r.error) { alert("Couldn't save: " + sbErr(r.error)); return; }
      S.assetEditing = null; loadAssets(true);
    });
  }
  function assetAdd(btn) {
    var kind = S.assetKind;
    var sb = getSB(); if (!sb) return;
    btn.disabled = true; btn.textContent = "Adding…";
    sb.from("bd_assets").insert({
      name: kind === "email" ? "New email template" : "New collateral piece",
      kind: kind,
      category: kind === "email" ? "deal-email" : "other"
    }).select().then(function (r) {
      btn.disabled = false; btn.textContent = kind === "email" ? "+ New email template" : "+ New collateral piece";
      if (r.error) { alert("Couldn't add it: " + sbErr(r.error)); return; }
      var row = r.data && r.data[0];
      S.assetEditing = row ? row.id : null;
      loadAssets(true);
    });
  }
  function assetDelete(id) {
    var a = (S.assets || []).filter(function (x) { return x.id === id; })[0];
    if (!confirm("Delete “" + (a ? a.name : "this asset") + "”? Any cadence step pointing at it loses the attachment.")) return;
    var sb = getSB(); if (!sb) return;
    sb.from("bd_assets").delete().eq("id", id).then(function (r) {
      if (r.error) { alert("Couldn't delete it: " + sbErr(r.error)); return; }
      S.assetEditing = null; loadAssets(true);
    });
  }
  function assetUpload(input, id) {
    var f = input.files && input.files[0];
    if (!f) return;
    if (f.size > 25 * 1024 * 1024) { alert("Keep collateral under 25 MB."); return; }
    var sb = getSB(); if (!sb || !sb.storage) return;
    token(function (t, user) {
      if (!user) return;
      sb.from("profiles").select("org_id").eq("id", user.id).single().then(function (pr) {
        var org = pr && pr.data && pr.data.org_id;
        if (!org) { alert("No org on your profile."); return; }
        var path = org + "/" + Date.now() + "-" + f.name.replace(/[^A-Za-z0-9._-]/g, "_");
        sb.storage.from("bd-assets").upload(path, f).then(function (ur) {
          if (ur.error) { alert("Upload failed: " + sbErr(ur.error)); return; }
          sb.from("bd_assets").update({ file_path: path }).eq("id", id).then(function () { loadAssets(true); });
        });
      });
    });
  }
  function assetOpen(path) {
    var sb = getSB(); if (!sb || !sb.storage) return;
    sb.storage.from("bd-assets").createSignedUrl(path, 3600).then(function (r) {
      var u = r && r.data && (r.data.signedUrl || r.data.signedURL);
      if (u) window.open(u, "_blank"); else alert("Couldn't open the file.");
    });
  }

  // Proposals: the store for TEMPLATED proposals — the reusable documents we
  // send, nothing else (Andrew's call). Live deal proposals stay on their deal
  // page. Rows are proposal_templates, which already carries its own RLS
  // (your own + firm-shared) and feeds the AI drafter on the deal page.
  function loadProposals(force) {
    var sb = getSB(); if (!sb || !sb.from) { S.propErr = "signin"; render(); return; }
    if (S.props && !force) { render(); return; }
    sb.from("proposal_templates").select("*").order("updated_at", { ascending: false })
      .then(function (r) {
        if (r.error) { S.propErr = sbErr(r.error); } else { S.props = r.data || []; S.propErr = null; }
        render();
      });
  }

  function propSave(id, btn) {
    var nm = $("bdcPropNm-" + id), ds = $("bdcPropDs-" + id), bo = $("bdcPropBo-" + id);
    var name = nm ? nm.value.trim() : "";
    if (!name) { alert("Give the template a name."); return; }
    var sb = getSB(); if (!sb) return;
    btn.disabled = true;
    sb.from("proposal_templates").update({ name: name, description: ds ? (ds.value || null) : null, body: bo ? bo.value : null, updated_at: new Date().toISOString() }).eq("id", id)
      .then(function (r) {
        btn.disabled = false;
        if (r.error) { alert("Couldn't save: " + sbErr(r.error)); return; }
        S.propEditing = null; loadProposals(true);
      });
  }
  function propAdd(btn) {
    var name = ($("bdcPropNewNm") || {}).value || "", ds = ($("bdcPropNewDs") || {}).value || "", bo = ($("bdcPropNewBo") || {}).value || "";
    name = name.trim();
    if (!name) { alert("Give the template a name."); return; }
    var sb = getSB(); if (!sb) return;
    btn.disabled = true;
    token(function (t, user) {
      if (!user) { btn.disabled = false; return; }
      sb.from("proposal_templates").insert({ owner_id: user.id, name: name, description: ds.trim() || null, body: bo || null, is_shared: true })
        .then(function (r) {
          btn.disabled = false;
          if (r.error) { alert("Couldn't add the template: " + sbErr(r.error)); return; }
          ["bdcPropNewNm", "bdcPropNewDs", "bdcPropNewBo"].forEach(function (i) { if ($(i)) $(i).value = ""; });
          loadProposals(true);
        });
    });
  }
  function propDelete(id) {
    if (!confirm("Delete this proposal template? Deals already drafted from it are unaffected.")) return;
    var sb = getSB(); if (!sb) return;
    sb.from("proposal_templates").delete().eq("id", id).then(function (r) {
      if (r.error) { alert("Couldn't delete: " + sbErr(r.error)); return; }
      loadProposals(true);
    });
  }
  // The template document itself (Word/PDF) lives in the private bd-assets
  // bucket under the org's folder; storage_path points at it.
  function propUpload(input, id) {
    var f = input.files && input.files[0];
    if (!f) return;
    if (f.size > 25 * 1024 * 1024) { alert("Keep template files under 25 MB."); return; }
    var sb = getSB(); if (!sb || !sb.storage) return;
    token(function (t, user) {
      if (!user) return;
      sb.from("profiles").select("org_id").eq("id", user.id).single().then(function (pr) {
        var org = pr && pr.data && pr.data.org_id;
        if (!org) { alert("No org on your profile."); return; }
        var path = org + "/proposals/" + Date.now() + "-" + f.name.replace(/[^A-Za-z0-9._-]/g, "_");
        sb.storage.from("bd-assets").upload(path, f).then(function (ur) {
          if (ur.error) { alert("Upload failed: " + sbErr(ur.error)); return; }
          if (id) {
            sb.from("proposal_templates").update({ storage_path: path, updated_at: new Date().toISOString() }).eq("id", id).then(function () { loadProposals(true); });
          } else {
            token(function (t2, u2) {
              sb.from("proposal_templates").insert({ owner_id: u2.id, name: f.name.replace(/\.[^.]+$/, ""), storage_path: path, is_shared: true })
                .then(function () { loadProposals(true); });
            });
          }
        });
      });
    });
  }
  function propOpenFile(path) {
    var sb = getSB(); if (!sb || !sb.storage) return;
    sb.storage.from("bd-assets").createSignedUrl(path, 3600).then(function (r) {
      var u = r && r.data && (r.data.signedUrl || r.data.signedURL);
      if (u) window.open(u, "_blank"); else alert("Couldn't open that file.");
    });
  }

  /* ---------------- data: directory scan ---------------- */
  // The photo → prospect-list pipeline. The row in bd_directory_scans is both
  // the job (staged photos + status, polled here) and the saved result, so a
  // scan from last month reopens with your edits intact. The heavy columns
  // (photos, raw) are never selected into the browser.
  var SCAN_COLS = "id,building_id,building_name,address,submarket,note,status,error,companies,unreadable,assumptions,created_at,updated_at";

  // The Vantage building catalog, so a scan can be pinned to a real building
  // (that link is what feeds the Tenants map and the HubSpot Building ID).
  function loadBuildings() {
    if (S.bldgs) return;
    S.bldgs = [];
    fetch("vantage-data.json", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var list = (d && d.buildings) || [];
        S.bldgs = list.map(function (b) { return { id: b.id, name: b.name, addr: b.addr, submarket: b.submarket }; })
          .sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
        render();
      })
      .catch(function () { /* the picker just stays empty; scans still work unlinked */ });
  }
  function bldgById(id) { return (S.bldgs || []).filter(function (b) { return b.id === id; })[0] || null; }
  function bldgLabel(id) { var b = bldgById(id); return b ? b.name : (id || ""); }
  var dirPhotos = [];   // staged in memory until the scan starts

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  function loadScans(force) {
    var sb = getSB(); if (!sb || !sb.from) { S.scanErr = "signin"; render(); return; }
    if (S.scans && !force) { render(); return; }
    sb.from("bd_directory_scans").select(SCAN_COLS).order("created_at", { ascending: false }).limit(100)
      .then(function (r) {
        if (r.error) { S.scanErr = sbErr(r.error); } else { S.scans = r.data || []; S.scanErr = null; }
        if (S.scans && S.scans.length && !scanById(S.scanId)) S.scanId = S.scans[0].id;
        // A scan left mid-flight (tab closed during the research pass) picks
        // its polling back up the moment you return to the view.
        if (S.scans && S.scans.some(function (s) { return s.status === "queued" || s.status === "running"; })) startPoll();
        render();
      });
  }
  function scanById(id) {
    return (S.scans || []).filter(function (s) { return s.id === id; })[0] || null;
  }
  function selScan(id) { S.scanId = id; S.scanOpenRow = null; render(); }

  function addPhotos(input) {
    var files = Array.prototype.slice.call(input.files || []);
    input.value = "";
    if (!files.length) return;
    if (dirPhotos.length + files.length > 4) { alert("Four photos per scan — that's plenty for one board. Run a second scan for the rest."); return; }
    files.forEach(function (f) {
      // HEIC (iPhone's default) can't be read by the scan: ask for a JPEG instead
      // of sending it mislabelled as one
      if (/^image\/(heic|heif)$/i.test(f.type) || /\.(heic|heif)$/i.test(f.name || "")) { alert(f.name + " is an iPhone HEIC photo, which the scan can't read. Export it as a JPEG (or set the iPhone camera to \u201cMost Compatible\u201d) and add it again."); return; }
      if (!/^image\/(jpeg|png|webp)$/i.test(f.type)) { alert(f.name + " isn't a photo. Use a JPEG, PNG, or WebP."); return; }
      if (f.size > 8 * 1024 * 1024) { alert(f.name + " is over 8 MB — retake it at a lower resolution."); return; }
      var rd = new FileReader();
      rd.onload = function () {
        var s = String(rd.result || "");
        var comma = s.indexOf(",");
        dirPhotos.push({
          name: f.name,
          media_type: f.type.toLowerCase(),
          data: comma >= 0 ? s.slice(comma + 1) : s,
          url: s
        });
        render();
      };
      rd.readAsDataURL(f);
    });
  }
  function removePhoto(i) { dirPhotos.splice(i, 1); render(); }

  function startScan(btn) {
    if (!dirPhotos.length) { alert("Add a photo of the directory board first."); return; }
    var sb = getSB(); if (!sb) return;
    var id = uuid();
    var row = {
      id: id,
      building_id: (($("bdcScanBldg") || {}).value || "") || null,
      building_name: (($("bdcScanName") || {}).value || "").trim() || null,
      address: (($("bdcScanAddr") || {}).value || "").trim() || null,
      submarket: (($("bdcScanSub") || {}).value || "").trim() || null,
      note: (($("bdcScanNote") || {}).value || "").trim() || null,
      photos: dirPhotos.map(function (p) { return { media_type: p.media_type, data: p.data }; }),
      status: "queued"
    };
    S.scanBusy = true; render();
    sb.from("bd_directory_scans").insert(row).then(function (r) {
      if (r.error) { S.scanBusy = false; alert("Couldn't stage the scan: " + sbErr(r.error)); render(); return; }
      token(function (t) {
        if (!t) { S.scanBusy = false; render(); return; }
        // Background function: this 202s immediately and the row carries the outcome.
        fetch("/.netlify/functions/bd-directory-scan-background", {
          method: "POST", body: JSON.stringify({ token: t, jobId: id })
        }).catch(function () { /* the row's status is the source of truth */ });
        dirPhotos = [];
        ["bdcScanName", "bdcScanAddr", "bdcScanSub", "bdcScanNote", "bdcScanBldg"].forEach(function (i) { if ($(i)) $(i).value = ""; });
        S.scanBusy = false; S.scanId = id;
        loadScans(true);
        startPoll();
      });
    });
  }

  // Start a stuck scan again. Its photos are still on the row unless the run
  // got far enough to clear them; then the background run says so on the row.
  function retryScan(id, btn) {
    var sb = getSB(); if (!sb) return;
    if (btn) { btn.disabled = true; btn.textContent = "Retrying…"; }
    sb.from("bd_directory_scans").update({ status: "queued", error: null }).eq("id", id).in("status", ["queued", "running"]).then(function (r) {
      if (r.error) { alert("Couldn't retry: " + sbErr(r.error)); loadScans(true); return; }
      token(function (t) {
        if (!t) { alert("You're signed out — sign in again and retry."); loadScans(true); return; }
        fetch("/.netlify/functions/bd-directory-scan-background", { method: "POST", body: JSON.stringify({ token: t, jobId: id }) })
          .catch(function () { /* the row's status is the source of truth */ });
        loadScans(true);
        startPoll();
      });
    });
  }

  function startPoll() {
    if (S.scanPoll) return;
    S.scanPoll = setInterval(function () {
      var sb = getSB(); if (!sb || !sb.from) return;
      sb.from("bd_directory_scans").select(SCAN_COLS).in("status", ["queued", "running"])
        .then(function (r) {
          if (r.error) return;
          var live = r.data || [];
          if (!live.length) { stopPoll(); loadScans(true); return; }
          // A scan that finished while another is still running drops out of
          // `live` — reload so its results show (polling carries on).
          var liveIds = live.map(function (row) { return row.id; });
          if ((S.scans || []).some(function (s) { return (s.status === "queued" || s.status === "running") && liveIds.indexOf(s.id) < 0; })) { loadScans(true); return; }
          // Keep the chips' status labels fresh while we wait.
          var changed = false;
          live.forEach(function (row) {
            var cur = scanById(row.id);
            if (cur && cur.status !== row.status) { cur.status = row.status; changed = true; }
          });
          if (changed) render();
        });
    }, 4000);
  }
  function stopPoll() { if (S.scanPoll) { clearInterval(S.scanPoll); S.scanPoll = null; } }

  function saveScan(btn) {
    var scan = scanById(S.scanId); if (!scan) return;
    var sb = getSB(); if (!sb) return;
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    sb.from("bd_directory_scans").update({
      companies: scan.companies || [],
      assumptions: assumptionsOf(scan),
      building_name: scan.building_name || null,
      address: scan.address || null,
      submarket: scan.submarket || null
    }).eq("id", scan.id).then(function (r) {
      if (btn) { btn.disabled = false; btn.textContent = "Save changes"; }
      if (r.error) { alert("Couldn't save: " + sbErr(r.error)); return; }
      S.scanOpenRow = null; render();
    });
  }
  function deleteScan(id) {
    var scan = scanById(id); if (!scan) return;
    if (!confirm("Delete the scan of " + (scan.building_name || scan.address || "this building") + "? The tenant list and your edits go with it.")) return;
    var sb = getSB(); if (!sb) return;
    sb.from("bd_directory_scans").delete().eq("id", id).then(function (r) {
      if (r.error) { alert("Couldn't delete: " + sbErr(r.error)); return; }
      S.scanId = null; loadScans(true);
    });
  }

  function scanRows(scan) { return Array.isArray(scan && scan.companies) ? scan.companies : []; }
  function toggleRow(i) {
    var scan = scanById(S.scanId); if (!scan) return;
    var rows = scanRows(scan);
    if (rows[i]) { rows[i].include = !rows[i].include; render(); }
  }
  function rowSave(i, btn) {
    var scan = scanById(S.scanId); if (!scan) return;
    var row = scanRows(scan)[i]; if (!row) return;
    function val(id) { var el = $(id + "-" + i); return el ? el.value.trim() : ""; }
    row.company = val("bdcDCo") || row.company;
    row.suite = val("bdcDSuite");
    row.domain = val("bdcDDom").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    row.industry = val("bdcDInd");
    row.dm_location = val("bdcDDml");
    var emp = val("bdcDEmp");
    row.la_employees = emp === "" ? null : Math.max(0, Math.round(Number(emp) || 0));
    row.flag = val("bdcDFlag") || row.flag;
    row.notes = val("bdcDNotes");
    S.scanOpenRow = null;
    saveScan(btn);
  }
  function rowDrop(i) {
    var scan = scanById(S.scanId); if (!scan) return;
    var rows = scanRows(scan);
    if (!rows[i]) return;
    if (!confirm("Remove " + rows[i].company + " from this scan? (To keep it but leave it out of the export, just untick it.)")) return;
    rows.splice(i, 1);
    S.scanOpenRow = null;
    saveScan(null);
  }
  function assumeSave(btn) {
    var scan = scanById(S.scanId); if (!scan) return;
    function n(id, fb) { var el = $(id); var v = el ? Number(el.value) : NaN; return isFinite(v) && v > 0 ? v : fb; }
    var d = assumptionsOf(scan);
    scan.assumptions = {
      sqft_low: n("bdcAsSqL", d.sqft_low), sqft_high: n("bdcAsSqH", d.sqft_high),
      psf_low: n("bdcAsPsL", d.psf_low), psf_high: n("bdcAsPsH", d.psf_high)
    };
    saveScan(btn);
  }

  /* ---- export: the whole point — a file that imports straight into HubSpot ---- */
  function csvCell(v) {
    var s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csvFile(headers, rows) {
    // The BOM is what makes Excel open a UTF-8 CSV without mangling accents.
    return "﻿" + [headers].concat(rows).map(function (r) { return r.map(csvCell).join(","); }).join("\r\n");
  }
  function download(name, text) {
    var blob = new Blob([text], { type: "text/csv;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function slug(s) { return String(s || "building").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "building"; }
  // Every tenant shares the building's address, so one parse serves the file.
  function splitAddress(addr) {
    var parts = String(addr || "").split(",").map(function (p) { return p.trim(); }).filter(Boolean);
    var out = { street: parts[0] || "", city: "", state: "", zip: "" };
    if (parts.length >= 2) out.city = parts[1];
    var tail = parts.length >= 3 ? parts[2] : "";
    var m = tail.match(/([A-Za-z]{2})\b/);
    if (m) out.state = m[1].toUpperCase();
    var z = tail.match(/\b(\d{5}(?:-\d{4})?)\b/);
    if (z) out.zip = z[1];
    return out;
  }
  function exportRows(scan) {
    return scanRows(scan).filter(function (r) { return r.include !== false; });
  }
  function exportHubSpot() {
    var scan = scanById(S.scanId); if (!scan) return;
    var rows = exportRows(scan);
    if (!rows.length) { alert("Nothing ticked to export."); return; }
    var a = assumptionsOf(scan), ad = splitAddress(scan.address);
    // Header labels are HubSpot's own company-property names, so the importer
    // auto-maps every column. Headcount / Estimated RSF / Vantage Building ID
    // are the custom properties hubspot-bootstrap creates.
    var headers = ["Name", "Company Domain Name", "Website URL", "Industry", "Description",
      "Street Address", "City", "State/Region", "Postal Code",
      "Number of Employees", "Headcount", "Estimated RSF", "Vantage Building ID"];
    // The catalog id (what tenants-list / Renewals join on), never a name or address.
    var buildingId = scan.building_id || "";
    var out = rows.map(function (r) {
      return [
        r.company, r.domain, r.website, r.industry,
        [r.description, r.suite ? "Suite " + r.suite + " at " + (scan.building_name || scan.address || "the building") : "",
          r.dm_location ? "Decision-makers: " + (r.dm_titles ? r.dm_titles + " — " : "") + r.dm_location : "",
          r.notes].filter(Boolean).join(" · "),
        ad.street, ad.city, ad.state, ad.zip,
        r.employees_total == null ? "" : r.employees_total,
        r.la_employees == null ? "" : r.la_employees,
        r.la_employees == null ? "" : Math.round(r.la_employees * a.sqft_low),
        buildingId
      ];
    });
    download("hubspot-companies-" + slug(scan.building_name || scan.address) + ".csv", csvFile(headers, out));
  }
  function exportFull() {
    var scan = scanById(S.scanId); if (!scan) return;
    var rows = exportRows(scan);
    if (!rows.length) { alert("Nothing ticked to export."); return; }
    var a = assumptionsOf(scan);
    var headers = ["#", "Company", "Suite", "Domain", "Website", "Industry", "Description",
      "HQ City", "HQ State", "HQ Country", "LA Employees", "Total Employees",
      "Decision-Maker Titles", "Decision-Maker Location", "Flag", "Confidence",
      "Est. Sqft (Low)", "Est. Annual Rent (Low)", "Est. Sqft (High)", "Est. Annual Rent (High)",
      "Notes", "Sources"];
    var out = rows.map(function (r, i) {
      var e = r.la_employees;
      return [i + 1, r.company, r.suite, r.domain, r.website, r.industry, r.description,
        r.hq_city, r.hq_state, r.hq_country,
        e == null ? "" : e, r.employees_total == null ? "" : r.employees_total,
        r.dm_titles, r.dm_location, r.flag, r.confidence,
        e == null ? "" : Math.round(e * a.sqft_low),
        e == null ? "" : Math.round(e * a.sqft_low * a.psf_low),
        e == null ? "" : Math.round(e * a.sqft_high),
        e == null ? "" : Math.round(e * a.sqft_high * a.psf_high),
        r.notes, (r.sources || []).join(" | ")];
    });
    download("directory-analysis-" + slug(scan.building_name || scan.address) + ".csv", csvFile(headers, out));
  }

  /* ---------------- data: prospects + renewal window ---------------- */
  // Prospects is a lens on the scans, not a second store: every company you've
  // ever read off a board, flattened, with its building attached.
  function allProspects() {
    var out = [];
    (S.scans || []).forEach(function (s) {
      if (s.status !== "done") return;
      (Array.isArray(s.companies) ? s.companies : []).forEach(function (c) {
        if (!c || !c.company) return;
        out.push({
          c: c, scan: s,
          bldg: s.building_id ? bldgLabel(s.building_id) : (s.building_name || s.address || "Unlinked scan")
        });
      });
    });
    return out.sort(function (a, b) { return String(a.c.company).localeCompare(String(b.c.company)); });
  }
  function filteredProspects() {
    var q = S.pq.trim().toLowerCase();
    return allProspects().filter(function (p) {
      if (S.pBldg && (p.scan.building_id || "") !== S.pBldg) return false;
      if (S.pFlag === "nodomain") { if (p.c.domain) return false; }
      else if (S.pFlag && p.c.flag !== S.pFlag) return false;
      if (!q) return true;
      return (p.c.company + " " + (p.c.industry || "") + " " + (p.c.domain || "") + " " + p.bldg).toLowerCase().indexOf(q) >= 0;
    });
  }
  // Buildings that actually carry a linked scan — the Prospects building filter.
  function scannedBuildings() {
    var seen = {}, out = [];
    (S.scans || []).forEach(function (s) {
      if (s.status !== "done" || !s.building_id || seen[s.building_id]) return;
      seen[s.building_id] = 1;
      out.push({ id: s.building_id, name: bldgLabel(s.building_id) });
    });
    return out.sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
  }

  // The renewal window rides on tenants-list, which already reads HubSpot
  // companies carrying a Vantage Building ID and computes months-to-expiration
  // plus the propensity score. No second engine, no second source of truth.
  function loadTenants(force) {
    if (S.tenLoading) return;
    if (S.ten && !force) { render(); return; }
    S.tenLoading = true; S.tenErr = null; render();
    token(function (t) {
      if (!t) { S.tenLoading = false; S.tenErr = "signin"; render(); return; }
      fetch("/.netlify/functions/tenants-list", { method: "POST", body: JSON.stringify({ token: t, fresh: !!force }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          S.tenLoading = false;
          if (d && d.error) { S.tenErr = d.error; } else { S.ten = d; S.tenErr = null; }
          render();
        })
        .catch(function (e) { S.tenLoading = false; S.tenErr = String(e.message || e); render(); });
    });
  }
  // Andrew's trigger: start proposing at 24 months out. Anything already past
  // expiration is dropped — that lease is somebody else's problem now.
  var RENEWAL_MONTHS = 24;
  function renewalRows() {
    var list = (S.ten && S.ten.tenants) || [];
    return list.filter(function (t) {
      return t.monthsToExpiration != null && t.monthsToExpiration <= RENEWAL_MONTHS && t.monthsToExpiration >= 0;
    }).sort(function (a, b) {
      if (a.monthsToExpiration !== b.monthsToExpiration) return a.monthsToExpiration - b.monthsToExpiration;
      return (b.propensity && b.propensity.score || 0) - (a.propensity && a.propensity.score || 0);
    });
  }

  function loadView() {
    if (S.view === "overview") load();
    else if (S.view === "plist") loadPlist();
    else if (S.view === "directory") { loadBuildings(); loadScans(); }
    else if (S.view === "prospects") { loadBuildings(); loadScans(); }
    else if (S.view === "renewals") { if (!crmOn()) { loadBuildings(); loadTenants(); } }
    else if (S.view === "newsletter") loadClips();
    else if (S.view === "signals") loadSignals();
    else if (S.view === "proposals") loadProposals();
    else if (S.view === "program") { if (!crmOn()) loadProgram(); loadTemplates(); loadAssets(); }
    // Templates shows a summary card for each program, so it needs the steps too.
    else if (S.view === "templates") { loadAssets(); loadTemplates(); }
  }

  /* ---------------- globals for onclick ---------------- */
  window.__bdAct = act; window.__bdRun = runNow; window.__bdLoad = load; window.__bdSendAll = sendAll;
  window.__bdEdit = function (id) { S.editing = id; render(); };
  window.__bdCancel = function () { S.editing = null; render(); };
  window.__bdOpen = function (id) { S.editing = null; S.open = S.open === id ? null : id; render(); };
  window.__bdView = function (v) { var b = document.querySelector('[data-bsv="' + v + '"]'); if (b) b.click(); };
  window.__bdAutoToggle = function (el) { S.autoOpen = !!el.open; };
  window.__bdSave = function (id, btn) {
    var sj = $("bdcSj-" + id), bo = $("bdcBo-" + id);
    act(id, "save", { subject: sj ? sj.value : null, body: bo ? bo.value : null }, btn);
  };
  window.__bdAddClip = addClip; window.__bdClipStatus = clipStatus; window.__bdClipPush = clipPush;
  window.__bdUploadClip = uploadClip; window.__bdOpenClipFile = openClipFile;
  window.__bdIssueSel = selIssue;
  window.__bdIssueSave = function (btn) { issueSave(btn, false); };
  window.__bdIssueSent = function (btn) { issueSave(btn, true); };
  window.__bdAddFeed = addFeed; window.__bdFeedActive = feedActive; window.__bdFeedDelete = feedDelete;
  window.__bdTplEdit = function (id) { S.tplEditing = id; render(); };
  window.__bdTplCancel = function () { S.tplEditing = null; render(); };
  window.__bdTplSave = stepSave;
  window.__bdStepAdd = stepAdd; window.__bdStepDelete = stepDelete;
  window.__bdProgOpen = function () { S.progDetail = true; loadTemplates(); loadAssets(); render(); };
  window.__bdProgBack = function () { S.progDetail = false; render(); };
  // Templates → a program card jumps into the builder, which lives under Marketing Programs.
  window.__bdProgJump = function () { S.view = "program"; S.progDetail = true; setSubState(true); loadProgram(); loadTemplates(); loadAssets(); render(); };
  window.__bdAssetKind = function (k) { S.assetKind = k; S.assetEditing = null; render(); };
  window.__bdAssetEdit = function (id) { S.assetEditing = id; render(); };
  window.__bdAssetCancel = function () { S.assetEditing = null; render(); };
  window.__bdAssetSave = assetSave; window.__bdAssetAdd = assetAdd;
  window.__bdAssetDelete = assetDelete; window.__bdAssetUpload = assetUpload; window.__bdAssetOpen = assetOpen;
  window.__bdAddPhotos = addPhotos; window.__bdRemovePhoto = removePhoto;
  window.__bdStartScan = startScan; window.__bdSelScan = selScan;
  window.__bdSaveScan = saveScan; window.__bdDeleteScan = deleteScan; window.__bdRetryScan = retryScan;
  window.__bdToggleRow = toggleRow;
  window.__bdRowEdit = function (i) { S.scanOpenRow = S.scanOpenRow === i ? null : i; render(); };
  window.__bdRowSave = rowSave; window.__bdRowDrop = rowDrop;
  window.__bdAssumeSave = assumeSave;
  window.__bdExportHS = exportHubSpot; window.__bdExportFull = exportFull;
  window.__bdScanAll = function (on) {
    var scan = scanById(S.scanId); if (!scan) return;
    scanRows(scan).forEach(function (r) { r.include = !!on; });
    render();
  };

  window.__bdPickBldg = function (id) {
    var b = bldgById(id); if (!b) return;
    // Prefill the free-text fields so the scan reads well even if the catalog
    // entry is later renamed — but building_id stays the durable link.
    if ($("bdcScanName") && !$("bdcScanName").value) $("bdcScanName").value = b.name || "";
    if ($("bdcScanAddr") && !$("bdcScanAddr").value) $("bdcScanAddr").value = b.addr || "";
    if ($("bdcScanSub") && !$("bdcScanSub").value) $("bdcScanSub").value = b.submarket || "";
  };
  window.__bdPq = function (v) { S.pq = v; render(); };
  window.__bdPBldg = function (v) { S.pBldg = v; render(); };
  window.__bdPFlag = function (v) { S.pFlag = v; render(); };
  window.__bdExportProspects = function () {
    var rows = filteredProspects();
    if (!rows.length) { alert("Nothing to export with these filters."); return; }
    var headers = ["Company", "Building", "Suite", "Domain", "Industry", "LA Employees", "Flag", "Confidence", "Scanned", "Notes"];
    download("prospects.csv", csvFile(headers, rows.map(function (p) {
      return [p.c.company, p.bldg, p.c.suite, p.c.domain, p.c.industry,
        p.c.la_employees == null ? "" : p.c.la_employees, p.c.flag, p.c.confidence,
        String(p.scan.updated_at || "").slice(0, 10), p.c.notes];
    })));
  };
  window.__bdExportRenewals = function () {
    var rows = renewalRows();
    if (!rows.length) { alert("Nobody is inside the window right now."); return; }
    var headers = ["Company", "Building", "Lease Expiration", "Months Out", "RSF", "Headcount", "Propensity", "Why", "HubSpot ID"];
    download("renewal-window.csv", csvFile(headers, rows.map(function (t) {
      return [t.name, bldgLabel(t.buildingId), t.leaseExpiration || "", t.monthsToExpiration,
        t.rsf == null ? "" : t.rsf, t.headcount == null ? "" : t.headcount,
        (t.propensity && t.propensity.score) || "",
        ((t.propensity && t.propensity.chips) || []).join(" | "), t.id];
    })));
  };

  window.__bdReloadForce = function () {
    if (S.view === "directory") loadScans(true);
    else if (S.view === "prospects") loadScans(true);
    else if (S.view === "renewals") { if (!crmOn()) loadTenants(true); }
    else if (S.view === "newsletter") loadClips(true);
    else if (S.view === "signals") loadSignals(true);
    else if (S.view === "proposals") loadProposals(true);
    else if (S.view === "program") { loadProgram(true); loadTemplates(true); loadAssets(true); }
    else if (S.view === "templates") { loadAssets(true); loadTemplates(true); }
    else load();
  };

  window.__bdPropEdit = function (id) { S.propEditing = id; render(); };
  window.__bdPropCancel = function () { S.propEditing = null; render(); };
  window.__bdPropSave = propSave; window.__bdPropAdd = propAdd; window.__bdPropDelete = propDelete;
  window.__bdPropUpload = propUpload; window.__bdPropOpenFile = propOpenFile;

  /* ---------------- render: shared ---------------- */
  function dot(state) { return '<span class="bdc-dot ' + state + '"></span>'; }
  function nodeHtml(name, state, meta, pending) {
    return '<div class="bdc-node' + (pending ? " pend" : "") + '"><div class="n">' + dot(state) + esc(name) + '</div><div class="m">' + meta + "</div></div>";
  }
  function signinCard() { return '<div class="bdc-card">Sign in to use the BD module.</div>'; }
  function viewHead(title, sub, actions) {
    return '<div class="bdc-head"><div><h1>' + esc(title) + '</h1><div class="sub">' + esc(sub) + "</div></div>" +
      '<div class="bdc-actions">' + (actions || "") + "</div></div>";
  }

  /* ---------------- render: overview ("Today") ----------------
   * The page answers "what needs me today": the touch queue first, pipeline and
   * recent activity beside it. How the automation is wired sits in a collapsed
   * status section at the bottom and only surfaces when something is broken. */
  function plural(n, w) { return n + " " + w + (n === 1 ? "" : (/ch$/.test(w) ? "es" : "s")); }
  function todayLabel() { return new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }); }

  function summaryHtml(q) {
    if (!q.length) return "Nothing is waiting on you.";
    var c = { call: 0, email: 0, mail: 0 };
    q.forEach(function (x) { if (c[x.touch_type] != null) c[x.touch_type]++; });
    var parts = [];
    if (c.call) parts.push("<b>" + plural(c.call, "call") + "</b> to make");
    if (c.email) parts.push("<b>" + plural(c.email, "email") + "</b> to approve");
    if (c.mail) parts.push("<b>" + plural(c.mail, "letter") + "</b> to sign");
    if (!parts.length) return "<b>" + plural(q.length, "touch") + "</b> waiting.";
    var last = parts.pop();
    return (parts.length ? parts.join(", ") + " and " : "") + last + ".";
  }

  /* One entry per moving part: [name, state (ok|warn|err|off), detail]. */
  function statusList(d) {
    var cfg = (d && d.config) || {};
    var runs = (d && d.runs) || {};
    var cad = runs["bd-cadence"];
    var sig = runs["bd-signal-watch"];
    var rep = runs["bd-replies"], news = runs["bd-signals"];
    var funnel = (d && d.funnel) || {};
    var fresh = (d && d.freshness) || {};
    var sc = (sig && sig.counts) || {};
    return [
      crmOn() ? ["CRM", "ok", "installed: companies and people live in the " + CRM_LINK]
        : ["HubSpot", cfg.hubspot ? "ok" : "err", cfg.hubspot ? "connected" : "not connected (set HUBSPOT_PRIVATE_APP_TOKEN)"],
      ["Email sending", cfg.resend ? "ok" : "err", cfg.resend ? "sends as " + esc(cfg.from || "?") : "Resend not configured"],
      ["Cadence engine", cad ? (cad.ok ? "ok" : "err") : "warn",
        cad ? ("ran " + ago(cad.ran_at) + (cad.counts ? ", drafted " + (cad.counts.drafted || 0) + ", skipped " + (cad.counts.skipped || 0) : "") + (cad.ok ? "" : ", " + esc(cad.note || "failed"))) : "hasn't run yet"],
      ["Signal watcher", sig ? (sig.ok ? "ok" : "err") : "off",
        sig ? ("ran " + ago(sig.ran_at) + (sig.ok ? ", " + (sc.drafted || 0) + " drafted, " + (sc.negative_flagged || 0) + " flagged" : ", " + esc(sig.note || "failed"))) : "daily at 7:13 AM, first run pending"],
      ["Reply watcher", !cfg.gmail ? "off" : (rep ? (rep.ok ? "ok" : "err") : "warn"),
        !cfg.gmail ? "Gmail not connected, so replies aren’t detected yet" : (rep ? "ran " + ago(rep.ran_at) + (rep.ok ? ", watching " + ((rep.counts || {}).watching || 0) + ", " + ((rep.counts || {}).replies || 0) + " new replies" : ", " + esc(rep.note || "failed")) : "runs hourly, first run pending") +
        (cfg.gmail ? ' <a href="#" onclick="__bdRunJob(\'bd-replies\',this);return false">Check now</a>' : "")],
      ["News watcher", news ? (news.ok ? "ok" : "warn") : "off",
        (news ? "ran " + ago(news.ran_at) + ", checked " + ((news.counts || {}).companies_checked || 0) + " companies, " + ((news.counts || {}).new_signals || 0) + " new headlines" + (news.ok ? "" : ", " + esc(news.note || "")) : "runs daily, first run pending") +
        ' <a href="#" onclick="__bdRunJob(\'bd-signals\',this);return false">Check now</a>'],
      ["Contact lookup", cfg.lusha ? "ok" : "off", cfg.lusha ? "Lusha connected" : "Lusha not connected"],
      ["Market data", fresh.market_spaces ? "ok" : "warn", fresh.market_spaces ? "spaces updated " + ago(fresh.market_spaces) : "no tracked spaces yet"],
      crmOn() ? ["Pipeline counts", "ok", "from your own prospects in the " + CRM_LINK]
        : ["Pipeline counts", funnel.connected ? (funnel.error ? "warn" : "ok") : "off", funnel.connected ? (funnel.error ? esc(funnel.error) : "live from HubSpot") : "needs HubSpot"]
    ];
  }

  function statsHtml(d) {
    var q = d.queue || [];
    // the list itself is capped at 100 rows; the totals come from the server
    var waiting = d.queue_total != null ? d.queue_total : q.length;
    var late = d.queue_by_due
      ? Object.keys(d.queue_by_due).reduce(function (n, k) { return n + (overdue(k) ? d.queue_by_due[k] : 0); }, 0)
      : q.filter(function (x) { return overdue(x.due_date); }).length;
    var f = programSource(d);
    var total = (f.options || []).reduce(function (a, o) { return a + (o.count || 0); }, 0);
    var weekAgo = Date.now() - 7 * 86400000;
    var acts = d.activity || [];
    var done = acts.filter(function (r) { return (r.status === "sent" || r.status === "done") && r.sent_at && new Date(r.sent_at).getTime() >= weekAgo; }).length;
    var cad = (d.runs || {})["bd-cadence"];
    function stat(label, value, sub, warn) {
      return '<div class="bdc-stat"><small>' + label + "</small><strong>" + value + '</strong><span' + (warn ? ' class="warn"' : "") + ">" + sub + "</span></div>";
    }
    return '<div class="bdc-stats">' +
      stat("Waiting on you", waiting + (waiting > q.length ? ' <span class="bdc-mut" style="font-size:12px">(first ' + q.length + " shown)</span>" : ""), late ? late + " overdue" : "none overdue", !!late) +
      stat("People in your program", f.connected ? total : "–", f.connected ? (f.dueNow || 0) + " due a touch" : "no prospects loaded yet", !f.connected) +
      stat("Touches in the last 7 days", done + (done === acts.length && acts.length >= 20 ? "+" : ""), "sent or completed") +
      stat("Drafts last prepared", cad ? ago(cad.ran_at) : "never", cad ? (cad.ok ? "engine ran normally" : "engine failed") : "engine hasn't run", !!cad && !cad.ok) +
      "</div>";
  }

  function queueItemHtml(q) {
    var kind = { email: "Email", call: "Call", mail: "Letter" }[q.touch_type] || q.touch_type;
    var editing = S.editing === q.id;
    var open = editing || S.open === q.id;
    var isEmail = q.touch_type === "email";
    var id = q.id;
    var why = q.step_label || (q.source === "signal" ? "News: " + (q.signal_note || "") : "Manual touch");
    var meta = '<span class="' + (overdue(q.due_date) ? "late" : "") + '">Due ' + fmtDate(q.due_date) + "</span>" +
      (q.email && isEmail ? " · " + esc(q.email) : "") + (q.phone && q.touch_type === "call" ? " · " + esc(q.phone) : "") +
      (q.status === "failed" ? ' · <span class="late">Didn’t send: ' + esc(q.error || "unknown error") + "</span>" : "");
    var acts = isEmail
      ? '<button class="bdc-btn" onclick="__bdOpen(\'' + id + "')\">" + (open ? "Close" : "Review") + "</button>"
      : '<button class="bdc-btn" onclick="__bdAct(\'' + id + "','done',null,this)\">" + (q.touch_type === "call" ? "Call made" : "Printed and mailed") + "</button>" +
        '<button class="bdc-btn" onclick="__bdOpen(\'' + id + "')\">" + (open ? "Close" : "Details") + "</button>";
    var body = "";
    if (editing) {
      body = '<div class="bdc-row-body"><div class="bdc-edit">' +
        (isEmail ? '<input id="bdcSj-' + id + '" value="' + esc(q.subject || "") + '" placeholder="Subject" />' : "") +
        '<textarea id="bdcBo-' + id + '">' + esc(q.body || "") + "</textarea>" +
        '<div class="bdc-item-act">' +
        '<button class="bdc-btn pri" onclick="__bdSave(\'' + id + "',this)\">Save</button>" +
        '<button class="bdc-btn" onclick="__bdCancel()">Cancel</button></div></div></div>';
    } else if (open) {
      body = '<div class="bdc-row-body"><div class="bdc-prev">' +
        (q.signal_note ? '<span class="sj">Why now: ' + esc(q.signal_note) + "</span>" : "") +
        (q.mail_address ? '<span class="sj">Mail to: ' + esc(q.mail_address.replace(/\n/g, ", ")) + "</span>" : "") +
        (q.attachment_path ? '<span class="sj">' + (q.touch_type === "email" ? "Collateral for this step (not attached to the email): " : "Enclose: ") +
          '<a href="#" onclick="__bdAssetOpen(\'' + esc(q.attachment_path) + "');return false\">" + esc(attachmentName(q.attachment_path)) + "</a></span>" : "") +
        (q.subject ? '<span class="sj">' + esc(q.subject) + "</span>" : "") +
        (esc(q.body || "") || '<span class="bdc-mut">No draft text for this touch.</span>') + "</div>" +
        '<div class="bdc-item-act">' +
        (isEmail
          ? '<button class="bdc-btn pri" onclick="__bdAct(\'' + id + "','send',null,this)\">Send now</button>" +
            '<button class="bdc-btn" onclick="__bdEdit(\'' + id + "')\">Edit</button>"
          : "") +
        '<button class="bdc-btn" onclick="__bdAct(\'' + id + "','skip',null,this)\">Skip</button>" +
        "</div></div>";
    }
    return '<div class="bdc-row' + (open ? " open" : "") + '">' +
      '<div class="bdc-row-top"><span class="bdc-kind ' + esc(q.touch_type) + '">' + esc(kind) + "</span>" +
      '<div class="bdc-cell"><b>' + esc(q.contact_name || "Unnamed contact") + "</b><span>" + esc(q.company_name || "") + "</span></div>" +
      '<div class="bdc-cell"><b class="why" title="' + esc(why) + '">' + esc(why) + "</b><span>" + meta + "</span></div>" +
      '<div class="bdc-row-acts">' + acts + "</div></div>" + body + "</div>";
  }

  /* Who is in the program: Vantage's own prospect roster once anyone is enrolled
   * (or whenever HubSpot isn't connected), otherwise the HubSpot funnel. */
  function programSource(d) {
    var p = d.prospects || {};
    var f = d.funnel || {};
    if (p.enabled && (p.total > 0 || !f.connected)) return { connected: true, options: p.options || [], dueNow: p.dueNow || 0, own: true };
    return f;
  }

  function pipelineHtml(d) {
    var f = programSource(d);
    var rows = (f.options || []).map(function (o) {
      return '<div class="bdc-stage-row"><span>' + esc(o.label || o.value) + "</span><b>" + (o.count || 0) + "</b></div>";
    }).join("");
    return '<div class="bdc-panel"><div class="bdc-ph"><h3>Pipeline</h3><a href="#" onclick="__bdView(\'' + (f.own ? "plist" : "program") + '\');return false">' + (f.own ? "Prospects" : "Marketing programs") + "</a></div>" +
      '<div class="bdc-pb">' + (f.connected ? (rows || '<div class="bdc-empty">No program statuses found in HubSpot.</div>')
        : '<div class="bdc-empty">' + (crmOn() ? "Nobody is in a sequence yet." : "Connect HubSpot to see who is at each stage.") + "</div>") + "</div></div>";
  }

  function activityHtml(d) {
    var a = (d.activity || []).slice(0, 8);
    var rows = a.map(function (r) {
      var verb = { sent: "Sent", done: "Done", skipped: "Skipped", failed: "Failed" }[r.status] || r.status;
      return '<div class="bdc-act-row">' + dot(r.status === "failed" ? "err" : (r.status === "skipped" ? "off" : "ok")) +
        "<span class=\"t\"><b>" + esc(verb) + "</b> " + esc(r.touch_type === "mail" ? "letter" : r.touch_type) + " · " + esc(r.contact_name || "") + "</span><em>" + ago(r.sent_at) + "</em></div>";
    }).join("");
    return '<div class="bdc-panel"><div class="bdc-ph"><h3>Recent activity</h3></div><div class="bdc-pb">' +
      (rows || '<div class="bdc-empty">Nothing sent yet.</div>') + "</div></div>";
  }

  function automationHtml(d, list) {
    var runs = d.runs || {};
    var worst = list.some(function (s) { return s[1] === "err"; }) ? "err" : (list.some(function (s) { return s[1] === "warn"; }) ? "warn" : "ok");
    var cad = runs["bd-cadence"];
    var parts = list.map(function (s) {
      return "<tr><td>" + dot(s[1]) + " " + esc(s[0]) + '</td><td class="mut">' + s[2] + "</td></tr>";
    }).join("");
    var jobs = Object.keys(runs).map(function (j) {
      var r = runs[j];
      return "<tr><td>" + dot(r.ok ? "ok" : "err") + " " + esc(j) + '</td><td class="mut">' + ago(r.ran_at) + (r.note ? " · " + esc(r.note) : "") + (r.counts ? " · " + esc(JSON.stringify(r.counts)) : "") + "</td></tr>";
    }).join("");
    return '<details class="bdc-auto"' + (S.autoOpen ? " open" : "") + ' ontoggle="__bdAutoToggle(this)"><summary>' + dot(worst) +
      "<span>Automation " + (worst === "ok" ? "is running normally" : (worst === "err" ? "needs attention" : "is partly set up")) +
      (cad ? " · drafts last prepared " + ago(cad.ran_at) : "") + '</span><em>Details</em></summary>' +
      '<div class="bdc-auto-body"><table class="bdc-tbl">' + parts + "</table>" +
      (jobs ? '<h4>Job runs</h4><table class="bdc-tbl">' + jobs + "</table>" : "") +
      '<p class="bdc-note">Emails send one at a time through Resend as personal mail, and only when you approve them. A reply, a logged meeting or Stop ends a person’s sequence. News is checked daily for companies in outreach and drafts at most one note per company; you decide whether it goes.</p>' +
      "</div></details>";
  }

  function renderOverview(el) {
    var d = S.data;
    if (!d) {
      el.innerHTML = viewHead(todayLabel(), S.loading ? "Loading your day…" : (S.err ? "Couldn't load: " + S.err : ""),
        '<button class="bdc-btn" onclick="__bdLoad()">Refresh</button>');
      return;
    }
    var q = d.queue || [];
    var pendEmails = q.filter(function (x) { return x.touch_type === "email" && x.source === "cadence" && x.status !== "failed"; }).length;
    var list = statusList(d);
    var broken = list.filter(function (s) { return s[1] === "err"; });

    var head = '<div class="bdc-head"><div><h1>' + esc(todayLabel()) + '</h1><div class="sub">' + summaryHtml(q) + "</div></div>" +
      '<div class="bdc-actions">' +
      '<button class="bdc-btn" onclick="__bdLoad()">' + (S.loading ? "Loading…" : "Refresh") + "</button>" +
      '<button class="bdc-btn" onclick="__bdRun(this)" title="Draft any touches that are due now">Prepare drafts now</button>' +
      (mailRows().length ? '<button class="bdc-btn" onclick="__bdPrint()" title="One print job: pull sheet, letters and address labels">Print letters (' + mailRows().length + ")</button>" : "") +
      (pendEmails >= 2 ? '<button class="bdc-btn pri" onclick="__bdSendAll(this)">Approve all emails (' + pendEmails + ")</button>" : "") +
      "</div></div>";

    var alert = broken.length
      ? '<div class="bdc-alert">' + broken.map(function (s) { return "<div><b>" + esc(s[0]) + ":</b> " + s[2] + "</div>"; }).join("") + "</div>"
      : "";

    var queue = '<div class="bdc-panel"><div class="bdc-ph"><h3>Today’s touches</h3><span class="bdc-mut">' + (q.length ? plural(q.length, "touch") + " waiting" : "") + "</span></div>" +
      (q.length ? q.map(queueItemHtml).join("")
        : '<div class="bdc-pb"><div class="bdc-empty"><b>You’re clear for today.</b><br>Drafts are prepared every morning for anyone due a touch. To start someone, open Prospects, tick the companies you want and choose Start outreach.</div></div>') +
      "</div>";

    el.innerHTML = head + alert + printBarHtml() + statsHtml(d) +
      '<div class="bdc-today"><div>' + queue + '</div><div class="bdc-side">' + pipelineHtml(d) + activityHtml(d) + "</div></div>" +
      automationHtml(d, list);
  }

  /* ---------------- print batch (letters) ----------------
   * Every letter waiting on Today in one print job: a pull sheet (who gets
   * what), a page per letter that has real letter text, and a sheet of address
   * labels (Avery 5160, 30 per page). Pieces whose draft is a print instruction
   * ("PRINT + MAIL: brochure…") appear on the pull sheet only. */
  function pEsc(s) { return esc(s == null ? "" : s); }
  function mailRows() { return ((S.data && S.data.queue) || []).filter(function (q) { return q.touch_type === "mail"; }); }
  function attachmentName(path) { return String(path || "").split("/").pop() || "file"; }
  function isInstruction(q) { return /^\s*(print|mail)\b/i.test(q.body || ""); }
  function printBatch() {
    var rows = mailRows();
    if (!rows.length) return;
    var today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
    var noAddr = rows.filter(function (q) { return !q.mail_address; }).length;
    var pull = '<section class="pg"><h1>Letters to mail — ' + pEsc(today) + "</h1><p class=\"sm\">" + rows.length + " piece" + (rows.length === 1 ? "" : "s") +
      (noAddr ? " · " + noAddr + " with no address on file" : "") + "</p><table><thead><tr><th></th><th>To</th><th>Address</th><th>What goes in the envelope</th></tr></thead><tbody>" +
      rows.map(function (q) {
        return '<tr><td class="bx">☐</td><td><b>' + pEsc(q.contact_name) + "</b><br>" + pEsc(q.company_name) + "</td><td>" +
          (q.mail_address ? pEsc(q.mail_address).replace(/\n/g, "<br>") : "<i>No address on file</i>") + "</td><td>" +
          pEsc(String(q.step_label || "").replace(/^Step \d+\/\d+ — /, "")) +
          (q.attachment_path ? '<div class="sm">Enclose: ' + pEsc(attachmentName(q.attachment_path)) + "</div>" : "") + (isInstruction(q) ? '<div class="sm">' + pEsc(q.body) + "</div>" : "") + "</td></tr>";
      }).join("") + "</tbody></table></section>";
    var letters = rows.filter(function (q) { return !isInstruction(q) && q.body; }).map(function (q) {
      return '<section class="pg letter"><p>' + pEsc(today) + '</p><p class="addr">' + pEsc(q.mail_address || (q.contact_name + "\n" + (q.company_name || ""))).replace(/\n/g, "<br>") +
        "</p>" + pEsc(q.body).split(/\n{2,}/).map(function (p) { return "<p>" + p.replace(/\n/g, "<br>") + "</p>"; }).join("") + "</section>";
    }).join("");
    var withAddr = rows.filter(function (q) { return q.mail_address; });
    var labels = "";
    for (var i = 0; i < withAddr.length; i += 30) {
      labels += '<section class="pg labels">' + withAddr.slice(i, i + 30).map(function (q) {
        return '<div class="lb">' + pEsc(q.mail_address).replace(/\n/g, "<br>") + "</div>";
      }).join("") + "</section>";
    }
    var css = "@page{size:letter;margin:0}body{margin:0;font:11pt/1.45 Georgia,serif;color:#111}" +
      ".pg{box-sizing:border-box;width:8.5in;min-height:11in;padding:1in;page-break-after:always}" +
      "h1{font:700 15pt Helvetica,Arial,sans-serif;margin:0 0 4pt}.sm{font:9pt/1.35 Helvetica,Arial,sans-serif;color:#555}" +
      "table{width:100%;border-collapse:collapse;margin-top:12pt;font:9.5pt/1.35 Helvetica,Arial,sans-serif}th{text-align:left;border-bottom:1pt solid #111;padding:4pt 6pt}" +
      "td{border-bottom:.5pt solid #bbb;padding:6pt;vertical-align:top}.bx{font-size:13pt;width:18pt}" +
      ".letter p{margin:0 0 11pt}.letter .addr{margin:22pt 0}" +
      ".labels{padding:.5in .1875in 0;display:grid;grid-template-columns:repeat(3,2.625in);column-gap:.125in;grid-auto-rows:1in;align-content:start}" +
      ".lb{box-sizing:border-box;padding:.08in .15in;font:9.5pt/1.25 Helvetica,Arial,sans-serif;overflow:hidden}";
    var w = window.open("", "_blank");
    if (!w) { alert("Your browser blocked the print window. Allow pop-ups for Vantage and try again."); return; }
    w.document.write("<!doctype html><html><head><meta charset=\"utf-8\"><title>Letters to mail — " + pEsc(today) + "</title><style>" + css + "</style></head><body>" + pull + letters + labels + "</body></html>");
    w.document.close();
    setTimeout(function () { try { w.focus(); w.print(); } catch (e) {} }, 300);
    // only pieces that can actually go out: no address means no label, so it stays on the list
    S.printed = withAddr.map(function (q) { return q.id; });
    S.printSkipped = noAddr;
    render();
  }
  function printedDone(btn) {
    var ids = S.printed || [];
    if (!ids.length) return;
    btn.disabled = true; btn.textContent = "Marking…";
    token(function (t) {
      // ten at a time, so a big batch never runs into the server's time limit
      (function next(i) {
        if (i >= ids.length) { S.printed = null; load(); return; }
        fetch("/.netlify/functions/bd-queue-act", { method: "POST", body: JSON.stringify({ token: t, action: "done_many", ids: ids.slice(i, i + 10) }) })
          .then(jsonOrError)
          .then(function (d) { if (d && d.error) { alert(d.error); S.printed = null; load(); return; } next(i + 10); })
          .catch(function () { alert("Some letters may not have been marked. Check the list and mark any that are left."); S.printed = null; load(); });
      })(0);
    });
  }
  function printBarHtml() {
    var n = (S.printed || []).length;
    if (!n) return "";
    return '<div class="bdc-plmsg"><b>' + n + " letter" + (n === 1 ? "" : "s") + " sent to the printer.</b> " +
      (S.printSkipped ? S.printSkipped + " with no address on file " + (S.printSkipped === 1 ? "was" : "were") + " left out and stay" + (S.printSkipped === 1 ? "s" : "") + " on your list. " : "") +
      "Once they’re signed and in the mail: " +
      '<button class="bdc-btn pri" onclick="__bdPrinted(this)">Mark all ' + n + ' mailed</button> ' +
      '<button class="bdc-btn" onclick="__bdPrintCancel()">Not yet</button></div>';
  }
  function runJob(fn, btn) {
    var label = btn.textContent; btn.disabled = true; btn.textContent = "Checking…";
    token(function (t) {
      fetch("/.netlify/functions/run-job", { method: "POST", body: JSON.stringify({ job: fn, token: t }) })
        .then(jsonOrError)
        .then(function (d) {
          btn.disabled = false; btn.textContent = label;
          var c = (d && d.counts) || {};
          if (d && d.error) alert(d.error);
          else alert(fn === "bd-replies" ? "Checked " + (c.watching || 0) + " people in outreach. New replies: " + (c.replies || 0) + "."
            : "Checked " + (c.companies_checked || 0) + " companies. New headlines: " + (c.new_signals || 0) + ".");
          load();
        })
        .catch(function (e) { btn.disabled = false; btn.textContent = label; alert(String(e.message || e)); });
    });
  }
  window.__bdPrint = printBatch; window.__bdPrinted = printedDone;
  window.__bdPrintCancel = function () { S.printed = null; render(); };
  window.__bdRunJob = runJob;

  /* ---------------- prospects (Vantage's own roster → outreach) ----------------
   * Every tenancy from prospect_pipeline, ranked by estimated commission, with
   * who is already in the program. Selecting rows and choosing Start outreach
   * enrolls one contact per company; the daily engine drafts from there. */
  var PL_FILTERS = { ready: "Ready to start", warm: "Warm", active: "In outreach", nocontact: "No contact", all: "All" };
  var PL_STATUS = { active: "In outreach", paused: "Paused", responded: "Responded", meeting: "Meeting set", client: "Client", complete: "Finished", stopped: "Stopped" };

  function loadPlist(force) {
    if (S.pl.loading || (S.pl.rows && !force)) return;
    S.pl.loading = true; S.pl.err = null; render();
    token(function (t) {
      if (!t) { S.pl.loading = false; S.pl.err = "Sign in to see prospects."; render(); return; }
      fetch("/.netlify/functions/bd-prospects", { method: "POST", body: JSON.stringify({ token: t, action: "list" }) })
        .then(jsonOrError)
        .then(function (d) {
          S.pl.loading = false;
          S.pl.rows = (d && d.rows) || [];
          S.pl.missing = !!(d && d.missing);
          S.pl.outreachReady = !d || d.outreach_ready !== false;
          S.pl.err = d && (d.ok === false || (d.error && !d.rows)) && !d.missing ? (d.error || "Couldn't load prospects.") : null;
          S.pl.enr = {};
          ((d && d.enrollments) || []).forEach(function (e) { S.pl.enr[e.company_id] = e; });
          S.pl.sel = {};
          render();
        })
        .catch(function (e) { S.pl.loading = false; S.pl.err = String(e.message || e); render(); });
    });
  }

  function plState(r) {
    var e = S.pl.enr[r.company_id];
    if (e) return e.status === "active" ? "active" : "other";
    if (r.company_status === "do_not_contact") return "blocked";
    if (!r.contact_count) return "nocontact";
    return r.classification === "direct_tenant" ? "ready" : "unverified";
  }
  function plVisible() {
    var q = (S.pl.q || "").toLowerCase();
    return (S.pl.rows || []).filter(function (r) {
      var st = plState(r);
      if (S.pl.filter === "ready" && st !== "ready") return false;
      if (S.pl.filter === "active" && st !== "active" && st !== "other") return false;
      if (S.pl.filter === "nocontact" && st !== "nocontact") return false;
      if (S.pl.filter === "warm" && !(S.pl.enr[r.company_id] && S.pl.enr[r.company_id].warm)) return false;
      if (q && (String(r.company || "") + " " + String(r.address || "") + " " + String(r.city || "")).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  function plCanSelect(r) { var st = plState(r); return st === "ready" || st === "unverified" || st === "nocontact"; }
  // What "select all" picks: verified prospects ready to start, or, on the No
  // contact filter, the first 10 companies (one contact lookup batch).
  function plAllTargets(shown) {
    if (S.pl.filter === "nocontact") return shown.filter(function (r) { return plState(r) === "nocontact"; }).slice(0, 10);
    return shown.filter(function (r) { return plState(r) === "ready"; });
  }
  function plMoney(n) { return n == null ? "–" : "$" + Math.round(Number(n)).toLocaleString("en-US"); }
  function plNum(n) { return n == null ? "–" : Math.round(Number(n)).toLocaleString("en-US"); }

  function plStatusHtml(r) {
    var e = S.pl.enr[r.company_id], st = plState(r);
    if (e) {
      var label = PL_STATUS[e.status] || e.status;
      var more = e.status === "active" ? (e.step ? " · step " + e.step + " done" : " · starts " + fmtDate(e.next_touch_date)) : "";
      return '<span class="bdc-chip on">' + esc(label) + "</span>" + (e.warm ? ' <span class="bdc-chip warn" title="' + esc(e.warm_reason || "") + '">Warm</span>' : "") +
        "<span class=\"bdc-mut\">" + esc(more) + "</span>" +
        (e.status === "active" ? '<div class="bdc-placts"><a href="#" onclick="__bdPlWarm(\'' + e.id + "',true);return false\">Replied</a>" +
          (e.warm ? "" : '<a href="#" onclick="__bdPlWarm(\'' + e.id + "',false);return false\">Mark warm</a>") +
          '<a href="#" onclick="__bdPlMeeting(\'' + e.id + "');return false\">Meeting held</a>" +
          '<a href="#" onclick="__bdPlStop(\'' + e.id + "');return false\">Stop</a></div>" : "") +
        (e.status === "responded" ? '<div class="bdc-placts"><a href="#" onclick="__bdPlMeeting(\'' + e.id + "');return false\">Meeting held</a></div>" : "") +
        // finished or stopped people can still write back or meet, and can be put back in
        (e.status === "complete" || e.status === "stopped" ? '<div class="bdc-placts"><a href="#" onclick="__bdPlWarm(\'' + e.id + "',true);return false\">Replied</a>" +
          '<a href="#" onclick="__bdPlMeeting(\'' + e.id + "');return false\">Meeting held</a>" +
          '<a href="#" onclick="__bdPlRestart(\'' + r.tenancy_id + "');return false\">Restart outreach</a></div>" : "") +
        (e.status === "meeting" ? '<div class="bdc-placts"><a href="#" data-c="' + esc(r.company) + '" onclick="__bdPlDeal(this.dataset.c);return false">Open a deal</a></div>' : "");
    }
    if (st === "nocontact") return '<span class="bdc-chip warn">No contact</span>';
    if (st === "blocked") return '<span class="bdc-chip">Do not contact</span>';
    if (st === "unverified") return '<span class="bdc-chip">Not verified</span>';
    return '<span class="bdc-chip">Not started</span>';
  }

  function renderPlist(el) {
    var P = S.pl;
    var pickedRows = (P.rows || []).filter(function (r) { return P.sel[r.tenancy_id]; });
    var pickedNo = pickedRows.filter(function (r) { return plState(r) === "nocontact"; });
    var pickedGo = pickedRows.filter(function (r) { return plState(r) !== "nocontact"; });
    var head = viewHead("Prospects", "Every tenancy from your workbooks, ranked by estimated commission. Pick who should start outreach.",
      '<button class="bdc-btn" onclick="__bdPlLoad()">' + (P.loading ? "Loading…" : "Refresh") + "</button>" +
      (pickedNo.length ? '<button class="bdc-btn" onclick="__bdPlEnrich(this)">Find contacts (' + Math.min(10, pickedNo.length) + ")</button>" : "") +
      (pickedGo.length ? '<button class="bdc-btn pri" onclick="__bdPlEnroll(this)">Start outreach (' + pickedGo.length + ")</button>" : ""));
    if (P.err) { el.innerHTML = head + '<div class="bdc-alert">' + esc(P.err) + "</div>"; return; }
    if (!P.rows) { el.innerHTML = head + '<div class="bdc-panel"><div class="bdc-pb"><div class="bdc-empty">Loading prospects…</div></div></div>'; return; }
    if (P.missing || !P.rows.length) {
      el.innerHTML = head + '<div class="bdc-panel"><div class="bdc-pb"><div class="bdc-empty"><b>No prospects loaded yet.</b><br>' +
        (P.missing ? "The prospect tables aren’t in the database yet. Once they are and your workbooks are imported, every tenancy appears here."
                   : "Import your prospecting workbooks and every tenancy appears here.") + "</div></div></div>";
      return;
    }
    var vis = plVisible();
    var shown = vis.slice(0, 200);
    var selectable = plAllTargets(shown); // select-all never sweeps in unverified tenancies
    var allOn = selectable.length && selectable.every(function (r) { return P.sel[r.tenancy_id]; });
    var counts = { ready: 0, warm: 0, active: 0, nocontact: 0, all: P.rows.length };
    P.rows.forEach(function (r) { if (P.enr[r.company_id] && P.enr[r.company_id].warm) counts.warm++; });
    P.rows.forEach(function (r) { var st = plState(r); if (st === "ready") counts.ready++; else if (st === "active" || st === "other") counts.active++; else if (st === "nocontact") counts.nocontact++; });

    var bar = '<div class="bdc-plbar">' + Object.keys(PL_FILTERS).map(function (f) {
      return '<button class="bdc-ichip' + (P.filter === f ? " on" : "") + '" onclick="__bdPlFilter(\'' + f + "')\">" + esc(PL_FILTERS[f]) + '<span class="tag">' + counts[f] + "</span></button>";
    }).join("") + '<input class="bdc-plq" type="search" placeholder="Search company or address" aria-label="Search prospects" value="' + esc(P.q || "") + '" onchange="__bdPlSearch(this.value)" /></div>';

    var notice = (P.msg ? '<div class="bdc-plmsg">' + P.msg + "</div>" : "") +
      (P.outreachReady ? "" : '<div class="bdc-alert">Outreach isn’t set up in the database yet, so Start outreach won’t work until prospect-outreach.sql is applied.</div>');

    var rows = shown.map(function (r) {
      var can = plCanSelect(r);
      var lease = r.lease_expiration ? fmtDate(r.lease_expiration) + " " + String(r.lease_expiration).slice(0, 4) : "–";
      return "<tr><td>" + (can ? '<input type="checkbox" aria-label="Select ' + esc(r.company) + '"' + (P.sel[r.tenancy_id] ? " checked" : "") + ' onchange="__bdPlSel(\'' + r.tenancy_id + "',this.checked)\" />" : "") + "</td>" +
        '<td><b>' + esc(r.company) + ' <a href="#" class="bdc-brief" onclick="__bdPlBrief(\'' + r.tenancy_id + "');return false\">Brief</a></b><span>" + esc(r.address || "") + (r.suite ? " · Suite " + esc(r.suite) : "") + (r.city ? " · " + esc(r.city) : "") + "</span></td>" +
        '<td class="num">' + plNum(r.sf_best) + "</td>" +
        '<td class="num">' + plMoney(r.est_commission) + "</td>" +
        "<td>" + esc(lease) + "</td>" +
        "<td>" + (r.lease_dm ? esc(r.lease_dm) : (r.contact_count ? r.contact_count + " on file" : '<span class="bdc-mut">None</span>')) + "</td>" +
        "<td>" + plStatusHtml(r) + "</td></tr>";
    }).join("");

    var table = '<div class="bdc-panel"><table class="bdc-pltbl"><thead><tr>' +
      '<th><input type="checkbox" aria-label="Select all shown"' + (allOn ? " checked" : "") + (selectable.length ? "" : " disabled") + ' onchange="__bdPlAll(this.checked)" /></th>' +
      '<th>Company</th><th class="num">SF</th><th class="num">Est. commission</th><th>Lease ends</th><th>Contact</th><th>Status</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="7"><div class="bdc-empty">Nothing matches this filter.</div></td></tr>') + "</tbody></table></div>" +
      (vis.length > shown.length ? '<div class="bdc-note">Showing the top ' + shown.length + " of " + vis.length + ". Search or filter to narrow the list.</div>" : "") +
      '<div class="bdc-note">Starting outreach picks one contact per company, the lease decision-maker when there is one, and begins 15 people each weekday so first letters don’t all fall due together. Nothing is sent without your approval on Today. Find contacts looks up a decision-maker in Lusha for up to 10 companies at a time and uses Lusha credits.</div>';

    var mtg = "";
    if (P.meetingFor) {
      var mrow = (P.rows || []).filter(function (r) { return P.enr[r.company_id] && P.enr[r.company_id].id === P.meetingFor; })[0];
      mtg = '<div class="bdc-panel" style="margin-bottom:12px"><div class="bdc-ph"><h3>Meeting held' + (mrow ? " — " + esc(mrow.company) : "") + '</h3></div><div class="bdc-pb"><div class="bdc-edit">' +
        '<textarea id="bdcMtgNotes" placeholder="What you covered, one point per line. These go into the follow-up email draft and the prospect’s history."></textarea>' +
        '<div class="bdc-item-act"><button class="bdc-btn pri" onclick="__bdPlMeetingSave(this)">Log meeting and draft follow-up</button>' +
        '<button class="bdc-btn" onclick="__bdPlMeetingCancel()">Cancel</button></div></div></div></div>';
    }
    el.innerHTML = head + notice + mtg + bar + table;
  }

  function plEnroll(btn) {
    var ids = (S.pl.rows || []).filter(function (r) { return S.pl.sel[r.tenancy_id] && plState(r) !== "nocontact"; }).map(function (r) { return r.tenancy_id; });
    if (!ids.length) return;
    if (btn) { btn.disabled = true; btn.textContent = "Starting…"; }
    token(function (t) {
      fetch("/.netlify/functions/bd-prospects", { method: "POST", body: JSON.stringify({ token: t, action: "enroll", tenancy_ids: ids }) })
        .then(jsonOrError)
        .then(function (d) {
          if (d && d.error) { S.pl.msg = esc(d.error); render(); return; }
          var sk = (d && d.skipped) || [];
          S.pl.msg = "<b>Started outreach for " + ((d && d.enrolled) || 0) + ".</b>" +
            (d && d.last_start ? " The last of them begins " + esc(fmtDate(d.last_start)) + "." : "") +
            (sk.length ? " Skipped " + sk.length + ": " + sk.slice(0, 6).map(function (s) { return esc(s.company) + " (" + esc(s.why) + ")"; }).join(", ") + (sk.length > 6 ? " and " + (sk.length - 6) + " more." : ".") : "");
          S.pl.rows = null; loadPlist(true);
        })
        .catch(function (e) { S.pl.msg = "Couldn’t start outreach: " + esc(String(e.message || e)); render(); });
    });
  }
  // Put a finished or stopped prospect back at the start of the program.
  function plRestart(tenancyId) {
    if (!confirm("Restart outreach for this prospect from step 1?")) return;
    plPost({ action: "enroll", tenancy_ids: [tenancyId] }, function (d) {
      var sk = (d && d.skipped) || [];
      S.pl.msg = d && d.error ? esc(d.error) : (d && d.enrolled ? "<b>Outreach restarted.</b>" + (d.last_start ? " The first touch is due " + esc(fmtDate(d.last_start)) + "." : "")
        : "Not restarted" + (sk[0] ? ": " + esc(sk[0].why) : "") + ".");
      S.pl.rows = null; loadPlist(true);
    });
  }
  function plStop(id) {
    token(function (t) {
      fetch("/.netlify/functions/bd-prospects", { method: "POST", body: JSON.stringify({ token: t, action: "stop", enrollment_id: id }) })
        .then(jsonOrError)
        .then(function (d) { S.pl.msg = d && d.error ? esc(d.error) : "Outreach stopped. Any touches waiting for that person were skipped."; S.pl.rows = null; loadPlist(true); })
        .catch(function (e) { S.pl.msg = "Couldn’t stop outreach: " + esc(String(e.message || e)); render(); });
    });
  }
  /* ---- prospects: warm, meeting, contact lookup, brief ---- */
  function plPost(payload, done) {
    token(function (t) {
      fetch("/.netlify/functions/bd-prospects", { method: "POST", body: JSON.stringify(Object.assign({ token: t }, payload)) })
        .then(jsonOrError)
        .then(done)
        .catch(function (e) { S.pl.msg = "That didn’t go through: " + esc(String(e.message || e)); render(); });
    });
  }
  function plWarm(id, replied) {
    var reason = window.prompt(replied ? "What did they say? (shown on your call list)" : "Why are they warm? (shown on your call list)", replied ? "Replied" : "");
    if (reason === null) return;
    plPost({ action: "warm", enrollment_id: id, replied: !!replied, reason: reason }, function (d) {
      S.pl.msg = d && d.error ? esc(d.error) : (replied ? "Marked as replied. Their sequence is stopped" : "Marked warm") + (d && d.queued ? " and a call is on Today." :
        d && d.call === "no_phone" ? ". No call was added: there’s no phone number on file (or they’re marked do not call)." :
        d && d.call === "already_today" ? ". No new call was added: a warm call for them was already added today — the reason above is saved on their record." :
        ". No new call was added.");
      S.pl.rows = null; loadPlist(true);
    });
  }
  function plMeetingSave(btn) {
    var id = S.pl.meetingFor, notes = ($("bdcMtgNotes") || {}).value || "";
    btn.disabled = true; btn.textContent = "Saving…";
    plPost({ action: "meeting", enrollment_id: id, notes: notes }, function (d) {
      S.pl.meetingFor = null;
      S.pl.msg = d && d.error ? esc(d.error) : "<b>Meeting logged" + (d.company ? " for " + esc(d.company) : "") + ".</b> Their sequence is stopped" +
        (d.drafted ? " and a follow-up email is drafted on Today for you to edit and send." : ". No email address on file, so no follow-up was drafted.") +
        (d.company ? ' <a href="#" onclick="__bdPlDeal(this.dataset.c);return false" data-c="' + esc(d.company) + '">Open a deal for them</a> to build the survey and proposal.' : "");
      S.pl.rows = null; loadPlist(true);
    });
  }
  // A deal is where surveys and letterhead proposals are built (deals.html).
  function plDeal(company) {
    var sb = getSB(); if (!sb || !company) return;
    token(function (t, user) {
      if (!user) return;
      // one deal per company: a second click opens the one that's already there
      sb.from("deals").select("id").eq("owner_id", user.id).eq("client_name", company).limit(1).then(function (ex) {
        if (ex && ex.data && ex.data.length) { window.location.href = "deals.html"; return; }
        sb.from("deals").insert({ owner_id: user.id, client_name: company, stage: "needs" }).select().single().then(function (r) {
          if (r.error) { S.pl.msg = "Couldn’t open a deal: " + esc(sbErr(r.error)); render(); return; }
          window.location.href = "deals.html";
        });
      });
    });
  }
  function plEnrich(btn) {
    var ids = (S.pl.rows || []).filter(function (r) { return S.pl.sel[r.tenancy_id] && plState(r) === "nocontact"; }).map(function (r) { return r.tenancy_id; }).slice(0, 10);
    if (!ids.length) return;
    if (!confirm("Look up a decision-maker for " + ids.length + " compan" + (ids.length === 1 ? "y" : "ies") + " in Lusha? This uses Lusha credits for each search and each email or phone revealed.")) return;
    btn.disabled = true; btn.textContent = "Looking up…";
    plPost({ action: "enrich", tenancy_ids: ids }, function (d) {
      var f = (d && d.found) || [], m = (d && d.missed) || [];
      S.pl.msg = (d && d.error ? esc(d.error) + " " : "") +
        "<b>Found " + f.length + " contact" + (f.length === 1 ? "" : "s") + ".</b>" +
        (f.length ? " " + f.map(function (x) { return esc(x.contact) + " at " + esc(x.company) + (x.title ? " (" + esc(x.title) + ")" : ""); }).join("; ") + "." : "") +
        (m.length ? " Not found: " + m.map(function (x) { return esc(x.company) + " (" + esc(x.why) + ")"; }).join("; ") + "." : "") +
        (d && d.credits != null ? " Lusha credits used: " + d.credits + "." : "");
      S.pl.rows = null; loadPlist(true);
    });
  }
  // A date-only value ("2027-06-30") is a calendar day, not midnight UTC: read
  // it as local so it doesn't slide back a day west of Greenwich.
  function briefDate(d) {
    if (!d) return "–";
    var dt = /^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? new Date(d + "T00:00:00") : new Date(d);
    return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }
  function plBrief(tenancyId) {
    var w = window.open("", "_blank");
    if (!w) { alert("Your browser blocked the brief window. Allow pop-ups for Vantage and try again."); return; }
    w.document.write("<p style=\"font:14px sans-serif;padding:24px\">Building the brief…</p>");
    plPost({ action: "brief", tenancy_id: tenancyId }, function (d) {
      if (!d || d.error) { w.document.body.innerHTML = "<p style=\"font:14px sans-serif;padding:24px\">" + esc((d && d.error) || "Couldn’t build the brief.") + "</p>"; return; }
      var p = d.prospect, b = d.building || {};
      function row(k, v) { return v == null || v === "" ? "" : "<tr><th>" + esc(k) + "</th><td>" + v + "</td></tr>"; }
      var lease = p.lease_expiration ? esc(briefDate(p.lease_expiration)) + (p.months_to_expiry != null ? " (" + p.months_to_expiry + " months)" : "") : "Not on file";
      var facts = "<table class=\"kv\">" +
        row("Space", esc((p.address || "") + (p.suite ? ", Suite " + p.suite : "") + (p.city ? ", " + p.city : ""))) +
        row("Size", p.sf_best != null ? plNum(p.sf_best) + " SF" + (p.sf_actual == null ? " (estimated)" : "") : "Not on file") +
        row("Lease ends", lease) +
        row("Estimated commission", p.est_commission != null ? plMoney(p.est_commission) + " (at $" + esc(p.rent_psf) + "/SF)" : null) +
        row("Industry", esc(p.industry || "")) + row("Website", esc(p.domain || "")) +
        row("Current tenant rep", esc(p.existing_tenant_rep || "")) +
        row("Angle", esc(p.pitch_angle || "")) + row("Warm intro", esc(p.warm_intro_path || "")) + "</table>";
      var bld = "<table class=\"kv\">" + row("Class", esc(b.building_class || "")) + row("Size", b.rba_sf ? plNum(b.rba_sf) + " SF" : "") + row("Built", esc(b.year_built || "")) +
        row("Leased", esc(b.pct_leased || "")) + row("Vacant", esc(b.vacant_sf || "")) + row("Asking rent", esc(b.asking_rent || "")) +
        row("Owner", esc(b.true_owner || b.recorded_owner || "")) + row("Landlord rep", esc(b.landlord_rep || "")) + "</table>";
      var people = d.contacts.length ? "<table><thead><tr><th>Name</th><th>Title</th><th>Email</th><th>Phone</th></tr></thead><tbody>" + d.contacts.map(function (c) {
        return "<tr><td><b>" + esc(c.full_name) + "</b>" + (c.is_lease_dm ? " · decides" : "") + "</td><td>" + esc(c.title || "") + "</td><td>" + esc(c.work_email || "") + "</td><td>" +
          esc(c.mobile_phone || c.direct_phone || "") + (c.do_not_call ? " (do not call)" : "") + "</td></tr>";
      }).join("") + "</tbody></table>" : "<p class=\"mut\">Nobody on file.</p>";
      var hist = d.touches.length ? "<ul>" + d.touches.map(function (t) {
        return "<li><b>" + esc(briefDate(t.occurred_at)) + "</b> · " + esc(t.direction === "inbound" ? "They: " : "You: ") + esc(t.touch_type) + (t.outcome ? " · " + esc(t.outcome) : "") + (t.notes ? "<br><span class=\"mut\">" + esc(t.notes) + "</span>" : "") + "</li>";
      }).join("") + "</ul>" : "<p class=\"mut\">No touches recorded yet.</p>";
      var news = d.signals.length ? "<ul>" + d.signals.map(function (s) { return "<li>" + esc(s.title) + " <span class=\"mut\">" + esc(s.source || "") + " · " + esc(briefDate(s.published_at)) + "</span></li>"; }).join("") + "</ul>" : "<p class=\"mut\">No news found.</p>";
      var nb = d.neighbors.length ? "<table><thead><tr><th>Tenant</th><th>Suite</th><th>SF</th><th>Lease ends</th></tr></thead><tbody>" + d.neighbors.map(function (n) {
        return "<tr><td>" + esc(n.company) + "</td><td>" + esc(n.suite || "") + "</td><td>" + plNum(n.sf_best) + "</td><td>" + esc(n.lease_expiration ? briefDate(n.lease_expiration) : "–") + "</td></tr>";
      }).join("") + "</tbody></table>" : "<p class=\"mut\">No other tenants on file for this building.</p>";
      var css = "@page{size:letter;margin:.6in}body{font:10pt/1.4 Helvetica,Arial,sans-serif;color:#14171C;margin:0;padding:24px;max-width:7.3in}" +
        "h1{font-size:18pt;margin:0}h2{font-size:9pt;letter-spacing:.06em;text-transform:uppercase;color:#4E5661;border-bottom:1px solid #D5D9DE;padding-bottom:3px;margin:16px 0 6px}" +
        ".sub{color:#4E5661;margin:2px 0 0}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:3px 8px 3px 0;vertical-align:top;font-size:9.5pt}" +
        ".kv th{width:1.6in;color:#4E5661;font-weight:500}thead th{font-size:8pt;color:#6B7480;border-bottom:1px solid #EBEDF0}.mut{color:#6B7480}" +
        "ul{margin:0;padding-left:16px}li{margin:0 0 4px}.cols{display:grid;grid-template-columns:1fr 1fr;gap:0 24px}@media print{body{padding:0}}";
      w.document.open();
      w.document.write("<!doctype html><html><head><meta charset=\"utf-8\"><title>Brief — " + esc(p.company) + "</title><style>" + css + "</style></head><body>" +
        "<h1>" + esc(p.company) + "</h1><p class=\"sub\">Meeting brief · " + esc(briefDate(new Date())) + " · figures are from your prospect records; estimates are marked</p>" +
        "<div class=\"cols\"><div><h2>Their space</h2>" + facts + "</div><div><h2>The building</h2>" + bld + "</div></div>" +
        "<h2>People</h2>" + people + "<h2>What’s happened so far</h2>" + hist + "<h2>News</h2>" + news + "<h2>Others in the building</h2>" + nb + "</body></html>");
      w.document.close();
    });
  }
  window.__bdPlWarm = plWarm; window.__bdPlMeeting = function (id) { S.pl.meetingFor = id; render(); };
  window.__bdPlMeetingSave = plMeetingSave; window.__bdPlMeetingCancel = function () { S.pl.meetingFor = null; render(); };
  window.__bdPlDeal = plDeal; window.__bdPlEnrich = plEnrich; window.__bdPlBrief = plBrief;

  window.__bdPlLoad = function () { S.pl.msg = null; loadPlist(true); };
  // a tick only ever applies to rows you can see
  window.__bdPlFilter = function (f) { S.pl.filter = f; S.pl.sel = {}; render(); };
  window.__bdPlSearch = function (v) { S.pl.q = v; S.pl.sel = {}; render(); };
  window.__bdPlSel = function (id, on) { S.pl.sel[id] = !!on; render(); };
  window.__bdPlAll = function (on) { plAllTargets(plVisible().slice(0, 200)).forEach(function (r) { S.pl.sel[r.tenancy_id] = !!on; }); render(); };
  window.__bdPlEnroll = plEnroll;
  window.__bdPlStop = plStop; window.__bdPlRestart = plRestart;

  /* ---------------- render: newsletter (issue portal) ---------------- */
  function clipHtml(c) {
    var srcLabel = { manual: "you", van: "Van", signal: "watcher", upload: "file" }[c.source] || c.source;
    var title = c.title || (c.url ? c.url : "Note");
    var t = (c.url && /^https?:\/\//i.test(c.url)) ? '<a href="' + esc(c.url) + '" target="_blank" rel="noopener">' + esc(title) + "</a>" : esc(title);
    var acts = "";
    if (c.status === "killed") {
      acts = '<button class="bdc-btn" onclick="__bdClipStatus(\'' + c.id + "','new')\">Restore</button>";
    } else if (c.status === "used") {
      acts = '<span class="bdc-src">shipped ' + esc(ymLabel(c.month_used || "")) + "</span>";
    } else {
      acts = (c.status === "kept" ? '<span class="bdc-src" style="border-color:var(--fitness,#3F8F6B);color:var(--fitness,#3F8F6B)">in this issue</span>'
              : '<button class="bdc-btn pri" onclick="__bdClipStatus(\'' + c.id + "','kept')\">Keep</button>") +
        '<button class="bdc-btn" onclick="__bdClipPush(\'' + c.id + "')\" title=\"Move to the following issue\">→ Next issue</button>" +
        '<button class="bdc-btn dngr" onclick="__bdClipStatus(\'' + c.id + "','killed')\">Kill</button>";
    }
    return '<div class="bdc-clip' + (c.status === "killed" ? " killed" : "") + '">' +
      '<div class="bdy"><div class="t">' + t + "</div>" +
      (c.note ? '<div class="nt">' + esc(c.note) + "</div>" : "") +
      (c.summary ? '<div class="nt">' + esc(c.summary) + "</div>" : "") +
      '<div class="mt"><span class="bdc-src">' + esc(srcLabel) + "</span> · " + ago(c.created_at) +
      (c.file_path ? ' · <a href="#" onclick="__bdOpenClipFile(\'' + esc(c.file_path) + "');return false\">open file</a>" : "") +
      "</div></div>" +
      '<div class="acts">' + acts + "</div></div>";
  }

  function issueChips() {
    var next = nextIssueKey();
    var upcoming = [next, ymAdd(next, 1), ymAdd(next, 2)];
    (S.issues || []).forEach(function (i) {
      // an unsent past issue stays reachable so it can still be finished / marked sent
      if (i.status !== "sent" && upcoming.indexOf(i.issue_month) < 0) upcoming.push(i.issue_month);
    });
    (S.clips || []).forEach(function (c) {
      if (c.issue_month && upcoming.indexOf(c.issue_month) < 0 &&
          (c.issue_month >= next || ((c.status === "new" || c.status === "kept") && !(issueRow(c.issue_month) && issueRow(c.issue_month).status === "sent"))))
        upcoming.push(c.issue_month);
    });
    upcoming.sort();
    var sent = (S.issues || []).filter(function (i) { return i.status === "sent"; }).map(function (i) { return i.issue_month; }).sort().reverse();

    function chip(ym, tag) {
      var row = issueRow(ym);
      var t = tag || (row ? row.status : (ym === next ? "planning" : ""));
      return '<button class="bdc-ichip' + (S.issue === ym ? " on" : "") + '" onclick="__bdIssueSel(\'' + ym + "')\">" + esc(ymLabel(ym)) +
        (t ? '<span class="tag">' + esc(t === "planning" && ym === next ? "next issue" : t) + "</span>" : "") + "</button>";
    }
    return '<div class="bdc-issues">' + upcoming.map(function (y) { return chip(y); }).join("") +
      (sent.length ? '<span class="bdc-idiv">archive</span>' + sent.map(function (y) { return chip(y, "sent"); }).join("") : "") +
      "</div>";
  }

  function renderNewsletter(el) {
    var head = viewHead("Newsletter", "The whole publication lives here — plan issues ahead, build the current one, and keep the archive.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.clipsErr === "signin") { el.innerHTML = head + signinCard(); return; }
    if (!S.issue) S.issue = nextIssueKey();

    var next = nextIssueKey();
    var sel = S.issue;
    var row = issueRow(sel);
    var isSent = row && row.status === "sent";

    var clips = (S.clips || []).filter(function (c) {
      return c.issue_month === sel || (!c.issue_month && sel === next);
    });
    var live = clips.filter(function (c) { return c.status === "new" || c.status === "kept"; });
    var killed = clips.filter(function (c) { return c.status === "killed"; });
    var used = clips.filter(function (c) { return c.status === "used"; });

    var draftCard = '<div class="bdc-card"><h3>' + esc(ymLabel(sel)) + " issue — " + esc(isSent ? "sent " + (row.sent_at ? fmtDate(row.sent_at) : "") : (row ? row.status : "planning")) + "</h3>" +
      '<div class="bdc-form">' +
      '<input id="bdcIssSj" placeholder="Subject line" value="' + esc((row && row.subject) || "") + '"' + (isSent ? " disabled" : "") + " />" +
      '<textarea id="bdcIssBo" rows="10" placeholder="The working draft. Write it here, or wait for Phase 3 — the first week of the month it assembles itself from the kept clips below + market stats + space finds, ready for your edit."' + (isSent ? " disabled" : "") + ">" + esc((row && row.body) || "") + "</textarea>" +
      (isSent ? '<div class="bdc-note" style="margin:0">This issue shipped — it lives here as the archive copy.</div>'
        : '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="bdc-btn pri" onclick="__bdIssueSave(this)">Save draft</button>' +
          '<button class="bdc-btn" onclick="__bdIssueSent(this)">Mark as sent</button>' +
          '<span class="bdc-note" style="margin:0">Sending itself (branded HTML via Resend to the warm list) wires up in Phase 3 — until then you send it from your mailbox and mark it here.</span>' +
          "</div>") +
      "</div></div>";

    var addCard = isSent ? "" : '<div class="bdc-card"><h3>Add a clip to ' + esc(ymLabel(sel)) + '</h3><div class="bdc-form">' +
      '<input id="bdcClipUrl" placeholder="Paste an article link (optional)" />' +
      '<textarea id="bdcClipNote" rows="2" placeholder="Your take — why this belongs in the issue (becomes the blurb seed)"></textarea>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<button class="bdc-btn pri" onclick="__bdAddClip(this)">+ Add clip</button>' +
      '<label class="bdc-btn" style="display:inline-block">Upload file<input type="file" style="display:none" accept=".pdf,.png,.jpg,.jpeg,.webp" onchange="__bdUploadClip(this)" /></label>' +
      '<span class="bdc-note" style="margin:0">Van files clips too (“add this to the newsletter”), and the signal watcher drops in suggestions — both land on the next issue.</span>' +
      "</div></div></div>";

    var bucket = '<div class="bdc-card"><h3>Clips for this issue — ' + live.length + "</h3>" +
      (live.length ? live.map(clipHtml).join("")
        : (S.clips === null ? '<div class="bdc-empty">Loading…</div>' : '<div class="bdc-empty">Nothing clipped for ' + esc(ymLabel(sel)) + ' yet.</div>')) +
      "</div>";

    var restCards = "";
    if (used.length) restCards += '<div class="bdc-card"><h3>Shipped in this issue</h3>' + used.map(clipHtml).join("") + "</div>";
    if (killed.length) restCards += '<div class="bdc-card"><h3>Killed</h3>' + killed.map(clipHtml).join("") + "</div>";

    el.innerHTML = head + issueChips() + draftCard + addCard + bucket + restCards +
      '<div class="bdc-note">Clips without an issue land on the next issue automatically. “→ Next issue” pushes a clip one month out. Marking an issue sent stamps its kept clips as shipped and moves the issue to the archive — the history of everything you\'ve published stays right here.</div>';
  }

  /* ---------------- render: marketing programs ---------------- */
  function programBuckets(contacts) {
    function bucket(c) {
      var s = String(c.status || "").toLowerCase();
      if (/active/.test(s)) return "Active in program";
      if (/not started/.test(s)) return "Not started";
      if (/respond/.test(s) && !/never/.test(s)) return "Responded";
      if (/meeting/.test(s)) return "Meeting";
      if (/convert/.test(s)) return "Converted";
      if (/never/.test(s)) return "Never responded";
      if (/^none$/.test(s.trim())) return "None";
      return "Other";
    }
    var order = ["Active in program", "Not started", "Responded", "Meeting", "Converted", "Never responded", "None", "Other"];
    var by = {};
    (contacts || []).forEach(function (c) { var b = bucket(c); (by[b] = by[b] || []).push(c); });
    return order.filter(function (b) { return by[b] && by[b].length; }).map(function (b) { return { name: b, items: by[b] }; });
  }

  function assetById(id) {
    if (!id) return null;
    return (S.assets || []).filter(function (a) { return a.id === id; })[0] || null;
  }

  // One cadence step, in read or edit mode. `editable` false = the read-only
  // cadence (nothing here writes); true = the full builder.
  function stepHtml(p, editable) {
    var t = p.row;
    var body;
    if (!t) {
      body = '<div class="bdc-empty">Loading the saved program…</div>';
    } else if (editable && S.tplEditing === t.id) {
      var isEmail = p.type === "email";
      var opts = (S.assets || []).filter(function (a) { return a.kind === "collateral"; })
        .map(function (a) { return '<option value="' + a.id + '"' + (t.asset_id === a.id ? " selected" : "") + ">" + esc(a.name) + "</option>"; }).join("");
      body = '<div class="bdc-edit">' +
        '<div class="bdc-bgrid">' +
        '<label class="bdc-daybox">Fires on day <input id="bdcTplDay-' + t.id + '" type="number" min="1" value="' + (p.day) + '" /></label>' +
        '<select id="bdcTplTt-' + t.id + '" onchange="var r=document.getElementById(\'bdcTplSjRow-' + t.id + '\');if(r)r.style.display=this.value===\'email\'?\'\':\'none\'">' +
        ["email", "call", "mail"].map(function (k) { return '<option value="' + k + '"' + (p.type === k ? " selected" : "") + ">" + k + "</option>"; }).join("") +
        "</select></div>" +
        '<input id="bdcTplLb-' + t.id + '" value="' + esc(t.label || p.label) + '" placeholder="Step title — what this touch is" />' +
        '<div id="bdcTplSjRow-' + t.id + '"' + (isEmail ? "" : ' style="display:none"') + '><input id="bdcTplSj-' + t.id + '" value="' + esc(t.subject || "") + '" placeholder="Subject line" /></div>' +
        '<textarea id="bdcTplBo-' + t.id + '" placeholder="' + (p.type === "call" ? "Talking points for the call" : p.type === "mail" ? "What gets printed and mailed" : "Email copy") + '">' + esc(t.body || "") + "</textarea>" +
        '<select id="bdcTplAs-' + t.id + '"><option value="">No attached piece</option>' + opts + "</select>" +
        '<div class="bdc-item-act">' +
        '<button class="bdc-btn pri" onclick="__bdTplSave(\'' + t.id + "',this)\">Save step</button>" +
        '<button class="bdc-btn" onclick="__bdTplCancel()">Cancel</button>' +
        '<button class="bdc-btn dngr" style="margin-left:auto" onclick="__bdStepDelete(\'' + t.id + "')\">Remove step</button>" +
        "</div></div>";
    } else {
      var a = assetById(t.asset_id);
      body = '<div class="bdc-prev">' + (t.subject ? '<span class="sj">' + esc(t.subject) + "</span>" : "") + esc(t.body || "") + "</div>" +
        (a ? '<div class="bdc-attach"><span class="bdc-clip-tag">attached</span>' + esc(a.name) +
          (a.file_path ? ' · <a onclick="__bdAssetOpen(\'' + esc(a.file_path) + "')\">open</a>" : ' · <span style="color:var(--ink-faint,#6B7480)">no file uploaded yet</span>') + "</div>" : "") +
        (editable ? '<div class="bdc-item-act"><button class="bdc-btn" onclick="__bdTplEdit(\'' + t.id + "')\">Edit</button></div>" : "");
    }
    return '<div class="bdc-tlstep ' + p.type + '">' +
      '<div class="bdc-tlhead"><span class="bdc-tlday">Day ' + p.day + '</span><span class="bdc-tt ' + p.type + '">' + p.type + '</span><span class="bdc-tllabel">Step ' + p.pos + " — " + esc(p.label) + "</span></div>" +
      '<div class="bdc-tlbody">' + body + "</div></div>";
  }

  function cadenceHtml(editable) {
    // No saved rows at all: the timeline would be ten uneditable placeholders,
    // so offer the one thing that helps instead.
    if (editable && S.templates && !S.templates.length) {
      return '<div class="bdc-empty">This program has no steps yet.</div>' +
        '<div class="bdc-addstep"><button class="bdc-btn pri" onclick="__bdStepAdd(this)">+ Add the first step</button></div>';
    }
    var steps = planSteps();
    var out = '<div class="bdc-tl">';
    steps.forEach(function (p, i) {
      out += stepHtml(p, editable);
      if (i < steps.length - 1) {
        var gap = steps[i + 1].day - p.day;
        out += '<div class="bdc-tlgap">' + (gap > 0 ? "wait " + gap + " day" + (gap === 1 ? "" : "s") : "same day") + "</div>";
      }
    });
    out += "</div>";
    if (editable) {
      out += '<div class="bdc-addstep"><button class="bdc-btn" onclick="__bdStepAdd(this)">+ Add step</button>' +
        '<span class="bdc-empty" style="padding:0">New steps land a week after the last one — change the day to move a step anywhere in the sequence.</span></div>';
    }
    return out;
  }

  function tenStepCardHtml(open) {
    var steps = planSteps();
    var counts = { email: 0, call: 0, mail: 0 };
    steps.forEach(function (p) { counts[p.type]++; });
    var d = S.program;
    var active = 0, total = 0;
    if (d && d.contacts) {
      total = d.contacts.length;
      active = d.contacts.filter(function (c) { return /active/i.test(String(c.status || "")); }).length;
    }
    function n(c, one, many) { return c ? c + " " + (c === 1 ? one : many) : null; }
    var parts = [planDays() + " days", n(counts.email, "email", "emails"), n(counts.call, "call", "calls"), n(counts.mail, "mail piece", "mail pieces")]
      .filter(Boolean).join(" · ");
    return '<div class="bdc-progcard" onclick="' + open + '">' +
      '<div class="pn">10-Step Cold Outreach</div>' +
      '<div class="pm">' + parts + " · brochure-led, one ask: a 15–20 min intro meeting" +
      (total ? "<br>" + active + " active · " + total + " total in program" : "") + "</div>" +
      '<div class="pv">Open the builder →</div></div>';
  }

  function renderProgram(el) {
    if (S.progDetail) {
      var headD = viewHead("10-Step Cold Outreach", "The program itself — retitle a touch, move it to a different day, swap its type, attach a piece, add or remove steps.",
        '<button class="bdc-btn" onclick="__bdProgBack()">← All programs</button>' +
        '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
      if (S.tplErr === "signin") { el.innerHTML = headD + signinCard(); return; }
      if (S.templates === null) { el.innerHTML = headD + '<div class="bdc-card"><div class="bdc-empty">' + (S.tplErr ? esc(S.tplErr) : "Loading the program…") + "</div></div>"; return; }
      var st = planSteps();
      el.innerHTML = headD + '<div class="bdc-card"><h3>Cadence — ' + planDays() + " days, " + st.length + " touch" + (st.length === 1 ? "" : "es") + "</h3>" + cadenceHtml(true) + "</div>" +
        '<div class="bdc-note">Day numbers are the ordering truth — the engine sorts by them and renumbers the steps, so moving a touch to day 3 makes it step 2. Contacts already mid-program hold their POSITION, so reordering shifts what they get next. Rules still wired into the engine: any reply pauses the program · silence past the last step → Never responded → the nurture pool resurfaces them ~9 months before lease expiration.</div>';
      return;
    }

    var head = viewHead("Marketing Programs", crmOn() ? "The programs we run people through. Who is in each one, and starting or stopping them, lives in the CRM."
      : "The programs we run people through. HubSpot is the control panel — click a name to change their status there.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.programErr === "signin") { el.innerHTML = head + signinCard(); return; }

    var progCard = '<div class="bdc-card"><h3>Programs</h3><div class="bdc-proggrid">' +
      tenStepCardHtml("__bdProgOpen()") +
      '<div class="bdc-progcard" style="opacity:.6;border-style:dashed;cursor:default">' +
      '<div class="pn">Re-engagement (coming)</div>' +
      '<div class="pm">For everyone who finished the 10-step without a meeting — a slower drumbeat that keeps pounding until they take one. Designed when the first cohort finishes.</div></div>' +
      "</div></div>";

    var d = S.program;
    var boardCard;
    if (crmOn()) {
      boardCard = '<div class="bdc-card"><div class="bdc-empty">Who is in each sequence, and where they are in it, is in the CRM. ' +
        '<a href="crm.html#sequences">Open sequences in the CRM →</a></div></div>';
      el.innerHTML = head + progCard + boardCard;
      return;
    } else if (!d) {
      boardCard = '<div class="bdc-card"><div class="bdc-empty">' + (S.programErr ? esc(S.programErr) : "Loading from HubSpot…") + "</div></div>";
    } else if (!d.connected) {
      boardCard = '<div class="bdc-card"><div class="bdc-empty">HubSpot isn’t connected (HUBSPOT_PRIVATE_APP_TOKEN).</div></div>';
    } else {
      var portal = d.portalId || "245913727";
      var cols = programBuckets(d.contacts);
      var board = cols.length
        ? '<div class="bdc-board">' + cols.map(function (col) {
            return '<div class="bdc-col"><h4>' + esc(col.name) + "<span>" + col.items.length + "</span></h4>" +
              col.items.map(function (c) {
                var hsUrl = "https://app-na2.hubspot.com/contacts/" + portal + "/record/0-1/" + encodeURIComponent(c.id);
                return '<div class="bdc-pcard">' +
                  '<div class="nm"><a href="' + hsUrl + '" target="_blank" rel="noopener" title="Open in HubSpot">' + esc(c.name) + "</a></div>" +
                  (c.company ? '<div class="co">' + esc(c.company) + (c.title ? " · " + esc(c.title) : "") + "</div>" : "") +
                  '<div class="st">' + (c.step ? '<span class="bdc-stepchip">step ' + c.step + "/" + planSteps().length + "</span>" : "") +
                  (c.next_touch_date ? "next touch " + fmtDate(c.next_touch_date) + (c.next_touch_type ? " (" + esc(c.next_touch_type) + ")" : "") : "no touch scheduled") +
                  "</div></div>";
              }).join("") + "</div>";
          }).join("") + "</div>"
        : '<div class="bdc-empty">Nobody carries a program status yet. Import your companies + contacts into HubSpot, set Marketing Program Status on the person you\'re pursuing, and they appear here.</div>';
      boardCard = '<div class="bdc-card"><h3>' + (d.contacts || []).length + " contact" + ((d.contacts || []).length === 1 ? "" : "s") + " across all programs</h3>" + board + "</div>";
    }

    el.innerHTML = head + progCard + boardCard +
      '<div class="bdc-note">Read-only by design (your call): starting, pausing, and status changes happen in HubSpot; the cadence engine reads the state every morning and drafts whatever is due.</div>';
  }

  /* ---------------- render: signals ---------------- */
  function renderSignals(el) {
    var head = viewHead("Signals", "The alert feeds the 7:13 AM watcher reads, and everything it has caught.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.sigErr === "signin") { el.innerHTML = head + signinCard(); return; }

    var addCard = '<div class="bdc-card"><h3>Register a Google Alert feed</h3>' +
      '<div class="bdc-form"><div class="bdc-form-row">' +
      '<input id="bdcFeedUrl" placeholder="https://www.google.com/alerts/feeds/…  (create the alert with Deliver to: RSS feed)" />' +
      '<input id="bdcFeedLabel" placeholder="Label — the alert query" />' +
      '<select id="bdcFeedKind"><option value="company">Company</option><option value="exec">Exec name</option><option value="topic">Topic</option></select>' +
      '<button class="bdc-btn pri" onclick="__bdAddFeed(this)">+ Add feed</button>' +
      "</div>" +
      '<input id="bdcFeedCo" placeholder="' + (crmOn() ? "Company" : "HubSpot company") + ' this watches (optional — defaults to the label for company feeds)" />' +
      "</div></div>";

    var feeds = S.feeds || [];
    var feedRows = feeds.map(function (f) {
      return "<tr><td>" + (f.active ? dot("ok") : dot("off")) + " " + esc(f.label) + '</td><td class="mut">' + esc(f.kind) + (f.company_name ? " · " + esc(f.company_name) : "") + '</td><td class="mut">' +
        (f.last_fetched_at ? "checked " + ago(f.last_fetched_at) : "never checked") + "</td><td>" +
        '<button class="bdc-btn" onclick="__bdFeedActive(\'' + f.id + "'," + (f.active ? "false" : "true") + ')">' + (f.active ? "Pause" : "Resume") + "</button> " +
        '<button class="bdc-btn dngr" onclick="__bdFeedDelete(\'' + f.id + "')\">Remove</button>" +
        "</td></tr>";
    }).join("");
    var feedCard = '<div class="bdc-card"><h3>Feeds — ' + feeds.length + " registered</h3>" +
      (feeds.length ? '<table class="bdc-tbl">' + feedRows + "</table>"
        : (S.feeds === null ? '<div class="bdc-empty">Loading…</div>'
          : '<div class="bdc-empty">No feeds yet. In the Google account you use for alerts, create an alert at google.com/alerts with “Deliver to: RSS feed,” copy the RSS link, and paste it above.</div>')) +
      "</div>";

    var hist = S.sigHist || [];
    var histRows = hist.map(function (h) {
      var verb = { pending: "drafted (waiting)", sent: "sent", skipped: "you skipped", failed: "failed", done: "done" }[h.status] || h.status;
      return "<tr><td>" + esc(h.company_name || h.contact_name || "?") + '</td><td class="mut">' + esc(h.signal_note || h.subject || "") + '</td><td class="mut">' + esc(verb) + " · " + ago(h.created_at) + "</td></tr>";
    }).join("");
    var histCard = '<div class="bdc-card"><h3>Signal history</h3>' +
      (hist.length ? '<table class="bdc-tbl">' + histRows + "</table>" : '<div class="bdc-empty">Nothing caught yet — history fills in as the watcher runs.</div>') +
      "</div>";

    el.innerHTML = head + addCard + feedCard + histCard +
      '<div class="bdc-note">Rules the watcher lives by: ' + (crmOn() ? "companies you already track only" : "existing HubSpot companies only") + ' · max one signal email per company per two weeks · negative news is flagged in the morning summary but never drafted · it loosens or tightens its “interesting” bar based on which drafts you skip.</div>';
  }

  /* ---------------- render: templates (the asset library) ---------------- */
  function assetCardHtml(a) {
    var isEmail = a.kind === "email";
    if (S.assetEditing === a.id) {
      var cats = (ASSET_CATS[a.kind] || []).map(function (p) {
        return '<option value="' + p[0] + '"' + (a.category === p[0] ? " selected" : "") + ">" + esc(p[1]) + "</option>";
      }).join("");
      return '<div class="bdc-asset"><div class="bdc-edit" style="margin-top:0">' +
        '<input id="bdcAsNm-' + a.id + '" value="' + esc(a.name) + '" placeholder="Name" style="margin-top:0" />' +
        '<select id="bdcAsCt-' + a.id + '" style="width:100%;box-sizing:border-box;border:1px solid var(--line-2,#D5D9DE);border-radius:8px;padding:8px 10px;font:inherit;font-size:13px;background:#fff;margin-top:8px">' + cats + "</select>" +
        '<input id="bdcAsDe-' + a.id + '" value="' + esc(a.description || "") + '" placeholder="What it is / when you send it" />' +
        (isEmail ? '<input id="bdcAsSj-' + a.id + '" value="' + esc(a.subject || "") + '" placeholder="Subject line" />' +
          '<textarea id="bdcAsBo-' + a.id + '" placeholder="Copy — merge fields welcome">' + esc(a.body || "") + "</textarea>" : "") +
        '<div class="bdc-item-act">' +
        '<button class="bdc-btn pri" onclick="__bdAssetSave(\'' + a.id + "',this)\">Save</button>" +
        '<button class="bdc-btn" onclick="__bdAssetCancel()">Cancel</button>' +
        '<button class="bdc-btn dngr" style="margin-left:auto" onclick="__bdAssetDelete(\'' + a.id + "')\">Delete</button>" +
        "</div></div></div>";
    }
    var fileLine = isEmail
      ? (a.subject ? '<div class="af"><span class="sj" style="font-weight:600">' + esc(a.subject) + "</span></div>" : "")
      : '<div class="af">' + (a.file_path
        ? '📄 <a onclick="__bdAssetOpen(\'' + esc(a.file_path) + "')\">Open file</a>"
        : '<span class="none">No file yet</span>') +
        '<label class="bdc-btn" style="padding:4px 9px;font-size:12px">' + (a.file_path ? "Replace" : "Upload") +
        '<input type="file" class="bdc-file-in" style="display:none" onchange="__bdAssetUpload(this,\'' + a.id + '\')" /></label></div>';
    return '<div class="bdc-asset">' +
      '<div class="an">' + esc(a.name) + "</div>" +
      '<div class="ac">' + esc(catLabel(a.kind, a.category)) + "</div>" +
      (a.description ? '<div class="ad">' + esc(a.description) + "</div>" : "") +
      (isEmail && a.body ? '<div class="bdc-prev" style="max-height:110px">' + esc(a.body) + "</div>" : "") +
      fileLine +
      '<div class="bdc-item-act"><button class="bdc-btn" onclick="__bdAssetEdit(\'' + a.id + "')\">Edit</button></div></div>";
  }

  function renderTemplates(el) {
    var head = viewHead("Templates", "Two kinds: the cadence PROGRAMS (step sequences the engine runs) and the ASSET library — the collateral you mail and the reusable emails you send by hand.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.assetErr === "signin") { el.innerHTML = head + signinCard(); return; }

    var progCard = '<div class="bdc-card"><h3>Cadence programs</h3><div class="bdc-proggrid">' +
      tenStepCardHtml("__bdProgJump()") +
      '<div class="bdc-progcard" style="opacity:.6;border-style:dashed;cursor:default">' +
      '<div class="pn">Re-engagement (coming)</div>' +
      '<div class="pm">For everyone who finishes the 10-step without a meeting — a slower drumbeat. Designed when the first cohort finishes.</div></div>' +
      "</div></div>";

    var kind = S.assetKind;
    var kindTabs = '<div class="bdc-kinds">' +
      [["collateral", "Collateral"], ["email", "Emails"]].map(function (p) {
        return '<button class="bdc-ichip' + (kind === p[0] ? " on" : "") + '" onclick="__bdAssetKind(\'' + p[0] + "')\">" + p[1] + "</button>";
      }).join("") + "</div>";

    var libBody;
    if (S.assets === null) {
      libBody = '<div class="bdc-empty">' + (S.assetErr ? esc(S.assetErr) : "Loading the library…") + "</div>";
    } else {
      var mine = S.assets.filter(function (a) { return a.kind === kind; });
      libBody = kindTabs + (mine.length
        ? '<div class="bdc-agrid">' + mine.map(assetCardHtml).join("") + "</div>"
        : '<div class="bdc-empty">Nothing here yet.</div>') +
        '<div class="bdc-addstep"><button class="bdc-btn" onclick="__bdAssetAdd(this)">+ ' +
        (kind === "email" ? "New email template" : "New collateral piece") + "</button></div>";
    }
    var libCard = '<div class="bdc-card"><h3>Asset library</h3>' + libBody + "</div>";

    el.innerHTML = head + progCard + libCard +
      '<div class="bdc-note">Collateral is what physically goes out — upload the print-ready file and attach it to the cadence step that mails it. Emails here are the one-off copy you reach for by hand (tour follow-ups, renewal openers); the cadence steps keep their own copy inside the program. Merge fields: {{first_name}} {{last_name}} {{company}} {{submarket}} {{title}}, and for your sign-off {{my_name}} {{my_title}} {{my_phone}} {{firm}} {{firm_website}} (from CRM → Settings) — unknown fields render blank, never as braces.</div>';
  }

  /* ---------------- render: proposals (templated proposals only) ---------------- */
  function propCardHtml(t) {
    var editing = S.propEditing === t.id;
    if (editing) {
      return '<div class="bdc-item email"><div class="bdc-edit">' +
        '<input id="bdcPropNm-' + t.id + '" value="' + esc(t.name || "") + '" placeholder="Template name" />' +
        '<input id="bdcPropDs-' + t.id + '" value="' + esc(t.description || "") + '" placeholder="When to use it" />' +
        '<textarea id="bdcPropBo-' + t.id + '" placeholder="The proposal text. Placeholders like {{tenant_name}} get filled per deal.">' + esc(t.body || "") + "</textarea>" +
        '<div class="bdc-item-act">' +
        '<button class="bdc-btn pri" onclick="__bdPropSave(\'' + t.id + "',this)\">Save</button>" +
        '<button class="bdc-btn" onclick="__bdPropCancel()">Cancel</button>' +
        '<label class="bdc-btn" style="display:inline-block">' + (t.storage_path ? "Replace file" : "Attach file") +
        '<input type="file" style="display:none" accept=".docx,.doc,.pdf,.rtf,.txt" onchange="__bdPropUpload(this,\'' + t.id + '\')" /></label>' +
        '<button class="bdc-btn dngr" onclick="__bdPropDelete(\'' + t.id + "')\">Delete</button>" +
        "</div></div></div>";
    }
    var fields = Array.isArray(t.fields) ? t.fields : [];
    return '<div class="bdc-item email">' +
      '<div class="bdc-item-top"><span class="bdc-who">' + esc(t.name || "Untitled template") + "</span>" +
      (t.storage_path ? '<span class="bdc-src">file</span>' : "") +
      '<span class="bdc-due">updated ' + ago(t.updated_at) + "</span></div>" +
      (t.description ? '<div class="bdc-step">' + esc(t.description) + "</div>" : "") +
      (t.body ? '<div class="bdc-prev">' + esc(t.body) + "</div>" : "") +
      '<div class="bdc-item-act">' +
      '<button class="bdc-btn" onclick="__bdPropEdit(\'' + t.id + "')\">Edit</button>" +
      (t.storage_path ? '<button class="bdc-btn" onclick="__bdPropOpenFile(\'' + esc(t.storage_path) + "')\">Open file</button>" : "") +
      (fields.length ? '<span class="bdc-note" style="margin:0;align-self:center">' + fields.length + " merge field" + (fields.length === 1 ? "" : "s") + "</span>" : "") +
      "</div></div>";
  }

  function renderProposals(el) {
    var head = viewHead("Proposals", "Your templated proposals — the reusable documents you send. Live deal proposals stay on their deal.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.propErr === "signin") { el.innerHTML = head + signinCard(); return; }

    var list = S.props;
    if (list === null) { el.innerHTML = head + '<div class="bdc-card"><div class="bdc-empty">' + (S.propErr ? "Couldn't load: " + esc(S.propErr) : "Loading templates…") + "</div></div>"; return; }

    var addCard = '<div class="bdc-card"><h3>Add a proposal template</h3><div class="bdc-form">' +
      '<input id="bdcPropNewNm" placeholder="Template name — e.g. “Standard proposal”" />' +
      '<input id="bdcPropNewDs" placeholder="When to use it (optional)" />' +
      '<textarea id="bdcPropNewBo" rows="4" placeholder="The proposal text (optional). Placeholders like {{tenant_name}} or {{base_rent_psf}} get filled per deal."></textarea>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<button class="bdc-btn pri" onclick="__bdPropAdd(this)">+ Add template</button>' +
      '<label class="bdc-btn" style="display:inline-block">Upload a document<input type="file" style="display:none" accept=".docx,.doc,.pdf,.rtf,.txt" onchange="__bdPropUpload(this,null)" /></label>' +
      '<span class="bdc-note" style="margin:0">Word or PDF is fine — uploading one on its own creates a template named after the file.</span>' +
      "</div></div></div>";

    var listCard = '<div class="bdc-card"><h3>Proposal templates — ' + list.length + "</h3>" +
      (list.length ? '<div class="bdc-q">' + list.map(propCardHtml).join("") + "</div>"
        : '<div class="bdc-empty">No proposal templates yet. Add your standard proposal above (a .docx with {tags} or {{TAGS}} where the details go).</div>') +
      "</div>";

    el.innerHTML = head + addCard + listCard +
      '<div class="bdc-note">These are the same templates the AI drafter uses on a deal page: it fills the placeholders from that deal\'s notes and proposal rounds. Templates are firm-wide by default; files live in private storage and open through a signed link.</div>';
  }

  /* ---------------- render: directory scan ---------------- */
  function flagClass(f) {
    if (f === "OK") return "ok";
    if (f === "DM Outside LA") return "out";
    if (f === "DM International") return "intl";
    return "";
  }

  function scanRowHtml(r, i, a) {
    var e = r.la_employees;
    var editing = S.scanOpenRow === i;
    var main = "<tr class=\"" + (r.include === false ? "off" : "") + "\">" +
      '<td><input type="checkbox" ' + (r.include === false ? "" : "checked") + ' onchange="__bdToggleRow(' + i + ')" /></td>' +
      '<td><div class="co">' + esc(r.company) + (r.suite ? ' <span class="bdc-conf">· Ste ' + esc(r.suite) + "</span>" : "") + "</div>" +
      '<div class="sub">' + (r.domain ? esc(r.domain) : '<span style="color:var(--dining,#C9543F)">no domain found</span>') +
      (r.industry ? " · " + esc(r.industry) : "") + "</div>" +
      '<button class="rowbtn" onclick="__bdRowEdit(' + i + ')">' + (editing ? "Close" : "Edit") + "</button></td>" +
      '<td class="num">' + intFmt(e) + "</td>" +
      '<td class="num">' + (e == null ? "—" : intFmt(Math.round(e * a.sqft_low))) + "</td>" +
      '<td class="num">' + (e == null ? "—" : money(e * a.sqft_low * a.psf_low) + " – " + money(e * a.sqft_high * a.psf_high)) + "</td>" +
      "<td><span class=\"bdc-flag " + flagClass(r.flag) + '">' + esc(r.flag || "Unclear") + "</span>" +
      (r.dm_location ? '<div class="sub">' + esc(r.dm_location) + "</div>" : "") + "</td>" +
      '<td><span class="bdc-conf ' + (r.confidence === "low" ? "low" : "") + '">' + esc(r.confidence || "low") + "</span></td></tr>";

    if (!editing) return main;

    var flags = ["OK", "DM Outside LA", "DM International", "Unclear"];
    return main + '<tr><td colspan="7" style="background:var(--paper,#FFFFFF)"><div class="bdc-rowedit">' +
      '<div><label>Company</label><input id="bdcDCo-' + i + '" value="' + esc(r.company) + '" /></div>' +
      '<div><label>Suite</label><input id="bdcDSuite-' + i + '" value="' + esc(r.suite || "") + '" /></div>' +
      '<div><label>Domain</label><input id="bdcDDom-' + i + '" value="' + esc(r.domain || "") + '" placeholder="acme.com" /></div>' +
      '<div><label>Industry</label><input id="bdcDInd-' + i + '" value="' + esc(r.industry || "") + '" /></div>' +
      '<div><label>LA employees</label><input id="bdcDEmp-' + i + '" type="number" min="0" value="' + (r.la_employees == null ? "" : r.la_employees) + '" /></div>' +
      '<div><label>Decision-makers</label><input id="bdcDDml-' + i + '" value="' + esc(r.dm_location || "") + '" placeholder="City where they sit" /></div>' +
      '<div><label>Flag</label><select id="bdcDFlag-' + i + '">' +
      flags.map(function (f) { return '<option value="' + f + '"' + (r.flag === f ? " selected" : "") + ">" + f + "</option>"; }).join("") +
      "</select></div>" +
      '<textarea id="bdcDNotes-' + i + '" placeholder="Notes">' + esc(r.notes || "") + "</textarea>" +
      "</div>" +
      (r.sources && r.sources.length
        ? '<div class="bdc-note" style="margin:6px 0 0">Sources: ' + r.sources.map(function (u) {
            return '<a href="' + esc(u) + '" target="_blank" rel="noopener" style="color:var(--accent,#1F4FD8)">' + esc(u.replace(/^https?:\/\/(www\.)?/, "").slice(0, 48)) + "</a>";
          }).join(" · ") + "</div>"
        : "") +
      '<div class="bdc-item-act"><button class="bdc-btn pri" onclick="__bdRowSave(' + i + ',this)">Save row</button>' +
      '<button class="bdc-btn" onclick="__bdRowEdit(' + i + ')">Cancel</button>' +
      '<button class="bdc-btn dngr" style="margin-left:auto" onclick="__bdRowDrop(' + i + ')">Remove</button></div>' +
      "</td></tr>";
  }

  // A scan that has sat queued or running for 20 minutes isn't coming back on
  // its own (the background run timed out or never started).
  function scanStuck(scan) {
    var t = Date.parse(scan.updated_at || scan.created_at || "");
    return (scan.status === "queued" || scan.status === "running") && isFinite(t) && Date.now() - t > 20 * 60000;
  }
  function scanPanelHtml(scan) {
    if (scanStuck(scan)) {
      return '<div class="bdc-card"><h3>This scan looks stuck</h3><div class="bdc-empty">It has been ' + (scan.status === "queued" ? "waiting to start" : "running") +
        " for more than 20 minutes, so it isn’t going to finish on its own. Retry it, or delete it and start a new scan.</div>" +
        '<div class="bdc-item-act"><button class="bdc-btn pri" onclick="__bdRetryScan(\'' + scan.id + "',this)\">Retry</button>" +
        '<button class="bdc-btn dngr" onclick="__bdDeleteScan(\'' + scan.id + "')\">Delete scan</button></div></div>";
    }
    if (scan.status === "queued" || scan.status === "running") {
      return '<div class="bdc-card"><h3>Reading the board</h3><div class="bdc-empty">' +
        (scan.status === "queued" ? "Queued — the scan starts in a moment." : "Claude is reading the names and researching each company on the web. A full board takes a few minutes; you can leave this page and come back.") +
        "</div></div>";
    }
    if (scan.status === "error") {
      return '<div class="bdc-card"><h3>That scan didn\'t work</h3><div class="bdc-empty">' + esc(scan.error || "Unknown error") + "</div>" +
        '<div class="bdc-item-act"><button class="bdc-btn dngr" onclick="__bdDeleteScan(\'' + scan.id + "')\">Delete scan</button></div></div>";
    }

    var rows = scanRows(scan), a = assumptionsOf(scan);
    var kept = rows.filter(function (r) { return r.include !== false; });
    var emp = kept.reduce(function (n, r) { return n + (r.la_employees || 0); }, 0);
    var low = kept.reduce(function (n, r) { return n + (r.la_employees || 0) * a.sqft_low * a.psf_low; }, 0);
    var high = kept.reduce(function (n, r) { return n + (r.la_employees || 0) * a.sqft_high * a.psf_high; }, 0);
    var outLA = kept.filter(function (r) { return r.flag === "DM Outside LA"; }).length;
    var intl = kept.filter(function (r) { return r.flag === "DM International"; }).length;
    var noDomain = kept.filter(function (r) { return !r.domain; }).length;

    var chips = [
      ["" + kept.length, "tenants selected"],
      [intFmt(emp), "LA employees"],
      [money(low), "annual rent (low)"],
      [money(high), "annual rent (high)"],
      ["" + outLA, "DM outside LA"],
      ["" + intl, "DM international"]
    ].map(function (p) {
      return '<div class="bdc-fchip"><div class="c">' + esc(p[0]) + '</div><div class="l">' + esc(p[1]) + "</div></div>";
    }).join("");

    var summary = '<div class="bdc-card"><h3>' + esc(scan.building_name || scan.address || "Scanned directory") +
      (scan.address && scan.building_name ? ' <span style="text-transform:none;letter-spacing:0;font-weight:400">— ' + esc(scan.address) + "</span>" : "") +
      "</h3><div class=\"bdc-funnel\">" + chips + "</div>" +
      '<div class="bdc-assume" style="margin-top:14px">' +
      '<div><label>SF / employee (low)</label><input id="bdcAsSqL" type="number" min="1" value="' + a.sqft_low + '" /></div>' +
      '<div><label>SF / employee (high)</label><input id="bdcAsSqH" type="number" min="1" value="' + a.sqft_high + '" /></div>' +
      '<div><label>$ / SF / yr (low)</label><input id="bdcAsPsL" type="number" min="1" value="' + a.psf_low + '" /></div>' +
      '<div><label>$ / SF / yr (high)</label><input id="bdcAsPsH" type="number" min="1" value="' + a.psf_high + '" /></div>' +
      '<button class="bdc-btn" onclick="__bdAssumeSave(this)">Apply</button>' +
      "</div></div>";

    var tbl = '<div class="bdc-card">' +
      '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">' +
      '<h3 style="margin:0">Tenants — ' + rows.length + "</h3>" +
      '<button class="bdc-btn" style="padding:4px 10px;font-size:12px" onclick="__bdScanAll(true)">Tick all</button>' +
      '<button class="bdc-btn" style="padding:4px 10px;font-size:12px" onclick="__bdScanAll(false)">Untick all</button>' +
      '<button class="bdc-btn pri" style="margin-left:auto" onclick="__bdSaveScan(this)">Save changes</button>' +
      "</div>" +
      '<div class="bdc-wrap"><table class="bdc-dtbl"><thead><tr>' +
      "<th></th><th>Company</th><th style=\"text-align:right\">LA staff</th><th style=\"text-align:right\">Est. RSF</th>" +
      "<th style=\"text-align:right\">Est. annual rent</th><th>Decision-makers</th><th>Conf.</th>" +
      "</tr></thead><tbody>" +
      rows.map(function (r, i) { return scanRowHtml(r, i, a); }).join("") +
      "</tbody></table></div>" +
      (noDomain && !crmOn() ? '<div class="bdc-note">' + noDomain + " selected " + (noDomain === 1 ? "company has" : "companies have") +
        " no domain. HubSpot dedupes companies on domain — fill those in before importing, or they'll come in as fresh records every time." : "") +
      "</div>";

    var crm = crmOn();
    var exportCard = '<div class="bdc-card"><h3>Export</h3>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      (crm ? "" : '<button class="bdc-btn pri" onclick="__bdExportHS()">⬇ HubSpot companies CSV</button>') +
      '<button class="bdc-btn' + (crm ? " pri" : "") + '" onclick="__bdExportFull()">⬇ Full analysis CSV</button>' +
      '<button class="bdc-btn dngr" style="margin-left:auto" onclick="__bdDeleteScan(\'' + scan.id + "')\">Delete scan</button>" +
      "</div>" +
      (crm ? '<div class="bdc-note">The full analysis file is the working spreadsheet: rent math, flags, sources, and the notes behind each call.</div>'
        : '<div class="bdc-note">The HubSpot file uses HubSpot\'s own column names, so the importer maps every field on its own — in HubSpot go <em>Data Management → Import → Start an import → Companies</em>, and dedupe on <em>Company Domain Name</em>. Industry is a HubSpot dropdown, so values it doesn\'t recognize get skipped (the text is repeated in the description either way). The full analysis file is the working spreadsheet: rent math, flags, sources, and the notes behind each call.</div>') +
      "</div>";

    var unread = Array.isArray(scan.unreadable) ? scan.unreadable : [];
    var unreadCard = unread.length
      ? '<div class="bdc-card"><h3>Couldn\'t read these</h3><div class="bdc-empty">' +
        unread.map(esc).join("<br>") + "</div>" +
        '<div class="bdc-note">Rather than guess at a blurred name, the scan sets it aside. Re-shoot those lines and run a second scan, or add them by hand in ' + (crm ? "the CRM" : "HubSpot") + '.</div></div>'
      : "";

    return summary + tbl + exportCard + unreadCard;
  }

  function renderDirectory(el) {
    var head = viewHead("Directory Scan", "Photograph a lobby tenant board. Claude reads every name, researches the companies, and hands back a list " + (crmOn() ? "for your prospects." : "that imports straight into HubSpot."),
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.scanErr === "signin") { el.innerHTML = head + signinCard(); return; }

    var thumbs = dirPhotos.length
      ? '<div class="bdc-thumbs">' + dirPhotos.map(function (p, i) {
          return '<div class="bdc-thumb"><img src="' + esc(p.url) + '" alt="" /><button onclick="__bdRemovePhoto(' + i + ')" title="Remove">×</button></div>';
        }).join("") + "</div>"
      : "";

    // Explicit building link, never guessed from the address: putting the wrong
    // tenants in a building is worse than leaving a scan unlinked.
    var picker = '<select id="bdcScanBldg" class="wide" onchange="__bdPickBldg(this.value)">' +
      '<option value="">Link to a Vantage building (optional, but it\'s what updates the Tenants map)</option>' +
      (S.bldgs || []).map(function (b) {
        return '<option value="' + esc(b.id) + '">' + esc(b.name) + (b.addr ? " — " + esc(b.addr) : "") + "</option>";
      }).join("") + "</select>";

    var newCard = '<div class="bdc-card"><h3>New scan</h3><div class="bdc-scanform">' +
      picker +
      '<input id="bdcScanName" placeholder="Building name — e.g. Water Garden" />' +
      '<input id="bdcScanSub" placeholder="Submarket — e.g. Santa Monica" />' +
      '<input id="bdcScanAddr" class="wide" placeholder="Street address — e.g. 2425 Olympic Blvd, Santa Monica, CA 90404" />' +
      '<input id="bdcScanNote" class="wide" placeholder="Anything the photo can\'t say (optional) — e.g. “lobby board only, floors 2–4 have their own”" />' +
      '<div class="bdc-drop">' +
      '<label class="bdc-btn pri" style="display:inline-block">Add directory photo' +
      '<input type="file" accept="image/*" multiple style="display:none" onchange="__bdAddPhotos(this)" /></label>' +
      '<div class="hint">Up to four photos, 8 MB each. Shoot the board straight-on and close enough to read the smallest suite number — that\'s the whole game.</div>' +
      thumbs + "</div>" +
      '<div class="wide" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<button class="bdc-btn pri" onclick="__bdStartScan(this)"' + (S.scanBusy || !dirPhotos.length ? " disabled" : "") + ">" +
      (S.scanBusy ? "Starting…" : "Scan directory") + "</button>" +
      '<span class="bdc-note" style="margin:0">The research pass takes a few minutes and keeps running if you close the tab.</span>' +
      "</div></div></div>";

    var scans = S.scans;
    if (scans === null) { el.innerHTML = head + newCard + '<div class="bdc-card"><div class="bdc-empty">' + (S.scanErr ? esc(S.scanErr) : "Loading past scans…") + "</div></div>"; return; }

    var chips = scans.length
      ? '<div class="bdc-scanlist">' + scans.map(function (s) {
          var tag = s.status === "done" ? (Array.isArray(s.companies) ? s.companies.length + " tenants" : "done")
            : s.status === "error" ? "failed" : s.status;
          return '<button class="bdc-ichip' + (S.scanId === s.id ? " on" : "") + '" onclick="__bdSelScan(\'' + s.id + "')\">" +
            esc(s.building_name || s.address || "Untitled scan") + '<span class="tag">' + esc(tag) + "</span></button>";
        }).join("") + "</div>"
      : "";

    var scan = scanById(S.scanId);
    var body = scan ? scanPanelHtml(scan)
      : '<div class="bdc-card"><div class="bdc-empty">No scans yet. Photograph a lobby board and run the first one — every tenant it finds is a prospect for the 10-step program.</div></div>';

    el.innerHTML = head + newCard + chips + body +
      '<div class="bdc-note">What the research can and can\'t do: names and suites come straight off the photo, so those are solid. Everything else — headcount, HQ, who signs the lease — is assembled from the open web, because LinkedIn blocks automated access. Treat LA headcount as an estimate and the rent figures as the arithmetic that follows from it; the confidence column tells you where to double-check before you spend a stamp. ' + (crmOn() ? "" : "Nothing is written to HubSpot from here — you review the list, export it, and import it yourself.") + '</div>';
  }

  /* ---------------- render: prospects ---------------- */
  var HS_PORTAL = "245913727";

  function renderProspects(el) {
    var head = viewHead("Prospects", "Every company you've read off a directory board, in one list — who they are, which building, and what's still missing before they're worth importing.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">Refresh</button>');
    if (S.scanErr === "signin") { el.innerHTML = head + signinCard(); return; }
    if (S.scans === null) { el.innerHTML = head + '<div class="bdc-card"><div class="bdc-empty">Loading…</div></div>'; return; }

    var all = allProspects();
    if (!all.length) {
      el.innerHTML = head + '<div class="bdc-card"><div class="bdc-empty">Nothing scanned yet. Walk a building, photograph the lobby board, and run it through Directory Scan — everything it finds lands here.</div></div>';
      return;
    }

    var rows = filteredProspects();
    var noDomain = all.filter(function (p) { return !p.c.domain; }).length;
    var unlinked = (S.scans || []).filter(function (s) { return s.status === "done" && !s.building_id; }).length;
    var emp = rows.reduce(function (n, p) { return n + (p.c.la_employees || 0); }, 0);

    var chips = [
      ["" + all.length, "companies scanned"],
      ["" + scannedBuildings().length, scannedBuildings().length === 1 ? "building walked" : "buildings walked"],
      [intFmt(emp), "LA employees (shown)"],
      ["" + noDomain, "missing a domain"]
    ].map(function (p) {
      return '<div class="bdc-fchip"><div class="c">' + esc(p[0]) + '</div><div class="l">' + esc(p[1]) + "</div></div>";
    }).join("");

    var flags = [["", "Every flag"], ["OK", "OK — DMs in LA"], ["DM Outside LA", "DMs outside LA"],
      ["DM International", "DMs international"], ["Unclear", "Unclear"], ["nodomain", "Missing a domain"]];

    var filters = '<div class="bdc-card"><div class="bdc-filters">' +
      '<input id="bdcPq" placeholder="Search company, industry, domain, building…" value="' + esc(S.pq) + '" oninput="__bdPq(this.value)" />' +
      '<select onchange="__bdPBldg(this.value)"><option value="">Every building</option>' +
      scannedBuildings().map(function (b) {
        return '<option value="' + esc(b.id) + '"' + (S.pBldg === b.id ? " selected" : "") + ">" + esc(b.name) + "</option>";
      }).join("") + "</select>" +
      '<select onchange="__bdPFlag(this.value)">' +
      flags.map(function (f) { return '<option value="' + f[0] + '"' + (S.pFlag === f[0] ? " selected" : "") + ">" + esc(f[1]) + "</option>"; }).join("") +
      "</select>" +
      '<button class="bdc-btn" onclick="__bdExportProspects()">⬇ Export ' + rows.length + "</button>" +
      "</div>" +
      '<div class="bdc-funnel" style="margin-top:12px">' + chips + "</div></div>";

    var body = rows.length
      ? '<div class="bdc-wrap"><table class="bdc-dtbl"><thead><tr>' +
        "<th>Company</th><th>Building</th><th style=\"text-align:right\">LA staff</th><th>Decision-makers</th><th>Scanned</th>" +
        "</tr></thead><tbody>" +
        rows.map(function (p) {
          var c = p.c;
          return "<tr><td><div class=\"co\">" + esc(c.company) + (c.suite ? ' <span class="bdc-conf">· Ste ' + esc(c.suite) + "</span>" : "") + "</div>" +
            '<div class="sub">' + (c.domain ? esc(c.domain) : '<span style="color:var(--dining,#C9543F)">no domain</span>') +
            (c.industry ? " · " + esc(c.industry) : "") + "</div></td>" +
            "<td>" + esc(p.bldg) + (p.scan.building_id ? "" : ' <span class="bdc-conf">· unlinked</span>') + "</td>" +
            '<td class="num">' + intFmt(c.la_employees) + "</td>" +
            "<td><span class=\"bdc-flag " + flagClass(c.flag) + '">' + esc(c.flag || "Unclear") + "</span>" +
            (c.dm_location ? '<div class="sub">' + esc(c.dm_location) + "</div>" : "") + "</td>" +
            '<td class="bdc-conf">' + esc(String(p.scan.updated_at || "").slice(0, 10)) + "</td></tr>";
        }).join("") + "</tbody></table></div>"
      : '<div class="bdc-empty">Nothing matches those filters.</div>';

    el.innerHTML = head + filters + '<div class="bdc-card"><h3>Showing ' + rows.length + " of " + all.length + "</h3>" + body + "</div>" +
      (unlinked ? '<div class="bdc-note">' + unlinked + " completed scan" + (unlinked === 1 ? " isn't" : "s aren't") +
        " linked to a Vantage building, so " + (unlinked === 1 ? "its" : "their") + " tenants don't reach the Tenants map. Open the scan and pick the building." : "") +
      '<div class="bdc-note">This list is a lens on your scans, not a second database — edits belong on the scan itself, in Directory Scan.' +
      (crmOn() ? "" : " A company with no domain is the one to fix before importing: HubSpot dedupes companies on domain, so a blank one creates a fresh record every time you import.") + "</div>";
  }

  /* ---------------- render: renewal window ---------------- */
  function renderRenewals(el) {
    if (crmOn()) {
      el.innerHTML = viewHead("Renewal Window", "Tenants coming up on lease expiration.", "") +
        '<div class="bdc-card"><div class="bdc-empty">Renewals now live in the CRM: each tenant drops onto the Renewals board on its own, ' +
        "36 months before expiration for 20,000 SF and up, 24 months for 5,000 to 20,000 SF, and 18 months below that. " +
        '<a href="crm.html#pipelines">Open pipelines in the CRM →</a></div></div>';
      return;
    }
    var head = viewHead("Renewal Window", "Who is inside " + RENEWAL_MONTHS + " months of lease expiration — the moment a tenant-rep conversation is worth starting.",
      '<button class="bdc-btn" onclick="__bdReloadForce()">' + (S.tenLoading ? "Loading…" : "Refresh") + "</button>");
    if (S.tenErr === "signin") { el.innerHTML = head + signinCard(); return; }
    if (S.tenErr) { el.innerHTML = head + '<div class="bdc-card"><div class="bdc-empty">Couldn\'t read the tenant grid: ' + esc(S.tenErr) + "</div></div>"; return; }
    if (!S.ten) { el.innerHTML = head + '<div class="bdc-card"><div class="bdc-empty">Reading lease dates from HubSpot…</div></div>'; return; }

    var rows = renewalRows();
    var soon = rows.filter(function (t) { return t.monthsToExpiration <= 12; }).length;
    var now = rows.filter(function (t) { return t.monthsToExpiration <= 6; }).length;
    var rsf = rows.reduce(function (n, t) { return n + (t.rsf || 0); }, 0);

    var chips = [
      ["" + rows.length, "in the window"],
      ["" + soon, "inside 12 months"],
      ["" + now, "inside 6 months"],
      [intFmt(rsf), "RSF represented"]
    ].map(function (p) {
      return '<div class="bdc-fchip"><div class="c">' + esc(p[0]) + '</div><div class="l">' + esc(p[1]) + "</div></div>";
    }).join("");

    var body = rows.length
      ? '<div class="bdc-wrap"><table class="bdc-dtbl"><thead><tr>' +
        "<th>Company</th><th>Building</th><th style=\"text-align:right\">Expires</th>" +
        "<th style=\"text-align:right\">RSF</th><th>Why now</th><th></th>" +
        "</tr></thead><tbody>" +
        rows.map(function (t) {
          var m = t.monthsToExpiration;
          var urgency = m <= 6 ? "intl" : m <= 12 ? "out" : "ok";
          var chipsHtml = ((t.propensity && t.propensity.chips) || []).slice(0, 3)
            .map(function (c) { return '<span class="bdc-flag">' + esc(c) + "</span>"; }).join(" ");
          return "<tr><td><div class=\"co\">" + esc(t.name) + "</div>" +
            (t.industry ? '<div class="sub">' + esc(t.industry) + "</div>" : "") + "</td>" +
            "<td>" + esc(bldgLabel(t.buildingId)) + "</td>" +
            '<td class="num"><span class="bdc-flag ' + urgency + '">' + m + " mo</span>" +
            '<div class="sub">' + esc(t.leaseExpiration || "—") + "</div></td>" +
            '<td class="num">' + intFmt(t.rsf) + "</td>" +
            "<td>" + (chipsHtml || '<span class="bdc-conf">no signals yet</span>') +
            '<div class="sub">propensity ' + ((t.propensity && t.propensity.score) != null ? t.propensity.score : "—") + "</div></td>" +
            '<td><a class="bdc-btn" style="padding:4px 10px;font-size:12px;text-decoration:none;display:inline-block" target="_blank" rel="noopener" href="https://app-na2.hubspot.com/contacts/' + HS_PORTAL + "/record/0-2/" + encodeURIComponent(t.id) + '">Open in HubSpot</a></td></tr>';
        }).join("") + "</tbody></table></div>"
      : '<div class="bdc-empty">Nobody is inside ' + RENEWAL_MONTHS + " months right now. As lease expiration dates land on HubSpot companies, they surface here on their own.</div>";

    el.innerHTML = head +
      '<div class="bdc-card"><div class="bdc-funnel">' + chips + "</div></div>" +
      '<div class="bdc-card"><div style="display:flex;align-items:center;gap:10px;margin-bottom:10px"><h3 style="margin:0">Proposed — ' + rows.length + "</h3>" +
      '<button class="bdc-btn" style="margin-left:auto" onclick="__bdExportRenewals()">⬇ Export list</button></div>' +
      body + "</div>" +
      '<div class="bdc-note"><b>This view proposes; it never enrolls.</b> Vantage does not write to HubSpot here — you open the record and set the status yourself, same rule as Marketing Programs. Sorted by how close expiration is, then by propensity, so the top of the list is where the next conversation should be.</div>' +
      '<div class="bdc-note">Only companies carrying a <em>Vantage Building ID</em> and a <em>Lease Expiration Date</em> in HubSpot can appear — that\'s the join. The Directory Scan export already fills the Building ID, so a scanned tenant shows up here as soon as you learn their expiration. The lease date is the one thing no scan can read off a lobby board; it comes from you, CoStar, or the tenant.</div>' +
      '<div class="bdc-note">Next step you flagged: these people want a <em>different cadence</em> from the 10-step cold program — a renewal conversation, not a cold open. That needs multi-program support (which program a contact is on) across the builder and the engine; the plumbing is half there (<code>bd_templates.program</code> exists but nothing filters on it). Say the word and I\'ll build it.</div>';
  }

  function render() {
    var el = $("bdView"); if (!el) return;
    if (S.err === "signin" && S.view === "overview") { el.innerHTML = signinCard(); return; }
    if (S.view === "plist") return renderPlist(el);
    if (S.view === "directory") return renderDirectory(el);
    if (S.view === "prospects") return renderProspects(el);
    if (S.view === "renewals") return renderRenewals(el);
    if (S.view === "proposals") return renderProposals(el);
    if (S.view === "newsletter") return renderNewsletter(el);
    if (S.view === "program") return renderProgram(el);
    if (S.view === "signals") return renderSignals(el);
    if (S.view === "templates") return renderTemplates(el);
    return renderOverview(el);
  }

  /* ---------------- boot ---------------- */
  function boot() {
    if (!inject()) return false;
    wrapShowModule();
    var p = new URLSearchParams(location.search);
    if (p.get("m") === "bd") {
      var sv = p.get("sv");
      if (sv && VIEWS[sv]) S.view = sv;
      setTimeout(function () { try { window.showModule("bd"); } catch (e) {} }, 400);
    }
    return true;
  }
  // crm-nav.js says the CRM is installed: redraw if BD is on screen
  document.addEventListener("vantage:crm", function () {
    try { var v = $("bdView"); if (v && v.style.display !== "none") render(); } catch (e) { /* next render picks it up */ }
  });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else if (!boot()) {
    var tries = 0;
    var iv = setInterval(function () { if (boot() || ++tries > 20) clearInterval(iv); }, 250);
  }
})();
