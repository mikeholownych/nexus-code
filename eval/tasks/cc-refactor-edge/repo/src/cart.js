"use strict";
// Price of a cart line after the percentage discount, in cents. Discounts round half away from zero.
function cartLineTotal(unitCents, qty, discountPct) {
  const gross = unitCents * qty;
  const off = gross * discountPct / 100;
  const rounded = off < 0 ? -Math.round(-off) : Math.round(off);
  return gross - rounded;
}
module.exports = { cartLineTotal };
