// "Run now" for the scheduled jobs.
//
// Netlify runs scheduled functions on their timer and refuses every HTTP call to
// them on the live site (403). So the "Check mail now", "Check now" and
// "Prepare drafts now" buttons, which used to POST straight to the job, never
// worked in production. This plain function is the one door a signed-in broker
// uses instead. Each job still does its own check (a broker of this firm,
// via brokerFromToken).
//
// Safety: the jobs also accept Netlify's scheduler body ({next_run}) as proof of
// a timed run. This wrapper never forwards what the caller sent. It builds a new
// body holding only {run:"now", token}, so nobody can pass as the scheduler.
//
// POST { job: "crm-mail-sync" | "bd-replies" | "bd-signals" | "bd-cadence", token }
"use strict";

// Static requires so the bundler ships each job with this function.
const JOBS = {
  "crm-mail-sync": () => require("./crm-mail-sync"),
  "bd-replies": () => require("./bd-replies"),
  "bd-signals": () => require("./bd-signals"),
  "bd-cadence": () => require("./bd-cadence"),
};

exports.handler = async (event) => {
  if (!event || event.httpMethod !== "POST") return { statusCode: 405, body: "method not allowed" };
  let body = {};
  try { body = JSON.parse(event.body || "{}") || {}; } catch (e) { body = {}; }
  const job = typeof body.job === "string" ? body.job : "";
  if (!Object.prototype.hasOwnProperty.call(JOBS, job)) return { statusCode: 400, body: "unknown job" };
  if (typeof body.token !== "string" || !body.token) return { statusCode: 401, body: "unauthorized" };
  const fresh = { httpMethod: "POST", headers: {}, body: JSON.stringify({ run: "now", token: body.token }) };
  return JOBS[job]().handler(fresh);
};
exports._JOBS = Object.keys(JOBS);
