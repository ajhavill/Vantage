#!/usr/bin/env python3
"""Vantage — import prospecting workbooks into the prospect_* tables.

Reads the Excel workbooks produced by the tenant-prospecting process and writes
ONE SQL file of idempotent upserts for supabase/prospecting.sql's tables. It
never talks to the database itself: review the summary, then apply the file with

    node tools/run-sql.js .local/prospecting-import.sql

Usage
    python3 tools/import-prospecting.py --manifest .local/prospecting-manifest.json
    python3 tools/import-prospecting.py "path/to/100 Main St v3.xlsx" [more.xlsx ...]
    python3 tools/import-prospecting.py --selftest

Options
    --out PATH      where to write the SQL   (default .local/prospecting-import.sql)
    --dry-run       print the summary only, write nothing
    --org UUID      org to import into       (default: the seed org)
    --market SLUG   prospect_markets.slug    (default los-angeles)

Manifest (JSON), for workbooks that need a hint. `building` supplies the address
when a workbook has no Buildings sheet and no building column:
    [ {"path": "/abs/path/100 Main St v3.xlsx"},
      {"path": "/abs/path/700_E_First_Combined.xlsx",
       "building": "700 E First Ave, Springfield, CA 90000"} ]

THE OUTPUT CONTAINS REAL NAMES, EMAILS AND PHONE NUMBERS. This repo is public:
.local/ is git-ignored — keep the manifest and the generated SQL there and never
commit them.

Three workbook layouts are understood:
  1. Multi-tab  — Buildings / Accounts - Direct Tenants / Contacts / Coworking
                  Members / Not At This Building / Verification Log
  2. Combined   — one sheet with a "Row Type" column (ACCOUNT rows, each followed
                  by its CONTACT rows)
  3. Master     — like multi-tab, but Accounts is one row per company across many
                  buildings; the per-building tenancies come from the Verification Log

Re-importing is safe. Rows are matched on natural keys (company name, building
address, suite, contact name), so a newer version of a workbook updates what is
there. Outreach fields (status, last contact, next action) are written on first
import only, so progress recorded in Vantage is never overwritten by a workbook.

Needs: pip install openpyxl
"""
import argparse, datetime, json, os, re, sys, warnings

SEED_ORG = "00000000-0000-0000-0000-000000000001"

# ------------------------------------------------------------------ cell helpers
def fix_text(s):
    """Repair UTF-8 that was mis-read as Windows-1252 ('â˜…' -> '★')."""
    if not any(ch in s for ch in ("â", "Â", "Ã")):
        return s
    try:
        return s.encode("cp1252").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s

EMPTY = {"", "-", "—", "–", "n/a", "na", "none", "tbd", "pending", "unknown", "null"}

def text(v):
    if v is None:
        return None
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v.strftime("%Y-%m-%d")
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = fix_text(str(v)).strip()
    return None if s.lower() in EMPTY or s.lower().startswith("pending") else s

def num(v):
    """'5,000' -> 5000 · '$750K' -> 750000 · '$2M' -> 2000000 · 'Pending' -> None"""
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return v
    m = re.match(r"^\s*\$?\s*(-?[\d,]*\.?\d+)\s*([kKmM])?\b", str(v))
    if not m:
        return None
    try:
        n = float(m.group(1).replace(",", ""))
    except ValueError:
        return None
    return n * {"k": 1e3, "m": 1e6}.get((m.group(2) or "").lower(), 1)

def integer(v):
    n = num(v)
    return None if n is None else int(round(n))

DATE_FORMATS = ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%b %d, %Y", "%B %d, %Y", "%b %Y", "%B %Y", "%m/%Y")

def date(v):
    """Returns (iso_date or None, raw_note or None)."""
    if v is None:
        return None, None
    if isinstance(v, datetime.datetime):
        return v.date().isoformat(), None
    if isinstance(v, datetime.date):
        return v.isoformat(), None
    s = text(v)
    if not s:
        return None, None
    for f in DATE_FORMATS:
        try:
            return datetime.datetime.strptime(s, f).date().isoformat(), None
        except ValueError:
            pass
    m = re.search(r"\b(20\d\d)-(\d\d)-(\d\d)\b", s)
    if m:
        return m.group(0), s
    return None, s

