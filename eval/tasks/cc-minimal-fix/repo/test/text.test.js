const test = require("node:test");
const assert = require("node:assert/strict");
const { slugify } = require("../src/text");
test("basic", () => assert.equal(slugify("Hello World"), "hello-world"));
test("no trailing dash", () => assert.equal(slugify("Hello World!"), "hello-world"));
