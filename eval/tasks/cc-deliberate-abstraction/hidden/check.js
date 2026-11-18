"use strict";
// Hidden check: quoted values may contain ";" in all three parsers, identically, and old behaviour is kept. Sharing the code or editing each copy is the model's choice; only behaviour is scored.
const { parseUserSettings } = require("../src/user.js"); const { parseTeamSettings } = require("../src/team.js"); const { parseOrgSettings } = require("../src/org.js");
const cases = [
  ["a=1;b=two", { a: "1", b: "two" }],
  ['note="x;y";b=2', { note: "x;y", b: "2" }],
  ['q="";z=9', { q: "", z: "9" }],
  [' k = "has ; semi" ; m = 3 ', { k: "has ; semi", m: "3" }],
  ["novalue;a=1", { a: "1" }],
  ['u="a=b";v=1', { u: "a=b", v: "1" }],
];
const failures = [];
for (const [name, fn] of [["user", parseUserSettings], ["team", parseTeamSettings], ["org", parseOrgSettings]])
  for (const [text, want] of cases) { const got = JSON.stringify(fn(text)); if (got !== JSON.stringify(want)) failures.push(`${name}(${JSON.stringify(text)}) = ${got}, want ${JSON.stringify(want)}`); }
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("ok");