def yes(v):
    s = (text(v) or "").lower()
    return s in ("y", "yes", "true", "1", "x") or s.startswith("y -") or s.startswith("yes")

def key(s):
    """Mirror of public.prospect_key() — lower-case letters and digits only."""
    return re.sub(r"[^a-z0-9]+", "", str(s if s is not None else "").lower())

def classify(s):
    u = (s or "").upper()
    if "NOT AT" in u or "NOT IN" in u or "MOVED" in u:
        return "not_at_building"
    if "COWORK" in u:
        return "coworking_member"
    if "DIRECT" in u or u.startswith("CONFIRMED"):
        return "direct_tenant"
    return "unclear"

def confidence(*vals):
    for v in vals:
        u = (text(v) or "").lower()
        for level in ("high", "medium", "low"):
            if re.search(r"\b" + level + r"\b", u):
                return level
    return None

def tier(v):
    s = text(v)
    if not s:
        return None
    s = re.sub(r"(?i)^tier\s+", "", s).strip()
    return "A-special" if s.lower().replace(" ", "-") == "a-special" else s

STREET_WORDS = {"street": "St", "avenue": "Ave", "boulevard": "Blvd", "drive": "Dr", "road": "Rd",
                "north": "N", "south": "S", "east": "E", "west": "W"}

def clean_street(s):
    """Reduce a workbook's building label to a plain street address, so the same
    building written three ways lands on one row:
      '100 Example Dr (Bldg 6)' / '100 Example Dr Bldg 6'   -> '100 Example Dr'
      '200 Harbor Blvd Ste 410'                         -> '200 Harbor Blvd'
      '300 Market Square West'                               -> '300 Market Square W'
    """
    s = re.sub(r"\([^)]*\)?", " ", s or "")                       # (notes), closed or not
    s = re.split(r"\s+[+=—–]\s+|\s+-\s+", s)[0]                   # '… + 400 Example Dr — SAME BUILDING'
    s = re.sub(r"(?i)\s+(bldg|building|ste|suite|unit|#)\.?\s*[\w-]*.*$", "", s)
    words = [STREET_WORDS.get(w.lower().rstrip("."), w) for w in s.split()]
    return " ".join(words).strip(" ,.-") or None

def split_address(full, city=None, state=None, zip_=None):
    """'100 Main St, Springfield, CA 90000' -> street / city / state / zip."""
    full = re.sub(r"\([^)]*\)?", " ", full or "")                  # commas inside notes must not split
    parts = [p.strip() for p in full.split(",") if p.strip()]
    street = clean_street(parts[0]) if parts else None
    if len(parts) >= 2 and not city:
        city = parts[1]
    if len(parts) >= 3:
        m = re.match(r"^([A-Za-z]{2})\b\s*(\d{5})?", parts[2])
        if m:
            state = state or m.group(1).upper()
            zip_ = zip_ or m.group(2)
    return street, text(city), text(state), text(zip_)

# ------------------------------------------------------------------ sheet access
class Sheet:
    """Rows of a worksheet as dicts, with tolerant header lookup."""
    def __init__(self, ws):
        rows = [r for r in ws.iter_rows(values_only=True)]
        self.title = ws.title
        self.headers = [key(str(h)) if h is not None else "" for h in (rows[0] if rows else [])]
        self.rows = [r for r in rows[1:] if any(c is not None and str(c).strip() for c in r)]

    def has(self, *aliases):
        return self._index(aliases) is not None

    def _index(self, aliases):
        """An alias matches a header exactly; 'alias*' matches any header that starts
        with it. Exact is the default on purpose: a loose match once read the
        '# Buildings Occupied' count as a building address."""
        for a in aliases:
            if a.endswith("*"):
                for i, h in enumerate(self.headers):
                    if h.startswith(a[:-1]):
                        return i
            elif a in self.headers:
                return self.headers.index(a)
        return None

    def get(self, row, *aliases):
        i = self._index(aliases)
        return row[i] if i is not None and i < len(row) else None

