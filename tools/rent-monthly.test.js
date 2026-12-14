// Rent on a round is $/SF per MONTH. These checks fail if any copy of the
// net-effective-rent maths goes back to treating it as yearly.
// Run: node tools/rent-monthly.test.js
const fs = require("fs"), path = require("path");
let n = 0, bad = 0;
function ok(c, name, got) { n++; if (!c) { bad++; console.log("FAIL — " + name + (got !== undefined ? "  got " + JSON.stringify(got) : "")); } }
const near = (a, b) => Math.abs(a - b) < 0.005;
function load(file) {
  const src = fs.readFileSync(path.join(__dirname, "..", "site", "public", file), "utf8");
  const i = src.indexOf("function effectiveRent(r){"); let d = 0, j = i;
  for (; j < src.length; j++) { if (src[j] === "{") d++; if (src[j] === "}") { d--; if (d === 0) break; } }
  const num = (v) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
  return new Function("num", src.slice(i, j + 1) + "; return effectiveRent;")(num);
}
for (const file of ["deals.html", "deal-client.html"]) {
  const eff = load(file);
  // $5.25/SF/mo, 60 months, flat, nothing else: net effective is the face rate
  let e = eff({ base_rent_psf: 5.25, term_months: 60 });
  ok(near(e.netEff, 5.25) && near(e.costPerSF, 315), file + ": flat $5.25/mo for 60 months nets $5.25/mo and $315/SF total", e);
  // add $1.10/mo opex: gross start 6.35, total 381
  e = eff({ base_rent_psf: 5.25, opex_psf: 1.10, term_months: 60 });
  ok(near(e.grossStart, 6.35) && near(e.costPerSF, 381) && near(e.netEff, 6.35), file + ": opex is added per month", e);
  // 3% bumps, 4 months free, $65 TI, worked by hand:
  // yr1 8 paid months x 5.25 = 42.00; yr2..5 = 12 x 5.25 x 1.03^k = 64.89, 66.8367, 68.8418, 70.9071
  e = eff({ base_rent_psf: 5.25, term_months: 60, annual_escalation_pct: 3, free_rent_months: 4, ti_psf: 65 });
  const total = 42 + 12 * 5.25 * (1.03 + 1.03 ** 2 + 1.03 ** 3 + 1.03 ** 4) - 65;
  ok(near(e.costPerSF, total) && near(e.netEff, total / 60), file + ": bumps, free rent and TI (" + total.toFixed(2) + "/SF, " + (total / 60).toFixed(2) + "/mo)", e);
  ok(eff({ base_rent_psf: null, term_months: 60 }) === null && eff({ base_rent_psf: 5, term_months: 0 }) === null, file + ": no rent or no term gives no figure");
}
const deals = fs.readFileSync(path.join(__dirname, "..", "site", "public", "deals.html"), "utf8");
ok(!/base_rent_psf\)\|\|0\)\/12/.test(deals) && !/opex_psf\)\|\|0\)\/12/.test(deals), "the financial model no longer divides a round's rent by 12");
ok(!/\$\/SF\/yr/.test(deals.replace(/Net Eff \$\/SF\/yr/g, "")), "no yearly rent label is left on the deal screen");
ok(!/\/SF\/yr/.test(fs.readFileSync(path.join(__dirname, "..", "site", "public", "deal-client.html"), "utf8")), "no yearly rent label is left on the client's deal page");
console.log(bad ? "\n" + bad + " of " + n + " FAILED" : "All " + n + " assertions passed.");
process.exit(bad ? 1 : 0);
