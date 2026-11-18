"use strict";
// Hidden check: behaviour is identical to the original on edge cases (half away from zero, negatives, credit notes) and the duplicated rounding is gone from one module.
const fs = require("node:fs"); const path = require("node:path");
const { cartLineTotal } = require("../src/cart.js"); const { invoiceLineDue } = require("../src/invoice.js");
const reference = (unit, qty, pct) => { const gross = unit * qty; const off = gross * pct / 100; const rounded = off < 0 ? -Math.round(-off) : Math.round(off); return gross - rounded; };
const cases = [[1000,3,10],[333,1,50],[335,1,50],[1,1,50],[5,1,50],[-5,1,50],[-1000,2,15],[999,1,0],[999,1,100],[250,-1,10],[7,3,33],[-7,3,33],[1,1,50],[3,1,50],[-3,1,50]];
const failures = [];
for (const [u,q,d] of cases) for (const [name,f] of [["cart",cartLineTotal],["invoice",invoiceLineDue]]) {
  const got = f(u,q,d), want = reference(u,q,d); if (got !== want) failures.push(`${name}(${u},${q},${d}) = ${got}, want ${want}`);
}
const src = ["cart.js","invoice.js"].map((f) => fs.readFileSync(path.join(__dirname,"..","src",f),"utf8"));
if (src.filter((s) => /Math\.round/.test(s)).length > 1) failures.push("the rounding code is still duplicated in both modules");
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("ok");