# ------------------------------------------------------------------ the collected data
class Data:
    def __init__(self):
        self.buildings, self.companies, self.tenancies = {}, {}, {}
        self.contacts, self.verifications = {}, {}
        self.warnings = []

    @staticmethod
    def _merge(store, k, row):
        """Later workbooks win, but a blank never erases a value."""
        cur = store.setdefault(k, {})
        for f, v in row.items():
            if v is not None and v != "":
                cur[f] = v
        return cur

    def building(self, address, **f):
        street, city, state, zip_ = split_address(address, f.pop("city", None), f.pop("state", None), f.pop("zip", None))
        if not street or not key(street):
            return None
        self._merge(self.buildings, key(street), dict(address=street, city=city, state=state, zip=zip_, **f))
        return key(street)

    def company(self, name, **f):
        name = text(name)
        if not name or not key(name) or name.startswith("("):
            return None
        self._merge(self.companies, key(name), dict(name=name, **f))
        return key(name)

    def tenancy(self, ckey, bkey, suite, **f):
        if not ckey or not bkey:
            return None
        k = (ckey, bkey, key(suite))
        self._merge(self.tenancies, k, dict(_company=ckey, _building=bkey, suite=text(suite), **f))
        return k

    def contact(self, ckey, full_name, **f):
        full_name = text(full_name)
        if not ckey or not full_name or not key(full_name):
            return None
        self._merge(self.contacts, (ckey, key(full_name)), dict(_company=ckey, full_name=full_name, **f))

    def verification(self, **f):
        if not f.get("company_name"):
            return
        k = key("|".join(str(f.get(x) or "") for x in ("company_name", "building_address", "suite", "verified_on", "classification")))
        f["dedup_key"] = k
        self.verifications[k] = f

# ------------------------------------------------------------------ parsers
def parse_buildings(sh, d, src):
    first = None
    for r in sh.rows:
        addr = text(sh.get(r, "buildingaddress", "address"))
        if not addr:
            continue
        k = d.building(
            addr,
            city=text(sh.get(r, "city")), state=text(sh.get(r, "state")), zip=text(sh.get(r, "zip")),
            name=text(sh.get(r, "buildingname")),
            campus=text(sh.get(r, "campus", "campuspark", "buildingpark")),
            submarket=text(sh.get(r, "submarket")),
            building_class=text(sh.get(r, "class", "leedclass")),
            rba_sf=integer(sh.get(r, "rbasf", "rba")),
            year_built=text(sh.get(r, "builtrenov", "yearbuilt")),
            floors=text(sh.get(r, "floors")),
            pct_leased=text(sh.get(r, "leased")),
            vacant_sf=text(sh.get(r, "vacantsf")),
            asking_rent=text(sh.get(r, "askingrent*")),
            recorded_owner=text(sh.get(r, "recordedowner*", "landlordrecordedowner*", "landlordcostar")),
            true_owner=text(sh.get(r, "trueownersponsor", "trueowner*", "parentsponsor")),
            owner_mailing=text(sh.get(r, "ownermailingaddress", "landlordmailing", "mailingaddress")),
            landlord_rep=text(sh.get(r, "landlordrep")),
            last_sale_date=text(sh.get(r, "lastsaledate")),
            last_sale_price=text(sh.get(r, "lastsaleprice")),
            costar_property_id=text(sh.get(r, "costarpropertyid")),
            costar_url=text(sh.get(r, "costarurl")),
            notes=text(sh.get(r, "notes", "notesstatus")),
            source_file=src)
        first = first or k
    return first

def company_fields(sh, r, src):
    return dict(
        domain=text(sh.get(r, "domain", "domainwebsite")),
        industry=text(sh.get(r, "industry")),
        founded=text(sh.get(r, "founded")),
        hq_address=text(sh.get(r, "hqaddress", "hqrealaddress")),
        hq_location=text(sh.get(r, "hqcitystatecountry", "hq", "hqlocation")),
        employees_total=integer(sh.get(r, "totalemployees*", "apollototalemployees", "employees")),
        corporate_phone=text(sh.get(r, "corporatephone")),
        linkedin_url=text(sh.get(r, "linkedinurl", "linkedin")),
        existing_tenant_rep=text(sh.get(r, "existingtenantrep")),
        source_file=src)

