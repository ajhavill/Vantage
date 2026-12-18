/* Vantage CRM — records: companies, people, timeline, CSV import.
 *
 * Routes: #companies, #company/<id>, #people, #person/<id>, #import
 * Exports for other modules:
 *   CRM.renderTimeline(el, {companyId, contactId})
 *   CRM.openNewCompany(prefill) -> Promise<company row | null>
 *   CRM.openNewPerson(prefill)  -> Promise<contact row | null>
 * Pure logic (CSV parsing, column mapping, import plan, renewal window) lives in
 * window.CRMRecordsLogic so tools/crm-records.test.js can run it without a browser.
 */
(function (root) {
  "use strict";

  /* ================================================================ pure logic */
  var L = {};

  // 'Acme Staffing Group, LLC.' -> 'acmestaffinggroupllc' (same as SQL prospect_key)
  L.nameKey = function (s) { return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, ""); };
  L.clean = function (v) { return v == null ? "" : String(v).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim(); };
  L.isEmpty = function (v) {
    if (v == null) return true;
    if (typeof v === "string") return v.trim() === "";
    if (Array.isArray(v)) return v.length === 0;
    return false;
  };
  L.validEmail = function (e) { return /^[^@\s<>(),;:"]+@[^@\s<>(),;:"]+\.[a-z]{2,}$/i.test(String(e || "")); };
  L.normDomain = function (u) {
    var s = L.clean(u).toLowerCase();
    if (!s) return "";
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "");
    s = s.split(/[\/?#]/)[0].replace(/:\d+$/, "");
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : "";
  };
  L.FREE_MAIL = ["gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "hotmail.com", "outlook.com", "live.com", "msn.com",
    "aol.com", "icloud.com", "me.com", "mac.com", "comcast.net", "att.net", "sbcglobal.net", "verizon.net", "protonmail.com", "proton.me", "cox.net", "earthlink.net"];
  L.emailDomain = function (e) {
    var m = /@([^@\s]+)$/.exec(L.clean(e).toLowerCase());
    if (!m) return "";
    return L.FREE_MAIL.indexOf(m[1]) >= 0 ? "" : m[1];
  };
  L.splitName = function (full) {
    var parts = L.clean(full).split(" ").filter(Boolean);
    if (!parts.length) return { first: "", last: "" };
    return { first: parts[0], last: parts.slice(1).join(" ") };
  };
  L.chunk = function (arr, n) { var out = []; for (var i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };

  // Pick the delimiter from the first record: comma unless tabs or semicolons clearly win.
  function detectDelim(text) {
    var counts = { ",": 0, "\t": 0, ";": 0 }, q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (c === '"') q = !q;
      else if (!q && (c === "\n" || c === "\r")) break;
      else if (!q && counts.hasOwnProperty(c)) counts[c]++;
    }
    if (counts["\t"] > counts[","] && counts["\t"] >= counts[";"]) return "\t";
    if (counts[";"] > counts[","]) return ";";
    return ",";
  }
  // RFC 4180-ish CSV: quoted fields, "" escapes, commas and newlines inside quotes,
  // CRLF / LF / CR line ends, a UTF-8 byte-order mark. Blank lines are dropped.
  L.parseCSV = function (text) {
    text = String(text == null ? "" : text);
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var delim = detectDelim(text);
    var rows = [], row = [], f = "", q = false, quotedField = false, i = 0, n = text.length;
    function endField() { row.push(quotedField ? f : f); f = ""; quotedField = false; }
    function endRow() { endField(); rows.push(row); row = []; }
    while (i < n) {
      var c = text[i];
      if (q) {
        if (c === '"') {
          if (text[i + 1] === '"') { f += '"'; i += 2; continue; }
          q = false; i++; continue;
        }
        f += c; i++; continue;
      }
      if (c === '"' && f === "" && !quotedField) { q = true; quotedField = true; i++; continue; }
      if (c === delim) { endField(); i++; continue; }
      if (c === "\r") { if (text[i + 1] === "\n") i++; endRow(); i++; continue; }
      if (c === "\n") { endRow(); i++; continue; }
      f += c; i++;
    }
    if (f !== "" || quotedField || row.length) endRow();
    return rows.filter(function (r) { return r.some(function (x) { return String(x).trim() !== ""; }); });
  };

  L.toCSV = function (rows) {
    return rows.map(function (r) {
      return r.map(function (v) {
        var s = v == null ? "" : String(v);
        return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(",");
    }).join("\r\n") + "\r\n";
  };

  // Fields a CSV column can map to. Aliases are compared after normalising the header
  // to lower-case words ("E-mail Address" -> "e mail address").
  L.FIELDS = [
    { key: "first_name", label: "First name", aliases: ["first name", "first", "firstname", "given name", "fname"] },
    { key: "last_name", label: "Last name", aliases: ["last name", "last", "lastname", "surname", "family name", "lname"] },
    { key: "full_name", label: "Full name", aliases: ["full name", "name", "contact name", "contact", "person", "contact full name"] },
    { key: "email", label: "Email", aliases: ["email", "e mail", "email address", "e mail address", "work email", "business email", "email 1", "primary email"] },
    { key: "title", label: "Job title", aliases: ["title", "job title", "position", "job"] },
    { key: "phone", label: "Phone", aliases: ["phone", "direct phone", "work phone", "office phone", "phone number", "telephone", "direct dial", "business phone"] },
    { key: "mobile", label: "Mobile", aliases: ["mobile", "mobile phone", "cell", "cell phone", "mobile number"] },
    { key: "linkedin", label: "LinkedIn", aliases: ["linkedin", "linkedin url", "linkedin profile", "person linkedin url", "linkedin profile url"] },
    { key: "company", label: "Company", aliases: ["company", "company name", "organization", "organisation", "account", "account name", "employer", "firm"] },
    { key: "website", label: "Company website", aliases: ["website", "company website", "domain", "company domain", "url", "web site", "web", "company url"] },
    { key: "industry", label: "Industry", aliases: ["industry", "sector"] },
    { key: "city", label: "City", aliases: ["city", "location", "town", "metro"] },
    { key: "tags", label: "Tags", aliases: ["tags", "tag", "labels", "label"] },
    { key: "notes", label: "Notes", aliases: ["notes", "note", "comments", "comment", "description"] }
  ];
  function normHeader(h) { return L.clean(h).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
  // headers -> array (same length) of field keys or "" (skip). Custom fields map to "custom:<key>".
  L.autoMap = function (headers, customFields) {
    var taken = {}, out = headers.map(function () { return ""; });
    var norm = headers.map(normHeader);
    function take(i, key) { if (!out[i] && !taken[key]) { out[i] = key; taken[key] = true; } }
    // 1) exact alias
    norm.forEach(function (h, i) {
      L.FIELDS.forEach(function (f) { if (f.aliases.indexOf(h) >= 0) take(i, f.key); });
      (customFields || []).forEach(function (cf) {
        if (h === normHeader(cf.label) || h === normHeader(cf.key)) take(i, "custom:" + cf.key);
      });
    });
    // 2) loose: the header contains a telling word
    var loose = [["email", /\be ?mail\b/], ["linkedin", /linkedin/], ["mobile", /\b(mobile|cell)\b/], ["phone", /\bphone\b/],
      ["website", /\b(website|domain)\b/], ["company", /\bcompany\b/], ["title", /\btitle\b/], ["first_name", /\bfirst\b/], ["last_name", /\blast\b/]];
    norm.forEach(function (h, i) {
      if (out[i]) return;
      for (var k = 0; k < loose.length; k++) if (loose[k][1].test(h)) { take(i, loose[k][0]); if (out[i]) break; }
    });
    return out;
  };

  // one CSV row -> a plain record using the mapping
  L.rowToRecord = function (row, mapping) {
    var r = { custom: {}, tags: [] };
    mapping.forEach(function (key, i) {
      if (!key) return;
      var v = L.clean(row[i]);
      if (!v) return;
      if (key.indexOf("custom:") === 0) { r.custom[key.slice(7)] = v; return; }
      if (key === "tags") { r.tags = r.tags.concat(v.split(/[;,|]/).map(L.clean).filter(Boolean)); return; }
      if (key === "notes" && r.notes) { r.notes += "\n" + v; return; }
      if (!r[key]) r[key] = v;
    });
    if (r.email) r.email = r.email.replace(/^mailto:/i, "").toLowerCase();
    if (!r.full_name && (r.first_name || r.last_name)) r.full_name = L.clean((r.first_name || "") + " " + (r.last_name || ""));
    if (r.full_name && !r.first_name && !r.last_name) { var sp = L.splitName(r.full_name); r.first_name = sp.first; r.last_name = sp.last; }
    return r;
  };

  function unionTags(a, b) {
    var seen = {}, out = [];
    (a || []).concat(b || []).forEach(function (t) { t = L.clean(t); var k = t.toLowerCase(); if (t && !seen[k]) { seen[k] = true; out.push(t); } });
    return out;
  }
  L.unionTags = unionTags;

  // Fields an import may write, contact column <- record key. `identity` fields are
  // only filled when empty; others take a newer non-empty value. Nothing is ever
  // overwritten with an empty value.
  var CONTACT_FIELDS = [
    { col: "full_name", rec: "full_name", identity: true },
    { col: "first_name", rec: "first_name", identity: true },
    { col: "last_name", rec: "last_name", identity: true },
    { col: "work_email", rec: "email", identity: true },
    { col: "title", rec: "title" },
    { col: "direct_phone", rec: "phone" },
    { col: "mobile_phone", rec: "mobile" },
    { col: "linkedin_url", rec: "linkedin" },
    { col: "location", rec: "city" }
  ];
  var COMPANY_FIELDS = [
    { col: "domain", rec: "domain", identity: true },
    { col: "website", rec: "website", identity: true },
    { col: "industry", rec: "industry" },
    { col: "hq_location", rec: "city", identity: true }
  ];
  L.mergePatch = function (existing, incoming, fields) {
    var patch = {};
    fields.forEach(function (f) {
      var v = incoming[f.rec];
      if (L.isEmpty(v)) return;
      var cur = existing ? existing[f.col] : null;
      if (f.identity && !L.isEmpty(cur)) return;
      if (cur !== v) patch[f.col] = v;
    });
    return patch;
  };
  function mergeCustom(cur, inc) {
    var changed = false, out = Object.assign({}, cur || {});
    Object.keys(inc || {}).forEach(function (k) { if (!L.isEmpty(inc[k]) && out[k] !== inc[k]) { out[k] = inc[k]; changed = true; } });
    return changed ? out : null;
  }
  function mergeNotes(cur, inc) {
    if (L.isEmpty(inc)) return null;
    if (L.isEmpty(cur)) return inc;
    if (String(cur).indexOf(inc) >= 0) return null;
    return cur + "\n" + inc;
  }

  // Marketing consent for one person.  existing: current row or null for a new person.
  // consent: 'subscribed' (they agreed to marketing email) | 'none' (no sign-up).
  // Returns {patch, note}. Never touches someone who unsubscribed, complained or bounced.
  L.consentPatch = function (existing, consent, hasEmail, filename, nowIso) {
    var status = existing ? (existing.marketing_status || "none") : null;
    if (consent !== "subscribed") return { patch: {}, note: null };
    if (!hasEmail) return { patch: {}, note: "no email, so not subscribed" };
    if (status === "unsubscribed" || status === "complained") return { patch: {}, note: "kept unsubscribed (they opted out before)" };
    if (status === "bounced") return { patch: {}, note: "left as bounced (their email failed before)" };
    if (status === "subscribed") return { patch: {}, note: null };
    return { patch: { marketing_status: "subscribed", consent_source: "csv:" + String(filename || "import.csv").slice(0, 120), consent_at: nowIso }, note: null };
  };

  /* Build the import plan. Nothing is written here.
   *   records:  L.rowToRecord output
   *   existing: {companies:[{id,name,domain,website,industry,hq_location,owner_id,tags}],
   *              contacts:[{id,company_id,full_name,first_name,last_name,work_email,title,direct_phone,
   *                         mobile_phone,linkedin_url,location,notes,tags,custom,marketing_status,owner_id}]}
   *   opts:     {consent, filename, now, owner_id, addTags:[]}
   * Returns {items:[{row, rec, action:'new'|'update'|'skip'|'company', reasons:[], companyKey,
   *                  companyId, contactId, insert, patch}], newCompanies:{key:{...}},
   *          companyPatches:{id:patch}, counts}
   */
  L.planImport = function (records, existing, opts) {
    opts = opts || {};
    var now = opts.now || new Date().toISOString();
    var addTags = unionTags([], opts.addTags || []);
    var compByKey = {}, compByDomain = {}, contByEmail = {}, contByCoName = {};
    (existing.companies || []).forEach(function (c) {
      compByKey[L.nameKey(c.name)] = c;
      var d = L.normDomain(c.domain) || L.normDomain(c.website);
      if (d && !compByDomain[d]) compByDomain[d] = c;
    });
    (existing.contacts || []).forEach(function (p) {
      var ek = L.clean(p.work_email).toLowerCase();
      if (ek && !contByEmail[ek]) contByEmail[ek] = p;
      contByCoName[p.company_id + "|" + L.nameKey(p.full_name)] = p;
    });
    var newCompanies = {}, companyPatches = {}, seenEmail = {}, seenCoName = {}, items = [];
    var counts = { "new": 0, update: 0, skip: 0, company: 0, newCompanies: 0 };

    records.forEach(function (rec, idx) {
      var item = { row: idx + 2, rec: rec, action: "skip", reasons: [], companyKey: null, companyId: null, contactId: null, insert: null, patch: null };
      items.push(item);
      var email = rec.email || "";
      if (email && !L.validEmail(email)) { item.reasons.push("email \"" + email + "\" looked wrong, left out"); email = ""; }
      var hasPerson = !!(rec.full_name || email);
      var site = L.normDomain(rec.website);
      var compRec = { name: rec.company || "", domain: site, website: rec.website ? L.clean(rec.website) : "", industry: rec.industry || "", city: rec.city || "" };

      // ---- which company
      var company = null, ckey = L.nameKey(rec.company);
      if (ckey) {
        company = compByKey[ckey] || (site && compByDomain[site]) || null;
        if (!company && !newCompanies[ckey]) {
          newCompanies[ckey] = { key: ckey, name: L.clean(rec.company), domain: site || null, website: compRec.website || null,
            industry: rec.industry || null, hq_location: rec.city || null, firstRow: item.row };
          counts.newCompanies++;
        }
      } else {
        var ed = L.emailDomain(email);
        if (ed && compByDomain[ed]) company = compByDomain[ed];
      }
      if (company) { item.companyId = company.id; item.companyKey = L.nameKey(company.name); }
      else if (ckey) item.companyKey = ckey;

      if (!hasPerson) {
        if (!item.companyKey) { item.reasons.push(rec.full_name || rec.first_name ? "no company" : "row is empty"); counts.skip++; return; }
        item.action = "company";
        if (company) {
          var cp = L.mergePatch(company, compRec, COMPANY_FIELDS);
          if (Object.keys(cp).length) companyPatches[company.id] = Object.assign({}, cp, companyPatches[company.id] || {});
          else { item.action = "skip"; item.reasons.push("company already up to date"); counts.skip++; return; }
        }
        counts.company++;
        return;
      }
      if (!item.companyKey) {
        item.reasons.push("no company (add a Company column, or a work email that matches a company already in the CRM)");
        counts.skip++; return;
      }
      if (company) {
        var cp2 = L.mergePatch(company, compRec, COMPANY_FIELDS);
        if (Object.keys(cp2).length) companyPatches[company.id] = Object.assign({}, cp2, companyPatches[company.id] || {});
      }

      // ---- which person
      var fullName = rec.full_name || email;
      if (!rec.full_name) item.reasons.push("no name, so the email is used as the name");
      var nk = L.nameKey(fullName);
      var ek = email.toLowerCase();
      var dupName = item.companyKey + "|" + nk;
      if (ek && seenEmail[ek]) { item.reasons.push("same person as row " + seenEmail[ek]); counts.skip++; return; }
      if (seenCoName[dupName]) {
        item.reasons.push(ek ? "same name at the same company as row " + seenCoName[dupName] : "same person as row " + seenCoName[dupName]);
        counts.skip++; return;
      }
      if (ek) seenEmail[ek] = item.row;
      seenCoName[dupName] = item.row;

      var match = (ek && contByEmail[ek]) || (company && contByCoName[company.id + "|" + nk]) || null;
      var incoming = { full_name: fullName, first_name: rec.first_name || "", last_name: rec.last_name || "", email: email,
        title: rec.title || "", phone: rec.phone || "", mobile: rec.mobile || "", linkedin: rec.linkedin || "", city: rec.city || "" };
      var consent = L.consentPatch(match, opts.consent, !!email || !!(match && match.work_email), opts.filename, now);
      if (consent.note) item.reasons.push(consent.note);

      if (!match) {
        var ins = { full_name: fullName };
        CONTACT_FIELDS.forEach(function (f) { if (!L.isEmpty(incoming[f.rec])) ins[f.col] = incoming[f.rec]; });
        ins.tags = unionTags(rec.tags, addTags);
        if (Object.keys(rec.custom || {}).length) ins.custom = Object.assign({}, rec.custom);
        if (rec.notes) ins.notes = rec.notes;
        if (opts.owner_id) ins.owner_id = opts.owner_id;
        Object.assign(ins, consent.patch);
        item.insert = ins; item.action = "new"; counts["new"]++;
        return;
      }
      if (match.company_id !== item.companyId && company) item.reasons.push("matched by email; they stay at their current company");
      else if (match.company_id !== item.companyId) item.reasons.push("matched by email to someone already in the CRM");
      if (ek && match.work_email && L.clean(match.work_email).toLowerCase() !== ek) item.reasons.push("same name at this company; kept their email on file");
      var patch = L.mergePatch(match, incoming, CONTACT_FIELDS);
      var tags = unionTags(match.tags, unionTags(rec.tags, addTags));
      if (tags.length !== (match.tags || []).length) patch.tags = tags;
      var cu = mergeCustom(match.custom, rec.custom); if (cu) patch.custom = cu;
      var nt = mergeNotes(match.notes, rec.notes); if (nt != null) patch.notes = nt;
      if (!match.owner_id && opts.owner_id) patch.owner_id = opts.owner_id;
      Object.assign(patch, consent.patch);
      item.contactId = match.id;
      if (!Object.keys(patch).length) { item.reasons.push("already up to date"); counts.skip++; return; }
      item.patch = patch; item.action = "update"; counts.update++;
    });
    return { items: items, newCompanies: newCompanies, companyPatches: companyPatches, counts: counts };
  };

  // Renewal window from crm_settings.renewal_rules ([{min_sf, months}]): the biggest
  // rule the SF qualifies for. Unknown SF uses the smallest rule.
  L.renewalWindow = function (sf, monthsLeft, rules) {
    rules = (Array.isArray(rules) && rules.length ? rules : [{ min_sf: 20000, months: 36 }, { min_sf: 5000, months: 24 }, { min_sf: 0, months: 18 }])
      .slice().sort(function (a, b) { return (+b.min_sf || 0) - (+a.min_sf || 0); });
    var s = sf == null || sf === "" || !isFinite(+sf) ? null : +sf;
    var rule = s == null ? rules[rules.length - 1] : (rules.filter(function (r) { return s >= (+r.min_sf || 0); })[0] || rules[rules.length - 1]);
    var months = +rule.months;
    var size = (+rule.min_sf || 0) > 0 ? CRM_num(rule.min_sf) + "+ SF" : "under " + CRM_num(smallestAbove(rules, rule)) + " SF";
    if (monthsLeft == null) return { months: months, state: "unknown", label: "No lease date", rule: rule };
    if (monthsLeft < 0) return { months: months, state: "expired", label: "Lease date has passed", rule: rule };
    if (monthsLeft <= months) return { months: months, state: "in", label: "In the renewal window (" + months + " months out for " + size + ")", rule: rule };
    var until = monthsLeft - months;
    return { months: months, state: "before", label: "Enters the renewal window in " + until + " month" + (until === 1 ? "" : "s") + " (" + months + " months out for " + size + ")", rule: rule, until: until };
  };
  function smallestAbove(rules, rule) {
    var above = rules.filter(function (r) { return (+r.min_sf || 0) > (+rule.min_sf || 0); }).map(function (r) { return +r.min_sf; });
    return above.length ? Math.min.apply(null, above) : 0;
  }
  function CRM_num(n) { return (+n).toLocaleString("en-US"); }

  L.monthsLabel = function (m) {
    if (m == null) return "";
    if (m < 0) return "ended";
    if (m === 0) return "this month";
    return m + " mo left";
  };

  // What crm-enrich may write: only empty fields.
  L.emptyOnly = function (current, found) {
    var out = {};
    Object.keys(found || {}).forEach(function (k) { if (!L.isEmpty(found[k]) && L.isEmpty(current && current[k])) out[k] = found[k]; });
    return out;
  };

  root.CRMRecordsLogic = L;
  if (typeof module !== "undefined" && module.exports) module.exports = L;
  if (typeof window === "undefined" || !window.CRM) return;

  /* ================================================================ browser UI */
  var CRM = window.CRM;
  var E = CRM.esc;

  var TYPE_LABEL = { tenant: "Tenant", landlord: "Landlord", partner: "Referral partner", other: "Other" };
  var STATUS_LABEL = { prospect: "Prospect", active_client: "Client", past_client: "Past client", nurture: "Nurture", do_not_contact: "Do not contact" };
  var STATUS_TONE = { prospect: "blue", active_client: "green", past_client: "", nurture: "amber", do_not_contact: "red" };
  var PARTNER_LABEL = { broker: "Broker", lawyer: "Lawyer", cpa: "CPA", lender: "Lender", vc: "VC / investor", vendor: "Vendor", other: "Other" };
  var ROLE_LABEL = { decision_maker: "Decision maker", influencer: "Influencer", champion: "Champion", gatekeeper: "Gatekeeper", referral_source: "Referral source", other: "Other" };
  var MKT_LABEL = { none: "No sign-up", subscribed: "Subscribed", unsubscribed: "Unsubscribed", bounced: "Bounced", complained: "Marked as spam" };
  var MKT_TONE = { none: "", subscribed: "green", unsubscribed: "red", bounced: "amber", complained: "red" };
  var SEQ_LABEL = { active: "In sequence", paused: "Paused", responded: "Replied", meeting: "Meeting", client: "Client", complete: "Finished", stopped: "Stopped" };
  var SEQ_TONE = { active: "blue", paused: "amber", responded: "green", meeting: "green", client: "green", complete: "", stopped: "" };
  var OUTREACH_LABEL = { not_started: "Not started", in_program: "In outreach", responded: "Responded", meeting: "Meeting", client: "Client", program_complete: "Outreach finished", stopped: "Stopped" };
  var DEAL_STAGE = { needs: "Needs", touring: "Touring", evaluating: "Evaluating", proposals: "Proposals", negotiation: "Negotiation", executed: "Executed", dead: "Dead" };
  var CLASS_LABEL = { direct_tenant: "Direct tenant", coworking_member: "Coworking member", not_at_building: "Not at this building", unclear: "Not verified" };
  var REL_OUT = { referred_by: "Referred by", reports_to: "Reports to", works_with: "Works with", knows: "Knows", former_employer: "Used to work at", advisor: "Advisor to", other: "Connected to" };
  var REL_IN = { referred_by: "Referred", reports_to: "Manages", works_with: "Works with", knows: "Knows", former_employer: "Former employee", advisor: "Advised by", other: "Connected to" };
  var TOUCH_ICON = { mail: "✉", call: "☎", email: "@", linkedin: "in", meeting: "◷", note: "✎", stage: "→", task: "✓", campaign: "◆", form: "▤", system: "•" };
  var TOUCH_LABEL = { mail: "Letter", call: "Call", email: "Email", linkedin: "LinkedIn", meeting: "Meeting", note: "Note", stage: "Stage change", task: "Task", campaign: "Campaign", form: "Form", system: "Update" };

  function opts(map, sel, blank) {
    var h = blank != null ? '<option value="">' + E(blank) + "</option>" : "";
    Object.keys(map).forEach(function (k) { h += '<option value="' + k + '"' + (k === sel ? " selected" : "") + ">" + E(map[k]) + "</option>"; });
    return h;
  }
  function canEnroll(ownerId) { return CRM.isAdmin() || (CRM.me && ownerId === CRM.me.id); }
  function patStr(s) { return "%" + String(s || "").replace(/[%_,()*\\]/g, " ").trim() + "%"; }
  function nowIso() { return new Date().toISOString(); }
  function friendly(e) {
    var m = (e && e.message) || String(e || "");
    if (/duplicate key|unique/i.test(m)) return "That already exists.";
    if (/permission|row-level|policy/i.test(m)) return "You don't have access to change that.";
    return m;
  }
  function fail(e) { console.error(e); CRM.toast(friendly(e), "err"); }

  // every row of a query, 1,000 at a time. build() must return a fresh query each call.
  function fetchAll(build, cap) {
    var out = [];
    cap = cap || 20000;
    function page(from) {
      return CRM.q(build().range(from, from + 999)).then(function (rows) {
        rows = rows || [];
        out = out.concat(rows);
        if (rows.length === 1000 && out.length < cap) return page(from + 1000);
        return out;
      });
    }
    return page(0);
  }
  // run fn over items with at most n at once
  function pool(items, n, fn) {
    var i = 0, results = [];
    function next() {
      if (i >= items.length) return Promise.resolve();
      var k = i++;
      return Promise.resolve(fn(items[k], k)).then(function (r) { results[k] = r; }, function (e) { results[k] = { error: e }; }).then(next);
    }
    var workers = []; for (var w = 0; w < Math.min(n, items.length); w++) workers.push(next());
    return Promise.all(workers).then(function () { return results; });
  }

  /* ---------------- styles (once) ---------------- */
  function injectCss() {
    if (document.getElementById("rcCss")) return;
    var s = document.createElement("style");
    s.id = "rcCss";
    s.textContent = [
      ".rc-bulk{position:sticky;top:0;z-index:20;display:flex;gap:8px;flex-wrap:wrap;align-items:center;background:var(--ink);color:#fff;border-radius:12px;padding:8px 12px;margin-bottom:12px}",
      ".rc-bulk select,.rc-bulk input{width:auto!important;min-width:120px;padding:6px 8px!important}",
      ".rc-bulk .crm-btn{padding:6px 10px}",
      ".rc-bulk .n{font:700 13px Hanken Grotesk;margin-right:4px}",
      ".rc-ai{background:var(--accent-soft,#F5EFE3);border-radius:8px;padding:6px 9px;margin-top:4px}",
      ".rc-tbl td.rc-cb,.rc-tbl th.rc-cb{width:34px;padding-right:0}",
      ".rc-tbl input[type=checkbox]{width:18px;height:18px}",
      ".rc-tbl a.rc-nm{font-weight:700;color:var(--ink);text-decoration:none}",
      ".rc-tbl a.rc-nm:hover{color:var(--accent)}",
      ".rc-count{font-size:12.5px;color:var(--ink-faint);margin:0 0 8px}",
      ".rc-more{text-align:center;padding:14px}",
      ".rc-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}",
      ".rc-chip{display:inline-flex;align-items:center;gap:4px;font:600 12px Hanken Grotesk;background:#EEF0F3;border-radius:999px;padding:3px 4px 3px 10px}",
      ".rc-chip button{border:0;background:none;cursor:pointer;font-size:15px;line-height:1;color:var(--ink-faint);padding:0 5px}",
      ".rc-chip-add{font:500 12.5px Hanken Grotesk!important;width:110px!important;padding:4px 8px!important;border-radius:999px!important}",
      ".rc-headctl{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:10px 0 4px}",
      ".rc-headctl label{font:600 11px Hanken Grotesk;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-faint);display:flex;align-items:center;gap:6px}",
      ".rc-headctl select{width:auto!important;padding:6px 8px!important}",
      ".rc-row{display:flex;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid var(--line);font-size:13px}",
      ".rc-row:last-child{border-bottom:0}",
      ".rc-row>div:first-child{min-width:0;flex:1 1 auto;overflow-wrap:anywhere}",
      ".crm-cols>*{min-width:0}",
      ".rc-row .t{font-weight:700}",
      ".rc-row .s{font-size:12px;color:var(--ink-faint)}",
      ".rc-row .r{text-align:right;flex:none;display:flex;flex-direction:column;align-items:flex-end;gap:4px}",
      ".rc-task{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-bottom:1px solid var(--line);font-size:13px}",
      ".rc-task:last-child{border-bottom:0}",
      ".rc-task input{width:18px;height:18px;margin-top:1px;flex:none}",
      ".rc-overdue{color:#B42318;font-weight:600}",
      ".rc-composer{border:1px solid var(--line);border-radius:12px;background:var(--paper);padding:10px;margin-bottom:10px}",
      ".rc-composer .crm-seg{margin-bottom:8px;max-width:100%;overflow-x:auto}",
      ".rc-composer textarea{min-height:64px!important}",
      ".rc-composer .rc-cf{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}",
      ".rc-composer .rc-cf select,.rc-composer .rc-cf input{width:auto!important;flex:1 1 160px}",
      ".rc-email{margin-top:6px;border:1px solid var(--line);border-radius:10px;background:var(--paper);padding:10px;font-size:12.5px;white-space:pre-wrap;max-height:420px;overflow:auto}",
      ".rc-dir{font:600 10.5px Hanken Grotesk;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-faint);margin-left:6px}",
      ".rc-ta{position:relative}",
      ".rc-ta-res{position:absolute;left:0;right:0;top:calc(100% + 4px);background:var(--paper);border:1px solid var(--line-2);border-radius:10px;box-shadow:0 8px 24px rgba(20,23,28,.12);z-index:30;max-height:260px;overflow:auto;display:none}",
      ".rc-ta-res.show{display:block}",
      ".rc-ta-res button{display:block;width:100%;text-align:left;border:0;background:none;padding:9px 11px;font:500 13px Hanken Grotesk;cursor:pointer;color:var(--ink)}",
      ".rc-ta-res button:hover{background:var(--paper-2)}",
      ".rc-ta-res button span{display:block;font-size:11.5px;color:var(--ink-faint)}",
      ".rc-picked{display:flex;justify-content:space-between;align-items:center;border:1px solid var(--line-2);border-radius:8px;padding:8px 10px;font-size:13.5px;background:var(--paper-2)}",
      ".rc-prog{height:10px;border-radius:99px;background:#EEF0F3;overflow:hidden;margin:10px 0}",
      ".rc-prog i{display:block;height:100%;background:var(--accent);width:0;transition:width .2s}",
      ".rc-map td{vertical-align:middle}",
      ".rc-map select{min-width:170px}",
      ".rc-kv2{display:grid;grid-template-columns:110px 1fr;gap:7px 12px;font-size:13px;align-items:center}",
      ".rc-kv2 .k{color:var(--ink-faint)}",
      ".rc-kv2 a{color:var(--accent);text-decoration:none;word-break:break-all}",
      ".rc-note{font-size:12.5px;color:var(--ink-faint);margin:6px 0 0}",
      ".rc-drop{border:2px dashed var(--line-2);border-radius:14px;padding:28px;text-align:center;background:var(--paper-2)}",
      ".rc-drop.on{border-color:var(--accent);background:#F3F6FE}",
      "@media(max-width:760px){",
      " .rc-tbl thead{display:none}",
      " .rc-tbl,.rc-tbl tbody{display:block}",
      " .rc-tbl tr{display:block;border-bottom:1px solid var(--line);padding:8px 4px;position:relative}",
      " .rc-tbl td{display:flex;justify-content:space-between;gap:12px;border:0!important;padding:4px 10px!important;text-align:right}",
      " .rc-tbl td::before{content:attr(data-l);font:600 11px Hanken Grotesk;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-faint);text-align:left;flex:none}",
      " .rc-tbl td.rc-first{display:block;text-align:left;padding-left:44px!important}",
      " .rc-tbl td.rc-first::before{content:none}",
      " .rc-tbl td.rc-cb{position:absolute;left:4px;top:10px;width:auto}",
      " .rc-tbl td.rc-cb::before{content:none}",
      " .rc-tbl .sub{display:block}",
      " .rc-bulk{top:0;border-radius:10px}",
      " .crm-filters select,.crm-filters input{flex:1 1 140px}",
      " .crm-btn{padding:10px 14px}",
      " .rc-row{flex-wrap:wrap}",
      " .rc-row .r{flex-direction:row;flex-wrap:wrap;align-items:center;justify-content:flex-start;text-align:left;width:100%}",
      " .rc-headctl label{flex:1 1 100%}",
      " .rc-headctl select{flex:1}",
      "}"
    ].join("\n");
    document.head.appendChild(s);
  }

  /* ---------------- shared bits ---------------- */
  function typeBadges(r) {
    var h = CRM.badge(TYPE_LABEL[r.role] || r.role || "—", r.role === "partner" ? "dark" : "");
    if (r.role === "partner" && r.partner_type) h += " " + CRM.badge(PARTNER_LABEL[r.partner_type] || r.partner_type);
    if (r.status) h += " " + CRM.badge(STATUS_LABEL[r.status] || r.status, STATUS_TONE[r.status]);
    return h;
  }
  function seqBadge(status) { return status ? CRM.badge(SEQ_LABEL[status] || status, SEQ_TONE[status]) : '<span class="crm-faint">—</span>'; }
  function mktBadge(status) { return CRM.badge(MKT_LABEL[status || "none"] || status, MKT_TONE[status || "none"]); }

  // tag chips with remove + add. onSave(newTags) -> Promise
  function tagEditor(el, tags, onSave) {
    tags = (tags || []).slice();
    function draw() {
      el.innerHTML = '<div class="rc-chips">' + tags.map(function (t, i) {
        return '<span class="rc-chip">' + E(t) + '<button data-i="' + i + '" title="Remove tag" aria-label="Remove tag ' + E(t) + '">&times;</button></span>';
      }).join("") + '<input class="rc-chip-add" type="text" placeholder="+ Add tag" aria-label="Add a tag"></div>';
      el.querySelectorAll("button[data-i]").forEach(function (b) {
        b.onclick = function () { var next = tags.slice(); next.splice(+b.getAttribute("data-i"), 1); save(next); };
      });
      var inp = el.querySelector("input");
      inp.onkeydown = function (e) {
        if (e.key !== "Enter") return;
        e.preventDefault();
        var v = L.clean(inp.value); if (!v) return;
        save(L.unionTags(tags, v.split(",")));
      };
    }
    function save(next) {
      Promise.resolve(onSave(next)).then(function () { tags = next; draw(); }, fail);
    }
    draw();
  }

  // a company picker: typeahead over companies + "create new". Returns {get() -> {id}|{newName}|null}
  function companyPicker(el, prefill) {
    var state = prefill && prefill.id ? { id: prefill.id, name: prefill.name || "" } : null;
    function draw() {
      if (state) {
        el.innerHTML = '<div class="rc-picked"><span>' + (state.id ? "" : "New company: ") + "<b>" + E(state.id ? state.name : state.newName) + '</b></span><button type="button" class="crm-btn sm ghost">Change</button></div>';
        el.querySelector("button").onclick = function () { state = null; draw(); var i = el.querySelector("input"); if (i) i.focus(); };
        return;
      }
      el.innerHTML = '<div class="rc-ta"><input type="text" placeholder="Type a company name" autocomplete="off"><div class="rc-ta-res"></div></div>';
      var inp = el.querySelector("input"), res = el.querySelector(".rc-ta-res");
      var run = CRM.debounce(function () {
        var s = L.clean(inp.value);
        if (s.length < 1) { res.classList.remove("show"); return; }
        CRM.q(CRM.sb.from("prospect_companies").select("id,name,role,industry").ilike("name", patStr(s)).order("name").limit(8)).then(function (rows) {
          var exact = rows.some(function (r) { return L.nameKey(r.name) === L.nameKey(s); });
          res.innerHTML = rows.map(function (r, i) {
            return '<button type="button" data-i="' + i + '">' + E(r.name) + "<span>" + E(TYPE_LABEL[r.role] || "") + (r.industry ? " · " + E(r.industry) : "") + "</span></button>";
          }).join("") + (exact ? "" : '<button type="button" data-new="1">+ Create new company “' + E(s) + "”</button>");
          res.classList.add("show");
          res.querySelectorAll("button").forEach(function (b) {
            b.onclick = function () {
              if (b.getAttribute("data-new")) state = { newName: s };
              else { var r = rows[+b.getAttribute("data-i")]; state = { id: r.id, name: r.name }; }
              draw();
            };
          });
        }).catch(function () { res.classList.remove("show"); });
      }, 200);
      inp.addEventListener("input", run);
    }
    draw();
    return { get: function () { return state; } };
  }

  // a person picker (typeahead over people). Returns {get() -> {id,name}|null}
  function personPicker(el, excludeId) {
    var state = null;
    function draw() {
      if (state) {
        el.innerHTML = '<div class="rc-picked"><b>' + E(state.name) + '</b><button type="button" class="crm-btn sm ghost">Change</button></div>';
        el.querySelector("button").onclick = function () { state = null; draw(); };
        return;
      }
      el.innerHTML = '<div class="rc-ta"><input type="text" placeholder="Type a name or email" autocomplete="off"><div class="rc-ta-res"></div></div>';
      var inp = el.querySelector("input"), res = el.querySelector(".rc-ta-res");
      inp.addEventListener("input", CRM.debounce(function () {
        var s = L.clean(inp.value);
        if (s.length < 2) { res.classList.remove("show"); return; }
        var p = patStr(s);
        CRM.q(CRM.sb.from("crm_contact_list").select("id,full_name,title,company_name").or("full_name.ilike." + p + ",work_email.ilike." + p).limit(8)).then(function (rows) {
          rows = rows.filter(function (r) { return r.id !== excludeId; });
          res.innerHTML = rows.length ? rows.map(function (r, i) { return '<button type="button" data-i="' + i + '">' + E(r.full_name) + "<span>" + E([r.title, r.company_name].filter(Boolean).join(" · ")) + "</span></button>"; }).join("") : '<button type="button" disabled>No matches</button>';
          res.classList.add("show");
          res.querySelectorAll("button[data-i]").forEach(function (b) { b.onclick = function () { var r = rows[+b.getAttribute("data-i")]; state = { id: r.id, name: r.full_name }; draw(); }; });
        }).catch(function () { res.classList.remove("show"); });
      }, 200));
    }
    draw();
    return { get: function () { return state; } };
  }

  function customInput(f, val) {
    var name = 'data-ck="' + E(f.key) + '"';
    var v = val == null ? "" : val;
    if (f.field_type === "boolean") return '<label class="crm-check"><input type="checkbox" ' + name + (v === true || v === "true" ? " checked" : "") + "> " + E(f.label) + "</label>";
    var h = '<div class="crm-field"><label>' + E(f.label) + "</label>";
    if (f.field_type === "select") {
      var options = Array.isArray(f.options) ? f.options : [];
      h += "<select " + name + '><option value=""></option>' + options.map(function (o) {
        var ov = typeof o === "object" && o ? (o.value != null ? o.value : o.label) : o;
        var ol = typeof o === "object" && o ? (o.label != null ? o.label : o.value) : o;
        return '<option value="' + E(ov) + '"' + (String(ov) === String(v) ? " selected" : "") + ">" + E(ol) + "</option>";
      }).join("") + "</select>";
    } else {
      var type = { number: "number", date: "date", url: "url" }[f.field_type] || "text";
      h += '<input type="' + type + '" ' + name + ' value="' + E(v) + '"' + (type === "number" ? ' step="any"' : "") + ">";
      if (f.field_type === "url" && v && CRM.safeUrl(v) !== "#") h += '<a class="rc-note" href="' + E(CRM.safeUrl(v)) + '" target="_blank" rel="noopener">Open link</a>';
    }
    return h + "</div>";
  }
  // custom fields card body; save(customObject) -> Promise
  function renderCustom(el, entity, current, save) {
    CRM.q(CRM.sb.from("crm_custom_fields").select("*").eq("entity", entity).order("sort_order").order("label")).then(function (fields) {
      if (!fields.length) {
        el.innerHTML = '<p class="crm-faint">No custom fields yet.' + (CRM.isAdmin() ? " Add them in Settings." : " An admin can add them in Settings.") + "</p>";
        return;
      }
      var cur = Object.assign({}, current || {});
      el.innerHTML = fields.map(function (f) { return customInput(f, cur[f.key]); }).join("");
      el.querySelectorAll("[data-ck]").forEach(function (inp) {
        inp.addEventListener("change", function () {
          var k = inp.getAttribute("data-ck"), f = fields.filter(function (x) { return x.key === k; })[0];
          var v = inp.type === "checkbox" ? inp.checked : inp.value;
          if (f && f.field_type === "number" && v !== "") v = +v;
          var next = Object.assign({}, cur);
          if (v === "" || v == null) delete next[k]; else next[k] = v;
          save(next).then(function () { cur = next; CRM.toast("Saved"); }, fail);
        });
      });
    }).catch(function () { el.innerHTML = '<p class="crm-faint">Custom fields aren\'t available.</p>'; });
  }

  /* ================================================================ list screens */
  // A selectable, sortable list that renders 100 rows at a time.
  function bigList(el, cfg) {
    var st = cfg.state;
    st.shown = st.shown || 100;
    var rows = cfg.rows, observer = null;
    function sorted() {
      var c = cfg.cols.filter(function (x) { return x.key === st.sort.key; })[0];
      var f = (c && c.sort) || function (r) { return r[st.sort.key]; };
      return rows.slice().sort(function (a, b) {
        var x = f(a), y = f(b);
        if (x == null || x === "") return (y == null || y === "") ? 0 : 1;
        if (y == null || y === "") return -1;
        if (typeof x === "string") return x.localeCompare(y, "en", { sensitivity: "base" }) * st.sort.dir;
        return (x < y ? -1 : x > y ? 1 : 0) * st.sort.dir;
      });
    }
    function draw() {
      if (observer) { observer.disconnect(); observer = null; }
      var data = sorted();
      var nSel = Object.keys(st.sel).length;
      if (!data.length) { el.innerHTML = cfg.empty; return; }
      var page = data.slice(0, st.shown);
      var allOn = data.every(function (r) { return st.sel[r.id]; });
      el.innerHTML = '<p class="rc-count">' + CRM.num(data.length) + " " + cfg.nouns[data.length === 1 ? 0 : 1] + (nSel ? " · " + nSel + " selected" : "") + "</p>" +
        '<div class="crm-tblwrap"><table class="crm-tbl rc-tbl"><thead><tr><th class="rc-cb"><input type="checkbox" class="rc-all" title="Select all ' + data.length + '"' + (allOn ? " checked" : "") + "></th>" +
        cfg.cols.map(function (c) {
          return '<th data-k="' + c.key + '" class="' + (c.cls || "") + (st.sort.key === c.key ? " sorted" : "") + '">' + E(c.label) + (st.sort.key === c.key ? (st.sort.dir > 0 ? " ↑" : " ↓") : "") + "</th>";
        }).join("") + "</tr></thead><tbody>" +
        page.map(function (r) {
          return '<tr class="click" data-id="' + r.id + '"><td class="rc-cb"><input type="checkbox" data-id="' + r.id + '"' + (st.sel[r.id] ? " checked" : "") + ' aria-label="Select"></td>' +
            cfg.cols.map(function (c, i) { return '<td data-l="' + E(c.label) + '" class="' + (c.cls || "") + (i === 0 ? " rc-first" : "") + '">' + c.render(r) + "</td>"; }).join("") + "</tr>";
        }).join("") + "</tbody></table></div>" +
        (data.length > page.length ? '<div class="rc-more"><button class="crm-btn">Show more (' + CRM.num(data.length - page.length) + " left)</button></div>" : "");
      el.querySelectorAll("th[data-k]").forEach(function (th) {
        th.onclick = function () { var k = th.getAttribute("data-k"); if (st.sort.key === k) st.sort.dir = -st.sort.dir; else { st.sort.key = k; st.sort.dir = 1; } draw(); if (cfg.onSort) cfg.onSort(); };
      });
      el.querySelector(".rc-all").onchange = function (e) {
        if (e.target.checked) data.forEach(function (r) { st.sel[r.id] = true; }); else st.sel = {};
        draw(); cfg.onSelect();
      };
      el.querySelectorAll("tbody input[type=checkbox]").forEach(function (cb) {
        cb.onchange = function () { var id = cb.getAttribute("data-id"); if (cb.checked) st.sel[id] = true; else delete st.sel[id]; cfg.onSelect(); var n = el.querySelector(".rc-count"); if (n) n.textContent = CRM.num(data.length) + " " + cfg.nouns[data.length === 1 ? 0 : 1] + (Object.keys(st.sel).length ? " · " + Object.keys(st.sel).length + " selected" : ""); };
      });
      el.querySelectorAll("tbody tr").forEach(function (tr) {
        tr.onclick = function (e) { if (e.target.closest("a,button,input,select,label,td.rc-cb")) return; CRM.go(cfg.href(tr.getAttribute("data-id"))); };
      });
      var more = el.querySelector(".rc-more button");
      if (more) {
        more.onclick = function () { st.shown += 200; draw(); };
        if (window.IntersectionObserver) {
          observer = new IntersectionObserver(function (en) { if (en[0].isIntersecting && document.body.contains(more)) { st.shown += 200; draw(); } }, { rootMargin: "300px" });
          observer.observe(more);
        }
      }
    }
    draw();
    return { redraw: function (newRows) { if (newRows) rows = newRows; draw(); } };
  }

  function bulkBar(el, st, actions, onDone) {
    var ids = Object.keys(st.sel);
    if (!ids.length) { el.innerHTML = ""; el.style.display = "none"; return; }
    el.style.display = "flex";
    el.innerHTML = '<span class="n">' + ids.length + " selected</span>" + actions.map(function (a, i) { return a.html ? a.html.replace("{i}", i) : '<button class="crm-btn sm" data-a="' + i + '">' + E(a.label) + "</button>"; }).join("") +
      '<button class="crm-btn sm ghost" data-clear="1" style="color:#fff">Clear</button>';
    el.querySelector("[data-clear]").onclick = function () { st.sel = {}; onDone(false); };
    actions.forEach(function (a, i) {
      var b = el.querySelector('[data-a="' + i + '"]');
      if (b) b.onclick = function () {
        b.disabled = true;
        // the button always comes back, even when an action throws before it returns a promise
        var p;
        try { p = Promise.resolve(a.run(Object.keys(st.sel), el)); }
        catch (e) { p = Promise.reject(e); }
        finally { if (!p) b.disabled = false; }
        p.then(function (changed) { b.disabled = false; if (changed !== false) onDone(true); }, function (e) { b.disabled = false; fail(e); });
      };
    });
  }

  // shared bulk: owner + tag. table = prospect_companies | prospect_contacts
  function bulkOwner(table, rowsById, label) {
    return {
      html: '<select class="rc-bo" aria-label="Owner"><option value="">Assign owner…</option>' + CRM.ownerOptions(null) + '</select><button class="crm-btn sm" data-a="{i}">Assign</button>',
      run: function (ids, bar) {
        var owner = bar.querySelector(".rc-bo").value;
        if (!owner) { CRM.toast("Pick an owner first.", "err"); return false; }
        return pool(L.chunk(ids, 150), 3, function (part) { return CRM.q(CRM.sb.from(table).update({ owner_id: owner }).in("id", part)); }).then(function (res) {
          var bad = res.filter(function (r) { return r && r.error; }).length;
          ids.forEach(function (id) { if (rowsById[id]) rowsById[id].owner_id = owner; });
          CRM.toast(bad ? "Some " + label + " couldn't be updated." : "Owner set for " + ids.length + " " + label + ".", bad ? "err" : "");
        });
      }
    };
  }
  function bulkTag(table, rowsById, label) {
    return {
      html: '<input type="text" class="rc-bt" placeholder="Tag" aria-label="Tag to add"><button class="crm-btn sm" data-a="{i}">Add tag</button>',
      run: function (ids, bar) {
        var tag = L.clean(bar.querySelector(".rc-bt").value);
        if (!tag) { CRM.toast("Type a tag first.", "err"); return false; }
        return pool(ids, 8, function (id) {
          var r = rowsById[id]; var cur = (r && r.tags) || [];
          if (cur.some(function (t) { return t.toLowerCase() === tag.toLowerCase(); })) return null;
          var next = cur.concat([tag]);
          return CRM.q(CRM.sb.from(table).update({ tags: next }).eq("id", id)).then(function () { if (r) r.tags = next; });
        }).then(function (res) {
          var bad = res.filter(function (r) { return r && r.error; }).length;
          CRM.toast(bad ? bad + " " + label + " couldn't be tagged." : "Tagged " + ids.length + " " + label + ".", bad ? "err" : "");
        });
      }
    };
  }

  /* ---------------- Companies ---------------- */
  var coState = { f: { type: "", status: "", partner: "", owner: "", lease: "", tag: "", news: false, q: "" }, sort: { key: "name", dir: 1 }, sel: {}, shown: 100 };

  function companySpace(r) {
    if (!r.building_address) return '<span class="crm-faint">—</span>';
    return E(r.building_address) + (r.suite ? " · Ste " + E(r.suite) : "") + (r.sf ? '<span class="sub">' + CRM.num(r.sf) + " SF</span>" : "");
  }
  var COMPANY_COLS = [
    { key: "name", label: "Company", render: function (r) { return '<a class="rc-nm" href="#company/' + r.id + '">' + E(r.name) + "</a>" + (r.industry ? '<span class="sub">' + E(r.industry) + "</span>" : "") + (r.new_signals > 0 ? ' <span class="crm-badge amber">News</span>' : ""); }, sort: function (r) { return (r.name || "").toLowerCase(); } },
    { key: "type", label: "Type", render: typeBadges, sort: function (r) { return (r.role || "") + (r.status || ""); } },
    { key: "space", label: "Space", render: companySpace, sort: function (r) { return r.sf == null ? null : +r.sf; } },
    { key: "lease", label: "Lease end", render: function (r) { if (!r.lease_expiration) return '<span class="crm-faint">—</span>'; var m = CRM.monthsUntil(r.lease_expiration); return CRM.fmtDate(r.lease_expiration) + '<span class="sub">' + L.monthsLabel(m) + "</span>"; }, sort: function (r) { return r.lease_expiration || null; } },
    { key: "people", label: "People", cls: "num", render: function (r) { return CRM.num(r.people || 0); }, sort: function (r) { return +r.people || 0; } },
    { key: "tasks", label: "Open tasks", cls: "num", render: function (r) { return r.open_tasks ? CRM.num(r.open_tasks) + (CRM.isOverdue(r.next_task_due) ? ' <span class="rc-overdue">!</span>' : "") : "0"; }, sort: function (r) { return +r.open_tasks || 0; } },
    { key: "owner", label: "Owner", render: function (r) { return E(CRM.teamName(r.owner_id)); }, sort: function (r) { return CRM.teamName(r.owner_id); } },
    { key: "last", label: "Last activity", render: function (r) { return E(CRM.ago(r.last_activity_at)); }, sort: function (r) { return r.last_activity_at ? -new Date(r.last_activity_at).getTime() : null; } }
  ];

  function renderCompanies(el) {
    injectCss();
    var st = coState, f = st.f;
    st.sel = {};
    el.innerHTML = '<div class="crm-head"><div><h1>Companies</h1><div class="sub">Tenants, landlords and referral partners</div></div>' +
      '<div class="crm-actions"><a class="crm-btn" href="#import">Import</a><button class="crm-btn primary" id="rcNewCo">New company</button></div></div>' +
      '<div class="crm-filters" id="rcCoF">' +
      '<input type="search" name="q" placeholder="Search name, industry, building" value="' + E(f.q) + '">' +
      '<select name="type"><option value="">All types</option>' + opts(TYPE_LABEL, f.type) + "</select>" +
      '<select name="status"><option value="">Any status</option>' + opts(STATUS_LABEL, f.status) + "</select>" +
      '<select name="partner"' + (f.type === "partner" ? "" : ' style="display:none"') + '><option value="">Any partner type</option>' + opts(PARTNER_LABEL, f.partner) + "</select>" +
      '<select name="owner">' + CRM.ownerOptions(f.owner, true) + "</select>" +
      '<select name="lease"><option value="">Any lease end</option>' + [6, 12, 18, 24, 36].map(function (m) { return '<option value="' + m + '"' + (String(m) === f.lease ? " selected" : "") + ">Lease ends within " + m + " months</option>"; }).join("") + "</select>" +
      '<select name="tag"><option value="">Any tag</option></select>' +
      '<label class="crm-check" style="margin:0"><input type="checkbox" name="news"' + (f.news ? " checked" : "") + "> Has new news</label>" +
      '<select name="sort" aria-label="Sort by">' + COMPANY_COLS.map(function (c) { return '<option value="' + c.key + '"' + (st.sort.key === c.key ? " selected" : "") + ">Sort: " + E(c.label) + "</option>"; }).join("") + "</select>" +
      "</div><div class=\"rc-bulk\" id=\"rcCoBulk\" style=\"display:none\"></div><div id=\"rcCoList\"><div class=\"crm-loading\">Loading companies…</div></div>";
    el.querySelector("#rcNewCo").onclick = function () { CRM.openNewCompany({}).then(function (c) { if (c) CRM.go("company/" + c.id); }); };

    return fetchAll(function () { return CRM.sb.from("crm_company_list").select("*").order("name"); }).then(function (all) {
      var byId = {}; all.forEach(function (r) { byId[r.id] = r; });
      var tagSet = {}; all.forEach(function (r) { (r.tags || []).forEach(function (t) { tagSet[t] = true; }); });
      var tagSel = el.querySelector('[name="tag"]');
      tagSel.innerHTML += Object.keys(tagSet).sort().map(function (t) { return '<option' + (t === f.tag ? " selected" : "") + ">" + E(t) + "</option>"; }).join("");
      var listEl = el.querySelector("#rcCoList"), bulkEl = el.querySelector("#rcCoBulk");
      function filtered() {
        var q = f.q.toLowerCase().trim(), lease = f.lease ? +f.lease : null;
        return all.filter(function (r) {
          if (f.type && r.role !== f.type) return false;
          if (f.status && r.status !== f.status) return false;
          if (f.type === "partner" && f.partner && r.partner_type !== f.partner) return false;
          if (f.owner && r.owner_id !== f.owner) return false;
          if (f.tag && (r.tags || []).indexOf(f.tag) < 0) return false;
          if (f.news && !(r.new_signals > 0)) return false;
          if (lease != null) { var m = CRM.monthsUntil(r.lease_expiration); if (m == null || m < 0 || m > lease) return false; }
          if (q && [r.name, r.industry, r.building_address, r.domain].join(" ").toLowerCase().indexOf(q) < 0) return false;
          return true;
        });
      }
      var list;
      function actions() {
        var a = [bulkOwner("prospect_companies", byId, "companies"), bulkTag("prospect_companies", byId, "companies")];
        if (typeof CRM.addToList === "function") a.push({ label: "Add to list", run: function (ids) {
          // lists hold people: add everyone at the chosen companies
          var parts = []; for (var i = 0; i < ids.length; i += 200) parts.push(ids.slice(i, i + 200));
          return Promise.all(parts.map(function (part) { return CRM.q(CRM.sb.from("prospect_contacts").select("id").in("company_id", part).limit(5000)); })).then(function (r) {
            var cids = [].concat.apply([], r.map(function (rows) { return (rows || []).map(function (x) { return x.id; }); }));
            if (!cids.length) { CRM.toast("Those companies have no people yet.", "err"); return false; }
            return Promise.resolve(CRM.addToList(cids)).then(function () { return false; });
          });
        } });
        return a;
      }
      function onSelect() { bulkBar(bulkEl, st, actions(), function (changed) { if (changed) st.sel = {}; list.redraw(filtered()); onSelect(); }); }
      list = bigList(listEl, {
        state: st, rows: filtered(), cols: COMPANY_COLS, nouns: ["company", "companies"], href: function (id) { return "company/" + id; }, onSelect: onSelect,
        onSort: function () { el.querySelector('[name="sort"]').value = st.sort.key; },
        empty: all.length ? CRM.empty("No companies match these filters.") : CRM.empty("No companies yet.", '<button class="crm-btn primary rc-empty-new">Add a company</button> <a class="crm-btn" href="#import">Import a spreadsheet</a>')
      });
      listEl.addEventListener("click", function (e) { if (e.target.closest(".rc-empty-new")) el.querySelector("#rcNewCo").click(); });
      var fEl = el.querySelector("#rcCoF");
      function onFilter() {
        var d = CRM.formData(fEl);
        f.q = d.q || ""; f.type = d.type || ""; f.status = d.status || ""; f.partner = d.partner || ""; f.owner = d.owner || "";
        f.lease = d.lease || ""; f.tag = d.tag || ""; f.news = !!d.news;
        if (d.sort && d.sort !== st.sort.key) { st.sort.key = d.sort; st.sort.dir = 1; }
        fEl.querySelector('[name="partner"]').style.display = f.type === "partner" ? "" : "none";
        st.shown = 100;
        list.redraw(filtered());
      }
      fEl.querySelectorAll("select,input[type=checkbox]").forEach(function (x) { x.addEventListener("change", onFilter); });
      fEl.querySelector('[name="q"]').addEventListener("input", CRM.debounce(onFilter, 200));
    });
  }

  /* ---------------- People ---------------- */
  var peState = { f: { ctype: "", role: "", owner: "", mkt: "", seq: "", hasEmail: "", tag: "", q: "" }, sort: { key: "name", dir: 1 }, sel: {}, shown: 100 };
  var PEOPLE_COLS = [
    { key: "name", label: "Name", render: function (r) { return '<a class="rc-nm" href="#person/' + r.id + '">' + E(r.full_name) + "</a>" + (r.title ? '<span class="sub">' + E(r.title) + "</span>" : ""); }, sort: function (r) { return (r.last_name || r.full_name || "").toLowerCase(); } },
    { key: "company", label: "Company", render: function (r) { return '<a href="#company/' + r.company_id + '">' + E(r.company_name) + "</a>"; }, sort: function (r) { return (r.company_name || "").toLowerCase(); } },
    { key: "contact", label: "Email / phone", render: function (r) {
      var ph = r.direct_phone || r.mobile_phone;
      return (r.work_email ? '<a href="' + E(CRM.safeUrl("mailto:" + r.work_email)) + '">' + E(r.work_email) + "</a>" : '<span class="crm-faint">No email</span>') +
        (ph ? '<span class="sub"><a href="' + E(CRM.safeUrl("tel:" + ph.replace(/[^\d+]/g, ""))) + '">' + E(ph) + "</a></span>" : "");
    }, sort: function (r) { return r.work_email || null; } },
    { key: "role", label: "Role", render: function (r) { return r.contact_role ? CRM.badge(ROLE_LABEL[r.contact_role] || r.contact_role) : (r.is_lease_dm ? CRM.badge("Decision maker") : '<span class="crm-faint">—</span>'); }, sort: function (r) { return r.contact_role || null; } },
    { key: "seq", label: "Sequence", render: function (r) { return seqBadge(r.sequence_status); }, sort: function (r) { return r.sequence_status || null; } },
    { key: "mkt", label: "Marketing", render: function (r) { return mktBadge(r.marketing_status); }, sort: function (r) { return r.marketing_status || null; } },
    { key: "owner", label: "Owner", render: function (r) { return E(CRM.teamName(r.owner_id)); }, sort: function (r) { return CRM.teamName(r.owner_id); } },
    { key: "last", label: "Last activity", render: function (r) { return E(CRM.ago(r.last_activity_at)); }, sort: function (r) { return r.last_activity_at ? -new Date(r.last_activity_at).getTime() : null; } }
  ];

  function renderPeople(el) {
    injectCss();
    var st = peState, f = st.f;
    st.sel = {};
    el.innerHTML = '<div class="crm-head"><div><h1>People</h1><div class="sub">Everyone at the companies you work with</div></div>' +
      '<div class="crm-actions"><a class="crm-btn" href="#import">Import</a><button class="crm-btn primary" id="rcNewPe">New person</button></div></div>' +
      '<div class="crm-filters" id="rcPeF">' +
      '<input type="search" name="q" placeholder="Search name, email, title, company" value="' + E(f.q) + '">' +
      '<select name="ctype"><option value="">Any company type</option>' + opts(TYPE_LABEL, f.ctype) + "</select>" +
      '<select name="role"><option value="">Any role</option>' + opts(ROLE_LABEL, f.role) + '<option value="-"' + (f.role === "-" ? " selected" : "") + ">No role set</option></select>" +
      '<select name="owner">' + CRM.ownerOptions(f.owner, true) + "</select>" +
      '<select name="mkt"><option value="">Any marketing status</option>' + opts({ subscribed: "Subscribed", unsubscribed: "Unsubscribed", none: "No sign-up", bounced: "Bounced" }, f.mkt) + "</select>" +
      '<select name="seq"><option value="">Any sequence status</option>' + opts({ active: "In a sequence", replied: "Replied", not: "Not enrolled" }, f.seq) + "</select>" +
      '<select name="hasEmail"><option value="">Email or not</option>' + opts({ yes: "Has email", no: "No email" }, f.hasEmail) + "</select>" +
      '<select name="tag"><option value="">Any tag</option></select>' +
      '<select name="sort" aria-label="Sort by">' + PEOPLE_COLS.map(function (c) { return '<option value="' + c.key + '"' + (st.sort.key === c.key ? " selected" : "") + ">Sort: " + E(c.label) + "</option>"; }).join("") + "</select>" +
      '</div><div class="rc-bulk" id="rcPeBulk" style="display:none"></div><div id="rcPeList"><div class="crm-loading">Loading people…</div></div>';
    el.querySelector("#rcNewPe").onclick = function () { CRM.openNewPerson({}).then(function (p) { if (p) CRM.go("person/" + p.id); }); };

    return fetchAll(function () { return CRM.sb.from("crm_contact_list").select("*").order("full_name"); }).then(function (all) {
      var byId = {}; all.forEach(function (r) { byId[r.id] = r; });
      var tagSet = {}; all.forEach(function (r) { (r.tags || []).forEach(function (t) { tagSet[t] = true; }); });
      el.querySelector('[name="tag"]').innerHTML += Object.keys(tagSet).sort().map(function (t) { return '<option' + (t === f.tag ? " selected" : "") + ">" + E(t) + "</option>"; }).join("");
      var listEl = el.querySelector("#rcPeList"), bulkEl = el.querySelector("#rcPeBulk");
      function filtered() {
        var q = f.q.toLowerCase().trim();
        return all.filter(function (r) {
          if (f.ctype && r.company_role !== f.ctype) return false;
          if (f.role === "-" ? !!r.contact_role : (f.role && r.contact_role !== f.role)) return false;
          if (f.owner && r.owner_id !== f.owner) return false;
          if (f.mkt) {
            var m = r.marketing_status || "none";
            if (f.mkt === "unsubscribed" ? (m !== "unsubscribed" && m !== "complained") : m !== f.mkt) return false;
          }
          if (f.seq === "active" && ["active", "paused"].indexOf(r.sequence_status) < 0) return false;
          if (f.seq === "replied" && ["responded", "meeting"].indexOf(r.sequence_status) < 0) return false;
          if (f.seq === "not" && r.sequence_status) return false;
          if (f.hasEmail === "yes" && !r.work_email) return false;
          if (f.hasEmail === "no" && r.work_email) return false;
          if (f.tag && (r.tags || []).indexOf(f.tag) < 0) return false;
          if (q && [r.full_name, r.work_email, r.title, r.company_name].join(" ").toLowerCase().indexOf(q) < 0) return false;
          return true;
        });
      }
      var list;
      function actions() {
        var a = [bulkOwner("prospect_contacts", byId, "people"), bulkTag("prospect_contacts", byId, "people")];
        if (typeof CRM.addToList === "function") a.push({ label: "Add to list", run: function (ids) { return Promise.resolve(CRM.addToList(ids.slice())).then(function () { return false; }); } });
        if (typeof CRM.enrollInSequence === "function") a.push({ label: "Enroll in sequence", run: function (ids) {
          var mine = ids.filter(function (id) { return byId[id] && canEnroll(byId[id].owner_id); });
          var skipped = ids.length - mine.length;
          if (!mine.length) { CRM.toast("Only a person's owner (or an admin) can enroll them. None of these are yours.", "err"); return false; }
          var go = skipped ? CRM.confirm(skipped + " of these people belong to another broker, so only their owner (or an admin) can enroll them. Enroll the other " + mine.length + "?", "Enroll " + mine.length) : Promise.resolve(true);
          return go.then(function (ok) { if (!ok) return false; return Promise.resolve(CRM.enrollInSequence(mine)); });
        } });
        return a;
      }
      function onSelect() { bulkBar(bulkEl, st, actions(), function (changed) { if (changed) st.sel = {}; list.redraw(filtered()); onSelect(); }); }
      list = bigList(listEl, {
        state: st, rows: filtered(), cols: PEOPLE_COLS, nouns: ["person", "people"], href: function (id) { return "person/" + id; }, onSelect: onSelect,
        onSort: function () { el.querySelector('[name="sort"]').value = st.sort.key; },
        empty: all.length ? CRM.empty("No people match these filters.") : CRM.empty("No people yet.", '<a class="crm-btn" href="#import">Import a spreadsheet</a>')
      });
      var fEl = el.querySelector("#rcPeF");
      function onFilter() {
        var d = CRM.formData(fEl);
        ["q", "ctype", "role", "owner", "mkt", "seq", "hasEmail", "tag"].forEach(function (k) { f[k] = d[k] || ""; });
        if (d.sort && d.sort !== st.sort.key) { st.sort.key = d.sort; st.sort.dir = 1; }
        st.shown = 100;
        list.redraw(filtered());
      }
      fEl.querySelectorAll("select").forEach(function (x) { x.addEventListener("change", onFilter); });
      fEl.querySelector('[name="q"]').addEventListener("input", CRM.debounce(onFilter, 200));
    });
  }

  /* ================================================================ timeline */
  var mountedTimelines = [], tlListening = false;
  var COMPOSER = [
    { v: "call", label: "Call" }, { v: "note", label: "Note" }, { v: "meeting", label: "Meeting" },
    { v: "linkedin", label: "LinkedIn" }, { v: "mail", label: "Letter sent" }
  ];
  function htmlToText(s) {
    s = String(s || "");
    if (!/<[a-z][\s\S]*>/i.test(s)) return s;
    try {
      var d = new DOMParser().parseFromString(s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n"), "text/html");
      d.querySelectorAll("script,style,head,title").forEach(function (n) { n.remove(); });
      return ((d.body && d.body.textContent) || "").replace(/\n{3,}/g, "\n\n").trim();
    } catch (e) { return s.replace(/<[^>]+>/g, " "); }
  }

  CRM.renderTimeline = function (el, o) {
    injectCss();
    o = o || {};
    var st = { limit: 25, companyId: o.companyId || null, contactId: o.contactId || null, kind: "call", people: [] };
    el.innerHTML = '<div class="rc-composer"></div><ul class="crm-tl"><li><div></div><div class="crm-faint">Loading activity…</div></li></ul><div class="rc-more"></div>';
    var compEl = el.querySelector(".rc-composer"), listEl = el.querySelector(".crm-tl"), moreEl = el.querySelector(".rc-more");
    var ready = (st.contactId && !st.companyId)
      ? CRM.q(CRM.sb.from("prospect_contacts").select("company_id").eq("id", st.contactId).single()).then(function (r) { st.companyId = r.company_id; })
      : Promise.resolve();
    ready = ready.then(function () {
      if (st.contactId || !st.companyId) return;
      return CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name").eq("company_id", st.companyId).order("full_name")).then(function (p) { st.people = p || []; }, function () { st.people = []; });
    });

    function drawComposer() {
      var k = st.kind, h = '<div class="rc-segw"></div><div class="rc-cf">';
      if (k === "call") h += '<select name="outcome" aria-label="Outcome">' + ["connected", "left voicemail", "no answer", "wrong number"].map(function (x) { return "<option>" + x + "</option>"; }).join("") + "</select>";
      if (k === "linkedin") h += '<select name="outcome" aria-label="What happened">' + ["connected", "messaged"].map(function (x) { return "<option>" + x + "</option>"; }).join("") + "</select>";
      if (k === "meeting") h += '<input type="date" name="date" value="' + CRM.today() + '" aria-label="Meeting date">';
      if (!st.contactId && st.people.length) h += '<select name="contact_id" aria-label="Person"><option value="">Whole company</option>' + st.people.map(function (p) { return '<option value="' + p.id + '">' + E(p.full_name) + "</option>"; }).join("") + "</select>";
      h += "</div>";
      var ph = { call: "What did you talk about?", note: "Write a note…", meeting: "Who was there, what was decided?", linkedin: "Anything worth remembering?", mail: "What did you send?" }[k];
      h += '<textarea name="notes" placeholder="' + ph + '"></textarea><div style="display:flex;justify-content:flex-end;margin-top:8px"><button class="crm-btn primary sm rc-save">' +
        { call: "Log call", note: "Save note", meeting: "Log meeting", linkedin: "Log LinkedIn", mail: "Log letter" }[k] + "</button></div>";
      compEl.innerHTML = h;
      CRM.seg(compEl.querySelector(".rc-segw"), COMPOSER, k, function (v) { st.kind = v; drawComposer(); });
      compEl.querySelector(".rc-save").onclick = function () {
        var d = CRM.formData(compEl), btn = this;
        if (k === "note" && !d.notes) { CRM.toast("Write the note first.", "err"); return; }
        if (!st.companyId) { CRM.toast("This person has no company.", "err"); return; }
        var row = { company_id: st.companyId, contact_id: st.contactId || d.contact_id || null, touch_type: k, notes: d.notes || null, org_id: CRM.me.org_id };
        if (d.outcome) row.outcome = d.outcome;
        if (k === "mail") row.outcome = "sent";
        if (k === "meeting" && d.date) row.occurred_at = new Date(d.date + "T12:00:00").toISOString();
        btn.disabled = true;
        CRM.logTouch(row).then(function () { CRM.toast("Logged"); drawComposer(); }, function (e) { btn.disabled = false; fail(e); });
      };
    }

    function itemHtml(t) {
      var label = TOUCH_LABEL[t.touch_type] || t.touch_type;
      var who = t.created_by ? CRM.teamName(t.created_by) : (t.source ? t.source.charAt(0).toUpperCase() + t.source.slice(1) : "");
      var person = !st.contactId && t.contact ? ' with <a href="#person/' + t.contact_id + '">' + E(t.contact.full_name) + "</a>" : "";
      var h = '<li><div class="ic" aria-hidden="true">' + E(TOUCH_ICON[t.touch_type] || "•") + '</div><div><div class="h"><b>' + E(label) + "</b>" +
        (t.outcome ? " · " + E(t.outcome) : "") + person + (t.touch_type === "email" || t.direction === "inbound" ? '<span class="rc-dir">' + (t.direction === "inbound" ? "Received" : "Sent") + "</span>" : "") +
        '</div><div class="w">' + E(CRM.fmtDateTime(t.occurred_at)) + (who ? " · " + E(who) : "") + "</div>";
      if (t.subject) h += '<div class="body"><b>' + E(t.subject) + "</b></div>";
      var text = t.notes || (!t.email_id && t.body ? htmlToText(t.body) : "");
      if (text) h += '<div class="body">' + E(text.length > 800 ? text.slice(0, 800) + "…" : text) + "</div>";
      // Claude's read of a reply (crm-mail-sync): summary + suggested next step
      var m = t.meta || {};
      if (t.touch_type === "email" && t.direction === "inbound" && (m.summary || m.next_step)) {
        h += '<div class="body rc-ai">' + (m.summary ? "<b>Summary:</b> " + E(String(m.summary).slice(0, 600)) : "") +
          (m.next_step ? (m.summary ? "<br>" : "") + "<b>Next step:</b> " + E(String(m.next_step).slice(0, 300)) : "") + "</div>";
      }
      if (t.email_id) h += '<button class="crm-btn sm ghost rc-showmail" data-e="' + t.email_id + '" style="padding-left:0">Show email</button><div class="rc-mail"></div>';
      return h + "</div></li>";
    }

    function load() {
      return ready.then(function () {
        var q = CRM.sb.from("prospect_touches").select("id,company_id,contact_id,touch_type,direction,occurred_at,outcome,notes,subject,body,email_id,source,meta,created_by,contact:prospect_contacts(full_name)")
          .order("occurred_at", { ascending: false }).range(0, st.limit);
        q = st.contactId ? q.eq("contact_id", st.contactId) : q.eq("company_id", st.companyId);
        return CRM.q(q);
      }).then(function (rows) {
        var more = rows.length > st.limit;
        rows = rows.slice(0, st.limit);
        listEl.innerHTML = rows.length ? rows.map(itemHtml).join("") : '<li><div></div><div class="crm-faint">No activity yet. Log a call or a note above.</div></li>';
        moreEl.innerHTML = more ? '<button class="crm-btn sm">Show more</button>' : "";
        if (more) moreEl.querySelector("button").onclick = function () { st.limit += 25; load(); };
        listEl.querySelectorAll(".rc-showmail").forEach(function (b) {
          b.onclick = function () {
            var box = b.nextElementSibling;
            if (box.innerHTML) { box.innerHTML = ""; b.textContent = "Show email"; return; }
            b.disabled = true;
            CRM.q(CRM.sb.from("emails").select("from_addr,to_addr,cc_addr,subject,body,snippet,sent_at,received_at").eq("id", b.getAttribute("data-e")).maybeSingle()).then(function (m) {
              b.disabled = false;
              if (!m) { box.innerHTML = '<div class="rc-email">This email isn\'t available to you.</div>'; return; }
              b.textContent = "Hide email";
              box.innerHTML = '<div class="rc-email"><div class="crm-faint">From ' + E(m.from_addr || "—") + " · To " + E(m.to_addr || "—") + (m.cc_addr ? " · Cc " + E(m.cc_addr) : "") +
                " · " + E(CRM.fmtDateTime(m.sent_at || m.received_at)) + "</div>\n" + E(htmlToText(m.body || m.snippet || "")) + "</div>";
            }, function (e) { b.disabled = false; fail(e); });
          };
        });
      }).catch(function (e) { listEl.innerHTML = '<li><div></div><div class="crm-faint">Couldn\'t load activity: ' + E(friendly(e)) + "</div></li>"; });
    }

    var api = { el: el, st: st, reload: load };
    mountedTimelines.push(api);
    if (!tlListening) {
      tlListening = true;
      CRM.on("touch:added", function (t) {
        mountedTimelines = mountedTimelines.filter(function (m) { return document.body.contains(m.el); });
        mountedTimelines.forEach(function (m) {
          if (!t || (m.st.contactId ? t.contact_id === m.st.contactId : t.company_id === m.st.companyId)) m.reload();
        });
      });
    }
    ready.then(drawComposer, function () { compEl.innerHTML = ""; });
    load();
    return api;
  };

  /* ================================================================ tasks card */
  // Every tasks card on screen redraws (with its "Next step" line) when a task
  // is added, edited or ticked anywhere: the task form, Today, or this card.
  var mountedTasks = [], tasksListening = false;
  function listenTasks() {
    if (tasksListening) return;
    tasksListening = true;
    CRM.on("task:changed", function () {
      mountedTasks = mountedTasks.filter(function (m) { return document.body.contains(m.el); });
      mountedTasks.forEach(function (m) { renderTasks(m.el, m.filter, m.ctx); });
    });
  }
  function renderTasks(el, filter, ctx) {
    listenTasks();
    var known = mountedTasks.filter(function (m) { return m.el === el; })[0];
    if (known) { known.filter = filter; known.ctx = ctx; } else mountedTasks.push({ el: el, filter: filter, ctx: ctx });
    var q = CRM.sb.from("crm_tasks").select("id,title,kind,due_date,owner_id,contact_id,priority,contact:prospect_contacts(full_name)").eq("done", false)
      .order("due_date", { ascending: true, nullsFirst: false }).limit(50);
    q = filter.contact_id ? q.eq("contact_id", filter.contact_id) : q.eq("company_id", filter.company_id);
    return CRM.q(q).then(function (rows) {
      if (ctx && ctx.onNext) ctx.onNext(rows[0] || null);
      el.innerHTML = (rows.length ? rows.map(function (t) {
        return '<div class="rc-task"><input type="checkbox" data-id="' + t.id + '" aria-label="Mark done"><div><div>' + E(t.title) + (t.priority === "high" ? " " + CRM.badge("High", "red") : "") +
          '</div><div class="crm-faint">' + (t.due_date ? '<span class="' + (CRM.isOverdue(t.due_date) ? "rc-overdue" : "") + '">Due ' + E(CRM.fmtDate(t.due_date)) + "</span>" : "No due date") +
          " · " + E(CRM.teamName(t.owner_id)) + (!filter.contact_id && t.contact ? " · " + E(t.contact.full_name) : "") + "</div></div></div>";
      }).join("") : '<p class="crm-faint">No open tasks.</p>') + '<div style="margin-top:8px"><button class="crm-btn sm rc-addtask">+ Add task</button></div><div class="rc-taskform"></div>';
      el.querySelectorAll("input[data-id]").forEach(function (cb) {
        cb.onchange = function () {
          cb.disabled = true;
          CRM.q(CRM.sb.from("crm_tasks").update({ done: true }).eq("id", cb.getAttribute("data-id"))).then(function () {
            CRM.toast("Done"); CRM.emit("task:done", { id: cb.getAttribute("data-id") });
            CRM.emit("task:changed", { id: cb.getAttribute("data-id"), done: true });   // redraws this card and the next-step line
          }, function (e) { cb.disabled = false; cb.checked = false; fail(e); });
        };
      });
      el.querySelector(".rc-addtask").onclick = function () {
        var pre = Object.assign({}, filter);
        if (typeof CRM.openTaskForm === "function") {
          var r = CRM.openTaskForm(pre);
          Promise.resolve(r).then(function () { renderTasks(el, filter, ctx); });
          return;
        }
        var f = el.querySelector(".rc-taskform");
        f.innerHTML = '<div class="crm-card" style="background:var(--paper);margin:10px 0 0;padding:12px"><div class="crm-field"><label>Task</label><input type="text" name="title" placeholder="Call about the renewal"></div>' +
          '<div class="crm-grid2"><div class="crm-field"><label>Due</label><input type="date" name="due_date" value="' + CRM.addDays(CRM.today(), 1) + '"></div>' +
          '<div class="crm-field"><label>Kind</label><select name="kind">' + opts({ todo: "To-do", call: "Call", email: "Email", follow_up: "Follow up", linkedin: "LinkedIn", mail: "Letter", meeting: "Meeting" }, "todo") + "</select></div></div>" +
          '<div class="crm-field"><label>For</label><select name="owner_id">' + CRM.ownerOptions(CRM.me.id) + "</select></div>" +
          '<div style="display:flex;gap:8px;justify-content:flex-end"><button class="crm-btn sm rc-cancel">Cancel</button><button class="crm-btn sm primary rc-ok">Add task</button></div></div>';
        f.querySelector(".rc-cancel").onclick = function () { f.innerHTML = ""; };
        f.querySelector(".rc-ok").onclick = function () {
          var d = CRM.formData(f);
          if (!d.title) { CRM.toast("Name the task first.", "err"); return; }
          var row = { org_id: CRM.me.org_id, title: d.title, due_date: d.due_date, kind: d.kind || "todo", owner_id: d.owner_id || CRM.me.id, company_id: filter.company_id || null, contact_id: filter.contact_id || null };
          CRM.q(CRM.sb.from("crm_tasks").insert(row).select().single()).then(function (t) { CRM.toast("Task added"); CRM.emit("task:added", t); CRM.emit("task:changed", t); }, fail);
        };
        f.querySelector("input").focus();
      };
    }).catch(function () { el.innerHTML = '<p class="crm-faint">Tasks aren\'t available.</p>'; });
  }

  /* ================================================================ relationships */
  var REL_SELECT = "id,kind,note,contact_id,other_contact_id,other_company_id," +
    "a:prospect_contacts!crm_relationships_contact_id_fkey(id,full_name)," +
    "b:prospect_contacts!crm_relationships_other_contact_id_fkey(id,full_name)," +
    "oc:prospect_companies!crm_relationships_other_company_id_fkey(id,name)";
  function relLink(p, isCompany) {
    if (!p) return '<span class="crm-faint">Unknown</span>';
    return '<a href="#' + (isCompany ? "company/" : "person/") + p.id + '">' + E(isCompany ? p.name : p.full_name) + "</a>";
  }
  function relRemove(el, reload) {
    el.querySelectorAll("[data-rdel]").forEach(function (b) {
      b.onclick = function () {
        CRM.confirm("Remove this relationship?", "Remove", true).then(function (ok) {
          if (!ok) return;
          CRM.q(CRM.sb.from("crm_relationships").delete().eq("id", b.getAttribute("data-rdel"))).then(function () { CRM.toast("Removed"); reload(); }, fail);
        });
      };
    });
  }
  function renderPersonRels(el, person) {
    function reload() { renderPersonRels(el, person); }
    CRM.q(CRM.sb.from("crm_relationships").select(REL_SELECT).or("contact_id.eq." + person.id + ",other_contact_id.eq." + person.id).order("created_at")).then(function (rows) {
      el.innerHTML = (rows.length ? rows.map(function (r) {
        var out = r.contact_id === person.id;
        var label = out ? REL_OUT[r.kind] : REL_IN[r.kind];
        var other = out ? (r.other_company_id ? relLink(r.oc, true) : relLink(r.b)) : relLink(r.a);
        return '<div class="rc-row"><div><span class="crm-faint">' + E(label || r.kind) + "</span> " + other + (r.note ? '<div class="s">' + E(r.note) + "</div>" : "") +
          '</div><div class="r"><button class="crm-btn sm ghost" data-rdel="' + r.id + '" title="Remove" aria-label="Remove">&times;</button></div></div>';
      }).join("") : '<p class="crm-faint">No relationships yet.</p>') + '<div style="margin-top:8px"><button class="crm-btn sm rc-addrel">+ Add relationship</button></div>';
      relRemove(el, reload);
      el.querySelector(".rc-addrel").onclick = function () { openRelForm(person, reload); };
    }).catch(function () { el.innerHTML = '<p class="crm-faint">Relationships aren\'t available.</p>'; });
  }
  function renderCompanyRels(el, company, peopleIds) {
    var ors = ["other_company_id.eq." + company.id];
    if (peopleIds.length) { ors.push("contact_id.in.(" + peopleIds.join(",") + ")"); ors.push("other_contact_id.in.(" + peopleIds.join(",") + ")"); }
    CRM.q(CRM.sb.from("crm_relationships").select(REL_SELECT).or(ors.join(",")).order("created_at").limit(100)).then(function (rows) {
      el.innerHTML = rows.length ? rows.map(function (r) {
        var other = r.other_company_id ? relLink(r.oc, true) : relLink(r.b);
        return '<div class="rc-row"><div>' + relLink(r.a) + ' <span class="crm-faint">' + E((REL_OUT[r.kind] || r.kind).toLowerCase()) + "</span> " + other + (r.note ? '<div class="s">' + E(r.note) + "</div>" : "") + "</div></div>";
      }).join("") : '<p class="crm-faint">No relationships for this company\'s people yet. Add them on a person\'s page.</p>';
    }).catch(function () { el.innerHTML = '<p class="crm-faint">Relationships aren\'t available.</p>'; });
  }
  function openRelForm(person, done) {
    var m = CRM.modal({
      title: "Add a relationship", body:
        '<div class="crm-field"><label>' + E(person.full_name) + "…</label><select name=\"kind\">" +
        opts({ referred_by: "was referred by", reports_to: "reports to", knows: "knows", works_with: "works with", former_employer: "used to work at (company)", advisor: "is an advisor to", other: "is connected to" }, "referred_by") + "</select></div>" +
        '<div class="crm-field"><label>Who</label><div class="rc-relp"></div></div><div class="crm-field"><label>Note (optional)</label><input type="text" name="note"></div>',
      actions: [{ label: "Cancel" }, { label: "Add", primary: true, onClick: function (close, w) {
        var d = CRM.formData(w.querySelector(".crm-modal-b"));
        var pick = picker.get();
        if (!pick) { CRM.toast(d.kind === "former_employer" ? "Pick a company." : "Pick a person.", "err"); return false; }
        var row = { org_id: CRM.me.org_id, contact_id: person.id, kind: d.kind, note: d.note || null };
        var p = Promise.resolve();
        if (d.kind === "former_employer") {
          if (pick.id) row.other_company_id = pick.id;
          else p = createCompany({ name: pick.newName }).then(function (c) { row.other_company_id = c.id; });
        } else row.other_contact_id = pick.id;
        return p.then(function () { return CRM.q(CRM.sb.from("crm_relationships").insert(row)); }).then(function () { CRM.toast("Added"); done(); });
      } }]
    });
    var slot = m.el.querySelector(".rc-relp"), kindSel = m.el.querySelector('[name="kind"]'), picker;
    function setPicker() { picker = kindSel.value === "former_employer" ? companyPicker(slot) : personPicker(slot, person.id); }
    kindSel.onchange = setPicker;
    setPicker();
  }

  /* ================================================================ new company / person */
  function createCompany(d) {
    var name = L.clean(d.name);
    if (!name) return Promise.reject(new Error("A company needs a name."));
    return CRM.q(CRM.sb.from("prospect_companies").select("id,name").eq("name_key", L.nameKey(name)).limit(1)).then(function (ex) {
      if (ex && ex[0]) return ex[0];
      var site = d.website ? L.clean(d.website) : null;
      var row = { org_id: CRM.me.org_id, name: name, role: d.role || "tenant", status: d.status || "prospect", owner_id: d.owner_id || CRM.me.id,
        partner_type: d.role === "partner" ? (d.partner_type || null) : null, website: site, domain: L.normDomain(site) || null,
        industry: d.industry || null, hq_location: d.hq_location || null };
      return CRM.q(CRM.sb.from("prospect_companies").insert(row).select().single()).then(function (c) { CRM.emit("company:added", c); return c; });
    });
  }

  CRM.openNewCompany = function (prefill) {
    injectCss();
    prefill = prefill || {};
    return new Promise(function (resolve) {
      var done = false;
      var m = CRM.modal({
        title: "New company", onClose: function () { if (!done) resolve(null); }, body:
          '<div class="crm-field"><label>Name</label><input type="text" name="name" value="' + E(prefill.name || "") + '"></div>' +
          '<div class="crm-grid2"><div class="crm-field"><label>Type</label><select name="role">' + opts(TYPE_LABEL, prefill.role || "tenant") + "</select></div>" +
          '<div class="crm-field"><label>Status</label><select name="status">' + opts(STATUS_LABEL, prefill.status || "prospect") + "</select></div></div>" +
          '<div class="crm-field rc-pt" style="display:none"><label>Partner type</label><select name="partner_type">' + opts(PARTNER_LABEL, prefill.partner_type || "broker") + "</select></div>" +
          '<div class="crm-grid2"><div class="crm-field"><label>Website</label><input type="url" name="website" placeholder="example.com" value="' + E(prefill.website || "") + '"></div>' +
          '<div class="crm-field"><label>Industry</label><input type="text" name="industry" value="' + E(prefill.industry || "") + '"></div></div>' +
          '<div class="crm-grid2"><div class="crm-field"><label>City</label><input type="text" name="hq_location" value="' + E(prefill.hq_location || "") + '"></div>' +
          '<div class="crm-field"><label>Owner</label><select name="owner_id">' + CRM.ownerOptions(prefill.owner_id || CRM.me.id) + "</select></div></div>" +
          '<p class="rc-note rc-err" style="color:#B42318"></p>',
        actions: [{ label: "Cancel" }, { label: "Create company", primary: true, onClick: function (close, w) {
          var d = CRM.formData(w.querySelector(".crm-modal-b")), err = w.querySelector(".rc-err");
          err.innerHTML = "";
          if (!L.clean(d.name)) { err.textContent = "Give the company a name."; return false; }
          return CRM.q(CRM.sb.from("prospect_companies").select("id,name").eq("name_key", L.nameKey(d.name)).limit(1)).then(function (ex) {
            if (ex && ex[0]) { err.innerHTML = E(ex[0].name) + ' is already in the CRM. <a href="#company/' + ex[0].id + '">Open it</a>'; err.querySelector("a").onclick = function () { close(); }; return false; }
            return createCompany(d).then(function (c) { done = true; CRM.toast("Company created"); resolve(c); });
          });
        } }]
      });
      var roleSel = m.el.querySelector('[name="role"]'), pt = m.el.querySelector(".rc-pt");
      function syncPt() { pt.style.display = roleSel.value === "partner" ? "" : "none"; }
      roleSel.onchange = syncPt; syncPt();
    });
  };

  CRM.openNewPerson = function (prefill) {
    injectCss();
    prefill = prefill || {};
    return new Promise(function (resolve) {
      var done = false, picker = null;
      var m = CRM.modal({
        title: "New person", onClose: function () { if (!done) resolve(null); }, body:
          '<div class="crm-grid2"><div class="crm-field"><label>First name</label><input type="text" name="first_name" value="' + E(prefill.first_name || "") + '"></div>' +
          '<div class="crm-field"><label>Last name</label><input type="text" name="last_name" value="' + E(prefill.last_name || "") + '"></div></div>' +
          '<div class="crm-field"><label>Company</label><div class="rc-cop"></div></div>' +
          '<div class="crm-grid2"><div class="crm-field"><label>Job title</label><input type="text" name="title" value="' + E(prefill.title || "") + '"></div>' +
          '<div class="crm-field"><label>Role</label><select name="contact_role"><option value=""></option>' + opts(ROLE_LABEL, prefill.contact_role || "") + "</select></div></div>" +
          '<div class="crm-field"><label>Email</label><input type="email" name="work_email" value="' + E(prefill.work_email || "") + '"></div>' +
          '<div class="crm-grid2"><div class="crm-field"><label>Direct phone</label><input type="tel" name="direct_phone" value="' + E(prefill.direct_phone || "") + '"></div>' +
          '<div class="crm-field"><label>Mobile</label><input type="tel" name="mobile_phone" value="' + E(prefill.mobile_phone || "") + '"></div></div>' +
          '<div class="crm-field"><label>LinkedIn</label><input type="url" name="linkedin_url" value="' + E(prefill.linkedin_url || "") + '"></div>' +
          '<div class="crm-field"><label>Owner</label><select name="owner_id">' + CRM.ownerOptions(prefill.owner_id || CRM.me.id) + "</select></div>" +
          '<p class="rc-note">Marketing email starts off: mark them subscribed on their page only if they agreed.</p><p class="rc-note rc-err" style="color:#B42318"></p>',
        actions: [{ label: "Cancel" }, { label: "Create person", primary: true, onClick: function (close, w) {
          var d = CRM.formData(w.querySelector(".crm-modal-b")), err = w.querySelector(".rc-err");
          err.innerHTML = "";
          var full = L.clean((d.first_name || "") + " " + (d.last_name || ""));
          if (!full) { err.textContent = "Add a name."; return false; }
          var co = picker.get();
          if (!co) { err.textContent = "Pick a company, or type a name to create one."; return false; }
          var email = L.clean(d.work_email).toLowerCase();
          if (email && !L.validEmail(email)) { err.textContent = "That email doesn't look right."; return false; }
          var dup = email ? CRM.q(CRM.sb.from("prospect_contacts").select("id,full_name").eq("email_key", email).limit(1)) : Promise.resolve([]);
          return dup.then(function (ex) {
            if (ex && ex[0]) { err.innerHTML = E(ex[0].full_name) + ' already has this email. <a href="#person/' + ex[0].id + '">Open them</a>'; err.querySelector("a").onclick = function () { close(); }; return false; }
            return (co.id ? Promise.resolve({ id: co.id }) : createCompany({ name: co.newName, owner_id: d.owner_id })).then(function (c) {
              var row = { org_id: CRM.me.org_id, company_id: c.id, full_name: full, first_name: L.clean(d.first_name) || null, last_name: L.clean(d.last_name) || null,
                title: d.title, contact_role: d.contact_role, work_email: email || null, direct_phone: d.direct_phone, mobile_phone: d.mobile_phone,
                linkedin_url: d.linkedin_url, owner_id: d.owner_id || CRM.me.id, is_lease_dm: d.contact_role === "decision_maker", source: "manual" };
              return CRM.q(CRM.sb.from("prospect_contacts").insert(row).select().single());
            }).then(function (p) { done = true; CRM.toast("Person added"); CRM.emit("person:added", p); resolve(p); }, function (e) {
              if (/duplicate|unique/i.test(e.message || "")) { err.textContent = "Someone with this name is already at this company."; return false; }
              throw e;
            });
          });
        } }]
      });
      picker = companyPicker(m.el.querySelector(".rc-cop"), prefill.company_id ? { id: prefill.company_id, name: prefill.company_name || "" } : null);
      if (prefill.company_id && !prefill.company_name) {
        CRM.q(CRM.sb.from("prospect_companies").select("id,name").eq("id", prefill.company_id).single()).then(function (c) {
          picker = companyPicker(m.el.querySelector(".rc-cop"), c);
        }).catch(function () {});
      }
    });
  };

  /* ================================================================ company page */
  function saveCompany(c, patch) {
    return CRM.q(CRM.sb.from("prospect_companies").update(patch).eq("id", c.id)).then(function () { Object.assign(c, patch); });
  }
  function card(id, title, action) {
    return '<div class="crm-card" id="' + id + '"><h3><span>' + E(title) + "</span>" + (action || "") + '</h3><div class="b"><div class="crm-faint">Loading…</div></div></div>';
  }
  function fmtRent(v) { return v == null || v === "" || !isFinite(+v) ? null : "$" + (+v).toFixed(2) + "/SF/yr"; }

  function renderCompany(el, args) {
    injectCss();
    var id = args[0];
    if (!id) { CRM.go("companies"); return; }
    return CRM.q(CRM.sb.from("prospect_companies").select("*").eq("id", id).maybeSingle()).then(function (c) {
      if (!c) { el.innerHTML = CRM.empty("This company wasn't found. It may have been removed.", '<a class="crm-btn" href="#companies">Back to companies</a>'); return; }
      drawCompany(el, c);
    });
  }

  function drawCompany(el, c) {
    document.title = "Vantage — " + c.name;
    var links = [];
    if (c.website || c.domain) links.push('<a href="' + E(CRM.safeUrl(c.website || c.domain)) + '" target="_blank" rel="noopener">' + E(L.normDomain(c.website || c.domain) || c.website || c.domain) + "</a>");
    if (c.linkedin_url) links.push('<a href="' + E(CRM.safeUrl(c.linkedin_url)) + '" target="_blank" rel="noopener">LinkedIn</a>');
    if (c.corporate_phone) links.push('<a href="' + E(CRM.safeUrl("tel:" + c.corporate_phone.replace(/[^\d+]/g, ""))) + '">' + E(c.corporate_phone) + "</a>");
    var sub = [c.industry, c.hq_location].filter(Boolean).map(E).concat(links).join(" · ");
    el.innerHTML = '<a class="crm-back" href="#companies">← Companies</a>' +
      '<div class="crm-head"><div><h1>' + E(c.name) + '</h1><div class="sub">' + (sub || "&nbsp;") + "</div></div>" +
      '<div class="crm-actions"><button class="crm-btn" id="rcEditCo">Edit details</button><button class="crm-btn primary" id="rcAddPe">Add person</button></div></div>' +
      '<div class="rc-headctl"><label>Type <select id="rcRole">' + opts(TYPE_LABEL, c.role) + "</select></label>" +
      '<label id="rcPtW"' + (c.role === "partner" ? "" : ' style="display:none"') + '>Partner <select id="rcPt"><option value=""></option>' + opts(PARTNER_LABEL, c.partner_type) + "</select></label>" +
      '<label>Status <select id="rcStatus">' + opts(STATUS_LABEL, c.status) + "</select></label>" +
      '<label>Owner <select id="rcOwner"><option value="">Unassigned</option>' + CRM.ownerOptions(c.owner_id) + "</select></label></div>" +
      '<div id="rcTags" style="margin:6px 0 4px"></div><p class="rc-note" id="rcNext" style="margin-bottom:14px"></p>' +
      '<div class="crm-cols"><div>' +
      card("cLease", "Space + lease", '<button class="crm-btn" id="rcAddTen">+ Add space</button>') +
      card("cPeople", "People", '<button class="crm-btn" id="rcAddPe2">+ Add person</button>') +
      '<div class="crm-card"><h3><span>Activity</span></h3><div id="cTl"></div></div>' +
      "</div><div>" +
      card("cTasks", "Next step + tasks") + card("cSig", "Growth signals") + card("cPipe", "Pipelines") +
      card("cRel", "Relationships") + card("cCustom", "Custom fields") + card("cDet", "Details") +
      "</div></div>";

    // header controls
    function bindSel(sel, field, after) {
      el.querySelector(sel).onchange = function (e) {
        var p = {}; p[field] = e.target.value || null;
        saveCompany(c, p).then(function () { CRM.toast("Saved"); if (after) after(); }, fail);
      };
    }
    bindSel("#rcRole", "role", function () { el.querySelector("#rcPtW").style.display = c.role === "partner" ? "" : "none"; });
    bindSel("#rcPt", "partner_type");
    bindSel("#rcStatus", "status");
    bindSel("#rcOwner", "owner_id");
    tagEditor(el.querySelector("#rcTags"), c.tags, function (tags) { return saveCompany(c, { tags: tags }); });
    el.querySelector("#rcEditCo").onclick = function () { editCompany(c, function () { drawCompany(el, c); }); };
    function addPerson() { CRM.openNewPerson({ company_id: c.id, company_name: c.name, owner_id: c.owner_id }).then(function (p) { if (p) { loadPeople(); } }); }
    el.querySelector("#rcAddPe").onclick = addPerson;
    el.querySelector("#rcAddPe2").onclick = addPerson;

    var tenP = CRM.q(CRM.sb.from("prospect_tenancies").select("*,building:prospect_buildings(id,address,city,state,name)").eq("company_id", c.id)
      .order("lease_expiration", { ascending: true, nullsFirst: false }));

    // lease snapshot
    function drawLease(tens) {
      var b = el.querySelector("#cLease .b"), rules = CRM.settings && CRM.settings.renewal_rules;
      b.innerHTML = tens.length ? tens.map(function (t, i) {
        var bd = t.building || {};
        var sf = t.sf_actual != null ? CRM.num(t.sf_actual) + " SF" : (t.sf_estimated != null ? CRM.num(t.sf_estimated) + " SF (est.)" : null);
        var m = CRM.monthsUntil(t.lease_expiration);
        var win = L.renewalWindow(t.sf_actual != null ? t.sf_actual : t.sf_estimated, m, rules);
        var tone = { "in": "amber", expired: "red", before: "", unknown: "" }[win.state];
        return '<div class="rc-row"><div><div class="t">' + E(bd.address || "Unknown building") + (bd.name ? ' <span class="crm-faint">' + E(bd.name) + "</span>" : "") + "</div>" +
          '<div class="s">' + [bd.city ? E(bd.city) : null, t.suite ? "Suite " + E(t.suite) : null, t.floor ? "Floor " + E(t.floor) : null, CLASS_LABEL[t.classification] || null].filter(Boolean).join(" · ") + "</div>" +
          '<div class="s">' + [sf, fmtRent(t.market_rent_psf) ? "Rent " + fmtRent(t.market_rent_psf) : null].filter(Boolean).join(" · ") + "</div>" +
          (t.lease_expiration ? '<div class="s">' + E(win.label) + "</div>" : (t.lease_expiration_note ? '<div class="s">Lease: ' + E(t.lease_expiration_note) + "</div>" : "")) +
          '</div><div class="r">' + (t.lease_expiration ? "<b>" + E(CRM.fmtDate(t.lease_expiration)) + "</b>" + CRM.badge(L.monthsLabel(m), tone) : '<span class="crm-faint">No lease date</span>') +
          (t.outreach_status && t.outreach_status !== "not_started" ? CRM.badge(OUTREACH_LABEL[t.outreach_status] || t.outreach_status, "blue") : "") +
          '<button class="crm-btn sm" data-ten="' + i + '">Edit</button></div></div>';
      }).join("") + '<p class="rc-note">Lease details are internal. They never go into emails or public pages.</p>' : '<p class="crm-faint">No space on file. Add the building, suite, size and lease date.</p>';
      b.querySelectorAll("[data-ten]").forEach(function (btn) { btn.onclick = function () { editTenancy(c, tens[+btn.getAttribute("data-ten")], reloadLease); }; });
    }
    function reloadLease() {
      tenP = CRM.q(CRM.sb.from("prospect_tenancies").select("*,building:prospect_buildings(id,address,city,state,name)").eq("company_id", c.id).order("lease_expiration", { ascending: true, nullsFirst: false }));
      tenP.then(drawLease, function (e) { el.querySelector("#cLease .b").innerHTML = '<p class="crm-faint">' + E(friendly(e)) + "</p>"; });
      tenP.then(drawPipes, function () {});
    }
    el.querySelector("#rcAddTen").onclick = function () { editTenancy(c, null, reloadLease); };
    tenP.then(drawLease, function (e) { el.querySelector("#cLease .b").innerHTML = '<p class="crm-faint">Couldn\'t load space: ' + E(friendly(e)) + "</p>"; });

    // people
    function loadPeople() {
      return CRM.q(CRM.sb.from("crm_contact_list").select("id,full_name,title,contact_role,is_lease_dm,work_email,direct_phone,mobile_phone,sequence_status,marketing_status").eq("company_id", c.id).order("full_name")).then(function (ppl) {
        var b = el.querySelector("#cPeople .b");
        b.innerHTML = ppl.length ? ppl.map(function (p) {
          var ph = p.direct_phone || p.mobile_phone;
          var role = p.contact_role ? ROLE_LABEL[p.contact_role] : (p.is_lease_dm ? "Decision maker" : null);
          return '<div class="rc-row"><div><a class="t" href="#person/' + p.id + '" style="color:var(--ink);text-decoration:none">' + E(p.full_name) + "</a>" + (role ? " " + CRM.badge(role, "dark") : "") +
            '<div class="s">' + E(p.title || "") + "</div>" +
            '<div class="s">' + (p.work_email ? '<a href="' + E(CRM.safeUrl("mailto:" + p.work_email)) + '">' + E(p.work_email) + "</a>" : "No email") +
            (ph ? ' · <a href="' + E(CRM.safeUrl("tel:" + ph.replace(/[^\d+]/g, ""))) + '">' + E(ph) + "</a>" : "") + "</div></div>" +
            '<div class="r">' + seqBadge(p.sequence_status) + "</div></div>";
        }).join("") : '<p class="crm-faint">Nobody on file at this company yet.</p>';
        renderCompanyRels(el.querySelector("#cRel .b"), c, ppl.map(function (p) { return p.id; }));
        return ppl;
      }).catch(function (e) { el.querySelector("#cPeople .b").innerHTML = '<p class="crm-faint">' + E(friendly(e)) + "</p>"; });
    }
    loadPeople();

    // timeline
    CRM.renderTimeline(el.querySelector("#cTl"), { companyId: c.id });

    // tasks + next step
    renderTasks(el.querySelector("#cTasks .b"), { company_id: c.id }, { onNext: function (t) {
      var n = el.querySelector("#rcNext");
      n.innerHTML = t ? "<b>Next step:</b> " + E(t.title) + (t.due_date ? ' · <span class="' + (CRM.isOverdue(t.due_date) ? "rc-overdue" : "") + '">due ' + E(CRM.fmtDate(t.due_date)) + "</span>" : "") : "No next step set. Add a task so this company doesn't go quiet.";
    } });

    // growth signals
    function drawSignals() {
      var b = el.querySelector("#cSig .b");
      CRM.q(CRM.sb.from("prospect_signals").select("id,title,url,source,published_at,status,created_at").eq("company_id", c.id).in("status", ["new", "used"]).order("created_at", { ascending: false }).limit(15))
        .catch(function () { return null; }).then(function (sig) {
          var h = "";
          if (sig === null) h += '<p class="crm-faint">News tracking isn\'t set up.</p>';
          else if (!sig.length) h += '<p class="crm-faint">No news found yet.</p>';
          else h += sig.map(function (s) {
            return '<div class="rc-row"><div><a href="' + E(CRM.safeUrl(s.url)) + '" target="_blank" rel="noopener" class="t" style="color:var(--ink)">' + E(s.title) + "</a>" +
              '<div class="s">' + E([s.source, CRM.fmtDate(s.published_at || s.created_at)].filter(Boolean).join(" · ")) + "</div></div>" +
              '<div class="r">' + (s.status === "new" ? CRM.badge("New", "amber") + '<button class="crm-btn sm" data-sig="' + s.id + '" data-to="used">Mark used</button>' : CRM.badge("Used")) +
              '<button class="crm-btn sm ghost" data-sig="' + s.id + '" data-to="dismissed">Dismiss</button></div></div>';
          }).join("");
          h += '<div class="crm-field" style="margin-top:12px"><label>Hiring</label><input type="text" data-cf="hiring_note" placeholder="e.g. 14 open roles, adding a sales team" value="' + E(c.hiring_note || "") + '"></div>' +
            '<div class="crm-field"><label>Funding</label><input type="text" data-cf="funding_note" placeholder="e.g. Raised $30M Series B in Oct" value="' + E(c.funding_note || "") + '"></div>' +
            '<div class="crm-field"><label>Employees</label><input type="number" min="0" data-cf="employees_total" value="' + E(c.employees_total == null ? "" : c.employees_total) + '"></div>';
          b.innerHTML = h;
          b.querySelectorAll("[data-sig]").forEach(function (btn) {
            btn.onclick = function () {
              CRM.q(CRM.sb.from("prospect_signals").update({ status: btn.getAttribute("data-to") }).eq("id", btn.getAttribute("data-sig"))).then(drawSignals, fail);
            };
          });
          b.querySelectorAll("[data-cf]").forEach(function (inp) {
            inp.onchange = function () {
              var k = inp.getAttribute("data-cf"), v = inp.value.trim();
              var p = {}; p[k] = v === "" ? null : (k === "employees_total" ? Math.max(0, parseInt(v, 10) || 0) : v);
              saveCompany(c, p).then(function () { CRM.toast("Saved"); }, fail);
            };
          });
        });
    }
    drawSignals();

    // pipelines
    function drawPipes(tens) {
      var b = el.querySelector("#cPipe .b"), money = CRM.canSeeMoney();
      var jobs = [
        CRM.q(CRM.sb.from("crm_opportunities").select("id,pipeline,stage,title,est_value,expected_close,closed_at").eq("company_id", c.id).order("created_at", { ascending: false })).catch(function () { return []; }),
        CRM.q(CRM.sb.from("crm_stages").select("pipeline,key,label")).catch(function () { return []; })
      ];
      if (money) {
        var dq = [];
        // deals carry the client key in hs_company_id (clients.js clientKey: the HubSpot id, else the CRM company id)
        dq.push(CRM.q(CRM.sb.from("deals").select("id,client_name,stage").eq("hs_company_id", (c.hs_company_id != null && String(c.hs_company_id).trim()) || String(c.id)).limit(20)).catch(function () { return []; }));
        dq.push(CRM.q(CRM.sb.from("deals").select("id,client_name,stage").ilike("client_name", c.name.replace(/[%_\\]/g, "\\$&")).limit(20)).catch(function () { return []; }));
        jobs.push(Promise.all(dq).then(function (r) { var seen = {}, out = []; r.forEach(function (rows) { (rows || []).forEach(function (d) { if (!seen[d.id]) { seen[d.id] = true; out.push(d); } }); }); return out; }));
      }
      Promise.all(jobs).then(function (r) {
        var opps = r[0] || [], stages = {}, deals = r[2] || [];
        (r[1] || []).forEach(function (s) { stages[s.pipeline + ":" + s.key] = s.label; });
        var h = "";
        (tens || []).forEach(function (t) {
          if (!t.outreach_status || t.outreach_status === "not_started") return;
          h += '<div class="rc-row"><div><div class="t">Prospecting</div><div class="s">' + E((t.building && t.building.address) || "") + (t.suite ? " · Suite " + E(t.suite) : "") + "</div></div>" +
            '<div class="r">' + CRM.badge(OUTREACH_LABEL[t.outreach_status] || t.outreach_status, "blue") + "</div></div>";
        });
        opps.forEach(function (o) {
          h += '<div class="rc-row"><div><div class="t">' + (o.pipeline === "renewals" ? "Renewals" : "Referral partners") + '</div><div class="s">' + E(o.title) +
            (o.expected_close ? " · close " + E(CRM.fmtDate(o.expected_close)) : "") + "</div></div>" +
            '<div class="r">' + CRM.badge(stages[o.pipeline + ":" + o.stage] || o.stage, o.closed_at ? "" : "blue") + (money && o.est_value ? "<span>" + E(CRM.money(o.est_value)) + "</span>" : "") + "</div></div>";
        });
        deals.forEach(function (d) {
          h += '<div class="rc-row"><div><div class="t">Active deal</div><div class="s"><a href="deals.html?deal=' + encodeURIComponent(d.id) + '">' + E(d.client_name || "Deal") + "</a></div></div>" +
            '<div class="r">' + CRM.badge(DEAL_STAGE[d.stage] || d.stage, d.stage === "executed" ? "green" : d.stage === "dead" ? "" : "blue") + "</div></div>";
        });
        b.innerHTML = h || '<p class="crm-faint">Not on any pipeline yet.</p>';
      });
    }
    tenP.then(drawPipes, function () { drawPipes([]); });

    // custom fields
    renderCustom(el.querySelector("#cCustom .b"), "company", c.custom, function (next) { return saveCompany(c, { custom: next }); });

    // details
    var kv = [["Domain", c.domain], ["Industry", c.industry], ["Founded", c.founded], ["HQ", c.hq_address || c.hq_location], ["Employees", c.employees_total != null ? CRM.num(c.employees_total) : null],
      ["Their broker", c.existing_tenant_rep], ["Added", CRM.fmtDate(c.created_at)]];
    el.querySelector("#cDet .b").innerHTML = '<div class="rc-kv2">' + kv.filter(function (x) { return x[1]; }).map(function (x) { return '<div class="k">' + E(x[0]) + "</div><div>" + E(x[1]) + "</div>"; }).join("") + "</div>" +
      (c.notes ? '<div class="crm-tl"><div class="body" style="margin-top:10px">' + E(c.notes) + "</div></div>" : "");
  }

  function editCompany(c, done) {
    var f = function (k, label, type) { return '<div class="crm-field"><label>' + label + '</label><input type="' + (type || "text") + '" name="' + k + '" value="' + E(c[k] == null ? "" : c[k]) + '"></div>'; };
    CRM.modal({
      title: "Edit " + c.name, body: f("name", "Name") +
        '<div class="crm-grid2">' + f("website", "Website", "url") + f("domain", "Domain") + "</div>" +
        '<div class="crm-grid2">' + f("industry", "Industry") + f("corporate_phone", "Main phone", "tel") + "</div>" +
        '<div class="crm-grid2">' + f("hq_location", "City / HQ") + f("employees_total", "Employees", "number") + "</div>" +
        '<div class="crm-grid2">' + f("linkedin_url", "LinkedIn", "url") + f("existing_tenant_rep", "Their current broker") + "</div>" +
        '<div class="crm-field"><label>Notes</label><textarea name="notes">' + E(c.notes || "") + "</textarea></div>",
      actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, w) {
        var d = CRM.formData(w.querySelector(".crm-modal-b"));
        if (!L.clean(d.name)) { CRM.toast("A company needs a name.", "err"); return false; }
        d.name = L.clean(d.name);
        d.employees_total = d.employees_total == null ? null : Math.max(0, parseInt(d.employees_total, 10) || 0);
        if (!d.domain && d.website) d.domain = L.normDomain(d.website) || null;
        return saveCompany(c, d).then(function () { CRM.toast("Saved"); done(); }, function (e) {
          if (/duplicate|unique/i.test(e.message || "")) { CRM.toast("Another company already has that name.", "err"); return false; }
          throw e;
        });
      } }]
    });
  }

  var buildingsCache = null, marketCache = null;
  function editTenancy(c, t, done) {
    t = t || {};
    var bd = t.building || {};
    var f = function (k, label, type, v, extra) { return '<div class="crm-field"><label>' + label + '</label><input type="' + (type || "text") + '" name="' + k + '" value="' + E(v == null ? "" : v) + '"' + (extra || "") + "></div>"; };
    var m = CRM.modal({
      title: t.id ? "Edit space" : "Add space", body:
        '<div class="crm-field"><label>Building address</label><input type="text" name="address" list="rcBldList" autocomplete="off" placeholder="Start typing, e.g. 100 Main St" value="' + E(bd.address || "") + '"><datalist id="rcBldList"></datalist></div>' +
        '<div class="crm-grid2">' + f("city", "City", "text", bd.city) + f("suite", "Suite", "text", t.suite) + "</div>" +
        '<div class="crm-grid2">' + f("sf_actual", "Leased SF", "number", t.sf_actual, ' min="0"') + f("sf_estimated", "Estimated SF", "number", t.sf_estimated, ' min="0"') + "</div>" +
        '<div class="crm-grid2">' + f("lease_expiration", "Lease expires", "date", t.lease_expiration) + f("market_rent_psf", "Rent ($/SF per year)", "number", t.market_rent_psf, ' step="0.01" min="0"') + "</div>" +
        '<div class="crm-grid2">' + f("floor", "Floor", "text", t.floor) + '<div class="crm-field"><label>Verified as</label><select name="classification">' + opts(CLASS_LABEL, t.classification || "direct_tenant") + "</select></div></div>" +
        f("lease_expiration_note", "Lease note (when there's no exact date)", "text", t.lease_expiration_note) +
        '<div class="crm-field"><label>Notes</label><textarea name="notes">' + E(t.notes || "") + "</textarea></div>" +
        '<p class="rc-note">Leave Leased SF empty if you only have an estimate.</p>',
      actions: (t.id ? [{ label: "Remove", danger: true, onClick: function () {
        return CRM.confirm("Remove this space from " + c.name + "? Its outreach history stays on the timeline.", "Remove", true).then(function (ok) {
          if (!ok) return false;
          return CRM.q(CRM.sb.from("prospect_tenancies").delete().eq("id", t.id)).then(function () { CRM.toast("Removed"); done(); });
        });
      } }] : []).concat([{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, w) {
        var d = CRM.formData(w.querySelector(".crm-modal-b"));
        var address = L.clean(d.address);
        if (!address) { CRM.toast("Add the building address.", "err"); return false; }
        var num = function (v, int) { if (v == null || v === "") return null; var n = int ? parseInt(v, 10) : parseFloat(v); return isFinite(n) && n >= 0 ? n : null; };
        return Promise.all([loadBuildings(), loadMarket()]).then(function (r) {
          var b = r[0].filter(function (x) { return L.nameKey(x.address) === L.nameKey(address); })[0];
          if (b) {
            if (d.city && !b.city) CRM.q(CRM.sb.from("prospect_buildings").update({ city: d.city }).eq("id", b.id)).catch(function () {});
            return b.id;
          }
          if (!r[1]) throw new Error("No market is set up yet, so a new building can't be added.");
          return CRM.q(CRM.sb.from("prospect_buildings").insert({ org_id: CRM.me.org_id, market_id: r[1], address: address, city: d.city || null }).select("id,address,city,name").single())
            .then(function (nb) { buildingsCache.push(nb); return nb.id; });
        }).then(function (buildingId) {
          var row = { building_id: buildingId, suite: d.suite, floor: d.floor, sf_actual: num(d.sf_actual, true), sf_estimated: num(d.sf_estimated, true),
            lease_expiration: d.lease_expiration, lease_expiration_note: d.lease_expiration_note, market_rent_psf: num(d.market_rent_psf),
            classification: d.classification || "direct_tenant", notes: d.notes };
          if (t.id) return CRM.q(CRM.sb.from("prospect_tenancies").update(row).eq("id", t.id));
          row.org_id = CRM.me.org_id; row.company_id = c.id;
          return CRM.q(CRM.sb.from("prospect_tenancies").insert(row));
        }).then(function () { CRM.toast("Saved"); done(); }, function (e) {
          if (/duplicate|unique/i.test(e.message || "")) { CRM.toast("This company already has that suite in that building.", "err"); return false; }
          throw e;
        });
      } }])
    });
    loadBuildings().then(function (bs) {
      var dl = m.el.querySelector("#rcBldList");
      if (dl) dl.innerHTML = bs.map(function (b) { return '<option value="' + E(b.address) + '">' + E([b.name, b.city].filter(Boolean).join(", ")) + "</option>"; }).join("");
    }).catch(function () {});
  }
  function loadBuildings() {
    if (buildingsCache) return Promise.resolve(buildingsCache);
    return fetchAll(function () { return CRM.sb.from("prospect_buildings").select("id,address,city,name").order("address"); }, 5000).then(function (b) { buildingsCache = b; return b; });
  }
  function loadMarket() {
    if (marketCache) return Promise.resolve(marketCache);
    return CRM.q(CRM.sb.from("prospect_markets").select("id").order("created_at").limit(1)).then(function (r) { marketCache = r && r[0] ? r[0].id : null; return marketCache; });
  }

  /* ================================================================ person page */
  function savePerson(p, patch) {
    return CRM.q(CRM.sb.from("prospect_contacts").update(patch).eq("id", p.id)).then(function () { Object.assign(p, patch); });
  }
  function renderPerson(el, args) {
    injectCss();
    var id = args[0];
    if (!id) { CRM.go("people"); return; }
    return CRM.q(CRM.sb.from("prospect_contacts").select("*,company:prospect_companies(id,name,role,status,domain,website)").eq("id", id).maybeSingle()).then(function (p) {
      if (!p) { el.innerHTML = CRM.empty("This person wasn't found. They may have been removed.", '<a class="crm-btn" href="#people">Back to people</a>'); return; }
      drawPerson(el, p);
    });
  }

  function drawPerson(el, p) {
    document.title = "Vantage — " + p.full_name;
    var co = p.company || {};
    el.innerHTML = '<a class="crm-back" href="#people">← People</a>' +
      '<div class="crm-head"><div><h1>' + E(p.full_name) + '</h1><div class="sub">' + (p.title ? E(p.title) + " at " : "") + '<a href="#company/' + p.company_id + '">' + E(co.name || "Company") + "</a></div></div>" +
      '<div class="crm-actions"><button class="crm-btn primary" id="rcEmail">Email</button><button class="crm-btn" id="rcLusha">Look up email &amp; phone</button><button class="crm-btn" id="rcEditPe">Edit</button></div></div>' +
      '<div class="rc-headctl"><label>Owner <select id="rcOwner"><option value="">Unassigned</option>' + CRM.ownerOptions(p.owner_id) + "</select></label>" +
      '<label>Role <select id="rcCRole"><option value="">—</option>' + opts(ROLE_LABEL, p.contact_role) + "</select></label>" +
      '<label><input type="checkbox" id="rcDm"' + (p.is_lease_dm ? " checked" : "") + '> Signs or drives the lease</label></div>' +
      '<div id="rcTags" style="margin:6px 0 16px"></div>' +
      '<div class="crm-cols"><div>' + card("pContact", "Contact") + '<div class="crm-card"><h3><span>Activity</span></h3><div id="pTl"></div></div></div><div>' +
      card("pMkt", "Marketing email") + card("pSeq", "Sequence") + card("pTasks", "Tasks") + card("pRel", "Relationships") + card("pCustom", "Custom fields") +
      "</div></div>";

    el.querySelector("#rcOwner").onchange = function (e) { savePerson(p, { owner_id: e.target.value || null }).then(function () { CRM.toast("Saved"); drawSeq(); }, fail); };
    el.querySelector("#rcCRole").onchange = function (e) { savePerson(p, { contact_role: e.target.value || null }).then(function () { CRM.toast("Saved"); }, fail); };
    el.querySelector("#rcDm").onchange = function (e) { savePerson(p, { is_lease_dm: e.target.checked }).then(function () { CRM.toast("Saved"); }, fail); };
    tagEditor(el.querySelector("#rcTags"), p.tags, function (tags) { return savePerson(p, { tags: tags }); });

    // email
    var emailBtn = el.querySelector("#rcEmail");
    if (!p.work_email && !p.personal_email) { emailBtn.disabled = true; emailBtn.title = "No email on file"; }
    emailBtn.onclick = function () {
      if (typeof CRM.composeEmail === "function") { CRM.composeEmail({ contactId: p.id }); return; }
      location.href = CRM.safeUrl("mailto:" + (p.work_email || p.personal_email));
    };
    // Lusha
    el.querySelector("#rcLusha").onclick = function () {
      var btn = this;
      CRM.confirm("This uses one Lusha credit. Look up " + p.full_name + "'s email and phone? Only empty fields are filled in.", "Look up").then(function (ok) {
        if (!ok) return;
        btn.disabled = true; btn.textContent = "Looking up…";
        CRM.api("crm-enrich", { contact_id: p.id }).then(function (r) {
          var saved = r.saved || [];
          CRM.toast(saved.length ? "Found and saved: " + saved.join(", ") : (r.message || "Nothing new found."));
          if (saved.length) renderPerson(el, [p.id]);
          else { btn.disabled = false; btn.textContent = "Look up email & phone"; }
        }, function (e) { btn.disabled = false; btn.textContent = "Look up email & phone"; fail(e); });
      });
    };
    el.querySelector("#rcEditPe").onclick = function () { editPerson(p, function () { renderPerson(el, [p.id]); }); };

    // contact card
    function tel(n) { return n ? '<a href="' + E(CRM.safeUrl("tel:" + n.replace(/[^\d+]/g, ""))) + '">' + E(n) + "</a>" : null; }
    function mail(a) { return a ? '<a href="' + E(CRM.safeUrl("mailto:" + a)) + '">' + E(a) + "</a>" : null; }
    var addr = [[p.mail_street, p.mail_suite].filter(Boolean).join(", "), [p.mail_city, [p.mail_state, p.mail_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).map(E).join("<br>");
    var rows = [["Email", p.work_email ? mail(p.work_email) + (p.email_status === "bounced" ? " " + CRM.badge("Bounced", "red") : "") : null], ["Personal email", mail(p.personal_email)],
      ["Direct", tel(p.direct_phone)], ["Mobile", tel(p.mobile_phone)],
      ["LinkedIn", p.linkedin_url ? '<a href="' + E(CRM.safeUrl(p.linkedin_url)) + '" target="_blank" rel="noopener">Profile</a>' : null],
      ["Location", p.location ? E(p.location) : null], ["Mailing address", addr || null]];
    el.querySelector("#pContact .b").innerHTML = '<div class="rc-kv2">' + rows.map(function (r) {
      return '<div class="k">' + E(r[0]) + "</div><div>" + (r[1] || '<span class="crm-faint">—</span>') + "</div>";
    }).join("") + "</div>" +
      '<div style="display:flex;gap:18px;flex-wrap:wrap;margin-top:12px"><label class="crm-check"><input type="checkbox" data-t="do_not_call"' + (p.do_not_call ? " checked" : "") + "> Do not call</label>" +
      '<label class="crm-check"><input type="checkbox" data-t="do_not_mail"' + (p.do_not_mail ? " checked" : "") + "> Do not send letters</label></div>" +
      (p.notes ? '<div class="crm-tl"><div class="body">' + E(p.notes) + "</div></div>" : "");
    el.querySelectorAll("#pContact [data-t]").forEach(function (cb) {
      cb.onchange = function () { var x = {}; x[cb.getAttribute("data-t")] = cb.checked; savePerson(p, x).then(function () { CRM.toast("Saved"); }, fail); };
    });

    CRM.renderTimeline(el.querySelector("#pTl"), { companyId: p.company_id, contactId: p.id });
    drawMarketing(el.querySelector("#pMkt .b"), p);
    function drawSeq() { drawSequence(el.querySelector("#pSeq .b"), p); }
    drawSeq();
    renderTasks(el.querySelector("#pTasks .b"), { contact_id: p.id, company_id: p.company_id });
    renderPersonRels(el.querySelector("#pRel .b"), p);
    renderCustom(el.querySelector("#pCustom .b"), "contact", p.custom, function (next) { return savePerson(p, { custom: next }); });
  }

  var SUPP_WHY = { unsubscribed: "they unsubscribed", bounced: "their address bounced", complained: "they marked our email as spam", manual: "added by hand" };
  // the firm's do-not-email row for this person's address (null when none, or before crm-marketing.sql)
  function suppressionFor(p) {
    var key = String(p.work_email || "").trim().toLowerCase();
    if (!key) return Promise.resolve(null);
    return CRM.q(CRM.sb.from("crm_suppressions").select("id,reason,created_at").eq("email_key", key).limit(1)).then(function (r) { return (r && r[0]) || null; }, function () { return null; });
  }
  function drawMarketing(b, p) {
    return suppressionFor(p).then(function (sup) { drawMarketingWith(b, p, sup); });
  }
  function drawMarketingWith(b, p, sup) {
    var s = p.marketing_status || "none";
    var h = '<div class="rc-kv2"><div class="k">Status</div><div>' + mktBadge(s) + "</div>";
    if (sup) h += '<div class="k">Do-not-email</div><div>On the firm\'s do-not-email list (' + E(SUPP_WHY[sup.reason] || sup.reason) + ")</div>";
    if (p.consent_source) h += '<div class="k">How they agreed</div><div>' + E(p.consent_source) + "</div>";
    if (p.consent_at) h += '<div class="k">Since</div><div>' + E(CRM.fmtDate(p.consent_at)) + "</div>";
    if (p.unsubscribed_at) h += '<div class="k">Unsubscribed</div><div>' + E(CRM.fmtDate(p.unsubscribed_at)) + "</div>";
    h += "</div>";
    h += '<p class="rc-note">This is only for newsletters and campaigns. Personal emails from you are not affected.</p><div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">';
    if (s !== "subscribed") h += '<button class="crm-btn sm" id="rcSub">Mark subscribed</button>';
    if (s !== "unsubscribed") h += '<button class="crm-btn sm danger" id="rcUnsub">Unsubscribe</button>';
    if (sup && CRM.isAdmin()) h += '<button class="crm-btn sm" id="rcLift">Lift do-not-email</button>';
    b.innerHTML = h + "</div>";
    var sub = b.querySelector("#rcSub"), un = b.querySelector("#rcUnsub"), lift = b.querySelector("#rcLift");
    if (lift) lift.onclick = function () {
      CRM.confirm("Take " + (p.work_email || "this address") + " off the do-not-email list? Marketing email can reach them again once they're subscribed.", "Lift do-not-email", true).then(function (ok) {
        if (!ok) return;
        CRM.q(CRM.sb.from("crm_suppressions").delete().eq("id", sup.id).select("id")).then(function (gone) {
          if (!gone || !gone.length) { CRM.toast("Only an admin can lift it.", "err"); return; }
          CRM.logTouch({ org_id: CRM.me.org_id, company_id: p.company_id, contact_id: p.id, touch_type: "system", source: "manual",
            notes: "Taken off the do-not-email list by " + CRM.teamName(CRM.me.id) + " (was: " + (SUPP_WHY[sup.reason] || sup.reason) + ")" }).catch(function () {});
          CRM.toast("Lifted"); drawMarketing(b, p);
        }, fail);
      });
    };
    if (sub) sub.onclick = function () {
      var wasOut = s === "unsubscribed" || s === "complained";
      if (!p.work_email) { CRM.toast("Add an email address first.", "err"); return; }
      CRM.modal({
        title: "Mark subscribed", body: (sup ? '<p style="color:#B42318"><b>This address stays on the firm\'s do-not-email list</b> (' + E(SUPP_WHY[sup.reason] || sup.reason) + "), so no marketing email goes to it until an admin lifts it" +
            (CRM.isAdmin() ? " with <b>Lift do-not-email</b>" : "") + ".</p>" : "") + (wasOut ? '<p style="color:#B42318"><b>' + E(p.full_name) + " opted out" + (p.unsubscribed_at ? " on " + E(CRM.fmtDate(p.unsubscribed_at)) : "") + ".</b> Only re-subscribe them if they asked you to.</p>" : "") +
          '<div class="crm-field"><label>' + (wasOut ? "Why are you re-subscribing them? (required)" : "How did they agree to marketing email? (required)") + '</label><textarea name="note" placeholder="e.g. Asked to get the market report at lunch on Dec 3"></textarea></div>',
        actions: [{ label: "Cancel" }, { label: "Mark subscribed", primary: true, onClick: function (close, w) {
          var note = L.clean(w.querySelector("textarea").value);
          if (note.length < 5) { CRM.toast("Say how they agreed. A few words is enough.", "err"); return false; }
          var patch = { marketing_status: "subscribed", consent_source: ("manual: " + note).slice(0, 300), consent_at: nowIso() };
          return savePerson(p, patch).then(function () {
            CRM.logTouch({ org_id: CRM.me.org_id, company_id: p.company_id, contact_id: p.id, touch_type: "system", source: "manual", notes: (wasOut ? "Re-subscribed to marketing email: " : "Subscribed to marketing email: ") + note }).catch(function () {});
            CRM.toast(sup ? "Subscribed. The address stays on the do-not-email list until an admin lifts it." : "Subscribed"); drawMarketing(b, p);
          });
        } }]
      });
    };
    if (un) un.onclick = function () {
      CRM.confirm("Unsubscribe " + p.full_name + " from newsletters and campaigns?", "Unsubscribe", true).then(function (ok) {
        if (!ok) return;
        savePerson(p, { marketing_status: "unsubscribed", unsubscribed_at: nowIso() }).then(function () {
          CRM.logTouch({ org_id: CRM.me.org_id, company_id: p.company_id, contact_id: p.id, touch_type: "system", source: "manual", notes: "Unsubscribed from marketing email by " + CRM.teamName(CRM.me.id) }).catch(function () {});
          CRM.toast("Unsubscribed"); drawMarketing(b, p);
        }, fail);
      });
    };
  }

  function drawSequence(b, p) {
    CRM.q(CRM.sb.from("prospect_enrollments").select("*").eq("contact_id", p.id).maybeSingle()).then(function (en) {
      var allowed = canEnroll(p.owner_id), h = "";
      if (!en) h += '<p class="crm-faint">Not in a sequence.</p>';
      else {
        h += '<div class="rc-kv2"><div class="k">Status</div><div>' + seqBadge(en.status) + "</div>" +
          '<div class="k">Sequence</div><div>' + E(en.program || "—") + "</div>" +
          '<div class="k">Step done</div><div>' + E(en.step || 0) + "</div>" +
          (en.next_touch_date && (en.status === "active") ? '<div class="k">Next touch</div><div>' + E(CRM.fmtDate(en.next_touch_date)) + "</div>" : "") +
          '<div class="k">Started</div><div>' + E(CRM.fmtDate(en.enrolled_at)) + "</div></div>";
      }
      h += '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">';
      var restartable = !en || ["stopped", "complete"].indexOf(en.status) >= 0;
      if (allowed) {
        if (restartable && typeof CRM.enrollInSequence === "function") h += '<button class="crm-btn sm primary" data-s="enroll">' + (en ? "Enroll again" : "Enroll") + "</button>";
        if (en && en.status === "active") h += '<button class="crm-btn sm" data-s="pause">Pause</button>';
        if (en && en.status === "paused") h += '<button class="crm-btn sm" data-s="resume">Resume</button>';
        if (en && ["active", "paused"].indexOf(en.status) >= 0) h += '<button class="crm-btn sm danger" data-s="stop">Stop</button>';
      }
      h += "</div>";
      if (!allowed) h += '<p class="rc-note">Only ' + E(CRM.teamName(p.owner_id)) + " (the owner) or an admin can change this person's sequence.</p>";
      if (p.do_not_call || p.do_not_mail) h += '<p class="rc-note">' + [p.do_not_call ? "Do not call" : null, p.do_not_mail ? "Do not send letters" : null].filter(Boolean).join(" · ") + " is on.</p>";
      b.innerHTML = h;
      b.querySelectorAll("[data-s]").forEach(function (btn) {
        btn.onclick = function () {
          var a = btn.getAttribute("data-s"), redraw = function () { drawSequence(b, p); };
          btn.disabled = true;
          var job;
          if (a === "enroll") job = Promise.resolve(CRM.enrollInSequence([p.id]));
          else if (a === "pause") job = CRM.q(CRM.sb.from("prospect_enrollments").update({ status: "paused" }).eq("id", en.id)).then(function () { CRM.toast("Paused"); });
          else if (a === "resume") job = CRM.q(CRM.sb.from("prospect_enrollments").update({ status: "active" }).eq("id", en.id)).then(function () { CRM.toast("Resumed"); });
          else if (a === "stop") job = CRM.confirm("Stop the sequence for " + p.full_name + "? Anything waiting to go out for them is skipped.", "Stop", true).then(function (ok) {
            if (!ok) return;
            // the outreach engine's own stop: also skips their waiting drafts
            return CRM.token().then(function (tok) {
              return fetch("/.netlify/functions/bd-prospects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: tok, action: "stop", enrollment_id: en.id }) });
            }).then(function (res) { return res.json().catch(function () { return {}; }).then(function (j) { if (!res.ok || j.error) throw new Error(j.error || "Couldn't stop the sequence."); CRM.toast("Stopped"); }); });
          });
          Promise.resolve(job).then(redraw, function (e) { btn.disabled = false; fail(e); });
        };
      });
    }).catch(function () { b.innerHTML = '<p class="crm-faint">Sequences aren\'t set up yet.</p>'; });
  }

  function editPerson(p, done) {
    var f = function (k, label, type) { return '<div class="crm-field"><label>' + label + '</label><input type="' + (type || "text") + '" name="' + k + '" value="' + E(p[k] == null ? "" : p[k]) + '"></div>'; };
    var picker;
    var m = CRM.modal({
      title: "Edit " + p.full_name, wide: true, body:
        '<div class="crm-grid2">' + f("first_name", "First name") + f("last_name", "Last name") + "</div>" +
        '<div class="crm-grid2"><div class="crm-field"><label>Company</label><div class="rc-cop"></div></div>' + f("title", "Job title") + "</div>" +
        '<div class="crm-grid2">' + f("work_email", "Work email", "email") + f("personal_email", "Personal email", "email") + "</div>" +
        '<div class="crm-grid3">' + f("direct_phone", "Direct phone", "tel") + f("mobile_phone", "Mobile", "tel") + f("location", "Location") + "</div>" +
        f("linkedin_url", "LinkedIn", "url") +
        '<div class="crm-grid2">' + f("mail_street", "Mailing street") + f("mail_suite", "Suite") + "</div>" +
        '<div class="crm-grid3">' + f("mail_city", "City") + f("mail_state", "State") + f("mail_zip", "ZIP") + "</div>" +
        '<div class="crm-field"><label>Notes</label><textarea name="notes">' + E(p.notes || "") + "</textarea></div>",
      actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: function (close, w) {
        var d = CRM.formData(w.querySelector(".crm-modal-b"));
        var full = L.clean((d.first_name || "") + " " + (d.last_name || ""));
        if (!full) { CRM.toast("Add a name.", "err"); return false; }
        d.full_name = full;
        if (d.work_email) { d.work_email = L.clean(d.work_email).toLowerCase(); if (!L.validEmail(d.work_email)) { CRM.toast("That work email doesn't look right.", "err"); return false; } }
        var co = picker.get();
        if (!co) { CRM.toast("Pick a company.", "err"); return false; }
        var coP = co.id ? Promise.resolve({ id: co.id }) : createCompany({ name: co.newName });
        return coP.then(function (c) {
          var moved = c.id !== p.company_id;
          d.company_id = c.id;
          return savePerson(p, d).then(function () {
            if (moved) CRM.q(CRM.sb.from("prospect_enrollments").update({ company_id: c.id }).eq("contact_id", p.id)).catch(function () {});
            CRM.toast("Saved"); done();
          });
        }, null).catch(function (e) {
          if (/duplicate|unique/i.test(e.message || "")) { CRM.toast("Someone with this name is already at that company.", "err"); return false; }
          throw e;
        });
      } }]
    });
    picker = companyPicker(m.el.querySelector(".rc-cop"), { id: p.company_id, name: (p.company && p.company.name) || "" });
  }

  /* ================================================================ CSV import */
  var IMPORT_CAP = 10000;
  function renderImport(el) {
    injectCss();
    var st = { name: "", headers: [], rows: [], mapping: [], custom: [], plan: null, busy: false };
    el.innerHTML = '<a class="crm-back" href="#people">← People</a>' +
      '<div class="crm-head"><div><h1>Import people and companies</h1><div class="sub">From a spreadsheet saved as CSV. Nothing is saved until you press Import.</div></div></div>' +
      '<div class="crm-card"><h3><span>1. Choose a file</span></h3><div class="rc-drop" id="iDrop"><p>Drop a CSV file here, or</p>' +
      '<label class="crm-btn primary" style="cursor:pointer">Choose a file<input type="file" id="iFile" accept=".csv,text/csv,.txt" style="display:none"></label>' +
      '<p class="rc-note">In Excel or Google Sheets use File → Save as / Download → CSV. Up to ' + CRM.num(IMPORT_CAP) + ' rows at a time.</p><p id="iFileName" style="font-weight:700;margin-top:8px"></p></div></div>' +
      '<div id="iMap"></div><div id="iPrev"></div><div id="iRun"></div>';
    var drop = el.querySelector("#iDrop");
    CRM.q(CRM.sb.from("crm_custom_fields").select("key,label,field_type").eq("entity", "contact").order("sort_order")).then(function (f) { st.custom = f || []; }, function () { st.custom = []; });

    function readFile(file) {
      if (!file) return;
      if (file.size > 15 * 1024 * 1024) { CRM.toast("That file is too big (over 15 MB). Split it into smaller files.", "err"); return; }
      var fr = new FileReader();
      fr.onload = function () {
        var rows = L.parseCSV(fr.result);
        if (rows.length < 2) { CRM.toast("That file has no rows under the header.", "err"); return; }
        if (rows.length - 1 > IMPORT_CAP) { CRM.toast("That file has " + CRM.num(rows.length - 1) + " rows. Split it into files of " + CRM.num(IMPORT_CAP) + " or fewer.", "err"); return; }
        st.name = file.name; st.headers = rows[0].map(function (h, i) { return L.clean(h) || "Column " + (i + 1); });
        var w = st.headers.length;
        st.rows = rows.slice(1).map(function (r) { r = r.slice(0, Math.max(w, r.length)); while (r.length < w) r.push(""); return r; });
        st.mapping = L.autoMap(st.headers, st.custom);
        st.plan = null;
        el.querySelector("#iFileName").textContent = file.name + " · " + CRM.num(st.rows.length) + " rows";
        el.querySelector("#iPrev").innerHTML = ""; el.querySelector("#iRun").innerHTML = "";
        drawMap();
      };
      fr.onerror = function () { CRM.toast("Couldn't read that file.", "err"); };
      fr.readAsText(file);
    }
    el.querySelector("#iFile").onchange = function (e) { readFile(e.target.files[0]); e.target.value = ""; };
    drop.addEventListener("dragover", function (e) { e.preventDefault(); drop.classList.add("on"); });
    drop.addEventListener("dragleave", function () { drop.classList.remove("on"); });
    drop.addEventListener("drop", function (e) { e.preventDefault(); drop.classList.remove("on"); readFile(e.dataTransfer.files[0]); });

    function fieldOptions(sel) {
      var h = '<option value="">Don\'t import</option>' + L.FIELDS.map(function (f) { return '<option value="' + f.key + '"' + (f.key === sel ? " selected" : "") + ">" + E(f.label) + "</option>"; }).join("");
      if (st.custom.length) h += '<optgroup label="Custom fields">' + st.custom.map(function (f) { var k = "custom:" + f.key; return '<option value="' + E(k) + '"' + (k === sel ? " selected" : "") + ">" + E(f.label) + "</option>"; }).join("") + "</optgroup>";
      return h;
    }
    function drawMap() {
      var m = el.querySelector("#iMap");
      var sample = function (i) { for (var r = 0; r < Math.min(st.rows.length, 20); r++) if (L.clean(st.rows[r][i])) return L.clean(st.rows[r][i]); return ""; };
      m.innerHTML = '<div class="crm-card"><h3><span>2. Match your columns</span></h3><p class="rc-note" style="margin:0 0 10px">We guessed where each column goes. Change any that are wrong.</p>' +
        '<div class="crm-tblwrap"><table class="crm-tbl rc-map"><thead><tr><th>Your column</th><th>Example</th><th>Goes to</th></tr></thead><tbody>' +
        st.headers.map(function (h, i) {
          var ex = sample(i);
          return "<tr><td><b>" + E(h) + '</b></td><td class="crm-faint">' + E(ex.length > 40 ? ex.slice(0, 40) + "…" : ex) + '</td><td><select data-i="' + i + '">' + fieldOptions(st.mapping[i]) + "</select></td></tr>";
        }).join("") + "</tbody></table></div></div>" +
        '<div class="crm-card"><h3><span>3. Choose how to bring them in</span></h3>' +
        '<div class="crm-grid3"><div class="crm-field"><label>Owner</label><select name="owner">' + CRM.ownerOptions(CRM.me.id) + "</select></div>" +
        '<div class="crm-field"><label>New companies are</label><select name="ctype">' + opts(TYPE_LABEL, "tenant") + "</select></div>" +
        '<div class="crm-field"><label>Tags to add</label><input type="text" name="tags" placeholder="e.g. Holiday party 2026"></div></div>' +
        '<div style="margin-bottom:12px"><span class="crm-lbl">Marketing email</span>' +
        '<label class="crm-check"><input type="radio" name="consent" value="none" checked> Existing clients or contacts (no sign-up). They won\'t get newsletters until they agree.</label>' +
        '<label class="crm-check"><input type="radio" name="consent" value="subscribed"> They agreed to receive marketing email (for example, they signed up for the newsletter).</label>' +
        '<p class="rc-note">People who unsubscribed before stay unsubscribed either way.</p></div>' +
        (typeof CRM.addToList === "function" ? '<label class="crm-check"><input type="checkbox" name="tolist"> Add everyone imported to a list (you pick the list after the import)</label>' : "") +
        '<div style="display:flex;justify-content:flex-end"><button class="crm-btn primary" id="iPreview">Preview</button></div></div>';
      m.querySelectorAll("select[data-i]").forEach(function (s) { s.onchange = function () { st.mapping[+s.getAttribute("data-i")] = s.value; st.plan = null; el.querySelector("#iRun").innerHTML = ""; }; });
      m.querySelector("#iPreview").onclick = function () { preview(this); };
    }

    function options() {
      var d = CRM.formData(el.querySelector("#iMap"));
      return { owner_id: d.owner || CRM.me.id, ctype: d.ctype || "tenant", addTags: (d.tags || "").split(",").map(L.clean).filter(Boolean),
        consent: d.consent === "subscribed" ? "subscribed" : "none", toList: !!d.tolist, filename: st.name, now: nowIso() };
    }

    function preview(btn) {
      var keys = st.mapping.filter(Boolean);
      var has = function (k) { return keys.indexOf(k) >= 0; };
      if (!has("full_name") && !has("first_name") && !has("last_name") && !has("email") && !has("company")) { CRM.toast("Match at least a name, email or company column.", "err"); return; }
      var dupes = keys.filter(function (k, i) { return keys.indexOf(k) !== i && k !== "notes" && k !== "tags"; });
      if (dupes.length) { CRM.toast("Two columns go to the same place. Set one of them to Don't import.", "err"); return; }
      btn.disabled = true; btn.textContent = "Checking…";
      var o = options();
      Promise.all([
        fetchAll(function () { return CRM.sb.from("prospect_companies").select("id,name,domain,website,industry,hq_location,owner_id,tags").order("id"); }),
        fetchAll(function () { return CRM.sb.from("prospect_contacts").select("id,company_id,full_name,first_name,last_name,work_email,title,direct_phone,mobile_phone,linkedin_url,location,notes,tags,custom,marketing_status,owner_id").order("id"); })
      ]).then(function (r) {
        btn.disabled = false; btn.textContent = "Preview";
        var records = st.rows.map(function (row) { return L.rowToRecord(row, st.mapping); });
        st.plan = L.planImport(records, { companies: r[0], contacts: r[1] }, o);
        st.opts = o;
        drawPreview();
      }, function (e) { btn.disabled = false; btn.textContent = "Preview"; fail(e); });
    }

    function actionBadge(it) {
      return { "new": CRM.badge("New", "green"), update: CRM.badge("Update", "blue"), skip: CRM.badge("Skip", "red"), company: CRM.badge("Company only") }[it.action];
    }
    function drawPreview() {
      var p = st.plan, c = p.counts;
      var work = c["new"] + c.update + c.company + Object.keys(p.companyPatches).length;
      el.querySelector("#iPrev").innerHTML = '<div class="crm-card"><h3><span>4. Check before importing</span></h3>' +
        '<div class="crm-stats"><div class="crm-stat"><div class="l">New people</div><div class="n">' + CRM.num(c["new"]) + '</div></div>' +
        '<div class="crm-stat"><div class="l">People updated</div><div class="n">' + CRM.num(c.update) + '</div></div>' +
        '<div class="crm-stat"><div class="l">New companies</div><div class="n">' + CRM.num(c.newCompanies) + '</div></div>' +
        '<div class="crm-stat"><div class="l">Skipped</div><div class="n">' + CRM.num(c.skip) + "</div></div></div>" +
        '<p class="rc-note" style="margin:0 0 10px">First 10 rows. Existing details are never blanked out, and nobody who unsubscribed is subscribed again.' +
        (st.opts.consent === "subscribed" ? " New people with an email are marked subscribed (source: csv:" + E(st.name) + ")." : "") + "</p>" +
        '<div class="crm-tblwrap"><table class="crm-tbl"><thead><tr><th>Row</th><th>Person</th><th>Company</th><th>What happens</th></tr></thead><tbody>' +
        p.items.slice(0, 10).map(function (it) {
          var r = it.rec;
          return "<tr><td>" + it.row + "</td><td>" + E(r.full_name || "—") + (r.email ? '<span class="sub">' + E(r.email) + "</span>" : "") + "</td><td>" + E(r.company || "—") +
            (it.companyKey && !it.companyId && p.newCompanies[it.companyKey] ? '<span class="sub">new company</span>' : "") + "</td><td>" + actionBadge(it) +
            (it.reasons.length ? '<span class="sub">' + E(it.reasons.join("; ")) + "</span>" : "") + "</td></tr>";
        }).join("") + "</tbody></table></div>" +
        '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button class="crm-btn primary" id="iGo"' + (work ? "" : " disabled") + ">Import " + CRM.num(c["new"] + c.update + c.company) + " rows</button></div></div>";
      el.querySelector("#iGo").onclick = function () { this.disabled = true; run(); };
    }

    function run() {
      var p = st.plan, o = st.opts, items = p.items;
      var newCo = Object.keys(p.newCompanies).map(function (k) { return p.newCompanies[k]; });
      var coPatchIds = Object.keys(p.companyPatches);
      var work = items.filter(function (it) { return it.action === "new" || it.action === "update"; });
      var total = newCo.length + coPatchIds.length + work.length || 1, doneN = 0;
      var res = { created: 0, updated: 0, companies: 0, companyUpdates: 0, skipped: [], contactIds: [] };
      items.forEach(function (it) { if (it.action === "skip") res.skipped.push({ row: it.row, reason: it.reasons.join("; ") || "skipped" }); });
      var runEl = el.querySelector("#iRun");
      el.querySelector("#iMap").style.display = "none";
      runEl.innerHTML = '<div class="crm-card"><h3><span>Importing…</span></h3><div class="rc-prog"><i></i></div><p class="rc-note" id="iMsg">Starting</p></div>';
      var bar = runEl.querySelector(".rc-prog i"), msg = runEl.querySelector("#iMsg");
      function tick(n, text) { doneN += n; bar.style.width = Math.min(100, Math.round(doneN / total * 100)) + "%"; if (text) msg.textContent = text; }
      var keyToId = {};
      items.forEach(function (it) { if (it.companyId && it.companyKey) keyToId[it.companyKey] = it.companyId; });

      // 1) new companies
      var step = Promise.resolve();
      L.chunk(newCo, 200).forEach(function (part) {
        step = step.then(function () {
          var rows = part.map(function (nc) {
            return { org_id: CRM.me.org_id, name: nc.name, domain: nc.domain, website: nc.website, industry: nc.industry, hq_location: nc.hq_location,
              owner_id: o.owner_id, role: o.ctype, tags: o.addTags, source_file: o.filename };
          });
          return CRM.q(CRM.sb.from("prospect_companies").upsert(rows, { onConflict: "org_id,name_key", ignoreDuplicates: true }))
            .catch(function () { return pool(rows, 4, function (row) { return CRM.q(CRM.sb.from("prospect_companies").insert(row)).catch(function () {}); }); })
            .then(function () { return CRM.q(CRM.sb.from("prospect_companies").select("id,name_key").in("name_key", part.map(function (x) { return x.key; }))); })
            .then(function (got) { (got || []).forEach(function (g) { if (!keyToId[g.name_key]) { keyToId[g.name_key] = g.id; } }); res.companies += part.length; tick(part.length, "Created " + CRM.num(res.companies) + " companies"); });
        });
      });
      // 2) company updates (fill-ins)
      step = step.then(function () {
        return pool(coPatchIds, 6, function (id) {
          return CRM.q(CRM.sb.from("prospect_companies").update(p.companyPatches[id]).eq("id", id)).then(function () { res.companyUpdates++; }).catch(function () {}).then(function () { tick(1); });
        });
      });
      // 3) people, 200 rows at a time
      L.chunk(work, 200).forEach(function (part) {
        step = step.then(function () {
          var ins = [], insItems = [], ups = [];
          part.forEach(function (it) {
            if (it.action === "update") { ups.push(it); return; }
            var cid = it.companyId || keyToId[it.companyKey];
            if (!cid) { res.skipped.push({ row: it.row, reason: "its company couldn't be created" }); return; }
            ins.push(Object.assign({ org_id: CRM.me.org_id, company_id: cid, source: "csv", source_file: o.filename }, it.insert));
            insItems.push(it);
          });
          var a = !ins.length ? Promise.resolve() : CRM.q(CRM.sb.from("prospect_contacts").insert(ins).select("id")).then(function (got) {
            res.created += ins.length; (got || []).forEach(function (g) { res.contactIds.push(g.id); });
          }, function () {
            // one bad row fails the batch: retry one by one so the rest still go in
            return pool(ins, 4, function (row, k) {
              return CRM.q(CRM.sb.from("prospect_contacts").insert(row).select("id").single()).then(function (g) { res.created++; res.contactIds.push(g.id); }, function (e) {
                res.skipped.push({ row: insItems[k].row, reason: /duplicate|unique/i.test(e.message || "") ? "someone with this name is already at this company" : friendly(e) });
              });
            });
          });
          return a.then(function () {
            return pool(ups, 6, function (it) {
              return CRM.q(CRM.sb.from("prospect_contacts").update(it.patch).eq("id", it.contactId)).then(function () { res.updated++; res.contactIds.push(it.contactId); }, function (e) {
                res.skipped.push({ row: it.row, reason: /duplicate|unique/i.test(e.message || "") ? "would clash with someone already at this company" : friendly(e) });
              });
            });
          }).then(function () { tick(part.length, "Saved " + CRM.num(res.created + res.updated) + " of " + CRM.num(work.length) + " people"); });
        });
      });
      step.then(function () {
        bar.style.width = "100%";
        summary(res);
        CRM.emit("import:done", res);
        if (o.toList && typeof CRM.addToList === "function" && res.contactIds.length) {
          Promise.resolve(CRM.addToList(res.contactIds.slice())).catch(fail);
        }
      }, function (e) { fail(e); msg.textContent = "The import stopped: " + friendly(e) + ". Rows saved so far stay saved; importing the same file again skips them."; });
    }

    function summary(res) {
      var groups = {};
      res.skipped.forEach(function (s) { groups[s.reason] = (groups[s.reason] || 0) + 1; });
      res.skipped.sort(function (a, b) { return a.row - b.row; });
      var runEl = el.querySelector("#iRun");
      runEl.innerHTML = '<div class="crm-card"><h3><span>Import finished</span></h3>' +
        '<div class="crm-stats"><div class="crm-stat"><div class="l">People added</div><div class="n">' + CRM.num(res.created) + '</div></div>' +
        '<div class="crm-stat"><div class="l">People updated</div><div class="n">' + CRM.num(res.updated) + '</div></div>' +
        '<div class="crm-stat"><div class="l">Companies added</div><div class="n">' + CRM.num(res.companies) + '</div><div class="d">' + CRM.num(res.companyUpdates) + " filled in</div></div>" +
        '<div class="crm-stat"><div class="l">Skipped</div><div class="n">' + CRM.num(res.skipped.length) + "</div></div></div>" +
        (res.skipped.length ? "<p><b>Why rows were skipped</b></p><ul>" + Object.keys(groups).map(function (k) { return "<li>" + E(k) + " (" + groups[k] + ")</li>"; }).join("") + "</ul>" : "") +
        '<div class="crm-actions" style="margin-top:12px">' + (res.skipped.length ? '<button class="crm-btn" id="iDl">Download skipped rows</button>' : "") +
        '<a class="crm-btn primary" href="#people">Go to People</a><a class="crm-btn" href="#import" id="iAgain">Import another file</a></div></div>';
      var dl = runEl.querySelector("#iDl");
      if (dl) dl.onclick = function () {
        var out = [["Row", "Reason"].concat(st.headers)];
        res.skipped.forEach(function (s) { out.push([s.row, s.reason].concat(st.rows[s.row - 2] || [])); });
        var blob = new Blob(["\ufeff" + L.toCSV(out)], { type: "text/csv;charset=utf-8" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "skipped-" + (st.name || "import.csv").replace(/\.csv$/i, "") + ".csv";
        document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      };
      runEl.querySelector("#iAgain").onclick = function (e) { e.preventDefault(); CRM.refresh(); };
    }
  }

  /* ================================================================ routes */
  CRM.register("companies", { tab: "Companies", order: 20, render: renderCompanies });
  CRM.register("company", { parent: "companies", title: "Company", render: renderCompany });
  CRM.register("people", { tab: "People", order: 30, render: renderPeople });
  CRM.register("person", { parent: "people", title: "Person", render: renderPerson });
  CRM.register("import", { parent: "people", title: "Import", render: renderImport });
})(typeof window !== "undefined" ? window : globalThis);
