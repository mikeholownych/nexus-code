const test = require("node:test");
const assert = require("node:assert/strict");
const { cartLineTotal } = require("../src/cart");
const { invoiceLineDue } = require("../src/invoice");
test("cart", () => assert.equal(cartLineTotal(1000, 3, 10), 2700));
test("invoice", () => assert.equal(invoiceLineDue(1000, 3, 10), 2700));