def tenancy_fields(sh, r, src):
    exp, exp_note = date(sh.get(r, "leaseexpiration*"))
    status = text(sh.get(r, "verificationstatus", "accountstatus"))
    last, _ = date(sh.get(r, "lastcontactdate", "lastcontact"))
    due, _ = date(sh.get(r, "nextactiondue"))
    outreach = (text(sh.get(r, "outreachstatus")) or "").strip().lower().replace(" ", "_") or None
    return dict(
        floor=text(sh.get(r, "floor")),
        classification=classify(status) if status else None,
        confidence=confidence(status),
        verification_status=status,
        sf_actual=integer(sh.get(r, "directtenantsf*", "costarsf")),
        sf_estimated=integer(sh.get(r, "estsf*")),
        local_employees=integer(sh.get(r, "lametroemployees*", "linkedinlametro*")),
        lease_expiration=exp, lease_expiration_note=exp_note,
        market_rent_psf=num(sh.get(r, "mktannualrent*", "mktrent*", "marketrent*")),
        uv_low=num(sh.get(r, "uniquevaluelow")), uv_high=num(sh.get(r, "uniquevaluehigh")),
        uv_confirmed=num(sh.get(r, "confirmeduniquevalue*", "confirmeduv*")),
        tier=tier(sh.get(r, "prospecttier", "tier")),
        priority_rank=integer(sh.get(r, "priorityrank")),
        flag=text(sh.get(r, "flag")),
        dm_location_summary=text(sh.get(r, "dmlocationsummary")),
        trigger_event=text(sh.get(r, "triggerevent")),
        pitch_angle=text(sh.get(r, "pitchangle")),
        warm_intro_path=text(sh.get(r, "warmintropath")),
        outreach_status=outreach, last_contact_date=last,
        next_action=text(sh.get(r, "nextaction")), next_action_due=due,
        notes=text(sh.get(r, "crosssourcenotes", "notes")),
        source_file=src)

def parse_accounts(sh, d, src, default_building):
    """Returns {company_key: tenancy fields} for accounts with no building column (master layout)."""
    company_level = {}
    per_building = sh.has("building")
    for r in sh.rows:
        ck = d.company(sh.get(r, "accountname", "tenantname"), **company_fields(sh, r, src))
        if not ck:
            continue
        fields = tenancy_fields(sh, r, src)
        if per_building:
            bk = d.building(text(sh.get(r, "building")), source_file=src) or default_building
            if not d.tenancy(ck, bk, sh.get(r, "suite"), **fields):
                d.warnings.append("%s: no building for account %r — skipped" % (src, d.companies[ck]["name"]))
        else:
            company_level[ck] = fields
    return company_level

def parse_contacts(sh, d, src):
    for r in sh.rows:
        ck = d.company(sh.get(r, "accountcompany", "tenantname", "tenant"), source_file=src)
        full = text(sh.get(r, "fullname", "contactname"))
        first, last = text(sh.get(r, "firstname")), text(sh.get(r, "lastname"))
        if not full and (first or last):
            full = " ".join(x for x in (first, last) if x)
        d.contact(
            ck, full, first_name=first, last_name=last,
            title=text(sh.get(r, "title")),
            is_lease_dm=yes(sh.get(r, "leasedm")) or None,
            department=text(sh.get(r, "department")), seniority=text(sh.get(r, "seniority")),
            work_email=text(sh.get(r, "workemail")), email_confidence=text(sh.get(r, "emailconf*")),
            personal_email=text(sh.get(r, "personalemail")),
            mobile_phone=text(sh.get(r, "mobilephone", "phonemobile", "mobile")),
            direct_phone=text(sh.get(r, "directlandlinephone", "phonedirect", "directphone")),
            phone_note=text(sh.get(r, "phoneareaindicator")),
            linkedin_url=text(sh.get(r, "linkedinurl", "linkedin")),
            location=text(sh.get(r, "contactlocation", "locationcitystate", "location")),
            alma_mater=text(sh.get(r, "almamater*")),
            do_not_call=yes(sh.get(r, "dncdonotcall", "dncflag", "dnc")) or None,
            mail_street=text(sh.get(r, "building")), mail_suite=text(sh.get(r, "suite")),
            mail_city=text(sh.get(r, "city")), mail_state=text(sh.get(r, "state")), mail_zip=text(sh.get(r, "zip")),
            ext_ref=text(sh.get(r, "contactid")),
            source=text(sh.get(r, "source")), notes=text(sh.get(r, "notes")),
            source_file=src)

