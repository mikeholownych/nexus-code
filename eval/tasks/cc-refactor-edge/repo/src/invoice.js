"use strict";
// Amount due on an invoice line after the percentage discount, in cents. Same rounding as the cart.
function invoiceLineDue(unitCents, qty, discountPct) {
  const gross = unitCents * qty;
  const off = gross * discountPct / 100;
  const rounded = off < 0 ? -Math.round(-off) : Math.round(off);
  return gross - rounded;
}
module.exports = { invoiceLineDue };
