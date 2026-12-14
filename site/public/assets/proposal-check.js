// Vantage — proposal template pre-flight check.
//
// Before a letterhead proposal is merged, compare the tags the template
// actually uses against the values about to be filled in, so a proposal never
// goes out with a silent blank ("Base Rent: $ per square foot") or a tag the
// app doesn't know. Pure and dependency-free: used by deals.html and by
// tools/proposal-check.test.js.
(function (root) {
  "use strict";

  // Plain words for each tag, for the warning the broker reads.
  var LABELS = {
    client: "Client name", tenant: "Tenant name", building: "Building", rent_structure: "Rent structure",
    base_rent: "Base rent", opex: "Operating expenses", gross_rent: "Gross rent", size_sf: "Size (SF)",
    term_months: "Term (months)", term_years: "Term (years)", escalation: "Annual escalation", free_rent: "Free rent",
    ti: "TI allowance", notes: "Round notes", proposal_body: "Proposal text", broker: "Broker", date: "Date",
    LANDLORD_CONTACT_NAME: "Landlord contact", LANDLORD_COMPANY_NAME: "Landlord company", LANDLORD_CONTACT_SALUTATION: "Salutation",
    LANDLORD_LEGAL_NAME: "Landlord legal name", TENANT_NAME: "Tenant name", TENANT_LEGAL_NAME: "Tenant legal name",
    TENANT_WEBSITE: "Tenant website", BUILDING_ADDRESS: "Building address", BUILDING_CITY: "Building city",
    BUILDING_STATE_ZIP: "Building state and ZIP", BUILDING_CITY_STATE: "Building city and state", BUILDING_SUITE: "Suite",
    SUITE_NUMBER: "Suite number", RENTABLE_SQUARE_FEET: "Rentable square feet", LEASE_TERM_WORDS: "Lease term",
    LEASE_TERM_YEARS: "Lease term", COMMENCEMENT_DATE: "Commencement date", BASE_RENT_PSF_MONTH: "Base rent",
    ANNUAL_INCREASE_WORDS: "Annual increase", ANNUAL_INCREASE_PCT: "Annual increase", BASE_YEAR: "Base year",
    PARKING_SPACES: "Parking spaces", BROKER_LICENSE_NUMBER: "Broker license number", PROPOSAL_DATE: "Date"
  };
  // Optional by nature: leaving these empty is normal, not a mistake.
  var OPTIONAL = { notes: 1, proposal_body: 1, TENANT_WEBSITE: 1, opex: 1 };

  // Word stores a typed tag across several XML runs; dropping the markup rejoins it.
  // Tracked-change deletions and field instructions are never merged, so they are left out.
  function xmlToText(xml) {
    return String(xml || "")
      .replace(/<w:(delText|instrText)\b[^>]*>[\s\S]*?<\/w:\1>/g, "")
      .replace(/<[^>]+>/g, "");
  }

  // Every distinct tag name in the template text, for the given brace style.
  function tagsIn(text, doubleBrace) {
    var re = doubleBrace ? /\{\{\s*([^{}]{1,80}?)\s*\}\}/g : /\{\s*([^{}]{1,80}?)\s*\}/g;
    var seen = {}, out = [], m;
    while ((m = re.exec(String(text || "")))) {
      var name = m[1].replace(/^[#\/^]/, "").trim();
      if (name && !seen[name]) { seen[name] = true; out.push(name); }
    }
    return out;
  }

  // -> { tags, blank:[{tag,label}], optionalBlank:[...], unknown:[tag] }
  //   blank   — the template uses it and the proposal has no value for it
  //   unknown — the template uses a tag the app does not fill (a typo, usually)
  function check(text, data) {
    var dbl = /\{\{/.test(String(text || ""));
    var tags = tagsIn(text, dbl);
    var res = { doubleBrace: dbl, tags: tags, blank: [], optionalBlank: [], unknown: [] };
    tags.forEach(function (t) {
      if (!data || !Object.prototype.hasOwnProperty.call(data, t)) { res.unknown.push(t); return; }
      var v = data[t];
      if (v == null || String(v).trim() === "") (OPTIONAL[t] ? res.optionalBlank : res.blank).push({ tag: t, label: LABELS[t] || t });
    });
    return res;
  }

  // The sentence shown before a download; "" when there is nothing to flag.
  function message(res) {
    var parts = [];
    if (res.blank.length) {
      var seen = {}, labels = [];
      res.blank.forEach(function (b) { if (!seen[b.label]) { seen[b.label] = 1; labels.push(b.label); } });
      parts.push("These will be BLANK in the proposal because nothing is entered for them:\n  • " + labels.join("\n  • "));
    }
    if (res.unknown.length) {
      parts.push("The template uses tags Vantage doesn't fill (check for a typo in the Word file):\n  • " + res.unknown.join("\n  • "));
    }
    return parts.join("\n\n");
  }

  var api = { xmlToText: xmlToText, tagsIn: tagsIn, check: check, message: message, LABELS: LABELS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ProposalCheck = api;
})(typeof window !== "undefined" ? window : this);