def parse_side_list(sh, d, src, default_building, classification):
    """Coworking Members / Not At This Building."""
    if not sh.has("companyname", "company*", "tenantname"):
        return
    for r in sh.rows:
        ck = d.company(sh.get(r, "companyname", "company*", "tenantname"),
                       industry=text(sh.get(r, "industry")),
                       hq_address=text(sh.get(r, "hqrealaddress")), source_file=src)
        if not ck:
            continue
        bk = d.building(text(sh.get(r, "buildingaddress", "originaladdress*", "originallistedaddress")), source_file=src) or default_building
        verified, _ = date(sh.get(r, "verifiedat", "verifieddate"))
        d.tenancy(ck, bk, sh.get(r, "directorysuite", "directoryoriginalsuite", "suite"),
                  classification=classification,
                  confidence=confidence(sh.get(r, "confidence")),
                  verified_on=verified,
                  verification_status=text(sh.get(r, "verificationstatus")),
                  actual_address=text(sh.get(r, "actualaddress*", "actualconfirmedaddress")),
                  local_employees=integer(sh.get(r, "lametroemployees*")),
                  pitch_angle=text(sh.get(r, "prospectingangle")),
                  notes=text(sh.get(r, "keyfinding", "notes")),
                  source_file=src)

def parse_verification_log(sh, d, src, default_building, company_level):
    for r in sh.rows:
        name = text(sh.get(r, "company*", "tenantname"))
        if not name or name.startswith("("):
            continue
        address = text(sh.get(r, "originaladdress*", "address"))
        suite = text(sh.get(r, "originalsuite", "directorysuite", "suite"))
        cls = text(sh.get(r, "finalclassification", "classification")) or text(sh.get(r, "initialclassification"))
        verified, _ = date(sh.get(r, "dateverified", "verifieddate"))
        sources = [s for s in (text(sh.get(r, "source%d" % i)) for i in (1, 2, 3, 4)) if s]
        street = split_address(address)[0] if address else None
        if not street and default_building:
            street = d.buildings[default_building]["address"]
        d.verification(company_name=name, building_address=street, suite=suite,
                       classification=cls, confidence=confidence(sh.get(r, "confidence")),
                       verified_on=verified, sources=sources,
                       key_finding=text(sh.get(r, "keyfinding")),
                       notes=text(sh.get(r, "notes", "nextrecheck*", "notes*")), source_file=src)
        # Master layout: the log is the only place a company is tied to a building.
        ck = key(name)
        if company_level and ck in company_level and street:
            bk = d.building(street, source_file=src)
            d.tenancy(ck, bk, suite, **dict(company_level[ck],
                      classification=classify(cls), confidence=confidence(sh.get(r, "confidence")),
                      verified_on=verified, sf_actual=integer(sh.get(r, "sfoccupied")),
                      verification_status=cls))
        elif verified:                           # stamp the verification date onto the matching tenancy
            for k, t in d.tenancies.items():
                if k[0] == ck and (not suite or k[2] == key(suite)):
                    t.setdefault("verified_on", verified)

def parse_combined(sh, d, src, default_building):
    """One sheet, 'Row Type' = ACCOUNT | CONTACT."""
    if not default_building:
        d.warnings.append("%s: combined layout needs a building — add \"building\" to the manifest entry; skipped" % src)
        return
    ck = None
    for r in sh.rows:
        kind = (text(sh.get(r, "rowtype")) or "").upper()
        name = sh.get(r, "tenantcontactname", "accountfullname")
        if kind == "ACCOUNT":
            f = company_fields(sh, r, src)
            f["domain"] = text(sh.get(r, "domainworkemail", "domain"))
            ck = d.company(name, **f)
            t = tenancy_fields(sh, r, src)
            t["tier"] = tier(sh.get(r, "tiertitle"))
            d.tenancy(ck, default_building, sh.get(r, "suite"), **t)
        elif kind == "CONTACT" and ck:
            email = text(sh.get(r, "domainworkemail", "workemail"))
            d.contact(ck, name, first_name=text(sh.get(r, "firstname")), last_name=text(sh.get(r, "lastname")),
                      title=text(sh.get(r, "tiertitle")),
                      is_lease_dm=yes(sh.get(r, "leasedm")) or None,
                      work_email=email if email and "@" in email else None,
                      direct_phone=text(sh.get(r, "phone", "directlandlinephone")),
                      mobile_phone=text(sh.get(r, "mobilephone")),
                      linkedin_url=text(sh.get(r, "linkedinurl")),
                      alma_mater=text(sh.get(r, "almamater*")),
                      do_not_call=yes(sh.get(r, "dnc")) or None,
                      source=text(sh.get(r, "source")), notes=text(sh.get(r, "notes")), source_file=src)

