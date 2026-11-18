const test = require("node:test");
const assert = require("node:assert/strict");
const { parsePort } = require("../src/config");
test("valid", () => assert.equal(parsePort("3000"), 3000));
test("missing", () => assert.equal(parsePort(undefined), 8080));
test("garbage", () => assert.equal(parsePort("abc"), 8080));
test("out of range", () => assert.equal(parsePort("70000"), 8080));
