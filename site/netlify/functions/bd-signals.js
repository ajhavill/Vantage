// Vantage — bd-signals (Netlify SCHEDULED function; also "Check now" from BD).
//
// News triggers. For companies currently in outreach it searches Google News'
// public RSS feed for the company name and keeps headlines that name the
// company AND mention a move, money or people change (see _bd.newsMatches).
// A new headline is saved to prospect_signals, marks the person warm (the
// sequence keeps running), and drafts a short note for approval on Today —
// or a call, when there's no email address.
//
// 25 companies per run, least-recently-checked first, so the whole roster is
// covered over a few days without hammering the feed. Nothing is sent.
// Env: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.

const sb = require("./_sb");
const bd = require("./_bd");
const warm = require("./_warm");
const firmLib = require("./_firm");

const okJSON = (o) => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
const PER_RUN = 25, MAX_AGE_DAYS = 14;

// Feed headlines end in " - Publisher" (the same suffix _bd.newsMatches drops);
// the publisher's name is not part of the headline quoted to the prospect.
function headline(title) {
  return String(title || "").replace(/\s+[-–—|]\s+[^-–—|]{2,60}$/, "").trim() || String(title || "");
}

function draft(enr, item, from) {
  const first = (enr.contact && (enr.contact.first_name || String(enr.contact.full_name || "").split(" ")[0])) || "there";
  const co = (enr.company && enr.company.name) || "your company";
  return {
    subject: "Saw the news about " + bd.plainCompanyName(co),
    body: "Hi " + first + ",\n\nI saw the news — \"" + headline(item.title) + "\".\n\n" +
      "Changes like this usually touch the office sooner or later. If it would help to know what " + bd.plainCompanyName(co) +
      "'s options and leverage look like before that conversation starts, I'm glad to walk you through it in 15 minutes." + (firmLib.signoff(from) ? "\n\n" + firmLib.signoff(from) : ""),
    signal_note: headline(item.title) + " — " + item.url
  };
}

exports.handler = async (event) => {
  const who = await warm.caller(event);
  if (!who) return { statusCode: 401, body: "unauthorized" };
  const org = await warm.orgId();
  if (!org) return okJSON({ ok: false, error: "No org found." });

  const er = await sb.rest("prospect_enrollments?org_id=eq." + org + "&status=eq.active&select=" + encodeURIComponent(warm.ENR_SELECT) +
    "&order=news_checked_at.asc.nullsfirst&limit=" + PER_RUN);
  if (!er.ok) {
    const msg = er.status === 404 ? "The prospect tables aren't in the database yet." : "roster read failed (" + er.status + ")";
    await warm.logRun(org, "bd-signals", false, msg, null);
    return okJSON({ ok: false, error: msg });
  }
  const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
  let found = 0, failed = 0;
  // Fetch the feeds five at a time so a full run stays well inside the
  // function's time limit; the database writes below stay one at a time.
  const roster = er.data || [];
  // a company marked do-not-contact gets no news notes or calls (it is still
  // stamped as checked below, so it doesn't hold the front of the line)
  const dnc = (enr) => !!(enr.company && enr.company.status === "do_not_contact");
  const feeds = new Array(roster.length);
  const feedFailed = {};   // index -> true: not stamped as checked, so it is tried again next run
  for (let i = 0; i < roster.length; i += 5) {
    await Promise.all(roster.slice(i, i + 5).map(async (enr, k) => {
      const name = bd.plainCompanyName(enr.company && enr.company.name);
      feeds[i + k] = [];
      if (name.length < 4 || dnc(enr)) return;
      try {
        const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 4000);
        const res = await fetch("https://news.google.com/rss/search?hl=en-US&gl=US&ceid=US:en&q=" + encodeURIComponent('"' + name + '" when:14d'), { signal: ctl.signal });
        clearTimeout(timer);
        if (res.ok) feeds[i + k] = bd.parseRss(await res.text()); else { failed++; feedFailed[i + k] = true; }
      } catch (e) { failed++; feedFailed[i + k] = true; }
    }));
  }
  const from = await firmLib.sender(org);
  for (let idx = 0; idx < roster.length; idx++) {
    const enr = roster[idx];
    const name = bd.plainCompanyName(enr.company && enr.company.name);
    const items = feeds[idx] || [];
    const hits = items.filter((it) => it.url && it.published && Date.parse(it.published) >= cutoff && bd.newsMatches(it.title, name)).slice(0, 3);
    if (hits.length) {
      const ins = await sb.rest("prospect_signals?on_conflict=company_id,url", {
        method: "POST", headers: { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" },
        body: JSON.stringify(hits.map((it) => ({ org_id: org, company_id: enr.company_id, title: it.title.slice(0, 400), url: it.url, source: it.source || null, published_at: it.published })))
      });
      const fresh = (ins.ok && Array.isArray(ins.data)) ? ins.data : [];
      if (fresh.length && !enr.warm) {
        const it = fresh[0];
        const hasEmail = !!(enr.contact && enr.contact.work_email);
        const out = await warm.markWarm(org, enr, { reason: "News: " + headline(it.title), pause: false, source: "signal", key: "news:" + it.id,
          email: hasEmail ? draft(enr, it, from) : null, call: !hasEmail, detail: it.url });
        if (!out || !out.ok) {
          // nothing was drafted: forget these headlines so the next run tries again
          await sb.rest("prospect_signals?org_id=eq." + org + "&id=in.(" + fresh.map((x) => x.id).join(",") + ")", { method: "DELETE", headers: { Prefer: "return=minimal" } });
          feedFailed[idx] = true;
          continue;
        }
      }
      found += fresh.length;
    }
    if (feedFailed[idx]) continue;
    await sb.rest("prospect_enrollments?id=eq." + enr.id, { method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ news_checked_at: new Date().toISOString() }) });
  }
  const counts = { companies_checked: (er.data || []).length, new_signals: found, feed_errors: failed };
  await warm.logRun(org, "bd-signals", failed * 2 <= counts.companies_checked, who + " run" + (failed ? " — " + failed + " feed" + (failed === 1 ? "" : "s") + " didn't load" : ""), counts);
  return okJSON({ ok: true, counts: counts });
};
exports._draft = draft;