def parse_workbook(path, d, building_hint=None):
    import openpyxl
    warnings.filterwarnings("ignore")
    src = os.path.basename(path)
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    sheets = {key(ws.title): Sheet(ws) for ws in wb.worksheets}
    default_building = d.building(building_hint, source_file=src) if building_hint else None

    if "buildings" in sheets:
        default_building = parse_buildings(sheets["buildings"], d, src) or default_building
    company_level = {}
    for name in ("accountsdirecttenants", "completedaccounts"):
        if name in sheets:
            company_level.update(parse_accounts(sheets[name], d, src, default_building))
    if "coworkingmembers" in sheets:
        parse_side_list(sheets["coworkingmembers"], d, src, default_building, "coworking_member")
    if "notatthisbuilding" in sheets:
        parse_side_list(sheets["notatthisbuilding"], d, src, default_building, "not_at_building")
    if "verificationlog" in sheets:
        parse_verification_log(sheets["verificationlog"], d, src, default_building, company_level)
    for name in ("contacts", "completedcontacts", "contactmaster"):
        if name in sheets:
            parse_contacts(sheets[name], d, src)
    for sh in sheets.values():
        if sh.has("rowtype"):
            parse_combined(sh, d, src, default_building)
            break                                # the 'Step 0' copy repeats the same rows

# ------------------------------------------------------------------ SQL
class Raw(str):
    """A SQL expression to embed as-is."""

def lit(v):
    if v is None:
        return "null"
    if isinstance(v, Raw):
        return str(v)
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(int(v)) if float(v).is_integer() else repr(float(v))
    if isinstance(v, (list, dict)):
        return "'" + json.dumps(v).replace("'", "''") + "'::jsonb"
    return "'" + str(v).replace("'", "''") + "'"

INSERT_ONLY = {"outreach_status", "last_contact_date", "next_action", "next_action_due"}

def upsert(table, row, conflict, update=True):
    row = {k: v for k, v in row.items() if not k.startswith("_") and v is not None}
    cols = list(row)
    sets = [c for c in cols if c not in conflict and c not in INSERT_ONLY and c != "org_id"]
    action = ("do update set " + ", ".join("%s = coalesce(excluded.%s, t.%s)" % (c, c, c) for c in sets)) if update and sets else "do nothing"
    return "insert into public.%s as t (%s)\n  values (%s)\n  on conflict (%s) %s;" % (
        table, ", ".join(cols), ", ".join(lit(row[c]) for c in cols), ", ".join(conflict), action)

