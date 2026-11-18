const test = require("node:test");
const assert = require("node:assert/strict");
const { parseUserSettings } = require("../src/user");
const { parseTeamSettings } = require("../src/team");
const { parseOrgSettings } = require("../src/org");
for (const [name, fn] of [["user", parseUserSettings], ["team", parseTeamSettings], ["org", parseOrgSettings]]) {
  test(name, () => assert.deepEqual(fn("a=1;b=two"), { a: "1", b: "two" }));
}