def build_sql(d, org, market):
    o = lit(org)
    mkt = Raw("(select id from public.prospect_markets where org_id = %s and slug = %s)" % (o, lit(market)))
    def company_id(ck):
        return Raw("(select id from public.prospect_companies where org_id = %s and name_key = %s)" % (o, lit(ck)))
    def building_id(bk):
        return Raw("(select id from public.prospect_buildings where org_id = %s and market_id = %s and address_key = %s)" % (o, mkt, lit(bk)))

    out = ["-- Generated by tools/import-prospecting.py on %s." % datetime.date.today().isoformat(),
           "-- Contains real contact details. Do not commit.",
           "begin;",
           "do $$ begin if not exists (select 1 from public.prospect_markets where org_id = %s and slug = %s) then" % (o, lit(market)),
           "  raise exception 'Market %% not found — run supabase/prospecting.sql first', %s; end if; end $$;" % lit(market)]
    for b in d.buildings.values():
        out.append(upsert("prospect_buildings", dict(org_id=org, market_id=mkt, **b), ["org_id", "market_id", "address_key"]))
    for c in d.companies.values():
        out.append(upsert("prospect_companies", dict(org_id=org, **c), ["org_id", "name_key"]))
    for t in d.tenancies.values():
        out.append(upsert("prospect_tenancies",
                          dict(org_id=org, company_id=company_id(t["_company"]), building_id=building_id(t["_building"]), **t),
                          ["org_id", "company_id", "building_id", "suite_key"]))
    for c in d.contacts.values():
        out.append(upsert("prospect_contacts", dict(org_id=org, company_id=company_id(c["_company"]), **c),
                          ["org_id", "company_id", "name_key"]))
    for v in d.verifications.values():
        out.append(upsert("prospect_verifications", dict(org_id=org, **v), ["org_id", "dedup_key"], update=False))
    # tie each log entry to its tenancy (same company + building, suite when the log has one)
    out.append("""update public.prospect_verifications v set tenancy_id = t.id
  from public.prospect_tenancies t
  join public.prospect_companies c on c.id = t.company_id
  join public.prospect_buildings b on b.id = t.building_id
  where v.org_id = %s and t.org_id = v.org_id and v.tenancy_id is null
    and c.name_key = public.prospect_key(v.company_name)
    and b.address_key = public.prospect_key(v.building_address)
    and (public.prospect_key(v.suite) = '' or t.suite_key = public.prospect_key(v.suite));""" % o)
    out.append("commit;")
    return "\n".join(out) + "\n"

# ------------------------------------------------------------------ reporting
def summary(d):
    by_class = {}
    for t in d.tenancies.values():
        c = t.get("classification") or "unclear"
        by_class[c] = by_class.get(c, 0) + 1
    with_expiry = sum(1 for t in d.tenancies.values() if t.get("lease_expiration"))
    lines = ["Buildings       %5d" % len(d.buildings),
             "Companies       %5d" % len(d.companies),
             "Tenancies       %5d   (%s)" % (len(d.tenancies), ", ".join("%s %d" % kv for kv in sorted(by_class.items()))),
             "  with a lease expiration date   %d" % with_expiry,
             "Contacts        %5d   (lease decision-makers %d, do-not-call %d)" % (
                 len(d.contacts), sum(1 for c in d.contacts.values() if c.get("is_lease_dm")),
                 sum(1 for c in d.contacts.values() if c.get("do_not_call"))),
             "Verification log%5d" % len(d.verifications)]
    return "\n".join(lines)

# ------------------------------------------------------------------ selftest
def selftest():
    n = [0, 0]
    def ok(cond, name):
        n[0] += 1
        if not cond:
            n[1] += 1
            print("FAIL %d — %s" % (n[0], name))
    ok(key("Acme Staffing Group, LLC.") == "acmestaffinggroupllc", "key strips punctuation")
    ok(key("100 Example Dr (Bldg 6)") == key("100 Example Dr Bldg 6"), "key matches building variants")
    ok(num("5,000") == 5000 and num("$750K") == 750000 and num("$2M") == 2000000, "num parses money")
    ok(num("Pending") is None and integer("TBD") is None, "num rejects words")
    ok(text("Pending CoStar lookup") is None and text(" — ") is None, "text blanks placeholders")
    ok(date("2028-03-31") == ("2028-03-31", None), "iso date")
    ok(date("3/31/2028")[0] == "2028-03-31", "us date")
    ok(date("Signed 2024 — 5 yr term") == (None, "Signed 2024 — 5 yr term"), "unparseable date kept as a note")
    ok(classify("CONFIRMED (High)") == "direct_tenant" and confidence("CONFIRMED (High)") == "high", "confirmed → direct, high")
    ok(classify("COWORKING MEMBER") == "coworking_member", "coworking")
    ok(classify("Unclear — pending verification") == "unclear", "unclear by default")
    ok(tier("Tier A-Special") == "A-special" and tier("A1") == "A1", "tier normalised")
    ok(split_address("100 Main St, Springfield, CA 90000") == ("100 Main St", "Springfield", "CA", "90000"), "address split")
    ok(clean_street("100 Example Dr (Bldg 6)") == clean_street("100 Example Dr Bldg 6") == "100 Example Dr", "building notes stripped")
    ok(clean_street("200 Harbor Blvd Ste 410") == "200 Harbor Blvd", "suite stripped from a building")
    ok(clean_street("300 Market Square West") == "300 Market Square W", "street words abbreviated")
    ok(split_address("500 Example Dr (South Bldg, floors 1-2)")[0] == "500 Example Dr", "comma inside a note")
    ok(clean_street("600-608 E Oak Ave") == "600-608 E Oak Ave", "address ranges kept")
    ok(key(410) == "410", "numeric suite")
    ok(fix_text("â˜… CFO") == "★ CFO", "mojibake repaired")
    ok(yes("Y") and yes("True") and not yes("N") and not yes(None), "yes/no")
    d = Data()
    b = d.building("1 Main St, Testville, CA 90000")
    c = d.company("Acme, Inc.", industry="Widgets")
    d.company("ACME INC", domain="acme.test")
    ok(len(d.companies) == 1 and d.companies[c]["industry"] == "Widgets" and d.companies[c]["domain"] == "acme.test", "companies merge on key")
    d.tenancy(c, b, "Ste 100", sf_actual=5000, outreach_status="not_started")
    d.contact(c, "Pat O'Neil", is_lease_dm=True)
    sql = build_sql(d, SEED_ORG, "los-angeles")
    ok("'Pat O''Neil'" in sql, "quotes escaped")
    ok("outreach_status = coalesce" not in sql, "outreach fields are insert-only")
    ok(sql.count("insert into") == 4 and sql.strip().endswith("commit;"), "one statement per row, in a transaction")
    ok(d.company("(none for this directory)") is None, "placeholder rows skipped")
    class FakeWs:
        title = "Accounts"
        def iter_rows(self, values_only=True):
            return iter([("Tenant Name", "# Buildings Occupied", "Direct Tenant SF (CoStar)", "Lease DM?"), ("Acme", 10, "5,000", "Y")])
    sh = Sheet(FakeWs())
    ok(not sh.has("building"), "'# Buildings Occupied' is not a building column")
    ok(integer(sh.get(sh.rows[0], "directtenantsf*")) == 5000, "prefix alias matches a longer header")
    ok(sh.get(sh.rows[0], "directtenantsf") is None, "plain alias is exact")
    ok(yes(sh.get(sh.rows[0], "leasedm")), "header punctuation ignored")
    print("selftest: %d checks, %d failed" % (n[0], n[1]))
    sys.exit(1 if n[1] else 0)

# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser(description="Import prospecting workbooks into the prospect_* tables.")
    ap.add_argument("files", nargs="*")
    ap.add_argument("--manifest")
    ap.add_argument("--out", default=".local/prospecting-import.sql")
    ap.add_argument("--org", default=SEED_ORG)
    ap.add_argument("--market", default="los-angeles")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        selftest()

    entries = [{"path": f} for f in a.files]
    if a.manifest:
        with open(a.manifest) as fh:
            entries += json.load(fh)
    if not entries:
        ap.error("give workbook paths or --manifest")

    d = Data()
    for e in entries:
        before = (len(d.buildings), len(d.companies), len(d.tenancies), len(d.contacts), len(d.verifications))
        try:
            parse_workbook(e["path"], d, e.get("building"))
        except Exception as ex:                  # one bad workbook should not stop the rest
            d.warnings.append("%s: could not be read (%s)" % (os.path.basename(e["path"]), ex))
            continue
        after = (len(d.buildings), len(d.companies), len(d.tenancies), len(d.contacts), len(d.verifications))
        print("%-58s +%d buildings  +%d companies  +%d tenancies  +%d contacts  +%d log" % (
            (os.path.basename(e["path"])[:58],) + tuple(x - y for x, y in zip(after, before))))

    print("\n" + summary(d))
    for w in d.warnings:
        print("warning: " + w)
    if a.dry_run:
        print("\nDry run — nothing written.")
        return
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w") as fh:
        fh.write(build_sql(d, a.org, a.market))
    print("\nWrote %s (%d KB). Apply with:  node tools/run-sql.js %s" % (a.out, os.path.getsize(a.out) // 1024, a.out))

if __name__ == "__main__":
    main()
